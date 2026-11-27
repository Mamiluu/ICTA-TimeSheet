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

test('the messages are fit to show a visitor', () => {
  assert.match(phoneProblem('0700000000').message, /made up/);
  assert.match(phoneProblem('0201234567').message, /07 or 01/);
});
