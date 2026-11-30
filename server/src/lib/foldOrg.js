// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

// Folds a stand-alone organisation into a unit (a division or programme) of another one. It exists for the
// day a programme that was first set up as its own tenant, like KDEAP, turns out to belong inside the parent
// organisation. The owner does it from the Owner screen: preview first, then one confirmation, and it can be
// undone for a week.
//
// What moves: the accounts (each given a new role in the unit), every event with its records, seals and
// certificates (they hang off the event, so nothing is copied). What stays: the old organisation's audit
// history, because each organisation's audit chain is hashed on its own and moving rows would break it. The
// old organisation is suspended, never deleted.

import { prisma } from './prisma.js';
import { KENYA_COUNTIES } from './constants.js';
import { writeAudit } from './audit.js';
import { invalidateBrandCache } from './brand.js';
import { MAX_SUPER_ADMINS_PER_DEPARTMENT } from './departments.js';
import { brandFromOrg, emailBrand } from './brand.js';
import { baseUrlFor } from './tenantHost.js';
import { sendFoldNoticeEmail } from './mailer.js';
import { logger } from './logger.js';

// Emails each moved account, one by one, and reports who could not be reached. A failed email never undoes or
// blocks the move: the owner is told which people to tell themselves. Accounts that never activated are skipped.
async function notifyAll(orgRow, items) {
  const brand = emailBrand(brandFromOrg(orgRow));
  const loginUrl = `${baseUrlFor(orgRow)}/login`;
  const sent = [];
  const failed = [];
  const skipped = [];
  for (const it of items) {
    if (it.status === 'PENDING') { skipped.push(it.email); continue; }
    try {
      await sendFoldNoticeEmail(it.email, { ...it.d, loginUrl }, brand);
      sent.push(it.email);
    } catch (err) {
      logger.error('fold notice failed', { stack: err.stack });
      failed.push(it.email);
    }
  }
  return { sent, failed, skipped };
}

export const FOLD_ACTIONS = ['SUPER_ADMIN', 'COUNTY_ADMIN', 'RETIRE'];
export const UNDO_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

// What each old role most sensibly becomes: the organisation's own account runs the unit, a department
// account becomes an ordinary county admin of it. A county admin keeps working unless there is already
// another county admin to take over their events, in which case they are retired.
export function defaultActions(accounts) {
  const actions = {};
  for (const a of accounts) {
    if (a.status === 'DISABLED') actions[a.id] = 'RETIRE';
    else if (a.role === 'PLATFORM_ADMIN') actions[a.id] = 'SUPER_ADMIN';
    else if (a.role === 'SUPER_ADMIN') actions[a.id] = 'COUNTY_ADMIN';
    else actions[a.id] = 'COUNTY_ADMIN';
  }
  const becomingCounty = accounts.filter((a) => actions[a.id] === 'COUNTY_ADMIN' && a.role === 'SUPER_ADMIN');
  if (becomingCounty.length) for (const a of accounts) if (a.role === 'COUNTY_ADMIN' && a.status !== 'DISABLED') actions[a.id] = 'RETIRE';
  return actions;
}

// What the owner sees before deciding: the old organisation's accounts and counts, and the units of the
// organisation it could go into.
export async function foldOverview(sourceId, targetId) {
  const source = await prisma.organisation.findUnique({ where: { id: sourceId } });
  if (!source) return null;
  const [users, owned, recordRows, targets] = await Promise.all([
    prisma.user.findMany({ where: { organisationId: sourceId }, orderBy: { createdAt: 'asc' }, select: { id: true, email: true, role: true, status: true, county: true, access: true, department: { select: { name: true } } } }),
    prisma.event.groupBy({ by: ['ownerId'], where: { organisationId: sourceId, deletedAt: null }, _count: { _all: true } }),
    prisma.$queryRaw`SELECT COUNT(a.*)::int AS n FROM "Attendance" a JOIN "Event" e ON e."id" = a."eventId" WHERE e."organisationId" = ${sourceId}`,
    prisma.organisation.findMany({ where: { id: { not: sourceId } }, orderBy: { name: 'asc' }, select: { id: true, name: true, slug: true, status: true } })
  ]);
  const accounts = users.map((u) => ({ id: u.id, email: u.email, role: u.role, status: u.status, county: u.county, access: u.access, department: u.department ? u.department.name : null, events: (owned.find((g) => g.ownerId === u.id) || { _count: { _all: 0 } })._count._all }));
  const out = {
    source: { id: source.id, name: source.name, slug: source.slug, status: source.status },
    accounts,
    defaults: defaultActions(accounts),
    events: owned.reduce((n, g) => n + g._count._all, 0),
    records: Number(recordRows[0]?.n || 0),
    targets,
    units: []
  };
  if (targetId) {
    out.units = await prisma.department.findMany({ where: { organisationId: targetId, active: true }, orderBy: { name: 'asc' }, select: { id: true, name: true, kind: true, parentId: true } });
  }
  return out;
}

