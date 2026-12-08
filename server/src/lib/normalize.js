// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { Phone } from './phone.js';

// Any phone number in the world, saved as +<country code><number>. "0712345678" and "+254712345678" are
// still the same attendee; "+44 7911 123456" and "0044 7911 123456" are too. The rules are in
// assets/phone.js, shared with the sign-in pages. null when it cannot be read as a phone number.
export function normalizePhone(raw) {
  return Phone.normalize(raw);
}

export function normalizeEmail(raw) {
  const v = String(raw || '').trim().toLowerCase();
  return v || null;
}

// Deliberately simple shape check, not a full RFC 5322 validator -- good
// enough to reject the obviously-wrong ("blank", "no @", HTML-looking
// values that would otherwise render unescaped in an admin table/audit
// view) without rejecting real addresses on edge-case syntax.
const EMAIL_SHAPE = /^[^\s<>"'&]+@[^\s<>"'&]+\.[^\s<>"'&]+$/;
export function isValidEmailShape(email) {
  return typeof email === 'string' && email.length <= 254 && EMAIL_SHAPE.test(email);
}

// Same "reject the obviously wrong, don't fully validate" discipline as
// isValidEmailShape above -- a virtual event's meetingLink just needs to
// be an http(s) URL a browser can actually open, not a fully-general URI
// validator. Using the platform's own URL parser rather than a regex
// means this accepts everything a browser would.
export function isValidMeetingLink(url) {
  if (typeof url !== 'string' || !url || url.length > 2000) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function slugify(s) {
  const base = String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 40);
  return base || 'event';
}

export function eventSlugId(name) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14); // yyyyMMddHHmmss (14 digits, no trailing '.' from milliseconds)
  return `${slugify(name)}-${stamp}`;
}
