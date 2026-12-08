// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { phoneProblem } from '../src/lib/phoneCheck.js';

const code = (v) => phoneProblem(v)?.code ?? null;

test('real-looking mobile numbers pass, in every way people type them', () => {
  assert.equal(code('0721935492'), null);
  assert.equal(code('+254 721 935 492'), null);
  assert.equal(code('254-721-935-492'), null);
  assert.equal(code('0113482957'), null); // 01xx mobile range
  assert.equal(code('0722292930'), null);
  assert.equal(code('0795106738'), null);
});

test('numbers with the wrong shape are rejected', () => {
  assert.equal(code(''), 'BAD_FORMAT');
  assert.equal(code('072193549'), 'BAD_FORMAT');
  assert.equal(code('07219354921'), 'BAD_FORMAT');
  assert.equal(code('not a number'), 'BAD_FORMAT');
});

test('a landline-style or other non-mobile number is rejected', () => {
  assert.equal(code('0201234567'), 'NOT_MOBILE');
  assert.equal(code('0501234567'), 'NOT_MOBILE');
  assert.equal(code('+254202222222'), 'NOT_MOBILE');
});

test('numbers typed to get past the form are rejected', () => {
  assert.equal(code('0700000000'), 'LOOKS_FAKE');
  assert.equal(code('0711111111'), 'LOOKS_FAKE');
  assert.equal(code('+254711111111'), 'LOOKS_FAKE');
  assert.equal(code('0712345678'), 'LOOKS_FAKE');
  assert.equal(code('0787654321'), 'LOOKS_FAKE');
  assert.equal(code('0722222211'), 'LOOKS_FAKE'); // only two different digits
  assert.equal(code('0733333339'), 'LOOKS_FAKE');
});

test('numbers from other countries are accepted with a + (or 00) and the country code', () => {
  assert.equal(code('+44 7911 538246'), null); // United Kingdom
  assert.equal(code('+44 (0)7911 538246'), null); // the bracketed 0 is dropped
  assert.equal(code('0044 7911 538246'), null); // 00 instead of +
  assert.equal(code('+1 (415) 555-2671'), null); // United States
  assert.equal(code('+255 754 321 987'), null); // Tanzania
  assert.equal(code('+256 772 538 146'), null); // Uganda
  assert.equal(code('+234 803 912 7481'), null); // Nigeria
  assert.equal(code('+91 98104 72635'), null); // India
  assert.equal(code('+971 50 428 6619'), null); // United Arab Emirates
  assert.equal(code('+86 138 0013 8000'), null); // China
  assert.equal(code('+49 1512 9384756'), null); // Germany
});

test('every country is saved in one canonical form, however it was typed', async () => {
  const { normalizePhone } = await import('../src/lib/normalize.js');
  assert.equal(normalizePhone('+44 (0)7911 538246'), '+447911538246');
  assert.equal(normalizePhone('0044 7911 538246'), '+447911538246');
  assert.equal(normalizePhone('+44-7911-538-246'), '+447911538246');
  assert.equal(normalizePhone('+1 (415) 555-2671'), '+14155552671');
  assert.equal(normalizePhone('0721935492'), '+254721935492');
  assert.equal(normalizePhone('+254 0721 935 492'), '+254721935492'); // a stray trunk 0 after the code
});

test('a number without its country code is not guessed at, outside Kenya', () => {
  assert.equal(code('07911 538246'), 'BAD_FORMAT'); // a UK number written locally
  assert.equal(code('4155552671'), 'BAD_FORMAT'); // US, no +1
  assert.match(phoneProblem('4155552671').message, /country code/);
});

test('an unknown country code or the wrong length for a country is explained', () => {
  assert.equal(code('+999 123 456 789'), 'UNKNOWN_COUNTRY');
  assert.equal(code('+0 7911 654321'), 'BAD_FORMAT');
  assert.equal(code('+44 79'), 'TOO_SHORT');
  assert.equal(code('+1 415 555 26'), 'TOO_SHORT');
  assert.equal(code('+44 7911 538246 999'), 'TOO_LONG');
  assert.equal(code('+1234567890123456'), 'TOO_LONG'); // more than 15 digits is never a phone number
});

test('made-up numbers are caught abroad too, and the Kenyan mobile rule stays Kenyan', () => {
  assert.equal(code('+44 7777777777'), 'LOOKS_FAKE');
  assert.equal(code('+1 234 567 8901'), 'LOOKS_FAKE');
  assert.equal(code('+1 212 555 0100'), null); // a real shape, accepted
  assert.equal(code('+254 20 222 2222'), 'NOT_MOBILE'); // Kenyan landline
  assert.equal(code('+44 20 7946 0958'), null); // a UK landline is fine abroad: only Kenya is mobile-only
});

test('the messages are fit to show a visitor', () => {
  assert.match(phoneProblem('0700000000').message, /made up/);
  assert.match(phoneProblem('0201234567').message, /07 or 01/);
});
