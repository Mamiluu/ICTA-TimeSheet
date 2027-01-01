// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { requireRole } from '../middleware/auth.js';
import { issueToken } from '../lib/tokens.js';
import { destroyAllSessionsForUser } from '../lib/session.js';
import { sendActivationEmail } from '../lib/mailer.js';
import { writeAudit } from '../lib/audit.js';
import { KENYA_COUNTIES, MAX_ACTIVE_COUNTY_ADMINS } from '../lib/constants.js';
import { pagedAudit } from '../lib/auditPage.js';
import { ACCESS_LEVELS, PAYMENT_ROLES } from '../lib/duty.js';
import { checkTerm, termOver, ACCOUNT_TYPES } from '../lib/termRules.js';
import { handOverEvents, lockEndedAccount, mailSupervisor, TERM_ENDED } from '../lib/terms.js';
import { brandForOrgId, emailBrand } from '../lib/brand.js';
import { baseUrlFor } from '../lib/tenantHost.js';
import { adminSeatRefusal } from '../lib/orgPlan.js';
import { hasModule } from '../lib/plans.js';
import { isValidEmailShape } from '../lib/normalize.js';
import { ah } from '../lib/asyncHandler.js';
import { logger } from '../lib/logger.js';
import { bucketByDay, countsByKey, meetingMix } from '../lib/analytics.js';

export const superadminRouter = Router();
superadminRouter.use(requireRole('SUPER_ADMIN'));

// A department super admin only ever sees and changes their own department.
// An account without a department (should not exist) sees nothing rather than everything.
superadminRouter.use((req, res, next) => {
  if (!req.user.departmentId) return res.status(403).json({ ok: false, error: 'NO_DEPARTMENT' });
  next();
});

function findCountyAdmin(req) {
  return prisma.user.findFirst({ where: { id: req.params.id, role: 'COUNTY_ADMIN', departmentId: { in: req.user.scopeDepartmentIds } } });
}

function publicAdmin(u, eventCount) {
  return {
    id: u.id,
    email: u.email,
    county: u.county,
    status: u.status,
    access: u.access,
    paymentRole: u.paymentRole,
    createdAt: u.createdAt,
    disabledAt: u.disabledAt,
    // Why it was switched off when the system did it (TERM_ENDED), so the page can offer a renewal.
    disabledReason: u.disabledReason || null,
    lastLoginAt: u.lastLoginAt,
    // Staff, intern or contract, and when an intern's or contract holder's term ends (null for staff).
    accountType: u.accountType || 'STAFF',
    termStartsAt: u.termStartsAt || null,
    termEndsAt: u.termEndsAt || null,
    // Events they own, so a leaver's work is not forgotten (only on the list).
    eventCount: eventCount === undefined ? undefined : eventCount
  };
}

// Sends the activation email without blocking the API response on SMTP --
// account creation/reactivation still succeeds even if mail delivery is
// slow or briefly down; failures are logged rather than surfaced as a
// crash (see lib/asyncHandler.js for why that distinction matters here).
function sendActivationEmailBestEffort(toEmail, activateUrl, county, organisationId) {
  brandForOrgId(organisationId)
    .then((brand) => sendActivationEmail(toEmail, activateUrl, county, null, null, emailBrand(brand))).catch((err) => {
    logger.error('sendActivationEmail failed', { toEmail, stack: err.stack });
  });
}

superadminRouter.get('/admins', ah(async (req, res) => {
  const admins = await prisma.user.findMany({
    where: { role: 'COUNTY_ADMIN', departmentId: { in: req.user.scopeDepartmentIds } },
    orderBy: { createdAt: 'desc' }
  });
  const activeCount = admins.filter((a) => a.status === 'ACTIVE').length;
  const owned = await prisma.event.groupBy({ by: ['ownerId'], where: { ownerId: { in: admins.map((a) => a.id) }, deletedAt: null }, _count: { _all: true } });
  const eventsBy = new Map(owned.map((g) => [g.ownerId, g._count._all]));
  res.json({
    ok: true,
    admins: admins.map((a) => publicAdmin(a, eventsBy.get(a.id) || 0)),
    activeCount,
    cap: MAX_ACTIVE_COUNTY_ADMINS,
    counties: KENYA_COUNTIES
  });
}));

