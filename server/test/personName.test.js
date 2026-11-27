// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { properName, properOrganisation } from '../src/lib/personName.js';

test('every name starts with a capital, one name or several', () => {
  assert.equal(properName('thomas'), 'Thomas');
  assert.equal(properName('thomas bwaley'), 'Thomas Bwaley');
  assert.equal(properName('THOMAS BWALEY'), 'Thomas Bwaley');
  assert.equal(properName('john daniel kebati'), 'John Daniel Kebati');
  assert.equal(properName('Martin  wainaina '), 'Martin Wainaina');
});

test('a capital after a hyphen or full stop, as in Mary-Ann and J.K.', () => {
  assert.equal(properName('mary-ann wanjiru'), 'Mary-Ann Wanjiru');
  assert.equal(properName('j.k. rowling'), 'J.K. Rowling');
});

test('words with their own inner capitals are left alone', () => {
  assert.equal(properName('Jane McDonald'), 'Jane McDonald');
  assert.equal(properName('deShawn smith'), 'DeShawn Smith'); // still starts with a capital
});

test('nothing is capitalised after an apostrophe, so Kenyan names stay right', () => {
  assert.equal(properName("ngugi wa thiong'o"), "Ngugi Wa Thiong'o");
  assert.equal(properName("NG'ANG'A KAMAU"), "Ng'ang'a Kamau");
  assert.equal(properName("wang'ombe"), "Wang'ombe");
});

test('accented letters and empty input', () => {
  assert.equal(properName('élodie dupont'), 'Élodie Dupont');
  assert.equal(properName(''), '');
  assert.equal(properName(undefined), '');
});

test('organizations: capitals on every word, acronyms stay acronyms', () => {
  assert.equal(properOrganisation('techminds technologies'), 'Techminds Technologies');
  assert.equal(properOrganisation('ICTA'), 'ICTA');
  assert.equal(properOrganisation('icta'), 'Icta');
  assert.equal(properOrganisation('ICT Authority'), 'ICT Authority');
  assert.equal(properOrganisation('TESPOK'), 'TESPOK');
  assert.equal(properOrganisation('kenya dairy board'), 'Kenya Dairy Board');
  assert.equal(properOrganisation('Vilcom networks limited '), 'Vilcom Networks Limited');
});

test('organizations: small joining words stay small, brands keep their own capitals', () => {
  assert.equal(properOrganisation('competition authority of kenya'), 'Competition Authority of Kenya');
  assert.equal(properOrganisation('of mice and men'), 'Of Mice and Men');
  assert.equal(properOrganisation('UoN'), 'UoN');
  assert.equal(properOrganisation('eCitizen ltd'), 'ECitizen Ltd');
});

test('organizations: a whole name typed in capitals is rewritten, short acronyms kept', () => {
  assert.equal(properOrganisation('WATER SECTOR TRUST FUND'), 'Water Sector Trust Fund');
  assert.equal(properOrganisation('ICT AUTHORITY'), 'ICT Authority');
  assert.equal(properOrganisation('COMPETITION AUTHORITY OF KENYA'), 'Competition Authority of Kenya');
  assert.equal(properOrganisation(''), '');
});
