// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCanon } from '../src/lib/organisationCanon.js';

test('Icta, ICta and icta all become ICTA when ICTA is the established spelling', () => {
  const canon = makeCanon(['ICT Authority', 'ICTA'], [{ spelling: 'Icta', n: 1 }, { spelling: 'ICta', n: 1 }]);
  assert.equal(canon('Icta'), 'ICTA');
  assert.equal(canon('ICta'), 'ICTA');
  assert.equal(canon('icta'), 'ICTA');
  assert.equal(canon('ICTA '), 'ICTA');
});

test('ICT Authority is matched whatever the capitals, spacing or punctuation', () => {
  const canon = makeCanon(['ICT Authority', 'ICTA'], []);
  assert.equal(canon('ict authority'), 'ICT Authority');
  assert.equal(canon('ICT AUTHORITY'), 'ICT Authority');
  assert.equal(canon('Ict  Authority'), 'ICT Authority');
  assert.equal(canon('ICT-Authority'), 'ICT Authority');
});

test('without a platform name, the spelling used most on the sheet wins', () => {
  const canon = makeCanon([], [{ spelling: 'Icta', n: 1 }, { spelling: 'ICTA', n: 6 }, { spelling: 'ICta', n: 1 }]);
  assert.equal(canon('icta'), 'ICTA');
});

test('a new organization is capitalised, and the first spelling becomes the one everyone after gets', () => {
  const canon = makeCanon([], []);
  assert.equal(canon('kenya dairy board'), 'Kenya Dairy Board');
  assert.equal(canon('KENYA DAIRY BOARD'), 'Kenya Dairy Board');
  assert.equal(canon('Kenya  dairy board'), 'Kenya Dairy Board');
  assert.equal(canon('Competition Authority of Kenya'), 'Competition Authority of Kenya');
  assert.equal(canon(''), '');
  assert.equal(canon(undefined), '');
});

test('different organizations are not merged', () => {
  const canon = makeCanon(['ICT Authority', 'ICTA'], []);
  assert.equal(canon('Kenya Dairy Board'), 'Kenya Dairy Board');
  assert.equal(canon('ICT Council'), 'ICT Council');
});
