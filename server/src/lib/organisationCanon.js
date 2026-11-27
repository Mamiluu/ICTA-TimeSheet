// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// One organization, one spelling. Capital letters alone cannot tell that "Icta",
// "ICta" and "ICTA" are the same organization, or that "ict authority" should read
// "ICT Authority". So a typed organization is matched, ignoring case, spaces and
// punctuation, against spellings the system already knows, and takes the
// established one:
//   1. the name and short name of the organisation the event belongs to
//      (ICT Authority / ICTA), which always win;
//   2. otherwise the spelling already used most often on this event's sheet;
//   3. otherwise the capitalised form from properOrganisation, which then becomes
//      the established spelling for everyone typing the same thing after.
// Entries made earlier are not rewritten behind anyone's back; scripts/import-attendance.js
// --tidy-existing does that on request.

import { prisma } from './prisma.js';
import { properOrganisation } from './personName.js';

const keyOf = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Pure: `tenant` is the spellings that always win, `counts` is [{ spelling, n }] already used.
// Returns canon(typed) -> the spelling to store (or '' for nothing), which also remembers new spellings.
export function makeCanon(tenant, counts) {
  const known = new Map();
  const best = new Map(); // key -> n of the spelling chosen from counts
  for (const { spelling, n } of counts) {
    const k = keyOf(spelling);
    if (!k) continue;
    if (!known.has(k) || n > (best.get(k) || 0)) {
      known.set(k, spelling);
      best.set(k, n);
    }
  }
  for (const name of tenant) if (keyOf(name)) known.set(keyOf(name), name);
  return function canon(typed) {
    const proper = properOrganisation(typed);
    const k = keyOf(proper);
    if (!k) return '';
    if (!known.has(k)) known.set(k, proper);
    return known.get(k);
  };
}

// Loads what is known for one event. Call once per request or per import, then use canon() on each value.
export async function loadOrganisationCanon(eventId) {
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { organisationId: true } });
  const org = event ? await prisma.organisation.findUnique({ where: { id: event.organisationId }, select: { name: true, shortName: true } }) : null;
  const used = await prisma.attendance.groupBy({
    by: ['organization'],
    where: { eventId, status: { not: 'RETIRED' }, organization: { not: null } },
    _count: { _all: true }
  });
  return makeCanon(
    [org?.name, org?.shortName].filter(Boolean),
    used.map((u) => ({ spelling: u.organization, n: u._count._all }))
  );
}
