// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { distance, canonicalEmail, nameRelation, findLookalike, markLookalikes, whatChanged } from '../src/lib/lookalike.js';

const row = (id, name, email, phone, extra = {}) => ({ id, name, email, emailNormalized: email ? email.toLowerCase() : null, phoneNormalized: phone, status: 'ACTIVE', ...extra });
const person = (name, email, phone) => ({ name, email, emailNormalized: email.toLowerCase(), phoneNormalized: phone });

const thomas1 = row('1', 'Thomas', 'Thomas.bwaley@icta.go.me', '+254721935492');

test('distance counts a typo, a missing letter and a swap as one edit', () => {
  assert.equal(distance('0721935492', '0721935493'), 1);
  assert.equal(distance('abc', 'acb'), 1);
  assert.equal(distance('abc', 'ab'), 1);
  assert.equal(distance('abc', 'xyz'), 3);
});

test('the case from the sheet: same name, phone one digit off, email one letter off', () => {
  const hit = findLookalike(person('Thomas', 'Thomas.bwaley@icta.go.ke', '+254721935493'), [thomas1]);
  assert.equal(hit.level, 'LIKELY');
  assert.deepEqual(hit.reasons.sort(), ['email', 'phone']);
});

test('only the phone changed, email identical: same inbox, blocked whatever the name', () => {
  const hit = findLookalike(person('Tom B', 'thomas.bwaley@icta.go.me', '+254700000000'), [thomas1]);
  assert.equal(hit.level, 'SAME_MAILBOX');
});

test('only the email changed, phone identical: same phone, blocked whatever the name', () => {
  const hit = findLookalike(person('T. Bwaley', 'other@icta.go.ke', '+254721935492'), [thomas1]);
  assert.equal(hit.level, 'SAME_PHONE');
});

test('Gmail dots and +tags are the same inbox', () => {
  const rows = [row('a', 'Anne Wambui', 'a.wambui.am@gmail.com', '+254722148826')];
  assert.equal(findLookalike(person('Anne W', 'awambui.am+evt@gmail.com', '+254700111222'), rows).level, 'SAME_MAILBOX');
  assert.equal(findLookalike(person('Anne W', 'a.wambui.am@googlemail.com', '+254700111222'), rows).level, 'SAME_MAILBOX');
  // Dots matter outside Gmail.
  assert.equal(canonicalEmail('a.b@icta.go.ke').full, 'a.b@icta.go.ke');
});

test('name words in another order or with a typo still count as the same name', () => {
  assert.equal(nameRelation(['thomas', 'bwaley'], ['bwaley', 'thomas']), 'same');
  assert.equal(nameRelation(['thomas', 'odhiambo'], ['thomas', 'odhiambo']), 'same');
  assert.equal(nameRelation(['christine', 'mukami'], ['christine', 'mukamy']), 'same');
  assert.equal(nameRelation(['t', 'odhiambo'], ['thomas', 'odhiambo']), 'same');
  assert.equal(nameRelation(['thomas'], ['thomas', 'odhiambo']), 'part');
  assert.equal(nameRelation(['thomas'], ['patrick']), null);
});

test('a first name alone, with a near phone, is the same person as the full name', () => {
  const rows = [row('1', 'Thomas Odhiambo', 'todhiambo@icta.go.ke', '+254722292930')];
  assert.equal(findLookalike(person('Thomas', 'tom.odhiambo@gmail.com', '+254722292939'), rows).level, 'LIKELY');
});

test('two different people with the same first name and nothing close are not a match', () => {
  const rows = [thomas1];
  assert.equal(findLookalike(person('Thomas', 'thomas.otieno@icta.go.ke', '+254733123456'), rows), null);
});

test('different people with near contact details are not a match when the names differ', () => {
  const rows = [row('1', 'Patrick Omondi', 'patrick.omondi@icta.go.ke', '+254726419353')];
  assert.equal(findLookalike(person('Alex Chirchir', 'patrick.omondi@icta.go.me', '+254726419354'), rows), null);
});

test('a retired row no longer blocks, and a person is not compared with their own row', () => {
  const retired = { ...thomas1, status: 'RETIRED' };
  const again = person('Thomas', 'Thomas.bwaley@icta.go.ke', '+254721935493');
  assert.equal(findLookalike(again, [retired]), null);
  assert.equal(findLookalike(again, [thomas1], '1'), null);
});

test('markLookalikes marks the later entry, naming the earlier one', () => {
  const rows = [
    thomas1,
    row('2', 'Patrick', 'patrick.omondi@icta.go.ke', '+254726419353'),
    row('9', 'Thomas', 'Thomas.bwaley@icta.go.ke', '+254721935493')
  ];
  const marks = markLookalikes(rows);
  assert.equal(marks.size, 1);
  assert.equal(marks.get('9').row.id, '1');
  assert.equal(marks.has('1'), false);
});

describe('what changed for the same person', () => {
  const on = { name: 'Asia Hafidh', emailNormalized: 'asia@example.org', phoneNormalized: '+254712345670' };
  test('the same inbox with another phone is a new phone', () => {
    const gmail = { name: 'Asia', emailNormalized: 'a.sia@gmail.com', phoneNormalized: '+254798111222' };
    assert.equal(whatChanged('SAME_MAILBOX', gmail, { ...on, emailNormalized: 'asia@gmail.com' }), 'NEW_PHONE');
  });
  test('the same phone with another email is a new email', () => {
    const again = { name: 'Asia', emailNormalized: 'other@example.org', phoneNormalized: '+254712345670' };
    assert.equal(whatChanged('SAME_PHONE', again, on), 'NEW_EMAIL');
  });
  test('a likely match, or nothing different, says nothing', () => {
    assert.equal(whatChanged('LIKELY', on, on), null);
    assert.equal(whatChanged('SAME_PHONE', on, on), null);
  });
});

describe('the same full name from the same organisation', () => {
  const first = { id: 'a', name: 'Asia Hafidhi', organization: 'ICTA', emailNormalized: 'msanifuasiya@gmail.com', phoneNormalized: '+254756360343' };
  const again = { name: 'Asia Hafidhi', organization: 'icta', email: 'smtp@gmail.com', emailNormalized: 'smtp@gmail.com', phoneNormalized: '+254743234455' };

  test('is one person even with a new phone and a new email', () => {
    const hit = findLookalike(again, [first]);
    assert.equal(hit.level, 'LIKELY');
    assert.deepEqual(hit.reasons, ['organisation']);
  });
  test('words in another order still match', () => {
    assert.ok(findLookalike({ ...again, name: 'Hafidhi Asia' }, [first]));
  });
  test('a different organisation, or none given, is not enough', () => {
    assert.equal(findLookalike({ ...again, organization: 'KBC' }, [first]), null);
    assert.equal(findLookalike({ ...again, organization: '' }, [first]), null);
  });
  test('a single first name is never enough', () => {
    assert.equal(findLookalike({ ...again, name: 'Asia' }, [first]), null);
  });
  test('two different people at one organisation are not mixed up', () => {
    assert.equal(findLookalike({ ...again, name: 'Peter Otieno' }, [first]), null);
  });
});