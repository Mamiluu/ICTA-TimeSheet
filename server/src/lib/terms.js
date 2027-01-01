// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// The part of terms that touches the database: locking an account whose term has run out, warning people
// before it does, and moving a leaver's events to whoever takes over. The rules themselves are in termRules.js.

import { prisma } from './prisma.js';
import { logger } from './logger.js';
import { writeAudit } from './audit.js';
import { sendTermNoticeEmail, sendTermSummaryEmail } from './mailer.js';
import { brandForOrgId, emailBrand } from './brand.js';
import { kindsFor } from './duty.js';
import { termOver, daysLeft, nextNotice, NOTICE_STEPS, DAY_MS } from './termRules.js';

export const TERM_ENDED = 'TERM_ENDED';

// Locks one account whose term has ended, ends its sessions, and records it. Safe to call twice: only the
// call that actually changes the account writes the entry. Returns true when this call did the locking.
// notify says who is emailed: 'both' (the person, and the super admin who added them: the default), 'self' (only
// the person, for when the caller sends the super admin one summary of several instead), or false (no one).
export async function lockEndedAccount(user, now = new Date(), { notify = 'both' } = {}) {
  const changed = await prisma.user.updateMany({
    where: { id: user.id, status: { in: ['ACTIVE', 'PENDING'] }, termEndsAt: { lte: now } },
    data: { status: 'DISABLED', disabledAt: now, disabledReason: TERM_ENDED }
  });
  if (changed.count === 0) return false;
  await prisma.session.deleteMany({ where: { userId: user.id } });
  await writeAudit({
    actorId: null,
    organisationId: user.organisationId,
    action: 'ADMIN_TERM_ENDED',
    targetType: 'User',
    targetId: user.id,
    metadata: { email: user.email, accountType: user.accountType, termEndsAt: user.termEndsAt }
  });
  // Best effort, like every notice: a failed email never undoes the lock.
  if (notify) noticeFor(user, { ended: true, audience: notify === 'self' ? 'self' : 'both' }).catch((err) => logger.error('term notice failed', { stack: err.stack }));
  return true;
}

// Every account whose term has run out, locked. The sign-in check and the session check lock one on the spot;
// this catches the ones nobody has tried to use.
export async function lockAllEnded(now = new Date()) {
  const due = await prisma.user.findMany({ where: { status: { in: ['ACTIVE', 'PENDING'] }, termEndsAt: { lte: now } } });
  const locked = [];
  for (const u of due) if (await lockEndedAccount(u, now, { notify: 'self' })) locked.push(u);
  // A cohort that ends on the same day would otherwise fill the super admin's inbox: each one who added
  // several gets a single summary, and one who added a single person gets the ordinary notice.
  await tellSupervisors(locked).catch((err) => logger.error('term summary failed', { stack: err.stack }));
  return locked.length;
}

// Tells the super admin who added each of these accounts that they have locked: one email per super admin,
// listing everyone, or the ordinary single notice when it is just one person.
export async function tellSupervisors(users) {
  const byBoss = new Map();
  for (const u of users) {
    if (!u.createdById) continue;
    if (!byBoss.has(u.createdById)) byBoss.set(u.createdById, []);
    byBoss.get(u.createdById).push(u);
  }
  for (const entry of byBoss) {
    const boss = await prisma.user.findUnique({ where: { id: entry[0] }, select: { email: true, status: true } });
    if (!boss || boss.status !== 'ACTIVE') continue;
    await mailSupervisor(boss.email, entry[1]);
  }
}

// One email to one super admin about the accounts that have locked: the single notice for one, a summary for several.
export async function mailSupervisor(toEmail, users) {
  if (!users.length) return;
  const brand = emailBrand(await brandForOrgId(users[0].organisationId));
  if (users.length === 1) {
    const u = users[0];
    await sendTermNoticeEmail(toEmail, { email: u.email, endsAt: u.termEndsAt, ended: true, forSelf: false, countyLabel: u.county ? u.county + ' County' : '' }, brand);
    return;
  }
  await sendTermSummaryEmail(toEmail, { accounts: users.map((u) => ({ email: u.email, county: u.county, endsAt: u.termEndsAt })) }, brand);
}

// Who is told about this account: the person, and the super admin who added them while that account is still in use.
async function noticeFor(user, { daysLeft: left, ended = false, audience = 'both' }) {
  const brand = emailBrand(await brandForOrgId(user.organisationId));
  const base = {
    email: user.email,
    endsAt: user.termEndsAt,
    daysLeft: left,
    ended,
    countyLabel: user.county ? `${user.county} County` : ''
  };
  // An account that has already ended cannot read the message in its own inbox as a warning, but a goodbye
  // that says what happens to their events is still worth sending.
  await sendTermNoticeEmail(user.email, { ...base, forSelf: true }, brand);
  if (audience === 'self') return;
  const boss = user.createdById ? await prisma.user.findUnique({ where: { id: user.createdById }, select: { email: true, status: true } }) : null;
  if (boss && boss.status === 'ACTIVE') await sendTermNoticeEmail(boss.email, { ...base, forSelf: false }, brand);
}

// Sends the warnings that are owed (30, 14, 7 days). Each is claimed first, so two runs never send one twice.
export async function sendTermNotices(now = new Date()) {
  const soon = await prisma.user.findMany({
    where: { status: 'ACTIVE', termEndsAt: { gt: now, lte: new Date(now.getTime() + NOTICE_STEPS[0] * DAY_MS) } }
  });
  let sent = 0;
  for (const u of soon) {
    const step = nextNotice(u, now.getTime());
    if (!step) continue;
    const claimed = await prisma.user.updateMany({ where: { id: u.id, termNoticeDays: u.termNoticeDays }, data: { termNoticeDays: step } });
    if (claimed.count === 0) continue;
    noticeFor(u, { daysLeft: daysLeft(u, now.getTime()) }).catch((err) => logger.error('term notice failed', { stack: err.stack }));
    sent += 1;
  }
  return sent;
}

// Moves a leaver's events to someone taking over. `to` must be able to see them: same county and department
// (events are listed by owner, county and department together), and payment sheets only when they may use those.
// Returns { moved, skipped }, where skipped are payment sheets the new owner has no access to.
export async function handOverEvents(from, to) {
  const events = await prisma.event.findMany({ where: { ownerId: from.id, deletedAt: null }, select: { id: true, kind: true } });
  const allowed = new Set(kindsFor(to));
  const movable = events.filter((e) => allowed.has(e.kind));
  if (movable.length) {
    await prisma.event.updateMany({ where: { id: { in: movable.map((e) => e.id) } }, data: { ownerId: to.id } });
  }
  return { moved: movable.length, skipped: events.length - movable.length };
}

// Checked every hour and shortly after start. It reads each account's own dates, so a restart, or a sleeping
// free instance waking late, never locks anyone early or warns anyone twice.
export function startTermJob() {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const now = new Date();
      const locked = await lockAllEnded(now);
      const warned = await sendTermNotices(now);
      if (locked || warned) logger.info('account terms checked', { locked, warned });
    } catch (err) {
      logger.error('term job failed', { stack: err.stack });
    } finally {
      running = false;
    }
  }
  setTimeout(tick, 90 * 1000).unref();
  setInterval(tick, 60 * 60 * 1000).unref();
}

export { termOver };
