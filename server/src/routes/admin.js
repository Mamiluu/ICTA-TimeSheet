// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { Router } from 'express';
import { prisma } from '../lib/prisma.js';
import { requireRole } from '../middleware/auth.js';
import { writeAudit } from '../lib/audit.js';
import { newSealCode, digestOf, buildDaySnapshot, buildEventSnapshot } from '../lib/seal.js';
import { eventSlugId, isValidMeetingLink, isValidEmailShape, normalizeEmail } from '../lib/normalize.js';
import { isValidTimeZone, formatInZone } from '../lib/timezone.js';
import { ah } from '../lib/asyncHandler.js';
import { resolveSchedule, dayClosesAt, withCatchUp, eventLinkClosesAt, REOPEN_DEFAULT_HOURS, REOPEN_MAX_HOURS } from '../lib/days.js';
import { GEO_RADIUS_CHOICES, GEO_DEFAULT_RADIUS_M, validPoint } from '../lib/geo.js';
import { EVENT_LINK_VISIBILITY_MS } from '../lib/constants.js';
import { bucketByDay, countsByKey, summarizeDays, meetingMix } from '../lib/analytics.js';
import { doorStampDataUri, clockInZone } from '../lib/stamp.js';
import { loadClaimPackData } from '../lib/integrity.js';
import { sanitizeScanTime, indexByIdHash, resolveAttendee, sha256Hex } from '../lib/doorsync.js';
import { notifyDaySigned } from './public.js';
import { kindsFor, canAccessKind, cleanAuthority } from '../lib/duty.js';
import { registerDutyRoutes } from './adminDuty.js';
import { sheetIsOpen } from '../lib/duty.js';
import { hasModule } from '../lib/plans.js';
import { eventLimitRefusal } from '../lib/orgPlan.js';
import { orgBaseUrl } from '../lib/tenantHost.js';
import QRCode from 'qrcode';
import { collectSheet, buildSheetPdf, sheetHead, loadLogo } from '../lib/sheetPdf.js';
import { sendSheetEmail } from '../lib/mailer.js';
import { brandForEvent, unitsOfOrg, emailBrand } from '../lib/brand.js';
import { descendantIds, chainUp, inheritedLetterhead } from '../lib/units.js';
import { sheetShareLimiter, sheetPdfLimiter } from '../middleware/rateLimit.js';
import { readSheetBuffer } from '../lib/readSheet.js';
import { planImport, insertImport } from '../lib/attendanceImport.js';
import { planInvitees, insertInvitees } from '../lib/invitees.js';
import { cleanOptional, hasNoPhone } from '../lib/requiredFields.js';
import { newSecret } from '../lib/liveCode.js';
import { livePayload, screenRefusal, screenStatus, newPairCode, showPairCode, cleanLabel, PAIR_TTL_MS, MAX_SCREENS_PER_EVENT } from '../lib/liveScreen.js';

export const adminRouter = Router();
adminRouter.use(requireRole('COUNTY_ADMIN'));

function publicEvent(ev, count) {
  return {
    id: ev.id,
    slug: ev.slug,
    name: ev.name,
    description: ev.description,
    startAt: ev.startAt,
    endAt: ev.endAt,
    timezone: ev.timezone,
    locationType: ev.locationType,
    address: ev.address,
    latitude: ev.latitude,
    longitude: ev.longitude,
    geoCheck: ev.geoCheck,
    geoRadiusM: ev.geoRadiusM,
    liveCode: ev.liveCode,
    invitedOnly: Boolean(ev.invitedOnly),
    optionalFields: ev.optionalFields || [],
    meetingLink: ev.meetingLink,
    certificatesEnabled: ev.certificatesEnabled,
    letterheadUnitId: ev.letterheadUnitId || null,
    kind: ev.kind,
    dutyStage: ev.dutyStage,
    authorisedBy: ev.authorisedBy,
    authorityRef: ev.authorityRef,
    county: ev.county,
    createdAt: ev.createdAt,
    // So the dashboard can show "closes in Xd Yh" / "Closed" per event
    // (see public.js's linkClosesAt/isLinkExpired, the actual enforcement)
    // without duplicating that logic client-side. Anchored to the event's
    // own endAt now, not a parsed date string -- see the matching comment
    // in public.js.
    linkClosesAt: eventLinkClosesAt(ev, EVENT_LINK_VISIBILITY_MS),
    count: count ?? undefined
  };
}

// startAt/endAt arrive as ISO instant strings (the browser already
// resolved the admin's chosen local wall-clock time + timezone to a UTC
// instant before submitting -- see admin.html) -- this only checks they
// parse and that start comes before end, it doesn't do any zone math
// itself.
export function requireEventFields(body) {
  const name = String(body.name || '').trim();
  const description = body.description ? String(body.description).trim().slice(0, 2000) : null;
  const timezone = String(body.timezone || '').trim();
  const startAt = new Date(body.startAt);
  const endAt = new Date(body.endAt);
  const locationType = body.locationType === 'VIRTUAL' ? 'VIRTUAL' : 'PHYSICAL';
  const address = locationType === 'PHYSICAL' ? String(body.address || '').trim() : null;
  const meetingLink = locationType === 'VIRTUAL' ? String(body.meetingLink || '').trim() : null;
  // On unless the admin switches it off.
  const certificatesEnabled = body.certificatesEnabled !== false;
  // Only trusted when the admin actually picked a geocoded suggestion
  // (see admin.html's address autocomplete) -- anything else (missing,
  // non-numeric, or a virtual event where neither applies) is left null
  // rather than guessed at. A pin without a matching address would be
  // actively misleading on the attendee-facing map, so this only ever
  // carries a coordinate pair that came from a real lookup.
  // Number(null) and Number('') are 0, which would turn "no pin" into a point in the sea, so an
  // empty value is read as none before it is converted.
  const coord = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const latitude = locationType === 'PHYSICAL' ? coord(body.latitude) : null;
  const longitude = locationType === 'PHYSICAL' ? coord(body.longitude) : null;
  // Checking where people sign needs a physical event with a pin. The radius is one of a few choices.
  const geoCheck = locationType === 'PHYSICAL' && body.geoCheck === true && latitude != null && longitude != null;
  // Scanned in a room, or typed from a screen shared in a meeting.
  const liveCode = body.liveCode === true;
  const geoRadiusM = geoCheck ? (GEO_RADIUS_CHOICES.includes(Number(body.geoRadiusM)) ? Number(body.geoRadiusM) : GEO_DEFAULT_RADIUS_M) : null;

  const missing = [];
  if (!name) missing.push('event name');
  if (isNaN(startAt.getTime())) missing.push('start date/time');
  if (isNaN(endAt.getTime())) missing.push('end date/time');
  if (!timezone) missing.push('time zone');
  if (locationType === 'PHYSICAL' && !address) missing.push('address');
  if (locationType === 'VIRTUAL' && !meetingLink) missing.push('meeting link');

  return { name, description, startAt, endAt, timezone, locationType, address, latitude, longitude, meetingLink, certificatesEnabled, geoCheck, geoRadiusM, liveCode, requestedGeo: body.geoCheck === true, missing };
}

// How far back an event may start: an edit that moves it earlier, or a new event recorded after it took place.
const BACKDATE_MAX_DAYS = 30;

