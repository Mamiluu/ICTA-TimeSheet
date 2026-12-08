// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// What a person must fill in to sign an event. Every detail is required unless the organiser decided
// otherwise for that event: some people are uneasy giving a phone number on a sheet other people can read, and
// an organiser who does not need one should not have to ask. Name and the signature are always required.
//
// A phone number is the one detail that cannot be made optional on an "invited only" event, because it is how
// a person is matched to the list. And an event cannot do without both phone and email: the organiser needs a
// way to reach the people who signed.

import { randomBytes } from 'node:crypto';

export const OPTIONAL_CHOICES = ['phone', 'email', 'org'];

// The saved list: only known fields, once each, and never phone when the event is invited only.
export function cleanOptional(list, invitedOnly) {
  const out = [];
  for (const f of Array.isArray(list) ? list : []) {
    if (OPTIONAL_CHOICES.includes(f) && !out.includes(f)) out.push(f);
  }
  return invitedOnly ? out.filter((f) => f !== 'phone') : out;
}

// Whether `field` (phone | email | org) may be left blank on this event.
export function isOptional(event, field) {
  if (field === 'phone' && event.invitedOnly) return false;
  return Array.isArray(event.optionalFields) && event.optionalFields.includes(field);
}

// A person who gives no phone number still needs a value in the column the database keeps unique per event.
// This is a one-off, letters only (so no phone comparison can ever mistake it for digits) and cannot start with +.
export function noPhoneKey() {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const b = randomBytes(16);
  let s = 'np';
  for (const x of b) s += letters[x % 26];
  return s;
}
export function hasNoPhone(phoneNormalized) {
  return /^np[a-z]{16}$/.test(String(phoneNormalized || ''));
}

// A sentence when both ways of reaching the person have been waived and they gave neither, otherwise null.
export function noContactProblem(event, { phone, email }) {
  if (isOptional(event, 'phone') && isOptional(event, 'email') && !String(phone || '').trim() && !String(email || '').trim()) {
    return 'Please give either a phone number or an email address, so the organiser can reach you.';
  }
  return null;
}