// Works out exactly what would change and whether it is allowed. Pure reading: nothing is written here.
// assignments: { userId: 'SUPER_ADMIN' | 'COUNTY_ADMIN' | 'RETIRE' }, counties: { userId: 'County' }.
export async function planFold({ sourceId, targetId, unitId, assignments = {}, counties = {} }) {
  const problems = [];
  const fail = (message, userId) => problems.push({ message, userId: userId || null });

  const [source, target, unit] = await Promise.all([
    prisma.organisation.findUnique({ where: { id: String(sourceId || '') } }),
    prisma.organisation.findUnique({ where: { id: String(targetId || '') } }),
    prisma.department.findUnique({ where: { id: String(unitId || '') } })
  ]);
  if (!source) return { problems: [{ message: 'The organisation to move was not found.' }] };
  if (!target) return { problems: [{ message: 'Choose the organisation it should move into.' }] };
  if (source.id === target.id) return { problems: [{ message: 'It cannot be moved into itself.' }] };
  if (target.status !== 'ACTIVE') fail(`${target.name} is suspended.`);
  if (!unit || unit.organisationId !== target.id) return { problems: [...problems, { message: `Choose the unit of ${target.name} it should become.` }] };
  if (!unit.active) fail(`${unit.name} is paused.`);

  const users = await prisma.user.findMany({ where: { organisationId: source.id }, orderBy: { createdAt: 'asc' } });
  const events = await prisma.event.findMany({ where: { organisationId: source.id }, select: { id: true, name: true, county: true, ownerId: true, letterheadUnitId: true, departmentId: true, deletedAt: true } });

  const actionOf = (u) => (u.status === 'DISABLED' ? assignments[u.id] || 'RETIRE' : assignments[u.id]);
  for (const u of users) {
    const a = actionOf(u);
    if (!FOLD_ACTIONS.includes(a)) fail(`Say what ${u.email} should become.`, u.id);
  }
  const live = users.filter((u) => FOLD_ACTIONS.includes(actionOf(u)));
  const supers = live.filter((u) => actionOf(u) === 'SUPER_ADMIN');
  const counties_ = live.filter((u) => actionOf(u) === 'COUNTY_ADMIN');
  if (!supers.length) fail('Pick one account to be the unit\'s super admin.');
  if (events.length && !counties_.length) fail('Pick at least one county admin: the events need an owner.');

  const already = await prisma.user.count({ where: { departmentId: unit.id, role: 'SUPER_ADMIN', status: { not: 'DISABLED' } } });
  if (already + supers.length > MAX_SUPER_ADMINS_PER_DEPARTMENT) fail(`${unit.name} can have at most ${MAX_SUPER_ADMINS_PER_DEPARTMENT} super admins.`);

  // The county each county admin works in: the one they have, or the one the owner typed.
  const countyOf = (u) => u.county || String(counties[u.id] || '').trim() || null;
  for (const u of counties_) {
    const c = countyOf(u);
    if (!c) fail(`${u.email} needs a county: a county admin only sees events of their own county.`, u.id);
    else if (!KENYA_COUNTIES.includes(c)) fail(`"${c}" is not a known county.`, u.id);
  }

  // Events whose owner is not a county admin (retired, or the organisation account) go to the first county admin.
  const heir = counties_[0] || null;
  const ownerById = new Map(users.map((u) => [u.id, u]));
  const moves = events.map((e) => {
    const owner = ownerById.get(e.ownerId);
    const stays = owner && actionOf(owner) === 'COUNTY_ADMIN';
    const newOwner = stays ? owner : heir;
    const newCounty = newOwner ? countyOf(newOwner) : e.county;
    return { id: e.id, name: e.name, deleted: !!e.deletedAt, ownerFrom: e.ownerId, ownerTo: newOwner ? newOwner.id : e.ownerId, countyFrom: e.county, countyTo: newCounty || e.county };
  });

  const userPlan = users.map((u) => {
    const a = actionOf(u);
    const to = a === 'SUPER_ADMIN' ? { role: 'SUPER_ADMIN', status: u.status, county: u.county }
      : a === 'COUNTY_ADMIN' ? { role: 'COUNTY_ADMIN', status: u.status, county: countyOf(u) }
        : { role: u.role, status: 'DISABLED', county: u.county };
    return { id: u.id, email: u.email, action: a, from: { role: u.role, status: u.status, county: u.county }, to };
  });

  const plan = {
    source: { id: source.id, name: source.name, slug: source.slug },
    target: { id: target.id, name: target.name },
    unit: { id: unit.id, name: unit.name },
    users: userPlan,
    events: moves,
    // Who would be emailed: everyone who has ever activated. Accounts still waiting for activation are skipped.
    willEmail: users.filter((u) => u.status !== 'PENDING').map((u) => u.email),
    handedOver: moves.filter((m) => m.ownerFrom !== m.ownerTo).length,
    countyChanged: moves.filter((m) => m.countyFrom !== m.countyTo).length
  };
  return { problems, plan, _users: users, _events: events };
}