export function validateEventFields(f) {
  if (f.missing.length) {
    return { ok: false, error: 'MISSING_FIELDS', message: `Please fill in ${f.missing.join(', ')}.` };
  }
  if (f.startAt.getTime() >= f.endAt.getTime()) {
    return { ok: false, error: 'INVALID_RANGE', message: 'The event must end after it starts.' };
  }
  if (!isValidTimeZone(f.timezone)) {
    return { ok: false, error: 'INVALID_TIMEZONE', message: 'That time zone isn\'t recognized.' };
  }
  if (f.latitude != null && !validPoint(f.latitude, f.longitude)) {
    return { ok: false, error: 'INVALID_PIN', message: 'The pin on the map is not in Kenya. Place it again.' };
  }
  if (f.requestedGeo && !f.geoCheck && f.locationType === 'PHYSICAL') {
    return { ok: false, error: 'PIN_REQUIRED', message: 'Place the venue pin on the map to check where people sign.' };
  }
  if (f.locationType === 'VIRTUAL' && !isValidMeetingLink(f.meetingLink)) {
    return { ok: false, error: 'INVALID_MEETING_LINK', message: 'Enter a valid meeting link (starting with http:// or https://).' };
  }
  return null;
}

adminRouter.get('/events', ah(async (req, res) => {
  const events = await prisma.event.findMany({
    // Each admin's dashboard lists only events they themselves created --
    // county is where the cap is enforced, not a shared workspace, so a
    // county with multiple admins (see per-county cap migration) doesn't
    // mean they share each other's events.
    where: { county: req.user.county, ownerId: req.user.id, departmentId: req.user.departmentId, deletedAt: null, kind: { in: kindsFor(req.user) } },
    orderBy: { createdAt: 'desc' },
    include: {
      _count: { select: { attendance: true } },
      days: { orderBy: { position: 'asc' }, select: { id: true, position: true, startAt: true, endAt: true, reopenedUntil: true, place: true } }
    }
  });
  res.json({ ok: true, events: events.map((ev) => ({ ...publicEvent(ev, ev._count.attendance), days: withCatchUp(ev.days, ev) })) });
}));

// Aggregate-only: counts and day buckets, never a list of who's in them --
// the roster itself already carries that (via the sealed roster's own
// admin-scoped view). Answers "how is this county's attendance trending"
// without adding a second way to browse individual attendees.
adminRouter.get('/analytics', ah(async (req, res) => {
  const events = await prisma.event.findMany({
    where: { county: req.user.county, ownerId: req.user.id, departmentId: req.user.departmentId, deletedAt: null, kind: { in: kindsFor(req.user) } },
    select: { id: true, kind: true, locationType: true, startAt: true }
  });
  const eventIds = events.map((e) => e.id);
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const [statusGroups, consentGroups, recent] = await Promise.all([
    prisma.attendance.groupBy({ by: ['status'], where: { eventId: { in: eventIds } }, _count: { _all: true } }),
    prisma.attendance.groupBy({ by: ['photoVideoConsent'], where: { eventId: { in: eventIds } }, _count: { _all: true } }),
    prisma.attendance.findMany({ where: { eventId: { in: eventIds }, createdAt: { gte: since } }, select: { createdAt: true } })
  ]);

  res.json({
    ok: true,
    totalEvents: events.length,
    meetings: meetingMix(events, String(req.query.period || 'all')),
    byStatus: countsByKey(statusGroups, ['ACTIVE', 'FLAGGED_FOR_REMOVAL', 'RETIRED'], 'status'),
    byConsent: countsByKey(consentGroups, [true, false, null], 'photoVideoConsent'),
    trend: bucketByDay(recent.map((r) => r.createdAt), 30)
  });
}));

// Which letterheads this admin may put on a sheet: their own unit, the units above it, and (for a directorate or
// division head) the units below it. Only those that actually have a logo in their chain are worth offering.
async function letterheadChoices(user) {
  const units = await unitsOfOrg(user.organisationId);
  if (!user.departmentId) return { units, choices: [], defaultId: null };
  const allowed = new Set([...descendantIds(units, user.departmentId), ...chainUp(units, user.departmentId).map((u) => u.id)]);
  const choices = units.filter((u) => allowed.has(u.id) && u.active && inheritedLetterhead(units, u.id).logo);
  // A unit can say its events start with its own letterhead; the nearest one on the way up decides.
  const dflt = chainUp(units, user.departmentId).find((u) => u.brandByDefault && inheritedLetterhead(units, u.id).logo);
  return { units, choices, defaultId: dflt ? dflt.id : null };
}

// What to store for the letterhead field: undefined (not asked, leave it), null (the organisation's own) or a unit id.
async function pickLetterhead(user, raw) {
  if (raw === undefined) return { value: undefined };
  if (raw === null || raw === '' || raw === 'ORG') return { value: null };
  const { choices } = await letterheadChoices(user);
  if (!choices.some((u) => u.id === raw)) return { error: 'That letterhead is not available to you.' };
  return { value: raw };
}

adminRouter.get('/letterheads', ah(async (req, res) => {
  const { units, choices, defaultId } = await letterheadChoices(req.user);
  res.json({
    ok: true,
    defaultId,
    units: choices.map((u) => {
      const logo = inheritedLetterhead(units, u.id).logo;
      return { id: u.id, name: u.displayName || u.name, kind: u.kind, logoUrl: `/api/unit-logo/${logo.id}?v=${logo.logoVersion}` };
    })
  });
}));

