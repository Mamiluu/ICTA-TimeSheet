// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

// The organisation's structure: directorates hold divisions, divisions can hold programmes. Every node is a
// row in the Department table (a "unit"), so accounts, events and reports keep pointing at the same place.
// Everything here is pure (plain objects in, plain values out) so it can be tested without a database.

export const UNIT_KINDS = ['DIRECTORATE', 'DIVISION', 'PROGRAMME', 'UNIT'];
export const KIND_LABEL = { DIRECTORATE: 'Directorate', DIVISION: 'Division', PROGRAMME: 'Programme', UNIT: 'Unit' };

// What may sit under what. A programme is a leaf; a division holds programmes; a directorate holds divisions
// (and, for flexibility, programmes). A plain UNIT can sit anywhere and hold anything, which is what the
// departments that existed before the tree are.
const MAY_HOLD = {
  DIRECTORATE: ['DIVISION', 'PROGRAMME', 'UNIT'],
  DIVISION: ['PROGRAMME', 'UNIT'],
  PROGRAMME: [],
  UNIT: ['DIVISION', 'PROGRAMME', 'UNIT']
};

// In practice a directorate or division has no super admin and runs no events; the people and the events are in
// the programmes beneath. Used only to decide what the Structure screen offers on each row, never to refuse anything.
export const isHeading = (kind) => kind === 'DIRECTORATE' || kind === 'DIVISION';

export function mayHold(parentKind, childKind) {
  return (MAY_HOLD[parentKind] || []).includes(childKind);
}

const byId = (units) => new Map(units.map((u) => [u.id, u]));

// The unit and everything beneath it, as ids.
export function descendantIds(units, rootId) {
  const kids = new Map();
  for (const u of units) {
    if (!u.parentId) continue;
    if (!kids.has(u.parentId)) kids.set(u.parentId, []);
    kids.get(u.parentId).push(u.id);
  }
  const out = [];
  const seen = new Set();
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    for (const k of kids.get(id) || []) stack.push(k);
  }
  return out;
}

// The unit first, then its parent, grandparent and so on up to the top.
export function chainUp(units, id) {
  const map = byId(units);
  const out = [];
  const seen = new Set();
  for (let cur = map.get(id); cur && !seen.has(cur.id); cur = cur.parentId ? map.get(cur.parentId) : null) {
    seen.add(cur.id);
    out.push(cur);
  }
  return out;
}

// Would hanging `id` under `newParentId` make a loop (a unit under itself or its own descendant)?
export function wouldLoop(units, id, newParentId) {
  if (!newParentId) return false;
  return descendantIds(units, id).includes(newParentId);
}

// How the letterhead for one unit is worked out. Each field is taken from the nearest unit (starting with this
// one and going up) that has it filled in; the logo likewise. Anything nobody sets is left to the organisation.
export function inheritedLetterhead(units, id) {
  const chain = chainUp(units, id);
  const pick = (field) => {
    const hit = chain.find((u) => u[field]);
    return hit ? { value: hit[field], from: hit } : null;
  };
  const logo = chain.find((u) => u.logoMime) || null;
  return {
    displayName: pick('displayName'),
    shortName: pick('shortName'),
    address: pick('address'),
    phone: pick('phone'),
    website: pick('website'),
    accentColor: pick('accentColor'),
    logo // the unit whose logo applies, or null
  };
}

// Lays a unit's letterhead over the organisation's brand. `brand` is what brandFromOrg built; the result has the
// same shape, so every page, PDF and email that already understands a brand needs no change. A unit that has
// nothing of its own leaves the brand exactly as it was.
export function applyUnitToBrand(brand, units, id) {
  if (!id) return brand;
  const got = inheritedLetterhead(units, id);
  const lines = (t) => String(t || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const next = { ...brand, sheet: { ...brand.sheet } };
  if (got.displayName) next.orgName = got.displayName.value;
  if (got.shortName) next.shortName = got.shortName.value;
  if (got.address) next.addressLines = lines(got.address.value);
  if (got.phone) next.phone = got.phone.value;
  if (got.website) next.website = got.website.value;
  if (got.accentColor) next.accent = got.accentColor.value;
  if (got.logo) next.logoUrl = `/api/unit-logo/${got.logo.id}?v=${got.logo.logoVersion}`;
  next.unitId = id;
  next.unitLogoId = got.logo ? got.logo.id : null;
  return next;
}

// ICT Authority's structure, as given by the organisation. Loading it is idempotent: a unit that already exists
// (matched by name) is moved to its place instead of being created twice, so the Innovation & Incubation
// department that exists today simply moves under its division.
const DIPS = 'Digital Infrastructure and Programmes';
const DIID = 'Digital Infrastructure and Implementation';
const TDEL = 'Technology Development & Electronics Life Cycle Management';
const RIET = 'Research, Innovation and Emerging Technologies';
export const ICTA_STRUCTURE = [
  { name: DIPS, kind: 'DIRECTORATE', parent: null },
  { name: DIID, kind: 'DIVISION', parent: DIPS },
  { name: 'Programme Management', kind: 'DIVISION', parent: DIPS },
  { name: TDEL, kind: 'DIVISION', parent: DIPS },
  { name: RIET, kind: 'DIVISION', parent: DIPS },
  { name: 'KDEAP', kind: 'PROGRAMME', parent: DIID, shortName: 'KDEAP', displayName: 'Kenya Digital Economy Acceleration Project' },
  // Innovation & Incubation already exists as a department; it is moved here, not created again.
  { name: 'Innovation & Incubation', kind: 'PROGRAMME', parent: RIET }
  // The other directorates (Digital Service & Data Management, Commercialization and Enterprise, Corporate
  // Services, Legal and Board Management Services, Internal Audit) and the independent divisions (Supply Chain
  // Management, Corporate Communication) are added once the first directorate is proven in use.
];
