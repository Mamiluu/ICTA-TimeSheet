import test from 'node:test';
import assert from 'node:assert/strict';
import { descendantIds, chainUp, wouldLoop, mayHold, isHeading, applyUnitToBrand, ICTA_STRUCTURE } from '../src/lib/units.js';

test('directorates and divisions are headings; programmes and plain units do the work', () => {
  assert.equal(isHeading('DIRECTORATE'), true);
  assert.equal(isHeading('DIVISION'), true);
  assert.equal(isHeading('PROGRAMME'), false);
  assert.equal(isHeading('UNIT'), false);
});

const units = [
  { id: 'dir', parentId: null, kind: 'DIRECTORATE', displayName: 'Digital Infrastructure and Programmes' },
  { id: 'div', parentId: 'dir', kind: 'DIVISION' },
  { id: 'kdeap', parentId: 'div', kind: 'PROGRAMME', shortName: 'KDEAP', logoMime: 'image/png', logoVersion: 3, accentColor: '#0a5' },
  { id: 'other', parentId: null, kind: 'DIVISION' }
];
const brand = { orgName: 'ICT Authority', shortName: 'ICTA', addressLines: ['Box 1'], phone: '1', website: 'w', accent: '#c8102e', logoUrl: '/org', sheet: {} };

test('descendants include the unit itself and everything below', () => {
  assert.deepEqual(descendantIds(units, 'dir').sort(), ['dir', 'div', 'kdeap']);
  assert.deepEqual(descendantIds(units, 'other'), ['other']);
});

test('chain runs from the unit up to the top', () => {
  assert.deepEqual(chainUp(units, 'kdeap').map((u) => u.id), ['kdeap', 'div', 'dir']);
});

test('a unit cannot be moved under itself or its own descendant', () => {
  assert.equal(wouldLoop(units, 'dir', 'kdeap'), true);
  assert.equal(wouldLoop(units, 'dir', 'dir'), true);
  assert.equal(wouldLoop(units, 'kdeap', 'other'), false);
  assert.equal(wouldLoop(units, 'kdeap', null), false);
});

test('a programme holds nothing; a directorate holds divisions', () => {
  assert.equal(mayHold('PROGRAMME', 'UNIT'), false);
  assert.equal(mayHold('DIRECTORATE', 'DIVISION'), true);
  assert.equal(mayHold('DIVISION', 'DIRECTORATE'), false);
});

test('a unit with its own logo takes it, and inherits the rest from above', () => {
  const b = applyUnitToBrand(brand, units, 'kdeap');
  assert.equal(b.logoUrl, '/api/unit-logo/kdeap?v=3');
  assert.equal(b.orgName, 'Digital Infrastructure and Programmes'); // nearest ancestor with a name
  assert.equal(b.accent, '#0a5');
  assert.equal(b.phone, '1'); // nobody set one: the organisation's stays
  assert.equal(b.shortName, 'KDEAP');
});

test('a unit with nothing of its own leaves the brand alone', () => {
  assert.deepEqual(applyUnitToBrand(brand, units, 'other'), { ...brand, unitId: 'other', unitLogoId: null });
  assert.equal(applyUnitToBrand(brand, units, null), brand);
});

test('the ICT Authority structure only refers to parents it defines, once each', () => {
  const names = ICTA_STRUCTURE.map((s) => s.name);
  assert.equal(new Set(names).size, names.length);
  for (const s of ICTA_STRUCTURE) if (s.parent) assert.ok(names.includes(s.parent), s.name);
});