adminRouter.post('/events', ah(async (req, res) => {
  const f = requireEventFields(req.body);
  const err = validateEventFields(f);
  if (err) return res.status(400).json(err);
  // The date picker already blocks past days client-side; the check below
  // is the server-side backstop so the restriction can't be skipped by
  // calling the API directly. Only enforced on create -- editing an event
  // that already has a past start time (from before this check existed, or
  // simply because it's already underway) must stay possible without
  // forcing its time to change.
  const sched = resolveSchedule(req.body, f);
  if (sched.error) return res.status(400).json({ ok: false, error: 'INVALID_DAYS', message: sched.error });
  const { days, startAt, endAt } = sched;

  // A payment sheet (duty roll) is only for accounts the super admin gave payment
  // access, names who authorised the engagement, and gives every day a place.
  const kind = req.body.kind === 'DUTY_ROLL' ? 'DUTY_ROLL' : 'ATTENDANCE';
  if (!canAccessKind(req.user, kind)) {
    return res.status(403).json({ ok: false, error: 'NO_ACCESS', message: kind === 'DUTY_ROLL' ? 'Your account does not have access to payment sheets.' : 'Your account does not have access to attendance sheets.' });
  }
  let authority = { authorisedBy: null, authorityRef: null };
  if (kind === 'DUTY_ROLL') {
    const a = cleanAuthority(req.body);
    if (a.error) return res.status(400).json({ ok: false, error: 'AUTHORITY_REQUIRED', message: a.error });
    authority = a.value;
    if (req.body.days === undefined) return res.status(400).json({ ok: false, error: 'INVALID_DAYS', message: 'Add the days of the engagement.' });
    const noPlace = days.findIndex((d) => !d.place);
    if (noPlace !== -1) return res.status(400).json({ ok: false, error: 'PLACE_REQUIRED', message: `Say where the team works on day ${noPlace + 1}.` });
  }
  const full = await eventLimitRefusal(req.user.organisationId);
  if (full) return res.status(409).json({ ok: false, error: 'PLAN_LIMIT', message: full });
  // Not chosen on the form: the unit's own default decides (the organisation's letterhead if it set none).
  let letter = await pickLetterhead(req.user, req.body.letterheadUnitId);
  if (letter.error) return res.status(400).json({ ok: false, error: 'INVALID_LETTERHEAD', message: letter.error });
  if (letter.value === undefined) letter = { value: (await letterheadChoices(req.user)).defaultId };
  // An event that already happened and was never set up: it can be recorded after the fact, a limited
  // way back and with a reason that goes into the activity log. Payment sheets are never back-dated.
  let backdateReason = null;
  if (startAt.getTime() < Date.now()) {
    if (kind === 'DUTY_ROLL') {
      return res.status(400).json({ ok: false, error: 'PAST_DATE', message: 'A payment sheet can\'t start in the past.' });
    }
    if (startAt.getTime() < Date.now() - BACKDATE_MAX_DAYS * 86400000) {
      return res.status(400).json({ ok: false, error: 'BACKDATE_TOO_FAR', message: `An event can be recorded after the fact up to ${BACKDATE_MAX_DAYS} days back.` });
    }
    backdateReason = String(req.body.backdateReason || '').trim().slice(0, 300);
    if (backdateReason.length < 5) {
      return res.status(400).json({ ok: false, error: 'BACKDATE_REASON', message: 'Say why this event is being recorded after it took place.' });
    }
  }

  const event = await prisma.event.create({
    data: {
      slug: eventSlugId(f.name), name: f.name, description: f.description,
      startAt, endAt, timezone: f.timezone,
      locationType: f.locationType, address: f.address, latitude: f.latitude, longitude: f.longitude, geoCheck: f.geoCheck, geoRadiusM: f.geoRadiusM, liveCode: kind !== 'DUTY_ROLL' && f.liveCode, liveSecret: kind !== 'DUTY_ROLL' && f.liveCode ? newSecret() : null, invitedOnly: kind !== 'DUTY_ROLL' && req.body.invitedOnly === true, optionalFields: kind === 'DUTY_ROLL' ? [] : cleanOptional(req.body.optionalFields, req.body.invitedOnly === true), meetingLink: f.meetingLink, certificatesEnabled: kind === 'DUTY_ROLL' || !hasModule(req.user.organisation, 'CERTIFICATES') ? false : f.certificatesEnabled,
      kind, authorisedBy: authority.authorisedBy, authorityRef: authority.authorityRef,
      county: req.user.county, ownerId: req.user.id, departmentId: req.user.departmentId, organisationId: req.user.organisationId, letterheadUnitId: letter.value,
      days: { create: days.map((d, i) => ({ position: i + 1, startAt: d.startAt, endAt: d.endAt, place: d.place })) }
    }
  });
  await writeAudit({
    actorId: req.user.id, action: 'EVENT_CREATE', targetType: 'Event', targetId: event.id,
    metadata: { name: f.name, kind, ...(kind === 'DUTY_ROLL' ? { authorisedBy: authority.authorisedBy, authorityRef: authority.authorityRef } : {}), startAt, endAt, dayCount: days.length, timezone: f.timezone, locationType: f.locationType, address: f.address, meetingLink: f.meetingLink, ...(backdateReason ? { recordedAfterTheFact: true, backdateReason } : {}) },
    req
  });

  res.json({ ok: true, event: { ...publicEvent(event, 0), recordedAfterTheFact: !!backdateReason } });
}));

// Helper function to find an event by ID and ensure it was created by the
// current admin -- county alone isn't ownership: a county can have up to 3
// active admins (see the per-county cap migration), and each one's events
// should stay private to them, not shared across every admin their county
// happens to have.
async function findOwnEvent(req) {
  const event = await prisma.event.findUnique({ where: { id: req.params.id } });
  if (!event || event.deletedAt || event.county !== req.user.county || event.ownerId !== req.user.id) return null;
  // An account without access to this kind of event is told it does not exist.
  if (!canAccessKind(req.user, event.kind)) return null;
  return event;
}

registerDutyRoutes(adminRouter, findOwnEvent);

// The attendance sheet as a PDF, to download or to send on. `contacts=0` leaves phone numbers and emails
// off, for a copy going outside the organisation. Both routes are the event owner's only, and both are
// written to the audit trail, because personal data leaves the system through them.
async function sheetPdfFor(req, event, includeContacts) {
  // brandForOrgId already returns the worked-out brand (name, address lines, phone, website, logo, sheet
  // layout), so it is used as it is, not passed through brandFromOrg again.
  const [sheet, brand, base] = await Promise.all([collectSheet(event), brandForEvent(event), orgBaseUrl(event.organisationId)]);
  const logo = await loadLogo(event.organisationId, brand);
  const head = sheetHead(event, brand, {
    logo,
    includeContacts,
    generatedAt: formatInZone(new Date(), event.timezone, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }),
    preparedBy: req.user.email,
    verifyUrl: sheet.sealCode ? `${base}/verify?code=${sheet.sealCode}` : null
  });
  return { pdf: await buildSheetPdf(head, sheet), people: sheet.people.length, head, brand: emailBrand(brand), fileName: `attendance-${event.slug}.pdf` };
}

async function shareableEvent(req, res) {
  const event = await findOwnEvent(req);
  if (!event) {
    res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    return null;
  }
  if (event.kind === 'DUTY_ROLL') {
    res.status(400).json({ ok: false, error: 'NOT_ATTENDANCE', message: 'A payment sheet is shared through its own approval steps, not as an attendance sheet.' });
    return null;
  }
  return event;
}

adminRouter.get('/events/:id/sheet.pdf', sheetPdfLimiter, ah(async (req, res) => {
  const event = await shareableEvent(req, res);
  if (!event) return;
  const includeContacts = req.query.contacts !== '0';
  const out = await sheetPdfFor(req, event, includeContacts);
  await writeAudit({
    actorId: req.user.id,
    action: 'EVENT_SHEET_PDF_CREATED',
    targetType: 'Event',
    targetId: event.id,
    metadata: { name: event.name, people: out.people, includeContacts },
    req
  });
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${out.fileName}"`, 'Cache-Control': 'no-store' });
  res.send(out.pdf);
}));

const SHARE_MAX_RECIPIENTS = 5;
adminRouter.post('/events/:id/share', sheetShareLimiter, ah(async (req, res) => {
  const event = await shareableEvent(req, res);
  if (!event) return;

  const raw = Array.isArray(req.body.emails) ? req.body.emails : [];
  const emails = [...new Set(raw.map((e) => normalizeEmail(e)).filter(Boolean))];
  if (!emails.length) return res.status(400).json({ ok: false, error: 'NO_RECIPIENT', message: 'Enter at least one email address to send it to.' });
  if (emails.length > SHARE_MAX_RECIPIENTS) {
    return res.status(400).json({ ok: false, error: 'TOO_MANY', message: `You can send it to up to ${SHARE_MAX_RECIPIENTS} people at a time.` });
  }
  const bad = emails.find((e) => !isValidEmailShape(e));
  if (bad) return res.status(400).json({ ok: false, error: 'BAD_EMAIL', message: `"${bad}" does not look like an email address.` });
  const note = String(req.body.note || '').trim().slice(0, 500);
  const includeContacts = req.body.includeContacts !== false;

  const out = await sheetPdfFor(req, event, includeContacts);
  // One message each, so nobody sees who else got it.
  const results = await Promise.allSettled(
    emails.map((to) => sendSheetEmail(to, { eventName: event.name, when: out.head.when, venue: out.head.venue, people: out.people, note, senderEmail: req.user.email, pdf: out.pdf, fileName: out.fileName }, out.brand))
  );
  const sent = emails.filter((_, i) => results[i].status === 'fulfilled');
  const failed = emails.filter((_, i) => results[i].status === 'rejected');
  if (sent.length) {
    await writeAudit({
      actorId: req.user.id,
      action: 'EVENT_SHEET_SHARED',
      targetType: 'Event',
      targetId: event.id,
      metadata: { name: event.name, via: 'email', people: out.people, includeContacts, recipients: sent, failedCount: failed.length },
      req
    });
  }
  if (!sent.length) {
    return res.status(502).json({ ok: false, error: 'SEND_FAILED', message: 'The email could not be sent just now. Download the PDF and send it yourself, or try again in a moment.' });
  }
  res.json({ ok: true, sent, failed });
}));

