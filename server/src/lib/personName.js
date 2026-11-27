// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// How a person's name is written on the sheet: every name starts with a capital
// letter -- "thomas bwaley" and "THOMAS BWALEY" both become "Thomas Bwaley".
//
// Two deliberate limits, because a name is not just any text:
//   - A word typed with its own capitals inside (McDonald, DeShawn, O'Neil) is
//     left alone: only all-lower and ALL-CAPS words are rewritten.
//   - A capital is added at the start of a word and after a hyphen or a full
//     stop (Mary-Ann, J.K.), never after an apostrophe, because in Kenyan names
//     the letter after it is part of the word (Thiong'o, Ng'ang'a, Wang'ombe).
// index.html carries the same rule so people see it as they type; this copy is
// the one that is enforced when the row is saved.

// An organisation is written the same way (every word starts with a capital), with the differences an
// organisation needs, because ICTA, KMA and HPE must stay as they are:
//   - an acronym typed in capitals stays in capitals (ICT Authority, not Ict Authority);
//   - when the whole thing was typed in capitals ("WATER SECTOR TRUST FUND") the long words are
//     rewritten and only short ones of up to three letters (ICT, KMA, HPE) are kept as acronyms;
//   - a single word typed in capitals (TESPOK) is left as the acronym it most likely is;
//   - the small joining words (of, and, the, for, in, on, at, to) stay small after the first word,
//     so it reads Competition Authority of Kenya, not Competition Authority Of Kenya;
//   - a word with capitals of its own inside (UoN, eCitizen, iHub) is a brand and is left alone.
const SMALL_WORDS = new Set(['of', 'and', 'the', 'for', 'in', 'on', 'at', 'to', '&']);
const capFirst = (w) => w.replace(/(^|[-.(/])(\p{L})/gu, (_, before, letter) => before + letter.toUpperCase());

export function properOrganisation(raw) {
  const words = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  const wholeCaps = words.length > 1 && words.every((w) => w === w.toUpperCase());
  return words
    .map((w, i) => {
      const lower = w === w.toLowerCase();
      const caps = w === w.toUpperCase() && /\p{L}/u.test(w);
      if (i > 0 && SMALL_WORDS.has(w.toLowerCase())) return w.toLowerCase();
      if (caps) return wholeCaps && w.length > 3 ? capFirst(w.toLowerCase()) : w; // acronym, kept
      if (lower) return capFirst(w);
      return w.charAt(0).toUpperCase() + w.slice(1); // mixed case: keep the brand's own capitals
    })
    .join(' ');
}

export function properName(raw) {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map((word) => {
      const base = word === word.toUpperCase() || word === word.toLowerCase() ? word.toLowerCase() : word;
      return base.replace(/(^|[-.])(\p{L})/gu, (_, before, letter) => before + letter.toUpperCase());
    })
    .join(' ');
}
