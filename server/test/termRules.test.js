// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { addMonths, defaultTermEnd, termOver, daysLeft, termState, nextNotice, checkTerm, DAY_MS } from '../src/lib/termRules.js';

const at = (s) => new Date(s);

describe('term dates', () => {
  test('a year on lands on the same day', () => {
    assert.equal(addMonths(at('2026-03-14T08:00:00Z'), 12).toISOString(), '2027-03-14T08:00:00.000Z');
  });
  test('a 31st that does not exist next month lands on its last day', () => {
    assert.equal(addMonths(at('2026-01-31T08:00:00Z'), 1).toISOString(), '2026-02-28T08:00:00.000Z');
    assert.equal(addMonths(at('2024-01-31T08:00:00Z'), 1).toISOString(), '2024-02-29T08:00:00.000Z');
    assert.equal(defaultTermEnd(at('2024-02-29T08:00:00Z')).toISOString(), '2025-02-28T08:00:00.000Z');
  });
});

describe('where an account stands', () => {
  const now = at('2026-12-30T09:00:00Z').getTime();
  const intern = (end, extra = {}) => ({ accountType: 'INTERN', termEndsAt: end, ...extra });

  test('staff, with no end, never run out', () => {
    assert.equal(termOver({ accountType: 'STAFF', termEndsAt: null }, now), false);
    assert.equal(termState({ accountType: 'STAFF', termEndsAt: null }, now), 'NONE');
    assert.equal(daysLeft({ termEndsAt: null }, now), null);
  });
  test('an intern is running, ending soon, then ended', () => {
    assert.equal(termState(intern(at('2027-06-01T00:00:00Z')), now), 'RUNNING');
    assert.equal(termState(intern(at('2027-01-10T00:00:00Z')), now), 'ENDING');
    assert.equal(termState(intern(at('2026-12-29T00:00:00Z')), now), 'ENDED');
    assert.equal(termOver(intern(at('2026-12-30T09:00:00Z')), now), true);
  });
  test('the last day still reads as one day left', () => {
    assert.equal(daysLeft(intern(new Date(now + 3 * 60 * 60 * 1000)), now), 1);
    assert.equal(daysLeft(intern(new Date(now + 5 * DAY_MS)), now), 5);
  });
});

describe('warnings before the end', () => {
  const now = at('2026-12-30T09:00:00Z').getTime();
  const inDays = (n, sent = null) => ({ accountType: 'INTERN', termEndsAt: new Date(now + n * DAY_MS), termNoticeDays: sent });

  test('nothing is owed far from the end', () => {
    assert.equal(nextNotice(inDays(90), now), null);
    assert.equal(nextNotice(inDays(31), now), null);
  });
  test('30, 14 and 7 days each go out once, in order', () => {
    assert.equal(nextNotice(inDays(30), now), 30);
    assert.equal(nextNotice(inDays(29, 30), now), null);
    assert.equal(nextNotice(inDays(14, 30), now), 14);
    assert.equal(nextNotice(inDays(13, 14), now), null);
    assert.equal(nextNotice(inDays(7, 14), now), 7);
    assert.equal(nextNotice(inDays(2, 7), now), null);
  });
  test('added late, only the nearest warning is owed, not three at once', () => {
    assert.equal(nextNotice(inDays(10), now), 14);
    assert.equal(nextNotice(inDays(3), now), 7);
  });
  test('nothing after the end, and none for staff', () => {
    assert.equal(nextNotice(inDays(-1), now), null);
    assert.equal(nextNotice({ accountType: 'STAFF', termEndsAt: null }, now), null);
  });
});

describe('checking what a super admin asked for', () => {
  const now = at('2026-12-30T09:00:00Z');
  test('staff have no end date, whatever was sent', () => {
    assert.deepEqual(checkTerm({ accountType: 'STAFF', termEndsAt: '2027-05-01' }, { now }).value, { accountType: 'STAFF', termEndsAt: null });
  });
  test('an intern with no date gets a year', () => {
    const r = checkTerm({ accountType: 'INTERN' }, { now });
    assert.equal(r.value.termEndsAt.toISOString(), '2027-12-30T09:00:00.000Z');
  });
  test('a contract needs a date', () => {
    assert.ok(checkTerm({ accountType: 'CONTRACT' }, { now }).error);
  });
  test('a plain date lasts through that day in Kenya', () => {
    const r = checkTerm({ accountType: 'INTERN', termEndsAt: '2027-03-14' }, { now });
    assert.equal(r.value.termEndsAt.toISOString(), '2027-03-14T20:59:59.000Z');
  });
  test('past, invalid and over-long dates are refused', () => {
    assert.ok(checkTerm({ accountType: 'INTERN', termEndsAt: '2026-12-01' }, { now }).error);
    assert.ok(checkTerm({ accountType: 'INTERN', termEndsAt: 'soon' }, { now }).error);
    assert.ok(checkTerm({ accountType: 'INTERN', termEndsAt: '2031-01-01' }, { now }).error);
    assert.ok(checkTerm({ accountType: 'VOLUNTEER' }, { now }).error);
  });
});