// Add people from an uploaded Excel/CSV list to an event, for the ones who attended but never used the
// sign-in sheet. One endpoint, two steps: without `apply` it only reads the file and says who would be
// added and who left out (nothing is written); with `apply: true` it does it. The file travels as base64
// in the JSON body, so the browser needs no multipart upload, and the confirm step simply sends it again
// rather than keeping server-side state between the two calls.
const IMPORT_MAX_BYTES = 1_400_000; // base64 of this fits the 2 MB JSON body limit
adminRouter.post('/events/:id/import', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  if (event.kind === 'DUTY_ROLL') {
    return res.status(400).json({ ok: false, error: 'NOT_ATTENDANCE', message: 'A payment sheet is filled by adding payees, not by importing a list.' });
  }
  // A sealed sheet has been printed and signed off; adding names after the fact would contradict it.
  if (await prisma.sheetSeal.count({ where: { eventId: event.id } })) {
    return res.status(409).json({ ok: false, error: 'SEALED', message: 'This sheet has been sealed, so it can no longer be changed.' });
  }

  const { fileName, data, dayId, apply } = req.body || {};
  const ext = /\.(xlsx|csv)$/i.exec(String(fileName || ''))?.[0].toLowerCase();
  if (!ext) return res.status(400).json({ ok: false, error: 'BAD_FILE', message: 'Choose an Excel (.xlsx) or CSV file.' });
  if (typeof data !== 'string' || !/^[A-Za-z0-9+/=\s]+$/.test(data)) {
    return res.status(400).json({ ok: false, error: 'BAD_FILE', message: 'That file could not be read.' });
  }
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.length > IMPORT_MAX_BYTES) {
    return res.status(400).json({ ok: false, error: 'BAD_FILE', message: 'That file is empty or too large (the limit is about 1 MB; split it in two).' });
  }

  let sheet;
  try {
    sheet = readSheetBuffer(bytes, ext);
  } catch {
    return res.status(400).json({ ok: false, error: 'BAD_FILE', message: 'That does not look like a valid Excel or CSV file. If it is an old .xls file, open it in Excel and save it as .xlsx.' });
  }
  const plan = await planImport(event.id, sheet, event);
  if (plan.error) return res.status(400).json({ ok: false, error: 'BAD_SHEET', message: plan.error });

  const days = await prisma.eventDay.findMany({ where: { eventId: event.id }, orderBy: { position: 'asc' }, select: { id: true, position: true, startAt: true } });
  const view = {
    columns: plan.columns,
    toAdd: plan.toAdd.map((r) => ({ rowNum: r.rowNum, name: r.name, organisation: r.organisation, email: r.email, phone: hasNoPhone(r.phoneNormalized) ? '' : r.phoneNormalized })),
    skipped: plan.skipped,
    notes: plan.notes,
    days: days.length > 1 ? days : []
  };
  if (!apply) return res.json({ ok: true, preview: view });

  let day = days.length === 1 ? days[0] : null;
  if (days.length > 1) {
    // "ALL": the list is of people who attended every day (the usual case for a workshop recorded afterwards).
    day = dayId === 'ALL' ? days : days.find((d) => d.id === dayId) || null;
    if (!day) return res.status(400).json({ ok: false, error: 'DAY_REQUIRED', message: 'This event runs over several days. Choose which day these people attended, or all of them.' });
  }
  // The organiser's confirmation that these people agreed to photos/video; the screen sends it ticked.
  const consent = req.body.consent !== false;
  const { added, failed } = await insertImport(event.id, day, plan.toAdd, { consent });
  if (added) {
    await writeAudit({
      actorId: req.user.id,
      action: 'EVENT_ATTENDANCE_IMPORTED',
      targetType: 'Event',
      targetId: event.id,
      metadata: { source: String(fileName).slice(0, 120), added, skipped: plan.skipped.length, failed: failed.length, photoVideoConsentConfirmed: consent, days: Array.isArray(day) ? 'all' : day ? day.position : 0 },
      req
    });
  }
  res.json({ ok: true, added, skipped: plan.skipped.length, failed });
}));

// On an edit, what the organiser chose about who may sign and which details are optional. A field the
// request leaves out keeps its current value; phone stops being optional the moment the event is invited only.
function detailRules(event, body) {
  if (event.kind === 'DUTY_ROLL') return {};
  const invitedOnly = typeof body.invitedOnly === 'boolean' ? body.invitedOnly : Boolean(event.invitedOnly);
  const optionalFields = cleanOptional(Array.isArray(body.optionalFields) ? body.optionalFields : event.optionalFields, invitedOnly);
  return { invitedOnly, optionalFields };
}

// The invited list: the people the organiser expects, who is signed and who is not yet. When the event is
// "invited only" a signature is accepted only from a phone number on this list (see public.js).
adminRouter.get('/events/:id/invitees', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const [invitees, signed] = await Promise.all([
    prisma.eventInvitee.findMany({ where: { eventId: event.id }, orderBy: [{ name: 'asc' }] }),
    prisma.attendance.findMany({ where: { eventId: event.id, status: { not: 'RETIRED' } }, select: { phoneNormalized: true } })
  ]);
  const has = new Set(signed.map((a) => a.phoneNormalized));
  const rows = invitees.map((i) => ({ id: i.id, name: i.name, organisation: i.organization, email: i.email, phone: i.phoneNormalized, signed: has.has(i.phoneNormalized) }));
  const invited = new Set(invitees.map((i) => i.phoneNormalized));
  res.json({
    ok: true,
    invitedOnly: Boolean(event.invitedOnly),
    invitees: rows,
    counts: { invited: rows.length, signed: rows.filter((r) => r.signed).length, uninvited: signed.filter((a) => !invited.has(a.phoneNormalized)).length }
  });
}));

adminRouter.post('/events/:id/invitees', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  if (event.kind === 'DUTY_ROLL') return res.status(400).json({ ok: false, error: 'NOT_ATTENDANCE', message: 'A payment sheet already has its own list of payees.' });
  const { fileName, data, apply } = req.body || {};
  const ext = /\.(xlsx|csv)$/i.exec(String(fileName || ''))?.[0].toLowerCase();
  if (!ext) return res.status(400).json({ ok: false, error: 'BAD_FILE', message: 'Choose an Excel (.xlsx) or CSV file.' });
  if (typeof data !== 'string' || !/^[A-Za-z0-9+/=\s]+$/.test(data)) return res.status(400).json({ ok: false, error: 'BAD_FILE', message: 'That file could not be read.' });
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.length > IMPORT_MAX_BYTES) return res.status(400).json({ ok: false, error: 'BAD_FILE', message: 'That file is empty or too large (the limit is about 1 MB; split it in two).' });
  let sheet;
  try { sheet = readSheetBuffer(bytes, ext); } catch {
    return res.status(400).json({ ok: false, error: 'BAD_FILE', message: 'That does not look like a valid Excel or CSV file. If it is an old .xls file, open it in Excel and save it as .xlsx.' });
  }
  const plan = await planInvitees(event.id, sheet);
  if (plan.error) return res.status(400).json({ ok: false, error: 'BAD_SHEET', message: plan.error });
  if (!apply) {
    return res.json({ ok: true, preview: { toAdd: plan.toAdd.map((r) => ({ rowNum: r.rowNum, name: r.name, organisation: r.organisation, phone: r.phoneNormalized })), skipped: plan.skipped } });
  }
  const { added, failed } = await insertInvitees(event.id, plan.toAdd);
  if (added) {
    await writeAudit({ actorId: req.user.id, action: 'EVENT_INVITEES_ADDED', targetType: 'Event', targetId: event.id, metadata: { source: String(fileName).slice(0, 120), added, skipped: plan.skipped.length, failed: failed.length }, req });
  }
  res.json({ ok: true, added, skipped: plan.skipped.length, failed });
}));

