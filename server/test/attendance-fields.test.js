// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { missingAttendeeField } from '../src/routes/public.js';
import { cleanOptional, isOptional, noPhoneKey, hasNoPhone, noContactProblem } from '../src/lib/requiredFields.js';

const complete = { name: 'Ann Wambui', org: 'ICTA', email: 'ann@example.com' };

describe('required attendee fields', () => {
  test('a complete entry has nothing missing', () => {
    assert.equal(missingAttendeeField(complete), null);
  });

  test('a blank or whitespace name is rejected', () => {
    assert.equal(missingAttendeeField({ ...complete, name: '   ' }), 'name');
  });

  test('a blank organization is rejected', () => {
    assert.equal(missingAttendeeField({ ...complete, org: '' }), 'organization');
  });

  test('an email is required', () => {
    assert.equal(missingAttendeeField({ ...complete, email: '' }), 'email address');
  });

  test('a malformed email is rejected', () => {
    assert.equal(missingAttendeeField({ ...complete, email: 'ann@' }), 'email address');
  });
});

describe('details the organiser made optional', () => {
  const optional = (...f) => ({ optionalFields: f });

  test('everything is still required unless the organiser said otherwise', () => {
    assert.equal(missingAttendeeField({ ...complete, email: '' }, {}), 'email address');
    assert.equal(missingAttendeeField({ ...complete, org: '' }, optional('phone')), 'organization');
  });

  test('an optional email or organisation may be left blank', () => {
    assert.equal(missingAttendeeField({ ...complete, email: '' }, optional('email')), null);
    assert.equal(missingAttendeeField({ ...complete, org: '' }, optional('org')), null);
  });

  test('an optional email that is typed must still be an address', () => {
    assert.equal(missingAttendeeField({ ...complete, email: 'ann@' }, optional('email')), 'email address');
  });

  test('the name is always required', () => {
    assert.equal(missingAttendeeField({ ...complete, name: '' }, optional('phone', 'email', 'org')), 'name');
  });

  test('phone can be optional, but never on an invited-only event', () => {
    assert.equal(isOptional(optional('phone'), 'phone'), true);
    assert.equal(isOptional({ ...optional('phone'), invitedOnly: true }, 'phone'), false);
    assert.deepEqual(cleanOptional(['phone', 'org', 'bogus', 'org'], true), ['org']);
    assert.deepEqual(cleanOptional(['phone', 'org', 'bogus', 'org'], false), ['phone', 'org']);
  });

  test('someone with no phone gets a one-off marker that no real number can match', () => {
    const a = noPhoneKey(), b = noPhoneKey();
    assert.notEqual(a, b);
    assert.equal(hasNoPhone(a), true);
    assert.equal(hasNoPhone('+254721935492'), false);
    assert.equal(/\d/.test(a), false); // no digits, so the lookalike check can never read it as a number
  });

  test('an event cannot waive both phone and email', () => {
    const both = optional('phone', 'email');
    assert.match(noContactProblem(both, { phone: '', email: '' }), /phone number or an email/);
    assert.equal(noContactProblem(both, { phone: '', email: 'ann@example.com' }), null);
    assert.equal(noContactProblem(optional('phone'), { phone: '', email: '' }), null); // email still required elsewhere
  });
});