// Platform-wide rollup, aggregate only -- per-county totals and a 30-day
// trend, never a name, phone, email, or signature. That data already has
// exactly one legitimate access path (a county admin's own event export,
// audited in admin.js) and this doesn't add a second one.
superadminRouter.get('/analytics', ah(async (req, res) => {
  const events = await prisma.event.findMany({ where: { deletedAt: null, departmentId: { in: req.user.scopeDepartmentIds } }, select: { id: true, county: true, kind: true, locationType: true, startAt: true } });
  const eventIds = events.map((e) => e.id);
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const [statusGroups, consentGroups, recent, attendanceByEvent] = await Promise.all([
    prisma.attendance.groupBy({ by: ['status'], where: { eventId: { in: eventIds } }, _count: { _all: true } }),
    prisma.attendance.groupBy({ by: ['photoVideoConsent'], where: { eventId: { in: eventIds } }, _count: { _all: true } }),
    prisma.attendance.findMany({ where: { eventId: { in: eventIds }, createdAt: { gte: since } }, select: { createdAt: true } }),
    prisma.attendance.groupBy({ by: ['eventId'], where: { eventId: { in: eventIds } }, _count: { _all: true } })
  ]);

  const attendanceCountByEvent = new Map(attendanceByEvent.map((g) => [g.eventId, g._count._all]));
  const byCounty = new Map();
  for (const ev of events) {
    const row = byCounty.get(ev.county) || { county: ev.county, events: 0, attendance: 0 };
    row.events += 1;
    row.attendance += attendanceCountByEvent.get(ev.id) || 0;
    byCounty.set(ev.county, row);
  }

  res.json({
    ok: true,
    totalEvents: events.length,
    meetings: meetingMix(events, String(req.query.period || 'all')),
    totalAttendance: [...attendanceCountByEvent.values()].reduce((a, b) => a + b, 0),
    byStatus: countsByKey(statusGroups, ['ACTIVE', 'FLAGGED_FOR_REMOVAL', 'RETIRED'], 'status'),
    byConsent: countsByKey(consentGroups, [true, false, null], 'photoVideoConsent'),
    trend: bucketByDay(recent.map((r) => r.createdAt), 30),
    byCounty: [...byCounty.values()].sort((a, b) => b.attendance - a.attendance)
  });
}));