// Switch "only invited people can sign" on or off without re-saving the whole event. Turning it on takes phone
// off the optional list, since the number is how a person is matched.
adminRouter.patch('/events/:id/invite-rule', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  if (event.kind === 'DUTY_ROLL') return res.status(400).json({ ok: false, error: 'NOT_ATTENDANCE', message: 'A payment sheet already has its own list of payees.' });
  if (typeof req.body.invitedOnly !== 'boolean') return res.status(400).json({ ok: false, error: 'BAD_REQUEST' });
  if (req.body.invitedOnly && !(await prisma.eventInvitee.count({ where: { eventId: event.id } }))) {
    return res.status(409).json({ ok: false, error: 'NO_LIST', message: 'Add the people you expect first, otherwise nobody would be able to sign.' });
  }
  const rules = detailRules(event, { invitedOnly: req.body.invitedOnly });
  await prisma.event.update({ where: { id: event.id }, data: rules });
  await writeAudit({ actorId: req.user.id, action: 'EVENT_INVITE_RULE', targetType: 'Event', targetId: event.id, metadata: { invitedOnly: rules.invitedOnly }, req });
  res.json({ ok: true, ...rules });
}));
adminRouter.delete('/events/:id/invitees/:inviteeId', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const gone = await prisma.eventInvitee.deleteMany({ where: { id: req.params.inviteeId, eventId: event.id } });
  if (!gone.count) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  await writeAudit({ actorId: req.user.id, action: 'EVENT_INVITEE_REMOVED', targetType: 'Event', targetId: event.id, metadata: { inviteeId: req.params.inviteeId }, req });
  res.json({ ok: true });
}));

// Switching the live code on makes a secret for the event once; switching it off keeps the secret, so
// turning it on again does not matter. A payment sheet never uses it.
function liveFields(event, f) {
  if (event.kind === 'DUTY_ROLL') return {};
  return { liveCode: f.liveCode, ...(f.liveCode && !event.liveSecret ? { liveSecret: newSecret() } : {}) };
}
// Door scanning is a module the organisation can have switched off.
adminRouter.use(['/events/:id/days/:dayId/door-checkin', '/events/:id/door-checkins', '/events/:id/door-roster'], (req, res, next) => {
  if (hasModule(req.user.organisation, 'DOOR_SCAN')) return next();
  res.status(403).json({ ok: false, error: 'MODULE_OFF', message: 'Door scanning is not part of your organisation\'s plan.' });
});

// Rendered entirely on this server (the `qrcode` package, a local library
// with no network calls of its own) rather than by pointing an <img> at a
// third-party QR-rendering API -- the previous approach handed every
// event's real sign-in URL to api.qrserver.com on every view, which is
// exactly the kind of unnecessary third party this pilot otherwise avoids.
// PUBLIC_APP_URL is reused unchanged from the activation/reset-link
// construction elsewhere (auth.js, superadmin.js) rather than trusting
// anything from the request, so this can't be made to encode an arbitrary
// URL by a caller.
adminRouter.get('/events/:id/qr', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });

  // A payment sheet has its own signing page; everything else uses the attendance page.
  const page = event.kind === 'DUTY_ROLL' ? 'duty-sign' : 'attend';
  const url = `${await orgBaseUrl(event.organisationId)}/${page}?event=${encodeURIComponent(event.slug)}`;
  // The screen thumbnail is 180px; a printed poster asks for more so the code stays sharp when enlarged.
  const size = Math.min(2000, Math.max(180, parseInt(req.query.size, 10) || 180));
  const png = await QRCode.toBuffer(url, { width: size, margin: size > 180 ? 4 : 1, errorCorrectionLevel: 'M' });
  res.set('Content-Type', 'image/png');
  if (req.query.download === '1') res.set('Content-Disposition', `attachment; filename="${event.slug}-qr.png"`);
  res.set('Cache-Control', 'private, max-age=3600');
  res.send(png);
}));

// The live code screen: the sign-in link with the code of this minute in it, drawn as a QR. The page
// asks again before it changes, so what is on the projector is always one the server will accept.
adminRouter.get('/events/:id/live', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  if (!event.liveCode || !event.liveSecret) {
    return res.status(400).json({ ok: false, error: 'NOT_LIVE', message: 'The live code is not switched on for this event.' });
  }
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, ...(await livePayload(event)) });
}));

// Screens paired to the live code, so the code can be shown on several laptops around a venue without the
// organiser's password on any of them. A screen is added here (this gives a short pairing code), paired by
// typing that code on the laptop (routes/screen.js), and removed here when the event is over.
function publicScreen(s, now = Date.now()) {
  return {
    id: s.id,
    label: s.label,
    status: screenStatus(s, now),
    pairCode: s.pairCode && screenStatus(s, now) === 'WAITING' ? showPairCode(s.pairCode) : null,
    pairExpiresAt: s.pairExpiresAt,
    createdAt: s.createdAt,
    lastSeenAt: s.lastSeenAt
  };
}

adminRouter.get('/events/:id/screens', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const rows = await prisma.liveScreen.findMany({ where: { eventId: event.id, revokedAt: null }, orderBy: { createdAt: 'asc' } });
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, live: event.liveCode, max: MAX_SCREENS_PER_EVENT, screens: rows.map((s) => publicScreen(s)) });
}));

adminRouter.post('/events/:id/screens', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const refusal = screenRefusal(event);
  if (refusal) return res.status(409).json({ ok: false, ...refusal });

  const active = await prisma.liveScreen.count({ where: { eventId: event.id, revokedAt: null } });
  if (active >= MAX_SCREENS_PER_EVENT) {
    return res.status(409).json({ ok: false, error: 'SCREENS_FULL', message: `An event can have ${MAX_SCREENS_PER_EVENT} screens at once. Remove one first.` });
  }
  const label = cleanLabel(req.body.label, `Screen ${active + 1}`);
  const now = Date.now();
  let screen = null;
  // Six characters out of 31 will very rarely collide with another waiting code; try again if they do.
  for (let attempt = 0; attempt < 5 && !screen; attempt += 1) {
    try {
      screen = await prisma.liveScreen.create({
        data: { eventId: event.id, label, pairCode: newPairCode(), pairExpiresAt: new Date(now + PAIR_TTL_MS), createdById: req.user.id }
      });
    } catch (err) {
      if (!(err.code === 'P2002')) throw err;
    }
  }
  if (!screen) return res.status(503).json({ ok: false, error: 'TRY_AGAIN', message: 'Could not make a pairing code. Try again.' });
  await writeAudit({ actorId: req.user.id, action: 'LIVE_SCREEN_ADDED', targetType: 'Event', targetId: event.id, metadata: { label }, req });
  res.json({ ok: true, screen: publicScreen(screen, now) });
}));

