// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// Is this a phone number a real person could be reached on?
//
// normalizePhone (normalize.js) only answers "does it have the right shape":
// 0 or +254 followed by nine digits. That lets through 0700000000, 0712345678
// and a landline-style 020... number, none of which will ever reach the person
// who signed. This adds the rules a clerk would apply by eye:
//   - it must be a mobile number: after the 254 or the leading 0, a 7 or a 1;
//   - it must not look typed to get past the form: one digit repeated, only one
//     or two different digits, or a run like 123456 / 987654.
// It cannot tell whether the number is switched on or belongs to this person;
// only an SMS code can (an optional step for sensitive events, not built here).
// The same rules are mirrored in index.html so the person sees the problem as
// they type; this copy is the one that is enforced.

import { normalizePhone } from './normalize.js';

export const PHONE_HINT = 'a Kenyan mobile number, like 07XX XXX XXX';

// Runs of identical digits (7111111) or of consecutive ones (456789, 876543) of this length or more look made up.
const RUN = 6;

function longestRun(digits, step) {
  let best = 1;
  let cur = 1;
  for (let i = 1; i < digits.length; i++) {
    cur = digits.charCodeAt(i) - digits.charCodeAt(i - 1) === step ? cur + 1 : 1;
    if (cur > best) best = cur;
  }
  return best;
}

// null when the number is acceptable, otherwise { code, message } with something fit to show the visitor.
export function phoneProblem(raw) {
  const e164 = normalizePhone(raw);
  if (!e164) return { code: 'BAD_FORMAT', message: `Enter ${PHONE_HINT}.` };
  const national = e164.slice(4); // the nine digits after +254
  if (!/^[71]/.test(national)) {
    return { code: 'NOT_MOBILE', message: 'That is not a mobile number. Kenyan mobile numbers start with 07 or 01 (07XX XXX XXX).' };
  }
  const distinct = new Set(national).size;
  if (distinct <= 2 || longestRun(national, 0) >= RUN || longestRun(national, 1) >= RUN || longestRun(national, -1) >= RUN) {
    return { code: 'LOOKS_FAKE', message: 'That number looks made up. Please enter your own mobile number so the organiser can reach you.' };
  }
  return null;
}