superadminRouter.post('/admins', ah(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const county = String(req.body.county || '').trim();
  if (!isValidEmailShape(email)) return res.status(400).json({ ok: false, error: 'INVALID_EMAIL' });
  // Which kinds of event this person may use. Attendance sheets unless told otherwise.
  const access = req.body.access === undefined ? 'ATTENDANCE' : req.body.access;
  if (!ACCESS_LEVELS.includes(access)) return res.status(400).json({ ok: false, error: 'INVALID_ACCESS' });
  const seats = await adminSeatRefusal(req.user.organisationId);
  if (seats) return res.status(409).json({ ok: false, error: 'PLAN_LIMIT', message: seats });
  if (access !== 'ATTENDANCE' && !hasModule(req.user.organisation, 'PAYMENT')) return res.status(403).json({ ok: false, error: 'MODULE_OFF', message: 'Payment sheets are not part of your organisation\'s plan.' });
  const paymentRole = req.body.paymentRole === undefined ? 'PREPARER' : req.body.paymentRole;
  if (!PAYMENT_ROLES.includes(paymentRole)) return res.status(400).json({ ok: false, error: 'INVALID_PAYMENT_ROLE' });
  if (!county || !KENYA_COUNTIES.includes(county)) {
    return res.status(400).json({ ok: false, error: 'INVALID_COUNTY' });
  }
  // Staff until told otherwise. An intern with no date given gets a year from today.
  const accountType = req.body.accountType === undefined ? 'STAFF' : req.body.accountType;
  const term = checkTerm({ accountType, termEndsAt: req.body.termEndsAt });
  if (term.error) return res.status(400).json({ ok: false, error: 'INVALID_TERM', message: term.error });

  // Friendly pre-check for a nicer error message before hitting the DB.
  // The actual guarantee against a concurrent-request race for the last
  // slot is the Postgres trigger installed in the migration (see
  // prisma/migrations/*_admin_constraints/migration.sql) -- this count can
  // be stale the instant after it's read, the trigger cannot.
  const activeCount = await prisma.user.count({ where: { role: 'COUNTY_ADMIN', status: 'ACTIVE', departmentId: req.user.departmentId } });
  if (activeCount >= MAX_ACTIVE_COUNTY_ADMINS) {
    return res.status(409).json({ ok: false, error: 'COUNTY_CAP_REACHED', activeCount, cap: MAX_ACTIVE_COUNTY_ADMINS });
  }

  let admin;
  try {
    admin = await prisma.user.create({
      // A county admin belongs to the department of the super admin who creates them.
      data: { email, county, access, paymentRole, role: 'COUNTY_ADMIN', status: 'PENDING', createdById: req.user.id, departmentId: req.user.departmentId, organisationId: req.user.organisationId, accountType: term.value.accountType, termStartsAt: term.value.termEndsAt ? new Date() : null, termEndsAt: term.value.termEndsAt }
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return res.status(409).json({ ok: false, error: 'EMAIL_IN_USE' });
    }
    // Defensive catch-all: a fresh admin always starts PENDING (see the
    // create() call above), so the department's active-admin cap trigger
    // does not fire here in practice -- it only re-checks on a transition
    // *into* ACTIVE (see trg_enforce_active_admin_cap). Kept anyway in case a future change starts creating admins pre-active.
    if (err instanceof Prisma.PrismaClientUnknownRequestError || err instanceof Prisma.PrismaClientKnownRequestError) {
      return res.status(409).json({ ok: false, error: 'CONFLICT', message: String(err.message || err) });
    }
    throw err;
  }

  const raw = await issueToken(admin.id, 'ACTIVATION');
  const activateUrl = `${baseUrlFor(req.user.organisation)}/activate?token=${encodeURIComponent(raw)}&org=${encodeURIComponent(req.user.organisation.slug)}`;
  sendActivationEmailBestEffort(admin.email, activateUrl, admin.county, admin.organisationId);
  await writeAudit({ actorId: req.user.id, action: 'ADMIN_CREATE', targetType: 'User', targetId: admin.id, metadata: { county, access, paymentRole, accountType: term.value.accountType, termEndsAt: term.value.termEndsAt }, req });

  res.json({ ok: true, admin: publicAdmin(admin) });
}));

// Fallback delivery path: activation email is best-effort (see
// sendActivationEmailBestEffort above) and email deliverability for a
// pilot with no verified sending domain is inherently unreliable, so this
// lets a super admin hand the link to a pending admin directly (WhatsApp,
// SMS, in person) instead of waiting on email. Issues a fresh token rather
// than trying to recover the original -- only its hash is ever persisted
// (see lib/tokens.js), so the raw value from account-creation time is
// already gone.
superadminRouter.post('/admins/:id/activation-link', ah(async (req, res) => {
  const admin = await findCountyAdmin(req);
  if (!admin) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  if (admin.status !== 'PENDING') return res.status(409).json({ ok: false, error: 'NOT_PENDING' });

  const raw = await issueToken(admin.id, 'ACTIVATION');
  const activateUrl = `${baseUrlFor(req.user.organisation)}/activate?token=${encodeURIComponent(raw)}&org=${encodeURIComponent(req.user.organisation.slug)}`;
  await writeAudit({ actorId: req.user.id, action: 'ADMIN_ACTIVATION_LINK_VIEWED', targetType: 'User', targetId: admin.id, req });

  res.json({ ok: true, url: activateUrl });
}));