// Gives a screen that is waiting a fresh pairing code, for when ten minutes passed before it was typed in.
adminRouter.post('/events/:id/screens/:screenId/code', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const screen = await prisma.liveScreen.findFirst({ where: { id: req.params.screenId, eventId: event.id, revokedAt: null, tokenHash: null } });
  if (!screen) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  let updated = null;
  for (let attempt = 0; attempt < 5 && !updated; attempt += 1) {
    try {
      updated = await prisma.liveScreen.update({ where: { id: screen.id }, data: { pairCode: newPairCode(), pairExpiresAt: new Date(Date.now() + PAIR_TTL_MS) } });
    } catch (err) {
      if (!(err.code === 'P2002')) throw err;
    }
  }
  if (!updated) return res.status(503).json({ ok: false, error: 'TRY_AGAIN', message: 'Could not make a pairing code. Try again.' });
  res.json({ ok: true, screen: publicScreen(updated) });
}));

// Removing a screen stops it at its next request, which is within five minutes.
adminRouter.delete('/events/:id/screens/:screenId', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const done = await prisma.liveScreen.updateMany({ where: { id: req.params.screenId, eventId: event.id, revokedAt: null }, data: { revokedAt: new Date(), pairCode: null, pairExpiresAt: null } });
  if (!done.count) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  await writeAudit({ actorId: req.user.id, action: 'LIVE_SCREEN_REMOVED', targetType: 'Event', targetId: event.id, req });
  res.json({ ok: true });
}));

adminRouter.delete('/events/:id/screens', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const done = await prisma.liveScreen.updateMany({ where: { eventId: event.id, revokedAt: null }, data: { revokedAt: new Date(), pairCode: null, pairExpiresAt: null } });
  await writeAudit({ actorId: req.user.id, action: 'LIVE_SCREENS_STOPPED', targetType: 'Event', targetId: event.id, metadata: { count: done.count }, req });
  res.json({ ok: true, removed: done.count });
}));
adminRouter.put('/events/:id', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });

  if (event.kind === 'DUTY_ROLL' && !sheetIsOpen(event)) {
    return res.status(409).json({ ok: false, error: 'SHEET_LOCKED', message: 'This payment sheet has been submitted and can no longer be edited.' });
  }

  const f = requireEventFields(req.body);
  const err = validateEventFields(f);
  if (err) return res.status(400).json(err);

  const sched = resolveSchedule(req.body, f);
  if (sched.error) return res.status(400).json({ ok: false, error: 'INVALID_DAYS', message: sched.error });
  let authority = null;
  if (event.kind === 'DUTY_ROLL') {
    const a = cleanAuthority(req.body);
    if (a.error) return res.status(400).json({ ok: false, error: 'AUTHORITY_REQUIRED', message: a.error });
    authority = a.value;
    const noPlace = sched.days.findIndex((d) => !d.place);
    if (noPlace !== -1) return res.status(400).json({ ok: false, error: 'PLACE_REQUIRED', message: `Say where the team works on day ${noPlace + 1}.` });
  }

  const letter = await pickLetterhead(req.user, req.body.letterheadUnitId);
  if (letter.error) return res.status(400).json({ ok: false, error: 'INVALID_LETTERHEAD', message: letter.error });

  // Days are matched by position. A day that disappears from the schedule
  // is only dropped if nobody signed it and no sheet was sealed for it --
  // otherwise those signatures would be lost from the record.
  const existingDays = await prisma.eventDay.findMany({
    where: { eventId: event.id },
    orderBy: { position: 'asc' },
    include: { _count: { select: { signatures: true, seals: true } } }
  });
  const dropped = existingDays.filter((d) => d.position > sched.days.length);
  const blocked = dropped.filter((d) => d._count.signatures > 0 || d._count.seals > 0);
  if (blocked.length) {
    const n = blocked.reduce((sum, d) => sum + d._count.signatures, 0);
    return res.status(409).json({
      ok: false,
      error: 'DAYS_HAVE_SIGNATURES',
      message: `Day ${blocked.map((d) => d.position).join(', ')} already has ${n} signature(s) or a sealed sheet, so it can't be removed. Keep those days in the schedule.`
    });
  }

  // Moving the start back to a day that has already begun (an event set up late). Allowed for a short way back,
  // with a reason, and never in a way that slides a day that already has signatures onto another date.
  const backdated = sched.startAt.getTime() < event.startAt.getTime() && sched.startAt.getTime() < Date.now();
  let backdateReason = null;
  if (backdated) {
    if (sched.startAt.getTime() < Date.now() - BACKDATE_MAX_DAYS * 86400000) {
      return res.status(400).json({ ok: false, error: 'BACKDATE_TOO_FAR', message: `The start can only be moved back up to ${BACKDATE_MAX_DAYS} days.` });
    }
    backdateReason = String(req.body.backdateReason || '').trim().slice(0, 300);
    if (backdateReason.length < 5) {
      return res.status(400).json({ ok: false, error: 'BACKDATE_REASON', message: 'Say why the start is being moved back.' });
    }
    const moved = existingDays.filter((d) => {
      const next = sched.days[d.position - 1];
      return d._count.signatures > 0 && (!next || Math.abs(next.startAt.getTime() - d.startAt.getTime()) > 12 * 3600000);
    });
    if (moved.length) {
      return res.status(409).json({ ok: false, error: 'DAYS_HAVE_SIGNATURES', message: `Day ${moved.map((d) => d.position).join(', ')} already has signatures, so moving the start back would shift them onto another date.` });
    }
  }

  const before = {
    name: event.name, description: event.description, startAt: event.startAt, endAt: event.endAt,
    timezone: event.timezone, locationType: event.locationType, address: event.address, meetingLink: event.meetingLink
  };
  const after = {
    name: f.name, description: f.description, startAt: sched.startAt, endAt: sched.endAt,
    timezone: f.timezone, locationType: f.locationType, address: f.address, meetingLink: f.meetingLink
  };
  // latitude/longitude are a full replace too (kept out of the audit
  // snapshot above since they're a derived precision detail, not
  // something a reviewer needs to see change) -- omitting them from the
  // update would leave a stale pin attached to whatever address used to
  // be here if this edit changed the address without re-picking a map
  // suggestion.
  const have = new Set(existingDays.map((d) => d.position));
  const updated = await prisma.$transaction(async (tx) => {
    if (dropped.length) await tx.eventDay.deleteMany({ where: { id: { in: dropped.map((d) => d.id) } } });
    for (const [i, d] of sched.days.entries()) {
      const position = i + 1;
      if (have.has(position)) {
        await tx.eventDay.updateMany({ where: { eventId: event.id, position }, data: { startAt: d.startAt, endAt: d.endAt, place: d.place } });
      } else {
        await tx.eventDay.create({ data: { eventId: event.id, position, startAt: d.startAt, endAt: d.endAt, place: d.place } });
      }
    }
    return tx.event.update({
      where: { id: event.id },
      data: { ...after, latitude: f.latitude, longitude: f.longitude, geoCheck: f.geoCheck, geoRadiusM: f.geoRadiusM, ...liveFields(event, f), ...detailRules(event, req.body), certificatesEnabled: event.kind === 'DUTY_ROLL' ? false : f.certificatesEnabled, ...(authority || {}), ...(letter.value !== undefined ? { letterheadUnitId: letter.value } : {}) }
    });
  });
  await writeAudit({
    actorId: req.user.id,
    action: 'EVENT_UPDATE',
    targetType: 'Event',
    targetId: event.id,
    metadata: { before, after, ...(backdated ? { backdated: true, backdateReason } : {}) },
    req
  });

  res.json({ ok: true, event: publicEvent(updated) });
}));

