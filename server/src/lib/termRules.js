// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// Interns and contract holders are engaged for a set time; staff are not. An account has a type and, unless
// it is staff, an end date. When the date passes the account locks itself, and nothing the person made is
// touched, so their events and the attendance on them stay exactly where they were.
//
// Everything here is pure (no database), so the rules are cheap to test and the sign-in check, the session
// check and the hourly job all read the same ones.

export const ACCOUNT_TYPES = ['STAFF', 'INTERN', 'CONTRACT'];
export const TYPE_LABEL = { STAFF: 'Staff', INTERN: 'Intern', CONTRACT: 'Contract' };

// An internship here runs for a year.
export const INTERN_TERM_MONTHS = 12;
// Nobody is engaged for longer than this in one go; a longer engagement is renewed.
export const MAX_TERM_MONTHS = 36;
// Warnings go out this many days before the end, once each.
export const NOTICE_STEPS = [30, 14, 7];
export const DAY_MS = 24 * 60 * 60 * 1000;

// The same day, n months on. A 31st that does not exist that month lands on the month's last day.
export function addMonths(date, n) {
  const d = new Date(date);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), last));
  return target;
}

export function defaultTermEnd(start = new Date()) {
  return addMonths(start, INTERN_TERM_MONTHS);
}

// Whether the term has run out. An account with no end date never does.
export function termOver(user, now = Date.now()) {
  return !!(user && user.termEndsAt && new Date(user.termEndsAt).getTime() <= now);
}

// Whole days left, rounded up, so the last day still reads "1 day left". Null when there is no end.
export function daysLeft(user, now = Date.now()) {
  if (!user || !user.termEndsAt) return null;
  return Math.ceil((new Date(user.termEndsAt).getTime() - now) / DAY_MS);
}

// NONE (no end date), RUNNING, ENDING (within 30 days) or ENDED.
export function termState(user, now = Date.now()) {
  if (!user || !user.termEndsAt) return 'NONE';
  if (termOver(user, now)) return 'ENDED';
  return daysLeft(user, now) <= NOTICE_STEPS[0] ? 'ENDING' : 'RUNNING';
}

// Which warning is owed now, as the number of days it names (30, 14 or 7), or null. Only the nearest one is
// owed: an account added with 10 days to go gets the 7-day warning, not three at once. `termNoticeDays` is the
// last warning already sent.
export function nextNotice(user, now = Date.now()) {
  if (!user || !user.termEndsAt || termOver(user, now)) return null;
  const left = daysLeft(user, now);
  const sent = user.termNoticeDays;
  const owed = NOTICE_STEPS.filter((s) => left <= s && (sent === null || sent === undefined || s < sent));
  return owed.length ? Math.min(...owed) : null;
}

// A plain date (2027-03-14) read as a moment in Kenya: the start of that day, or the end of it.
function kenyaDay(str, endOfDay) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(str)) ? new Date(str + (endOfDay ? 'T23:59:59+03:00' : 'T00:00:00+03:00')) : new Date(str);
}

// What a super admin asked for, checked and tidied. { value: { accountType, termStartsAt, termEndsAt } } or { error }.
// A staff account has no end date. An intern with none given gets a year from `start`. An end date has to be in
// the future and within MAX_TERM_MONTHS, unless `allowPast` says the term being recorded is one that has already
// run (an internship that ended last month): then any end date is fine, and a start date can be given with it.
// termStartsAt is undefined when none was asked for, so the caller keeps whatever is on file.
export function checkTerm({ accountType, termEndsAt, termStartsAt }, { now = new Date(), start = now, allowPast = false } = {}) {
  if (!ACCOUNT_TYPES.includes(accountType)) return { error: 'Choose staff, intern or contract.' };
  if (accountType === 'STAFF') return { value: { accountType, termStartsAt: null, termEndsAt: null } };
  let end;
  if (termEndsAt === undefined || termEndsAt === null || termEndsAt === '') {
    if (accountType !== 'INTERN') return { error: 'Give the date the contract ends.' };
    end = defaultTermEnd(start);
  } else {
    // A plain date means the end of that day in Kenya, so a term ending on the 14th lasts through the 14th.
    end = kenyaDay(termEndsAt, true);
    if (Number.isNaN(end.getTime())) return { error: 'That end date is not valid.' };
  }
  let began;
  if (termStartsAt !== undefined && termStartsAt !== null && termStartsAt !== '') {
    began = kenyaDay(termStartsAt, false);
    if (Number.isNaN(began.getTime())) return { error: 'That start date is not valid.' };
    if (began.getTime() >= end.getTime()) return { error: 'The term has to start before it ends.' };
    if (began.getTime() > now.getTime() + DAY_MS) return { error: 'The start date cannot be in the future.' };
  }
  if (end.getTime() <= now.getTime() && !allowPast) return { error: 'The end date has to be in the future.' };
  if (end.getTime() > addMonths(now, MAX_TERM_MONTHS).getTime()) return { error: `A term can run for at most ${MAX_TERM_MONTHS} months at a time. Renew it later instead.` };
  return { value: { accountType, termStartsAt: began, termEndsAt: end } };
}