// Changes which kinds of event this admin can see and run. Takes effect on their
// next request; nothing they already created is deleted.
superadminRouter.patch('/admins/:id/access', ah(async (req, res) => {
  const admin = await findCountyAdmin(req);
  if (!admin) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const access = req.body.access;
  if (!ACCESS_LEVELS.includes(access)) return res.status(400).json({ ok: false, error: 'INVALID_ACCESS' });
  const paymentRole = req.body.paymentRole === undefined ? admin.paymentRole : req.body.paymentRole;
  if (!PAYMENT_ROLES.includes(paymentRole)) return res.status(400).json({ ok: false, error: 'INVALID_PAYMENT_ROLE' });
  if (access === admin.access && paymentRole === admin.paymentRole) return res.json({ ok: true, admin: publicAdmin(admin) });

  const updated = await prisma.user.update({ where: { id: admin.id }, data: { access, paymentRole } });
  await writeAudit({ actorId: req.user.id, action: 'ADMIN_ACCESS_CHANGED', targetType: 'User', targetId: admin.id, metadata: { from: admin.access, to: access, fromRole: admin.paymentRole, toRole: paymentRole }, req });
  res.json({ ok: true, admin: publicAdmin(updated) });
}));

superadminRouter.post('/admins/:id/disable', ah(async (req, res) => {
  const admin = await findCountyAdmin(req);
  if (!admin) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });

  await prisma.user.update({ where: { id: admin.id }, data: { status: 'DISABLED', disabledAt: new Date() } });
  await destroyAllSessionsForUser(admin.id);
  await writeAudit({ actorId: req.user.id, action: 'ADMIN_DISABLE', targetType: 'User', targetId: admin.id, req });

  res.json({ ok: true });
}));

