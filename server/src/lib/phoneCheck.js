// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// Is this a phone number a real person could be reached on?
//
// Numbers from any country are accepted (Kenyan ones written locally, anyone else's with a + and their
// country code). Beyond the shape, the rules are the ones a clerk would apply by eye:
//   - the country code must exist and the length must fit that country;
//   - a Kenyan number must be a mobile (after the 254 or the leading 0, a 7 or a 1);
//   - it must not look typed to get past the form: one digit repeated, only one or two different
//     digits, or a run like 123456 / 987654.
// It cannot tell whether the number is switched on or belongs to this person; only an SMS code can (an
// optional step for sensitive events, not built here). The very same rules run in the browser, because
// both load assets/phone.js; this copy is the one that is enforced.

import { Phone } from './phone.js';

export const PHONE_HINT = Phone.HINT;

// null when the number is acceptable, otherwise { code, message } with something fit to show the visitor.
export function phoneProblem(raw) {
  return Phone.problem(raw);
}
