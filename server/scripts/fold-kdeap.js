// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// One-off: folds the old stand-alone KDEAP organisation into the KDEAP unit of ICT Authority.
//
//   - the organisation's own account (kdeapinfo@icta.go.ke) becomes the KDEAP unit's super admin,
//     same email and password, no organisation-wide powers;
//   - the old department account becomes a county admin of the KDEAP unit;
//   - a third account can be retired: its events go to the county admin and it is disabled (kept, not
//     deleted, so the audit trail still names it);
//   - every event of the old organisation moves into ICT Authority, KDEAP unit, and keeps the KDEAP
//     letterhead; the old organisation is suspended, never deleted;
//   - old audit entries stay where they are (each organisation's audit chain is hashed on its own, so moving
//     rows would break it); a "folded" entry is added to both chains.
//
// Nothing is written without --apply. Run it first with no options to see the accounts, then with the
// options once you have checked the plan. Take a Neon backup branch before --apply.
//
// Usage:
//   node scripts/fold-kdeap.js                                  list the old organisation's accounts and events
//   node scripts/fold-kdeap.js --super=<email> --county-admin=<email> [--retire=<email>] [--county=<County>]
//   ... add --apply to write
//
// Options:
//   --source=<slug>        the old organisation's slug (default: the only organisation with "kdeap" in its slug)
//   --target=<slug>        the receiving organisation (default: icta)
//   --unit="KDEAP"         the unit in the target organisation (default KDEAP; load the structure first)
//   --super=<email>        becomes the unit's super admin
//   --county-admin=<email> becomes a county admin of the unit (also receives the retired account's events)
//   --retire=<email>       disabled after its events are handed to the county admin
//   --county=<County>      the county to use for the county admin if it has none

import 'dotenv/config';
import fs from 'node:fs';
import { prisma } from '../src/lib/prisma.js';
import { writeAudit } from '../src/lib/audit.js';
import { invalidateBrandCache } from '../src/lib/brand.js';
import { KENYA_COUNTIES } from '../src/lib/counties.js';

function parseArgs(argv) {
  const flags = {};
  for (const a of argv) {
    if (!a.startsWith('--')) continue;
    const [k, ...rest] = a.slice(2).split('=');
    flags[k] = rest.length ? rest.join('=') : true;
  }
  return flags;
}
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const email = (v) => str(v).toLowerCase();

function fail(msg) {
  console.error('\nSTOPPED: ' + msg);
  process.exitCode = 1;
}