// Re-enabling always goes through a fresh activation link rather than
// silently restoring the old password hash -- a disable often means "this
// person left" or "this credential may be compromised," and we have no way
// to tell those apart from a re-enable click alone.
superadminRouter.post('/admins/:id/reactivate', ah(async (req, res) => {
  const admin = await findCountyAdmin(req);
  if (!admin) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  if (admin.status === 'ACTIVE') return res.status(409).json({ ok: false, error: 'ALREADY_ACTIVE' });
  // A term that ended is renewed (with a reason and a new end date), not simply switched back on.
  if (admin.disabledReason === TERM_ENDED || termOver(admin)) {
    return res.status(409).json({ ok: false, error: 'TERM_ENDED', message: 'This account was locked because its term ended. Use More, then Term & type, to renew it.' });
  }

  const activeCount = await prisma.user.count({ where: { role: 'COUNTY_ADMIN', status: 'ACTIVE', departmentId: req.user.departmentId } });
  if (activeCount >= MAX_ACTIVE_COUNTY_ADMINS) {
    return res.status(409).json({ ok: false, error: 'COUNTY_CAP_REACHED', activeCount, cap: MAX_ACTIVE_COUNTY_ADMINS });
  }
  const seatsBack = await adminSeatRefusal(req.user.organisationId);
  if (seatsBack) return res.status(409).json({ ok: false, error: 'PLAN_LIMIT', message: seatsBack });

  let updated;
  try {
    updated = await prisma.user.update({
      where: { id: admin.id },
      data: { status: 'PENDING', passwordHash: null, disabledAt: null, disabledReason: null }
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError || err instanceof Prisma.PrismaClientUnknownRequestError) {
      return res.status(409).json({ ok: false, error: 'CONFLICT', message: String(err.message || err) });
    }
    throw err;
  }

  const raw = await issueToken(updated.id, 'ACTIVATION');
  const activateUrl = `${baseUrlFor(req.user.organisation)}/activate?token=${encodeURIComponent(raw)}&org=${encodeURIComponent(req.user.organisation.slug)}`;
  sendActivationEmailBestEffort(updated.email, activateUrl, updated.county, updated.organisationId);
  await writeAudit({ actorId: req.user.id, action: 'ADMIN_REACTIVATE', targetType: 'User', targetId: updated.id, req });

  res.json({ ok: true, admin: publicAdmin(updated) });
}));

// Changes whether someone is staff, an intern or a contract holder, and when an intern's or contract holder's
// term starts and ends: extending it, renewing one that has ended, making someone permanent, or recording a term
// that has already run (an internship that ended last month, so the account locks now). Every change needs a
// reason, is written to the audit trail, and starts the 30/14/7-day warnings over when the end moves later.
// A term that had ended and is renewed brings the account back with its own password (it was a contract ending,
// not a compromise), as long as a place is free. Returns { status, body } so the single and the bulk routes share it.
async function changeTerm(req, admin, input, { batch = false } = {}) {
  const now = new Date();
  const reason = String(input.reason || '').trim().slice(0, 300);
  if (reason.length < 5) return { status: 400, body: { ok: false, error: 'REASON_REQUIRED', message: 'Say why the term is being changed.' } };
  const accountType = input.accountType === undefined ? admin.accountType : input.accountType;
  if (!ACCOUNT_TYPES.includes(accountType)) return { status: 400, body: { ok: false, error: 'INVALID_TERM', message: 'Choose staff, intern or contract.' } };
  const term = checkTerm({ accountType, termEndsAt: input.termEndsAt, termStartsAt: input.termStartsAt }, { now, start: now, allowPast: input.confirmPast === true });
  if (term.error) return { status: 400, body: { ok: false, error: 'INVALID_TERM', message: term.error } };

  const endsAt = term.value.termEndsAt;
  const pastEnd = !!endsAt && endsAt.getTime() <= now.getTime();
  const wasEnded = admin.status === 'DISABLED' && admin.disabledReason === TERM_ENDED;
  const restore = wasEnded && !pastEnd;
  const data = {
    accountType: term.value.accountType,
    termEndsAt: endsAt,
    termStartsAt: endsAt ? (term.value.termStartsAt || (restore ? now : admin.termStartsAt || now)) : null
  };
  const movedLater = !endsAt || !admin.termEndsAt || endsAt.getTime() > admin.termEndsAt.getTime();
  if (movedLater) data.termNoticeDays = null;

  let activation = false;
  if (restore) {
    const activeCount = await prisma.user.count({ where: { role: 'COUNTY_ADMIN', status: 'ACTIVE', departmentId: req.user.departmentId } });
    if (activeCount >= MAX_ACTIVE_COUNTY_ADMINS) return { status: 409, body: { ok: false, error: 'COUNTY_CAP_REACHED', activeCount, cap: MAX_ACTIVE_COUNTY_ADMINS } };
    const seats = await adminSeatRefusal(req.user.organisationId);
    if (seats) return { status: 409, body: { ok: false, error: 'PLAN_LIMIT', message: seats } };
    // Someone who never got as far as setting a password has to be activated first.
    activation = !admin.passwordHash;
    Object.assign(data, { status: activation ? 'PENDING' : 'ACTIVE', disabledAt: null, disabledReason: null });
  }

  let updated;
  try {
    updated = await prisma.user.update({ where: { id: admin.id }, data });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError || err instanceof Prisma.PrismaClientUnknownRequestError) {
      return { status: 409, body: { ok: false, error: 'CONFLICT', message: String(err.message || err) } };
    }
    throw err;
  }
  // A term that is already over locks the account now, and the person (and whoever looks after them) is told
  // that their access has ended. Their events stay, and can be handed over next.
  if (pastEnd && ['ACTIVE', 'PENDING'].includes(updated.status)) {
    // Saved on its own, the person and the super admin are both emailed. Saved as part of a group, only the person
    // is, and the route sends the super admin one summary for the lot.
    await lockEndedAccount(updated, now, { notify: batch ? 'self' : 'both' });
    updated = await prisma.user.findUnique({ where: { id: admin.id } });
  }
  if (activation) {
    const raw = await issueToken(updated.id, 'ACTIVATION');
    const activateUrl = `${baseUrlFor(req.user.organisation)}/activate?token=${encodeURIComponent(raw)}&org=${encodeURIComponent(req.user.organisation.slug)}`;
    sendActivationEmailBestEffort(updated.email, activateUrl, updated.county, updated.organisationId);
  }
  await writeAudit({
    actorId: req.user.id, action: 'ADMIN_TERM_CHANGED', targetType: 'User', targetId: admin.id,
    metadata: {
      reason,
      from: { accountType: admin.accountType, termStartsAt: admin.termStartsAt, termEndsAt: admin.termEndsAt },
      to: { accountType: updated.accountType, termStartsAt: updated.termStartsAt, termEndsAt: updated.termEndsAt },
      restored: restore,
      recordedAfterTheFact: pastEnd
    },
    req
  });
  return { status: 200, body: { ok: true, admin: publicAdmin(updated), restored: restore, locked: pastEnd && updated.status === 'DISABLED' } };
}

