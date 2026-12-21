// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// "Is this the same person who is already on the sheet?" -- beyond an exact repeat.
//
// The database already refuses an exact repeat of a phone number or email. That
// is easy to get round by accident or on purpose: change one digit of the phone,
// one letter of the email, add a dot or "+1" to a Gmail address, or swap the
// order of the name. The result is one person on the sheet twice (two rows, two
// signatures), which the exact-match rule never sees.
//
// So this compares the fields together, the way a clerk would:
//   - the same mailbox typed another way (Gmail ignores dots and "+tag") is the
//     same person outright;
//   - otherwise the NAME has to be the same person's name (same words in any
//     order, a typo, or just a first name / initial of the fuller one) AND at
//     least one contact detail has to be close to theirs: a phone number off by
//     a digit or two, or an email that is the same mailbox on another domain or a
//     character or two away.
// A name on its own is never enough: two different people called Thomas are
// normal. The name has to match alongside a near-identical phone or email, or alongside
// the same organisation (a full name, two words or more), to be treated as one person. Everything here is pure (no database), so it is
// cheap to test and to run over a whole sheet.

const GMAIL = new Set(['gmail.com', 'googlemail.com']);

// Optimal string alignment distance: insert, delete, substitute or swap two neighbours, each 1.
export function distance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const d = [];
  for (let i = 0; i <= a.length; i++) {
    d[i] = [i];
  }
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

function nameTokens(name) {
  return String(name || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

// The mailbox an address really delivers to, so "t.bwaley+x@gmail.com" and "tbwaley@gmail.com" are one.
export function canonicalEmail(email) {
  const v = String(email || '').trim().toLowerCase();
  const at = v.lastIndexOf('@');
  if (at < 1) return null;
  let local = v.slice(0, at).replace(/\+.*$/, '');
  let domain = v.slice(at + 1);
  if (GMAIL.has(domain)) {
    local = local.replace(/\./g, '');
    domain = 'gmail.com';
  }
  return local ? { local, domain, full: `${local}@${domain}` } : null;
}

// Two name words are the same word: equal, a one-letter typo in a longer word, or an initial for the full word.
function tokenMatch(x, y) {
  if (x === y) return true;
  if (x.length === 1 || y.length === 1) return x[0] === y[0];
  return Math.min(x.length, y.length) >= 5 && distance(x, y) <= 1;
}

// 'same' (same words, any order, a typo allowed), 'part' (one name is the fuller form of the other,
// e.g. "Thomas" and "Thomas Odhiambo") or null.
export function nameRelation(a, b) {
  const [small, large] = a.length <= b.length ? [a, b] : [b, a];
  if (!small.length) return null;
  const used = new Set();
  for (const t of small) {
    const i = large.findIndex((u, idx) => !used.has(idx) && tokenMatch(t, u));
    if (i < 0) return null;
    used.add(i);
  }
  return small.length === large.length ? 'same' : 'part';
}

// An organisation written any way (ICTA, icta, I.C.T.A) reduced to letters and digits, so equal ones compare equal.
function orgKey(v) {
  return String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// What is compared, worked out once per row.
export function prepare(row) {
  const phone = String(row.phoneNormalized || '').replace(/\D/g, '').slice(-9);
  return {
    row,
    tokens: nameTokens(row.name),
    phone: phone.length === 9 ? phone : null,
    org: orgKey(row.organization ?? row.org),
    email: canonicalEmail(row.emailNormalized || row.email),
    rawEmail: String(row.emailNormalized || row.email || '').trim().toLowerCase() || null
  };
}

// null when the two look like different people. Otherwise { level, reasons }.
//   level 'SAME_MAILBOX' / 'SAME_PHONE': the same inbox (even written differently) or the same phone number.
//   level 'LIKELY': the same name with a close phone or email.
export function compare(a, b) {
  // The same mailbox (identical, or written another way) or the same phone number is the same person,
  // whatever name was typed. The database refuses identical ones too; this does not depend on that.
  if (a.email && b.email && a.email.full === b.email.full) return { level: 'SAME_MAILBOX', reasons: ['email'] };
  if (a.phone && b.phone && a.phone === b.phone) return { level: 'SAME_PHONE', reasons: ['phone'] };
  const relation = nameRelation(a.tokens, b.tokens);
  if (!relation) return null;
  const reasons = [];
  // The same full name (two words or more) from the same organisation is one person, even with a new phone and a new email.
  // A name on its own is still not enough, and neither is a first name alone.
  if (relation === 'same' && a.tokens.length >= 2 && a.org && a.org === b.org) reasons.push('organisation');
  if (a.phone && b.phone && distance(a.phone, b.phone) <= 2) reasons.push('phone');
  if (a.email && b.email) {
    const sameBox = a.email.local === b.email.local && a.email.domain !== b.email.domain;
    if (sameBox || distance(a.email.full, b.email.full) <= 2) reasons.push('email');
  }
  return reasons.length ? { level: 'LIKELY', reasons } : null;
}

// For a match that is surely the same person: which contact detail they are now giving differently.
//   'NEW_PHONE': the same inbox, but another phone number (a new SIM, or a second phone).
//   'NEW_EMAIL': the same phone number, but another email.
// null when nothing differs, or when the match is only a likely one.
export function whatChanged(level, candidate, row) {
  const a = prepare(candidate);
  const b = prepare(row);
  if (level === 'SAME_MAILBOX' && a.phone && b.phone && a.phone !== b.phone) return 'NEW_PHONE';
  if (level === 'SAME_PHONE' && a.email && b.email && a.email.full !== b.email.full) return 'NEW_EMAIL';
  return null;
}

// Looks for someone already on the sheet who is probably this same person. `rows` are attendance rows
// (name, email, emailNormalized, phoneNormalized, status, id); retired rows are ignored, so retiring a
// duplicate frees the person to sign in properly. `exceptId` leaves out the person's own row on an edit.
export function findLookalike(candidate, rows, exceptId = null) {
  const c = prepare(candidate);
  for (const row of rows) {
    if (row.status === 'RETIRED' || (exceptId && row.id === exceptId)) continue;
    const hit = compare(c, prepare(row));
    if (hit) return { row, ...hit };
  }
  return null;
}

// For the organiser's view of a whole sheet: which rows look like an earlier row, as Map(rowId -> earlier row).
// `rows` must be in sign-in order, so it is always the later entry that is marked.
export function markLookalikes(rows) {
  const prepared = rows.map(prepare);
  const marks = new Map();
  for (let i = 1; i < prepared.length; i++) {
    if (rows[i].status === 'RETIRED') continue;
    for (let j = 0; j < i; j++) {
      if (rows[j].status === 'RETIRED') continue;
      const hit = compare(prepared[i], prepared[j]);
      if (hit) {
        marks.set(rows[i].id, { row: rows[j], ...hit });
        break;
      }
    }
  }
  return marks;
}