async function main() {
  const f = parseArgs(process.argv.slice(2));
  const apply = f.apply === true;

  const orgs = await prisma.organisation.findMany({ select: { id: true, name: true, slug: true, status: true } });
  const sourceSlug = str(f.source).toLowerCase();
  const source = sourceSlug ? orgs.find((o) => o.slug === sourceSlug) : (() => { const hit = orgs.filter((o) => o.slug.includes('kdeap')); return hit.length === 1 ? hit[0] : null; })();
  if (!source) return fail('Could not tell which organisation is the old KDEAP one. Use --source=<slug>. Organisations: ' + orgs.map((o) => o.slug).join(', '));
  const target = orgs.find((o) => o.slug === (str(f.target).toLowerCase() || 'icta'));
  if (!target) return fail('The target organisation was not found. Use --target=<slug>.');
  if (target.id === source.id) return fail('The source and the target are the same organisation.');

  const users = await prisma.user.findMany({ where: { organisationId: source.id }, orderBy: { createdAt: 'asc' }, include: { department: { select: { name: true } } } });
  const events = await prisma.event.findMany({ where: { organisationId: source.id }, select: { id: true, slug: true, name: true, county: true, kind: true, ownerId: true, deletedAt: true, _count: { select: { attendance: true } } } });

  console.log(`\nOld organisation: ${source.name} (${source.slug}, ${source.status})   ->   ${target.name} (${target.slug})`);
  console.log('\nAccounts:');
  for (const u of users) {
    const n = events.filter((e) => e.ownerId === u.id).length;
    console.log(`  ${u.email.padEnd(38)} ${u.role.padEnd(15)} ${u.status.padEnd(9)} county=${u.county || '-'}  access=${u.access}  dept=${u.department ? u.department.name : '-'}  events=${n}`);
  }
  console.log('\nEvents:');
  for (const e of events) {
    const owner = users.find((u) => u.id === e.ownerId);
    console.log(`  ${e.name.slice(0, 50).padEnd(50)} ${e.kind.padEnd(10)} county=${e.county}  records=${e._count.attendance}  owner=${owner ? owner.email : '?'}${e.deletedAt ? '  (deleted)' : ''}`);
  }

  if (!f.super && !f['county-admin']) {
    console.log('\nNext: run again with --super=<email> --county-admin=<email> [--retire=<email>] to see the plan.');
    return;
  }

  // ---- the plan ----
  const find = (addr) => users.find((u) => u.email === email(addr));
  const superU = find(f.super);
  const countyU = find(f['county-admin']);
  const retireU = f.retire ? find(f.retire) : null;
  if (!superU) return fail('--super is not an account of the old organisation.');
  if (!countyU) return fail('--county-admin is not an account of the old organisation.');
  if (f.retire && !retireU) return fail('--retire is not an account of the old organisation.');
  if (new Set([superU.id, countyU.id, retireU && retireU.id].filter(Boolean)).size !== [superU, countyU, retireU].filter(Boolean).length) return fail('The same account was given for two roles.');
  const left = users.filter((u) => ![superU, countyU, retireU].filter(Boolean).some((x) => x.id === u.id) && u.status !== 'DISABLED');
  if (left.length) return fail('These active accounts have no role in the plan: ' + left.map((u) => u.email).join(', ') + '. Give each a role, or disable it first.');

  const unitName = str(f.unit) || 'KDEAP';
  const unit = await prisma.department.findFirst({ where: { organisationId: target.id, name: { equals: unitName, mode: 'insensitive' } } });
  if (!unit) return fail(`There is no "${unitName}" unit in ${target.name}. Open Platform admin → Structure → "Load ICT Authority structure" first.`);

  const county = countyU.county || str(f.county);
  if (!county) return fail('The county admin account has no county. Give one with --county=<County>.');
  if (!KENYA_COUNTIES.includes(county)) return fail(`"${county}" is not a known county.`);

  // events owned by the retired or the organisation account go to the county admin
  const handover = events.filter((e) => (retireU && e.ownerId === retireU.id) || e.ownerId === superU.id);
  const countyFix = events.filter((e) => (e.ownerId === countyU.id || handover.includes(e)) && e.county !== county);
  const clash = await prisma.user.findMany({ where: { id: { in: users.map((u) => u.id) } } }); // fresh read for the snapshot

  console.log('\nPlan:');
  console.log(`  ${superU.email}: ${superU.role} -> SUPER_ADMIN of ${unit.name} in ${target.name} (same password)`);
  console.log(`  ${countyU.email}: ${countyU.role} -> COUNTY_ADMIN of ${unit.name}, county ${county}`);
  if (retireU) console.log(`  ${retireU.email}: disabled; its ${events.filter((e) => e.ownerId === retireU.id).length} event(s) go to ${countyU.email}`);
  console.log(`  ${events.length} event(s) move into ${target.name} / ${unit.name} with the ${unit.name} letterhead`);
  if (handover.length) console.log(`  ${handover.length} event(s) change owner to ${countyU.email}`);
  if (countyFix.length) console.log(`  ${countyFix.length} event(s) change county to ${county} so their owner can see them: ${countyFix.map((e) => e.name + ' (' + e.county + ')').join('; ')}`);
  console.log(`  everyone moved is signed out once; ${source.name} is suspended, not deleted; audit history stays in place`);

  if (!apply) {
    console.log('\nDry run: nothing was written. Add --apply to do it.');
    return;
  }

  const snapshot = {
    at: new Date().toISOString(), source, target: { id: target.id, slug: target.slug }, unit: { id: unit.id, name: unit.name },
    users: clash.map((u) => ({ id: u.id, email: u.email, role: u.role, status: u.status, county: u.county, departmentId: u.departmentId, organisationId: u.organisationId, access: u.access, disabledAt: u.disabledAt })),
    events: events.map((e) => ({ id: e.id, county: e.county, ownerId: e.ownerId }))
  };
  const snapFile = `fold-kdeap-snapshot-${Date.now()}.json`;
  fs.writeFileSync(snapFile, JSON.stringify(snapshot, null, 2));
  console.log(`\nSaved what it looked like before: ${snapFile}`);

  const ids = [superU.id, countyU.id, retireU && retireU.id].filter(Boolean);
  await prisma.$transaction([
    prisma.user.update({ where: { id: superU.id }, data: { role: 'SUPER_ADMIN', organisationId: target.id, departmentId: unit.id } }),
    prisma.user.update({ where: { id: countyU.id }, data: { role: 'COUNTY_ADMIN', organisationId: target.id, departmentId: unit.id, county } }),
    ...(retireU ? [prisma.user.update({ where: { id: retireU.id }, data: { status: 'DISABLED', disabledAt: new Date(), organisationId: target.id, departmentId: unit.id } })] : []),
    ...(handover.length ? [prisma.event.updateMany({ where: { id: { in: handover.map((e) => e.id) } }, data: { ownerId: countyU.id } })] : []),
    prisma.event.updateMany({ where: { organisationId: source.id, ownerId: countyU.id, county: { not: county } }, data: { county } }),
    prisma.event.updateMany({ where: { id: { in: handover.map((e) => e.id) }, county: { not: county } }, data: { county } }),
    prisma.event.updateMany({ where: { organisationId: source.id }, data: { organisationId: target.id, departmentId: unit.id, letterheadUnitId: unit.id } }),
    prisma.session.deleteMany({ where: { userId: { in: users.map((u) => u.id) } } }),
    prisma.organisation.update({ where: { id: source.id }, data: { status: 'SUSPENDED' } })
  ]);
  invalidateBrandCache();

  const meta = { source: source.slug, target: target.slug, unit: unit.name, super: superU.email, countyAdmin: countyU.email, retired: retireU ? retireU.email : null, events: events.length, handedOver: handover.length };
  await writeAudit({ actorId: null, action: 'ORG_FOLDED_INTO_UNIT', targetType: 'Department', targetId: unit.id, metadata: meta, organisationId: target.id });
  await writeAudit({ actorId: null, action: 'ORG_FOLDED_INTO_UNIT', targetType: 'Organisation', targetId: source.id, metadata: meta, organisationId: source.id });
  console.log(`\nDone. ${ids.length} account(s) updated, ${events.length} event(s) moved, ${source.name} suspended.`);
  console.log('Sign in as the super admin to check the KDEAP events, then upload the KDEAP logo under Structure → KDEAP.');
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
