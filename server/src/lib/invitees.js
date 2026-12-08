// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// The list of people an organiser expects at an event. When an event is "invited only", a signature is
// accepted only from a phone number on this list. Reading the file reuses the attendance import's column
// finder, so the same Excel or CSV works for both.
//
// Planning writes nothing; saving is a separate step. Who has signed is never stored here: it is read from
// the attendance rows by phone number, so the list and the sheet cannot disagree.

import { prisma } from './prisma.js';
import { normalizePhone, normalizeEmail, isValidEmailShape } from './normalize.js';
import { phoneProblem } from './phoneCheck.js';
import { findColumns, tidyName, MAX_IMPORT_ROWS } from './attendanceImport.js';
import { loadOrganisationCanon } from './organisationCanon.js';

export const MAX_INVITEES = 1000;
const str = (v) => (v instanceof Date ? '' : String(v ?? '')).replace(/\s+/g, ' ').trim();

// { toAdd:[{rowNum,name,organisation,email,phone,phoneNormalized}], skipped:[{rowNum,name?,why}], total } or { error }.
export async function planInvitees(eventId, sheet) {
  const columns = findColumns(sheet.headers);
  if (!columns.name || !columns.phone) {
    return { error: `Could not find a "${!columns.name ? 'Name' : 'Phone'}" column. The first row of the file must be headings such as Full name, Phone number, Email address and Organisation.` };
  }
  if (!sheet.rows.length) return { error: 'The file has no rows under the headings.' };
  if (sheet.rows.length > MAX_IMPORT_ROWS) return { error: `That file has ${sheet.rows.length} rows; add at most ${MAX_IMPORT_ROWS} at a time.` };

  const have = await prisma.eventInvitee.findMany({ where: { eventId }, select: { name: true, phoneNormalized: true } });
  const onList = new Map(have.map((i) => [i.phoneNormalized, i.name]));
  if (onList.size + sheet.rows.length > MAX_INVITEES * 2) return { error: 'That would make the list too long for one event.' };

  const canonOrg = await loadOrganisationCanon(eventId);
  const toAdd = [];
  const skipped = [];
  const seen = new Map();
  for (const { rowNum, values } of sheet.rows) {
    const name = tidyName(values[columns.name]);
    const rawPhone = str(values[columns.phone]);
    if (!name) { skipped.push({ rowNum, why: 'no name' }); continue; }
    if (name.length > 120) { skipped.push({ rowNum, name: name.slice(0, 40) + '…', why: 'name is too long' }); continue; }
    if (!rawPhone) { skipped.push({ rowNum, name, why: 'no phone number' }); continue; }
    const problem = phoneProblem(rawPhone);
    const phoneNormalized = normalizePhone(rawPhone);
    if (problem || !phoneNormalized) { skipped.push({ rowNum, name, why: `phone "${rawPhone}": ${(problem ? problem.message : 'not a phone number').replace(/\.$/, '')}` }); continue; }
    if (onList.has(phoneNormalized)) { skipped.push({ rowNum, name, why: `already on the list (same phone as ${onList.get(phoneNormalized)})` }); continue; }
    if (seen.has(phoneNormalized)) { skipped.push({ rowNum, name, why: `same phone as row ${seen.get(phoneNormalized)} in this file` }); continue; }
    seen.set(phoneNormalized, rowNum);
    let email = columns.email ? str(values[columns.email]) : '';
    if (email && !isValidEmailShape(email)) email = '';
    toAdd.push({
      rowNum, name, phone: rawPhone, phoneNormalized,
      organisation: columns.organisation ? (canonOrg(str(values[columns.organisation])).slice(0, 160) || null) : null,
      email: normalizeEmail(email)
    });
  }
  return { toAdd, skipped, total: sheet.rows.length };
}

export async function insertInvitees(eventId, toAdd) {
  let added = 0;
  const failed = [];
  for (const r of toAdd) {
    try {
      await prisma.eventInvitee.create({
        select: { id: true },
        data: { eventId, name: r.name, organization: r.organisation, email: r.email, phone: r.phone, phoneNormalized: r.phoneNormalized }
      });
      added++;
    } catch (err) {
      failed.push({ rowNum: r.rowNum, name: r.name, why: err.code === 'P2002' ? 'already on the list' : 'could not be saved' });
    }
  }
  return { added, failed };
}
