// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildSheetPdf, sheetHead } from '../src/lib/sheetPdf.js';
import { initialsSignature } from '../src/lib/attendanceImport.js';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const LOGO = fs.readFileSync(new URL('../../assets/icta_logo_cropped.png', import.meta.url));
const head = {
  orgName: 'ICT Authority', addressLines: ['Teleposta Towers 12th Floor, Kenyatta Ave', 'PO Box 27150 - 00100 Nairobi Kenya'], phone: '+254 20 2089061', website: 'https://www.icta.go.ke',
  logo: LOGO, style: {}, eventName: 'Presentation of the System and testing', description: '', when: 'Thu 26 Nov 2026 \u00b7 19:00 \u2013 20:00 GMT+3', venue: 'ICT Authority, Nairobi',
  directionsUrl: 'https://www.google.com/maps/search/?api=1&query=ICT%20Authority', generatedAt: '27 Nov 2026, 14:05', preparedBy: 'belinda@example.com', verifyUrl: null, includeContacts: true
};
const person = (i, extra = {}) => ({ name: `Person ${i}`, organization: 'ICTA', email: `person${i}@icta.go.ke`, phone: '+254721935492', consent: true, sigs: { one: { signature: PNG, imported: false } }, ...extra });
const pages = (buf) => (buf.toString('latin1').match(/\/Type \/Page\b/g) || []).length;
const sheet = (people, extra = {}) => ({ days: [], people, sealCode: null, ...extra });
const isPdf = (b) => b.subarray(0, 5).toString() === '%PDF-';

test('a small sheet becomes a one-page PDF', async () => {
  const buf = await buildSheetPdf(head, sheet([person(1), person(2, { consent: false })]));
  assert.ok(isPdf(buf));
  assert.equal(pages(buf), 1);
});

test('a long sheet runs onto more pages instead of overflowing', async () => {
  const buf = await buildSheetPdf(head, sheet(Array.from({ length: 60 }, (_, i) => person(i + 1))));
  assert.ok(pages(buf) >= 3, `expected several pages, got ${pages(buf)}`);
});

test('initials signatures, missing signatures, odd characters, long emails and a sealed note all render', async () => {
  const people = [
    person(1, { name: 'John Daniel Kebati', sigs: { one: { signature: initialsSignature('JDK'), imported: true } } }),
    person(2, { name: 'No Signature', sigs: { one: { signature: '', imported: false } } }),
    person(3, { name: 'Ngũgĩ wa Thiong\u2019o ŋ 日本', organization: 'Water Sector Trust Fund', consent: null }),
    person(4, { sigs: { one: { signature: 'data:image/png;base64,AAAA', imported: false } } }), // not a real image: must not break the PDF
    person(5, { email: 'a.very.long.email.address.that.must.wrap.somewhere@subdomain.example-organisation.go.ke' })
  ];
  const buf = await buildSheetPdf({ ...head, verifyUrl: 'https://example.test/verify?code=ABC123' }, sheet(people, { sealCode: 'ABC123' }));
  assert.ok(isPdf(buf));
});

test('it follows the organisation: another letterhead, no logo, centred, serif', async () => {
  const buf = await buildSheetPdf({ ...head, orgName: 'Water Sector Trust Fund', addressLines: ['Kilimani Road'], phone: '', website: '', logo: null, style: { font: 'TIMES', fontSize: 'LARGE', logoAlign: 'CENTER', addressAlign: 'CENTER' } }, sheet([person(1)]));
  assert.ok(isPdf(buf));
  const withLogo = await buildSheetPdf({ ...head, style: { logoAlign: 'LEFT', addressAlign: 'LEFT' } }, sheet([person(1)]));
  assert.ok(isPdf(withLogo));
});

test('without contact details the sheet is a different, narrower table', async () => {
  const rows = Array.from({ length: 8 }, (_, i) => person(i + 1));
  const withC = await buildSheetPdf(head, sheet(rows));
  const without = await buildSheetPdf({ ...head, includeContacts: false }, sheet(rows));
  assert.ok(isPdf(without));
  assert.notEqual(withC.length, without.length);
});

test('a multi-day sheet has a column per day, with a dash where someone did not sign', async () => {
  const days = [{ id: 'd1', position: 1, label: '26/11/26' }, { id: 'd2', position: 2, label: '27/11/26' }];
  const people = [
    person(1, { sigs: { d1: { signature: PNG, imported: false }, d2: { signature: PNG, imported: false } } }),
    person(2, { sigs: { d2: { signature: PNG, imported: false } } })
  ];
  const buf = await buildSheetPdf(head, sheet(people, { days }));
  assert.ok(isPdf(buf));
  assert.equal(pages(buf), 1);
});

test('more than three days switches to a landscape page', async () => {
  const days = [1, 2, 3, 4].map((n) => ({ id: `d${n}`, position: n, label: `0${n}/12/26` }));
  const buf = await buildSheetPdf(head, sheet([person(1, { sigs: { d1: { signature: PNG, imported: false } } })], { days }));
  assert.match(buf.toString('latin1'), /\/MediaBox \[0 0 841\.89 595\.28\]/);
});

test('an empty sheet still makes a valid PDF', async () => {
  assert.ok(isPdf(await buildSheetPdf(head, sheet([]))));
});

test('the head follows the event: directions for a venue, none for a virtual event', () => {
  const ev = { name: 'E', description: null, startAt: new Date('2026-11-26T16:00:00Z'), endAt: new Date('2026-11-26T17:00:00Z'), timezone: 'Africa/Nairobi', locationType: 'PHYSICAL', address: 'ICT Authority, Nairobi', latitude: null, longitude: null };
  const brand = { orgName: 'ICT Authority', addressLines: ['A'], phone: '1', website: 'https://x.test', sheet: {} };
  assert.match(sheetHead(ev, brand, {}).directionsUrl, /google\.com\/maps.*ICT%20Authority/);
  const virtual = sheetHead({ ...ev, locationType: 'VIRTUAL', address: null }, brand, {});
  assert.equal(virtual.directionsUrl, null);
  assert.equal(virtual.venue, 'Virtual event');
});