superadminRouter.patch('/admins/:id/term', ah(async (req, res) => {
  const admin = await findCountyAdmin(req);
  if (!admin) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const out = await changeTerm(req, admin, req.body);
  res.status(out.status).json(out.body);
}));

// The same change for several people at once (a whole cohort of interns whose contracts ended together).
// Each person is handled on their own, so one that cannot be changed is reported without stopping the rest.
superadminRouter.post('/admins/term-bulk', ah(async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? [...new Set(req.body.ids.map(String))].slice(0, 100) : [];
  if (!ids.length) return res.status(400).json({ ok: false, error: 'NOTHING_SELECTED', message: 'Choose at least one admin.' });
  const found = await prisma.user.findMany({ where: { id: { in: ids }, role: 'COUNTY_ADMIN', departmentId: { in: req.user.scopeDepartmentIds } } });
  let changed = 0, locked = 0;
  const failed = [];
  const lockedNow = [];
  for (const admin of found) {
    const out = await changeTerm(req, admin, req.body, { batch: true });
    if (out.body.ok) {
      changed += 1;
      if (out.body.locked) { locked += 1; lockedNow.push(await prisma.user.findUnique({ where: { id: admin.id } })); }
    } else failed.push({ email: admin.email, message: out.body.message || out.body.error });
  }
  // One email to whoever saved the group, listing everyone who locked, instead of one per person.
  if (lockedNow.length) mailSupervisor(req.user.email, lockedNow).catch((err) => logger.error('term summary failed', { stack: err.stack }));
  if (found.length < ids.length) failed.push({ email: '(not found)', message: `${ids.length - found.length} selected account${ids.length - found.length === 1 ? ' was' : 's were'} not found.` });
  res.json({ ok: true, changed, locked, failed });
}));
// Gives a leaver's events to the person taking over. Events are listed by owner, county and department
// together, so the new owner has to be in the same county and department or they would not appear on their
// list. Payment sheets move only if the new owner may use them; the rest are reported back, not lost.
superadminRouter.post('/admins/:id/handover', ah(async (req, res) => {
  const from = await findCountyAdmin(req);
  if (!from) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const to = await prisma.user.findFirst({ where: { id: String(req.body.toUserId || ''), role: 'COUNTY_ADMIN', departmentId: { in: req.user.scopeDepartmentIds } } });
  if (!to || to.id === from.id) return res.status(400).json({ ok: false, error: 'INVALID_TARGET', message: 'Choose the person taking over.' });
  if (!['ACTIVE', 'PENDING'].includes(to.status) || termOver(to)) {
    return res.status(409).json({ ok: false, error: 'TARGET_INACTIVE', message: 'The person taking over needs an account that is in use.' });
  }
  if (to.county !== from.county || to.departmentId !== from.departmentId) {
    return res.status(409).json({ ok: false, error: 'DIFFERENT_COUNTY', message: 'The person taking over has to be in the same county and department, or the events would not show on their list.' });
  }
  const { moved, skipped } = await handOverEvents(from, to);
  await writeAudit({ actorId: req.user.id, action: 'ADMIN_EVENTS_HANDED_OVER', targetType: 'User', targetId: from.id, metadata: { from: from.email, to: to.email, moved, skipped }, req });
  res.json({ ok: true, moved, skipped });
}));