// Does it. Everything in one transaction; the "before" picture is kept in the audit entry so it can be undone.
export async function applyFold(input, actor, req) {
  const checked = await planFold(input);
  if (checked.problems.length) return { problems: checked.problems };
  const { plan, _users: users, _events: events } = checked;

  const before = {
    sourceStatus: (await prisma.organisation.findUnique({ where: { id: plan.source.id }, select: { status: true } })).status,
    users: users.map((u) => ({ id: u.id, role: u.role, status: u.status, county: u.county, departmentId: u.departmentId, organisationId: u.organisationId, disabledAt: u.disabledAt })),
    events: events.map((e) => ({ id: e.id, organisationId: plan.source.id, departmentId: e.departmentId, ownerId: e.ownerId, county: e.county, letterheadUnitId: e.letterheadUnitId }))
  };

  const now = new Date();
  await prisma.$transaction([
    ...plan.users.map((p) => prisma.user.update({ where: { id: p.id }, data: { role: p.to.role, status: p.to.status, county: p.to.county, organisationId: plan.target.id, departmentId: plan.unit.id, ...(p.action === 'RETIRE' && p.from.status !== 'DISABLED' ? { disabledAt: now } : {}) } })),
    ...plan.events.filter((m) => m.ownerFrom !== m.ownerTo || m.countyFrom !== m.countyTo).map((m) => prisma.event.update({ where: { id: m.id }, data: { ownerId: m.ownerTo, county: m.countyTo } })),
    prisma.event.updateMany({ where: { organisationId: plan.source.id }, data: { organisationId: plan.target.id, departmentId: plan.unit.id, letterheadUnitId: plan.unit.id } }),
    prisma.session.deleteMany({ where: { userId: { in: users.map((u) => u.id) } } }),
    prisma.organisation.update({ where: { id: plan.source.id }, data: { status: 'SUSPENDED' } })
  ]);
  invalidateBrandCache();

  const summary = { source: plan.source.slug, target: plan.target.name, unit: plan.unit.name, accounts: plan.users.length, events: plan.events.length, handedOver: plan.handedOver };
  const entry = await writeAudit({ actorId: actor.id, action: 'ORG_FOLDED_INTO_UNIT', targetType: 'Department', targetId: plan.unit.id, metadata: { ...summary, sourceId: plan.source.id, targetId: plan.target.id, unitId: plan.unit.id, before }, req, organisationId: plan.target.id });
  await writeAudit({ actorId: actor.id, action: 'ORG_FOLDED_AWAY', targetType: 'Organisation', targetId: plan.source.id, metadata: { ...summary, foldId: entry.id }, req, organisationId: plan.source.id });

  let notified = null;
  if (input.notify !== false) {
    const targetOrg = await prisma.organisation.findUnique({ where: { id: plan.target.id } });
    const superAdminEmail = (plan.users.find((u) => u.action === 'SUPER_ADMIN') || {}).email || null;
    const heirEmail = (plan.users.find((u) => u.action === 'COUNTY_ADMIN') || {}).email || null;
    notified = await notifyAll(targetOrg, plan.users.map((u) => ({
      email: u.email,
      status: u.from.status,
      d: { kind: u.action, organisation: plan.target.name, previousOrganisation: plan.source.name, unit: plan.unit.name, county: u.to.county, superAdminEmail, heirEmail }
    })));
  }
  return { foldId: entry.id, summary, notified };
}

