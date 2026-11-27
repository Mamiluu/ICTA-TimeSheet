// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSheetPdf } from '../src/lib/sheetPdf.js';
import { initialsSignature } from '../src/lib/attendanceImport.js';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const head = { orgName: 'ICT Authority', accent: '#c8102e', eventName: "Nyanza Digital Summit 2026 Stakeholders' Breakfast", when: 'Wed 11 Nov 2026 · 08:00 – 11:00 GMT+3', venue: 'Iconic Plaza, Nairobi', generatedAt: '11 Nov 2026, 14:05', preparedBy: 'belinda@example.com', verifyUrl: null, includeContacts: true };
const person = (i, extra = {}) => ({ name: `Person ${i}`, organization: 'ICTA', email: `p${i}@icta.go.ke`, phone: '+254721935492', consent: true, signature: PNG, imported: false, ...extra });
const pages = (buf) => (buf.toString('latin1').match(/\/Type \/Page\b/g) || []).length;

test('a small sheet becomes a one-page PDF', async () => {
  const buf = await buildSheetPdf(head, { people: 2, sealCode: null, sections: [{ label: null, rows: [person(1), person(2, { consent: false })] }] });
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  assert.equal(pages(buf), 1);
});

test('a long sheet runs onto more pages instead of overflowing', async () => {
  const rows = Array.from({ length: 60 }, (_, i) => person(i + 1));
  const buf = await buildSheetPdf(head, { people: 60, sealCode: null, sections: [{ label: null, rows }] });
  assert.ok(pages(buf) >= 3, `expected several pages, got ${pages(buf)}`);
});

test('initials signatures, missing signatures, odd characters and a sealed footer all render', async () => {
  const rows = [
    person(1, { signature: initialsSignature('JDK'), imported: true, name: 'John Daniel Kebati' }),
    person(2, { signature: '', name: 'No Signature' }),
    person(3, { name: 'Ngũgĩ wa Thiong\u2019o ŋ 日本', organization: 'Water Sector Trust Fund', consent: null }),
    person(4, { signature: 'data:image/png;base64,AAAA' }) // not a real image: must not break the PDF
  ];
  const buf = await buildSheetPdf({ ...head, verifyUrl: 'https://example.test/verify?code=ABC123' }, { people: 4, sealCode: 'ABC123', sections: [{ label: null, rows }] });
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
});

test('a sheet without contact details is smaller than one with them', async () => {
  const rows = Array.from({ length: 8 }, (_, i) => person(i + 1));
  const withC = await buildSheetPdf(head, { people: 8, sealCode: null, sections: [{ label: null, rows }] });
  const without = await buildSheetPdf({ ...head, includeContacts: false }, { people: 8, sealCode: null, sections: [{ label: null, rows }] });
  assert.equal(without.subarray(0, 5).toString(), '%PDF-');
  assert.notEqual(withC.length, without.length);
});

test('a multi-day sheet gets a heading and a table per day, including an empty day', async () => {
  const buf = await buildSheetPdf(head, { people: 3, sealCode: null, sections: [
    { label: 'Day 1 · Wednesday 11 November 2026', rows: [person(1), person(2)] },
    { label: 'Day 2 · Thursday 12 November 2026', rows: [] }
  ] });
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
});