adminRouter.delete('/events/:id', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });

  // Soft-delete the event by setting deletedAt to the current timestamp.
  await prisma.event.update({ where: { id: event.id }, data: { deletedAt: new Date() } });
  await writeAudit({ actorId: req.user.id, action: 'EVENT_DELETE', targetType: 'Event', targetId: event.id, metadata: { name: event.name }, req });

  res.json({ ok: true });
}));

function attendanceRow(r) {
  return {
    id: r.id,
    timestamp: r.createdAt,
    name: r.name,
    org: r.organization,
    email: r.email,
    phone: r.phone,
    signature: r.signature,
    status: r.status,
    statusReason: r.statusReason,
    statusAt: r.statusAt,
    photoVideoConsent: r.photoVideoConsent,
    signedDays: (r.daySignatures || []).map((s) => ({ dayId: s.dayId, signedAt: s.signedAt, method: s.method }))
  };
}

// Returns the attendance rows for a given event, in chronological order.
adminRouter.get('/events/:id/attendance', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });

  const [attendance, days] = await Promise.all([
    prisma.attendance.findMany({
      where: { eventId: event.id },
      orderBy: { createdAt: 'asc' },
      include: { daySignatures: { select: { dayId: true, signedAt: true, method: true } } }
    }),
    prisma.eventDay.findMany({ where: { eventId: event.id }, orderBy: { position: 'asc' } })
  ]);
  await writeAudit({
    actorId: req.user.id,
    action: 'EVENT_ATTENDANCE_EXPORTED',
    targetType: 'Event',
    targetId: event.id,
    metadata: { name: event.name, rowCount: attendance.length },
    req
  });

  res.json({
    ok: true,
    event: publicEvent(event),
    days: days.map((d) => ({ id: d.id, position: d.position, startAt: d.startAt, endAt: d.endAt })),
    rows: attendance.map(attendanceRow)
  });
}));

// Only the event's own admin can seal, the same ownership rule as every
// other write on an event. Sealing is optional: an unsealed sheet prints
// and exports exactly as before.
adminRouter.post('/events/:id/days/:dayId/seal', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });

  const day = await prisma.eventDay.findFirst({ where: { id: req.params.dayId, eventId: event.id } });
  if (!day) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });

  const snapshot = await buildDaySnapshot(event, day);
  const digest = digestOf(snapshot);
  const code = newSealCode();
  const seal = await prisma.sheetSeal.create({
    data: { id: code, eventId: event.id, dayId: day.id, digest, snapshot, sealedById: req.user.id }
  });
  await writeAudit({
    actorId: req.user.id,
    action: 'SHEET_SEALED',
    targetType: 'SheetSeal',
    targetId: code,
    metadata: { digest, eventId: event.id, dayId: day.id, rowCount: snapshot.rows.length },
    req
  });

  res.json({
    ok: true,
    code,
    digest,
    sealedAt: seal.createdAt,
    verifyUrl: `${await orgBaseUrl(event.organisationId)}/verify?code=${code}`
  });
}));

// Seals every day of the event as one sheet with one code, the way the printed
// multi-day sheet reads. The per-day route above stays for older callers.
// Lets the organiser reopen a day whose signing window has closed, for a
// limited time, e.g. when the network was down at the venue. Always audited.
adminRouter.post('/events/:id/days/:dayId/reopen', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  if (event.kind === 'DUTY_ROLL' && !sheetIsOpen(event)) {
    return res.status(409).json({ ok: false, error: 'SHEET_LOCKED', message: 'This payment sheet has been submitted, so a day cannot be reopened. Ask the authorising officer to return it first.' });
  }
  const day = await prisma.eventDay.findFirst({ where: { id: req.params.dayId, eventId: event.id } });
  if (!day) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });

  const hours = Math.min(REOPEN_MAX_HOURS, Math.max(1, Math.round(Number(req.body.hours)) || REOPEN_DEFAULT_HOURS));
  const reopenedUntil = new Date(Date.now() + hours * 60 * 60 * 1000);
  const updated = await prisma.eventDay.update({ where: { id: day.id }, data: { reopenedUntil } });
  await writeAudit({
    actorId: req.user.id, action: 'DAY_REOPENED', targetType: 'EventDay', targetId: day.id,
    metadata: { eventId: event.id, position: day.position, hours, reopenedUntil }, req
  });
  res.json({ ok: true, reopenedUntil, closesAt: dayClosesAt(updated) });
}));

// Seals every day of the event as one record and writes it to the audit chain.
// Shared by the plain "Seal & print" route and by claim-pack approval.
export async function sealWholeEvent(event, req) {
  const days = await prisma.eventDay.findMany({ where: { eventId: event.id }, orderBy: { position: 'asc' } });
  if (!days.length) return null;
  const snapshot = await buildEventSnapshot(event, days);
  const digest = digestOf(snapshot);
  const code = newSealCode();
  const seal = await prisma.sheetSeal.create({
    data: { id: code, eventId: event.id, dayId: null, digest, snapshot, sealedById: req.user.id }
  });
  await writeAudit({
    actorId: req.user.id,
    action: 'SHEET_SEALED',
    targetType: 'SheetSeal',
    targetId: code,
    metadata: { digest, eventId: event.id, scope: 'EVENT', dayCount: days.length, rowCount: snapshot.days[0].rows.length },
    req
  });
  return {
    code,
    digest,
    dayCount: days.length,
    sealedAt: seal.createdAt,
    verifyUrl: `${await orgBaseUrl(event.organisationId)}/verify?code=${code}`
  };
}

adminRouter.post('/events/:id/seal', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const sealed = await sealWholeEvent(event, req);
  if (!sealed) return res.status(400).json({ ok: false, error: 'NO_DAYS', message: 'This event has no day to seal.' });
  res.json({ ok: true, ...sealed });
}));

// --- Claim pack: the attendance record in a form a finance office or auditor
// can check, with an integrity report and a recorded approval. ---
// Names and phone numbers leave the system here, exactly as they do in an
// export, so generating one is audited the same way.
adminRouter.get('/events/:id/claim-pack', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });

  const data = await loadClaimPackData(event);
  const [seal, approval] = await Promise.all([
    prisma.sheetSeal.findFirst({ where: { eventId: event.id, dayId: null }, orderBy: { createdAt: 'desc' } }),
    prisma.auditLog.findFirst({ where: { action: 'CLAIM_PACK_APPROVED', targetType: 'Event', targetId: event.id }, orderBy: { createdAt: 'desc' } })
  ]);
  await writeAudit({
    actorId: req.user.id,
    action: 'CLAIM_PACK_GENERATED',
    targetType: 'Event',
    targetId: event.id,
    metadata: { name: event.name, rowCount: data.people.length },
    req
  });

  res.json({
    ok: true,
    event: { ...publicEvent(event), county: event.county },
    days: data.days.map((d) => ({ id: d.id, position: d.position, startAt: d.startAt, endAt: d.endAt })),
    matrix: data.matrix,
    findings: data.findings,
    retiredCount: data.retiredCount,
    seal: seal ? { code: seal.id, sealedAt: seal.createdAt, verifyUrl: `${await orgBaseUrl(event.organisationId)}/verify?code=${seal.id}` } : null,
    approval: approval
      ? { by: approval.actorEmail, at: approval.createdAt, note: approval.metadata?.note || '', sealCode: approval.metadata?.sealCode || null }
      : null
  });
}));