// Hard delete -- unlike disable, this removes the row entirely so the
// email address can be reused. Restricted to PENDING/DISABLED admins:
// an ACTIVE admin must be disabled first, which also revokes sessions
// and gives a deliberate extra step before a destructive action.
// AuthToken/Session rows cascade via the schema; AuditLog.actorId and
// Event.ownerId both go to NULL instead of blocking (see schema.prisma
// comments on each) -- so an admin can now be deleted regardless of login
// or event-ownership history. An orphaned event keeps working for the
// public attendance flow (looked up by slug) but stops appearing in any
// admin's dashboard list (admin.js filters strictly by ownerId), which is
// an accepted, deliberate tradeoff, not a bug.
//
// The try/catch below is now defensive rather than expected to fire --
// there is no remaining RESTRICT relation pointing at User -- but it's
// kept in case a future relation reintroduces one, so that case degrades
// to a clean 409 instead of a raw 500.
superadminRouter.delete('/admins/:id', ah(async (req, res) => {
  const admin = await findCountyAdmin(req);
  if (!admin) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  if (admin.status === 'ACTIVE') return res.status(409).json({ ok: false, error: 'MUST_DISABLE_FIRST' });

  // The audit write used to happen *before* this delete attempt -- so a
  // delete that failed with HAS_ACTIVITY still left a permanent "ADMIN_DELETE"
  // entry behind, falsely claiming a deletion that never happened. Logging
  // it only after prisma.user.delete() actually succeeds keeps the audit
  // trail honest: an entry exists if and only if the deletion did.
  try {
    await prisma.user.delete({ where: { id: admin.id } });
  } catch (err) {
    // Postgres reports a RESTRICT violation (Event_ownerId_fkey, the only
    // remaining RESTRICT on User) as SQLSTATE 23001, which Prisma does NOT
    // map to a known P2xxx code the way it does 23503 (P2003) -- it comes
    // through as PrismaClientUnknownRequestError instead, with the detail
    // only in the message text. Checking for P2003 alone missed this.
    const isOwnedEventRestrict =
      (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') ||
      (err instanceof Prisma.PrismaClientUnknownRequestError && /foreign key constraint/i.test(err.message));
    if (isOwnedEventRestrict) {
      return res.status(409).json({ ok: false, error: 'HAS_ACTIVITY' });
    }
    throw err;
  }

  // Best-effort and after the fact -- necessarily attributed to the acting
  // super admin rather than the now-gone row, and a hiccup here should
  // never make an already-successful deletion look like it failed to the
  // person who just performed it.
  writeAudit({ actorId: req.user.id, action: 'ADMIN_DELETE', targetType: 'User', targetId: admin.id, metadata: { email: admin.email, county: admin.county }, req }).catch((err) => logger.error('writeAudit failed', { stack: err.stack }));

  res.json({ ok: true });
}));

superadminRouter.get('/admins/:id/audit', ah(async (req, res) => {
  const admin = await findCountyAdmin(req);
  if (!admin) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  return pagedAudit({ actorId: admin.id }, req, res);
}));

superadminRouter.get('/audit', ah((req, res) => {
  const where = { actor: { departmentId: { in: req.user.scopeDepartmentIds } } };
  if (req.query.county) {
    where.actor.county = String(req.query.county);
  }
  return pagedAudit(where, req, res);
}));