// Puts everything back as the snapshot says, for a week after the move. Only what the move touched is restored;
// events created in the unit since are left where they are.
export async function undoFold(foldId, actor, req, { notify = true } = {}) {
  const entry = await prisma.auditLog.findUnique({ where: { id: String(foldId || '') } });
  if (!entry || entry.action !== 'ORG_FOLDED_INTO_UNIT' || !entry.metadata || !entry.metadata.before) return { problem: 'That move was not found.' };
  if (Date.now() - entry.createdAt.getTime() > UNDO_WINDOW_MS) return { problem: 'It can only be undone within 7 days of the move.' };
  const undone = await prisma.auditLog.findFirst({ where: { action: 'ORG_FOLD_UNDONE', metadata: { path: ['foldId'], equals: entry.id } }, select: { id: true } });
  if (undone) return { problem: 'That move has already been undone.' };

  const m = entry.metadata;
  const b = m.before;
  await prisma.$transaction([
    ...b.users.map((u) => prisma.user.update({ where: { id: u.id }, data: { role: u.role, status: u.status, county: u.county, departmentId: u.departmentId, organisationId: u.organisationId, disabledAt: u.disabledAt ? new Date(u.disabledAt) : null } })),
    ...b.events.map((e) => prisma.event.update({ where: { id: e.id }, data: { organisationId: e.organisationId, departmentId: e.departmentId, ownerId: e.ownerId, county: e.county, letterheadUnitId: e.letterheadUnitId } })),
    prisma.session.deleteMany({ where: { userId: { in: b.users.map((u) => u.id) } } }),
    prisma.organisation.update({ where: { id: m.sourceId }, data: { status: b.sourceStatus } })
  ]);
  invalidateBrandCache();
  const meta = { foldId: entry.id, source: m.source, target: m.target, unit: m.unit };
  await writeAudit({ actorId: actor.id, action: 'ORG_FOLD_UNDONE', targetType: 'Organisation', targetId: m.sourceId, metadata: meta, req, organisationId: m.sourceId });
  await writeAudit({ actorId: actor.id, action: 'ORG_FOLD_UNDONE', targetType: 'Department', targetId: m.unitId, metadata: meta, req, organisationId: m.targetId });

  let notified = null;
  if (notify) {
    const sourceOrg = await prisma.organisation.findUnique({ where: { id: m.sourceId } });
    const people = await prisma.user.findMany({ where: { id: { in: b.users.map((u) => u.id) } }, select: { email: true, status: true } });
    notified = await notifyAll(sourceOrg, people.map((u) => ({ email: u.email, status: u.status, d: { kind: 'UNDO', organisation: m.target, previousOrganisation: sourceOrg.name, unit: m.unit } })));
  }
  return { ok: true, notified };
}

// For the organisation list: the most recent move out of each organisation that can still be undone.
export async function recentFolds(organisationIds) {
  const rows = await prisma.auditLog.findMany({
    where: { organisationId: { in: organisationIds }, action: { in: ['ORG_FOLDED_AWAY', 'ORG_FOLD_UNDONE'] } },
    orderBy: { createdAt: 'desc' },
    select: { action: true, organisationId: true, createdAt: true, metadata: true }
  });
  const undoneIds = new Set(rows.filter((r) => r.action === 'ORG_FOLD_UNDONE').map((r) => r.metadata && r.metadata.foldId));
  const out = new Map();
  for (const r of rows) {
    if (r.action !== 'ORG_FOLDED_AWAY' || out.has(r.organisationId)) continue;
    const id = r.metadata && r.metadata.foldId;
    out.set(r.organisationId, { id, at: r.createdAt, target: r.metadata.target, unit: r.metadata.unit, undone: undoneIds.has(id), canUndo: !undoneIds.has(id) && Date.now() - r.createdAt.getTime() <= UNDO_WINDOW_MS });
  }
  return out;
}