// Approving seals the record and writes who approved it, when, and what the
// integrity report said at that moment. Review items must be acknowledged: the
// approver is saying they looked, so the log can show it.
adminRouter.post('/events/:id/claim-pack/approve', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });

  const data = await loadClaimPackData(event);
  const review = data.findings.filter((f) => f.severity === 'review').length;
  const notes = data.findings.length - review;
  if (!data.people.length) return res.status(400).json({ ok: false, error: 'EMPTY', message: 'There is nobody on this event yet, so there is nothing to approve.' });
  if (review > 0 && req.body.acknowledge !== true) {
    return res.status(400).json({ ok: false, error: 'REVIEW_REQUIRED', message: `Tick the box to confirm you have reviewed the ${review} item${review === 1 ? '' : 's'} flagged for review.` });
  }

  const sealed = await sealWholeEvent(event, req);
  if (!sealed) return res.status(400).json({ ok: false, error: 'NO_DAYS', message: 'This event has no day to seal.' });
  const note = String(req.body.note || '').trim().slice(0, 500);
  await writeAudit({
    actorId: req.user.id,
    action: 'CLAIM_PACK_APPROVED',
    targetType: 'Event',
    targetId: event.id,
    metadata: { sealCode: sealed.code, note, review, notes, people: data.people.length, acknowledged: review > 0 },
    req
  });
  res.json({ ok: true, code: sealed.code, sealedAt: sealed.sealedAt, verifyUrl: sealed.verifyUrl });
}));

// Counts only: how many signed each day, by how, and how many are missing.
// Feeds the dashboard's day-by-day chart.
adminRouter.get('/events/:id/days-summary', ah(async (req, res) => {
  const event = await findOwnEvent(req);
  if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const [days, groups, registered] = await Promise.all([
    prisma.eventDay.findMany({ where: { eventId: event.id }, orderBy: { position: 'asc' } }),
    prisma.sessionSignature.groupBy({
      by: ['dayId', 'method'],
      where: { day: { eventId: event.id }, attendance: { status: { not: 'RETIRED' } } },
      _count: { _all: true }
    }),
    prisma.attendance.count({ where: { eventId: event.id, status: { not: 'RETIRED' } } })
  ]);
  res.json({ ok: true, registered, days: summarizeDays(days, groups, registered) });
}));

// Door check-in: the organiser scans an attendee's personal pass and the day is
// recorded as method DOOR with a "scanned" stamp in place of a drawn signature.
// Only the event's own admin can do this, and every one is audited. Idempotent
// per person per day. The scan time is the moment of the scan, which for a
// phone that was offline is earlier than the moment it reached the server.
async function doorCheckInOne({ event, day, attendee, scannedAt, req }) {
  const who = { name: attendee.name, organization: attendee.organization };
  if (attendee.status === 'RETIRED') return { ok: false, error: 'RETIRED', message: `${attendee.name} has been retired from this event.` };

  const existing = await prisma.sessionSignature.findUnique({ where: { attendanceId_dayId: { attendanceId: attendee.id, dayId: day.id } } });
  if (existing) return { ok: true, duplicate: true, ...who };

  let sig;
  try {
    sig = await prisma.sessionSignature.create({
      data: {
        attendanceId: attendee.id,
        dayId: day.id,
        method: 'DOOR',
        signedAt: scannedAt,
        signature: doorStampDataUri(clockInZone(scannedAt, event.timezone))
      }
    });
  } catch (err) {
    if (err?.code === 'P2002') return { ok: true, duplicate: true, ...who };
    throw err;
  }
  await writeAudit({
    actorId: req.user.id,
    action: 'DAY_CHECKIN_DOOR',
    targetType: 'Attendance',
    targetId: attendee.id,
    metadata: { eventId: event.id, dayId: day.id, position: day.position, scannedAt, offline: Date.now() - scannedAt.getTime() > 60 * 1000 },
    req
  });
  notifyDaySigned(attendee, event, day, sig);
  return { ok: true, ...who };
}

adminRouter.post(
  '/events/:id/days/:dayId/door-checkin',
  ah(async (req, res) => {
    const event = await findOwnEvent(req);
    if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    const day = await prisma.eventDay.findFirst({ where: { id: req.params.dayId, eventId: event.id } });
    if (!day) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });

    const when = sanitizeScanTime(req.body.scannedAt);
    if (!when.ok) return res.json({ ok: false, error: when.error, message: 'That scan is more than a week old and was not recorded.' });

    const index = indexByIdHash(await prisma.attendance.findMany({ where: { eventId: event.id } }));
    const attendee = resolveAttendee(index, { clientId: req.body.clientId, idHash: req.body.idHash });
    if (!attendee) return res.json({ ok: false, error: 'NOT_FOUND', message: 'That pass does not belong to this event.' });

    res.json(await doorCheckInOne({ event, day, attendee, scannedAt: when.at, req }));
  })
);

// Syncs a queue of scans made while offline. Each scan is judged on its own and
// answered in the same order, so one bad scan never blocks the rest.
const MAX_BATCH_SCANS = 200;
adminRouter.post(
  '/events/:id/door-checkins',
  ah(async (req, res) => {
    const event = await findOwnEvent(req);
    if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    const scans = Array.isArray(req.body.scans) ? req.body.scans.slice(0, MAX_BATCH_SCANS) : [];

    const [days, attendance] = await Promise.all([
      prisma.eventDay.findMany({ where: { eventId: event.id } }),
      prisma.attendance.findMany({ where: { eventId: event.id } })
    ]);
    const dayById = new Map(days.map((d) => [d.id, d]));
    const index = indexByIdHash(attendance);

    const results = [];
    for (const scan of scans) {
      const day = dayById.get(String(scan.dayId || ''));
      const when = sanitizeScanTime(scan.scannedAt);
      const attendee = resolveAttendee(index, { idHash: scan.idHash });
      if (!day) results.push({ ok: false, error: 'UNKNOWN_DAY', message: 'That day is no longer part of this event.' });
      else if (!when.ok) results.push({ ok: false, error: when.error, message: 'More than a week old, so it was not recorded.' });
      else if (!attendee) results.push({ ok: false, error: 'NOT_FOUND', message: 'That pass does not belong to this event.' });
      else results.push(await doorCheckInOne({ event, day, attendee, scannedAt: when.at, req }));
    }
    res.json({ ok: true, results });
  })
);

// The guest list for scanning without signal: each person by the fingerprint of
// their pass (never the pass itself), with the days they are already in for.
// Admin only and audited, since names leave the server.
adminRouter.get(
  '/events/:id/door-roster',
  ah(async (req, res) => {
    const event = await findOwnEvent(req);
    if (!event) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    const [days, attendance] = await Promise.all([
      prisma.eventDay.findMany({ where: { eventId: event.id }, orderBy: { position: 'asc' } }),
      prisma.attendance.findMany({
        where: { eventId: event.id, status: { not: 'RETIRED' } },
        include: { daySignatures: { select: { dayId: true } } }
      })
    ]);
    await writeAudit({
      actorId: req.user.id,
      action: 'DOOR_ROSTER_DOWNLOADED',
      targetType: 'Event',
      targetId: event.id,
      metadata: { name: event.name, rowCount: attendance.length },
      req
    });
    res.json({
      ok: true,
      savedAt: new Date().toISOString(),
      days: days.map((d) => ({ id: d.id, position: d.position, startAt: d.startAt, endAt: d.endAt })),
      people: attendance.map((a) => ({
        h: sha256Hex(a.clientId),
        name: a.name,
        organization: a.organization || '',
        signedDayIds: a.daySignatures.map((s) => s.dayId)
      }))
    });
  })
);

adminRouter.get('/audit', ah(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 25));

  const [total, entries] = await Promise.all([
    prisma.auditLog.count({ where: { actorId: req.user.id } }),
    prisma.auditLog.findMany({
      where: { actorId: req.user.id },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize
    })
  ]);

  res.json({ ok: true, entries, total, page, pageSize });
}));
