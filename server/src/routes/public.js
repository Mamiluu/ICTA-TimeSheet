// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { Router } from 'express';
import { Prisma } from '@prisma/client';
import QRCode from 'qrcode';
import { prisma } from '../lib/prisma.js';
import { normalizePhone, normalizeEmail, isValidEmailShape } from '../lib/normalize.js';
import { findLookalike, markLookalikes, whatChanged } from '../lib/lookalike.js';
import { phoneProblem } from '../lib/phoneCheck.js';
import { properName } from '../lib/personName.js';
import { loadOrganisationCanon } from '../lib/organisationCanon.js';
import { attendanceLimiter, checkInLimiter, liveCodeLimiter } from '../middleware/rateLimit.js';
import { ah } from '../lib/asyncHandler.js';
import { SIGNATURE_REQUEST_TTL_MS, EVENT_LINK_VISIBILITY_MS } from '../lib/constants.js';
import { randomToken, hashToken } from '../lib/tokens.js';
import { writeAudit, verifyChain } from '../lib/audit.js';
import { sendAttendanceConfirmationEmail } from '../lib/mailer.js';
import { logger } from '../lib/logger.js';
import { setOrgCookie, ORG_COOKIE_NAME } from '../lib/session.js';
import { resolveBrand, DEFAULT_ORG_SLUG, monogramSvg, brandFromOrg, brandForEvent, emailBrand } from '../lib/brand.js';
import { dayIsOpen, dayOpensAt, dayClosesAt, ensureFirstDay, pickSigningDay, anchorDayFor, withCatchUp, eventLinkClosesAt } from '../lib/days.js';
import { geoStatusFor } from '../lib/geo.js';
import { liveCheck, makeProof, shortCodeIsValid, LIVE_REFUSAL } from '../lib/liveCode.js';
import { maskName } from '../lib/mask.js';
import { isOptional, noPhoneKey, hasNoPhone, noContactProblem } from '../lib/requiredFields.js';
import { certificateEligible, loadCertificateSnapshot, certificateStillHolds, publicCertificateView } from '../lib/certificate.js';
import { canAccessKind, dayStatus, STAGE_LABEL } from '../lib/duty.js';
import { moduleOn, orgPlanFor } from '../lib/orgPlan.js';
import { attendeeCap } from '../lib/plans.js';
import { orgBaseUrl } from '../lib/tenantHost.js';
import { newSealCode, SEAL_CODE_PATTERN, buildDaySnapshot, buildEventSnapshot, summarizeSnapshot, digestOf } from '../lib/seal.js';

// Fire-and-forget, same discipline as writeAudit's own .catch(() => {})
// below: a Brevo outage or a malformed address must never fail the
// attendee's actual sign-in, which already succeeded by the time this
// runs. Every county's events flow through this one route, so this is the
// only place this needs wiring up, not per-admin config.
// day (an EventDay plus the event's total day count) is passed for a
// multi-day event so the receipt says which day was recorded.
function sendConfirmationIfEmailed(row, event, day, dayCount, recordedAt) {
  if (!row.email || !isValidEmailShape(row.email)) return;
  Promise.all([brandForEvent(event), orgBaseUrl(event.organisationId)])
    .then(([brand, base]) =>
      sendAttendanceConfirmationEmail(
        row.email,
        {
    name: row.name,
    eventName: event.name,
    eventDescription: event.description,
    startAt: day ? day.startAt : event.startAt,
    endAt: day ? day.endAt : event.endAt,
    dayPosition: day ? day.position : undefined,
    dayCount,
    passUrl: dayCount > 1 ? `${base}/attend?event=${encodeURIComponent(event.slug)}&pass=${encodeURIComponent(row.clientId)}` : undefined,
    timezone: event.timezone,
    locationType: event.locationType,
    address: event.address,
    meetingLink: event.meetingLink,
    county: event.county,
    recordId: row.id,
    recordedAt: recordedAt || row.createdAt
        },
        emailBrand(brand)
      )
    )
    .catch((err) => logger.error('attendance confirmation email failed', { stack: err.stack }));
}

export const publicRouter = Router();

// The client already refuses to let a visitor save a blank canvas (see the
// hasInk latch in index.html's signature modal), but that is a UX guard
// running in a browser we don't control -- a stale cached copy of the page,
// a direct API call, or any future client that skips it would otherwise
// still get a row written with signature: ''. This is the actual
// enforcement boundary: reject anything that isn't a real drawn signature,
// regardless of what submitted it.
export function isBlankSignature(signature) {
  const s = String(signature || '').trim();
  return !s || s.length < 100 || !s.startsWith('data:image/');
}

// Same enforcement-boundary reasoning as isBlankSignature above: the
// client already disables Submit until the attendee has picked "Yes" or
// "No" (see the consent radio pair in index.html), but that's a UX guard
// running in a browser we don't control. This is what actually stops a
// row from ever being created or edited with consent left unanswered --
// true/false is a real answer either way, anything else (missing,
// omitted, a stray string) is rejected outright. null only ever exists on
// rows that predate this column (see the schema.prisma comment); no live
// submission can produce one.
export function isValidConsentAnswer(value) {
  return typeof value === 'boolean';
}

// Name, organization and a well-formed email are required on every entry,
// same as the sign-in form enforces client-side. Returns the first missing
// field's label, or null when all are present.
export function missingAttendeeField(body, event = {}) {
  if (!String(body.name || '').trim()) return 'name';
  if (!String(body.org || '').trim() && !isOptional(event, 'org')) return 'organization';
  // A blank email is fine where the organiser made it optional, but one that is typed must still be an address.
  const email = String(body.email || '').trim();
  if (email ? !isValidEmailShape(email) : !isOptional(event, 'email')) return 'email address';
  return null;
}

// Reads the phone number off a sign-in. Where the organiser made it optional, a blank is allowed (the row then
// carries a one-off marker, so the one-person-one-phone rule still holds for everyone who did give one). On an
// invited-only event the number must be on the list, unless someone who runs the event is typing it in or the
// person is only re-saving the number they already signed with. `existing` is the row being edited, if any.
// Returns { phone, phoneNormalized } or { refusal } with the JSON to send back.
async function readPhoneFor(event, req, body, existing) {
  const typed = String(body.phone || '').trim();
  if (!typed && isOptional(event, 'phone')) {
    return { phone: '', phoneNormalized: existing && hasNoPhone(existing.phoneNormalized) ? existing.phoneNormalized : noPhoneKey() };
  }
  const issue = phoneProblem(typed);
  if (issue) return { refusal: { ok: false, error: 'INVALID_PHONE', message: issue.message } };
  const phoneNormalized = normalizePhone(typed);
  if (event.invitedOnly && !canManageEvent(req.user, event) && !(existing && existing.phoneNormalized === phoneNormalized)) {
    const invited = await prisma.eventInvitee.findUnique({ where: { eventId_phoneNormalized: { eventId: event.id, phoneNormalized } }, select: { id: true } });
    if (!invited) {
      return { refusal: { ok: false, error: 'NOT_ON_LIST', message: 'That phone number is not on the invited list for this event. Use the number you registered with, or ask the organiser.' } };
    }
  }
  return { phone: typed, phoneNormalized };
}

// Refuses a sign-in or edit that looks like someone already on the sheet (see lib/lookalike.js).
// Returns the JSON to send back, or null to carry on. A visitor is told only that a close match exists,
// never whose or which detail: the roster is sealed from visitors, and naming the person or the field
// would let anyone probe who attended. The organiser who manages the event is told who, and may confirm
// it is a different person (confirmSimilar) -- a visitor cannot, and is told to ask the organiser.
async function lookalikeRefusal(event, req, candidate, exceptId, confirmSimilar) {
  const rows = await prisma.attendance.findMany({
    where: { eventId: event.id, status: { not: 'RETIRED' } },
    select: { id: true, name: true, organization: true, email: true, emailNormalized: true, phoneNormalized: true, status: true }
  });
  const hit = findLookalike(candidate, rows, exceptId);
  if (!hit) return null;
  const manage = canManageEvent(req.user, event);
  // Only a close-but-not-identical match can be confirmed as "a different person"; the same inbox or the
  // same phone number cannot, which is the rule the database holds for exact repeats.
  if (manage && confirmSimilar && hit.level === 'LIKELY') return null;
  if (manage) {
    const who = hit.row.name + (hit.row.organization ? ` (${hit.row.organization})` : '');
    const changed = whatChanged(hit.level, candidate, hit.row);
    const how = hit.level === 'SAME_MAILBOX'
      ? 'the same email inbox' + (changed === 'NEW_PHONE' ? ', with a different phone number from the one on file (a new or second phone)' : '')
      : hit.level === 'SAME_PHONE'
        ? 'the same phone number' + (changed === 'NEW_EMAIL' ? ', with a different email from the one on file' : '')
        : hit.reasons && hit.reasons.includes('organisation')
          ? 'the same name and the same organisation, with a different phone number or email (the same person signing a second time)'
          : 'the same name with a phone number or email that is almost identical';
    return { ok: false, error: 'LOOKALIKE', canOverride: hit.level === 'LIKELY', message: `This looks like ${who}, who is already on the sheet: ${how}. If it is the same person, do not add them again.` };
  }
  // A member of the public is told only THAT they are already registered and what to do next, never who,
  // never which other phone or email is on file. That stays true however the details were typed.
  const next = ' If that was you, open the pass link or QR code that was emailed to you after you first signed in, and sign your day from there. No pass? Ask the organiser to record your day. If you are a different person, ask the organiser to add you.';
  if (hit.level === 'SAME_PHONE') {
    return { ok: false, error: 'ALREADY_REGISTERED', reason: 'PHONE', message: 'This phone number is already registered for this event, so this entry was not added.' + next };
  }
  if (hit.level === 'SAME_MAILBOX') {
    return { ok: false, error: 'ALREADY_REGISTERED', reason: 'EMAIL', message: 'This email address is already registered for this event, so this entry was not added.' + next };
  }
  if (hit.reasons && hit.reasons.includes('organisation') && hit.reasons.length === 1) {
    return {
      ok: false,
      error: 'LOOKALIKE',
      reason: 'SAME_NAME_ORG',
      message: 'Someone with the same name and organisation has already signed in for this event, so this entry was not added. If that was you, even with another phone number or email, you are already recorded: open the pass link or QR code that was emailed to you. If you are a different person with the same name, ask the organiser to add you.'
    };
  }
  return {
    ok: false,
    error: 'LOOKALIKE',
    reason: 'SIMILAR',
    message: 'Someone with a very similar name and almost identical contact details has already signed in for this event, so this entry was not added. Check the phone number and email for a typo.' + next
  };
}

function publicRow(r) {
  return {
    id: r.id,
    timestamp: r.createdAt,
    name: r.name,
    org: r.organization,
    email: r.email,
    phone: r.phone,
    signature: r.signature,
    hasPendingSignatureRequest: !!r.signatureRequestTokenHash,
    signedDayIds: (r.daySignatures || []).map((s) => s.dayId),
    daySignatures: (r.daySignatures || []).map((s) => ({ dayId: s.dayId, signature: s.signature, method: s.method, geoStatus: s.geoStatus || null })),
    status: r.status,
    statusReason: r.statusReason,
    statusAt: r.statusAt,
    photoVideoConsent: r.photoVideoConsent
  };
}

// Same shape as publicRow, but for the one endpoint (my-attendance below)
// where echoing clientId back is safe: the caller had to already know it to
// ask the question in the first place, so this never teaches anyone
// anything they didn't already know about their own row.
function ownRow(r) {
  return { ...publicRow(r), clientId: r.clientId };
}

// Anchored to the event's own `endAt`, not createdAt -- an admin routinely
// creates an event days or weeks ahead of when it actually happens, and
// anchoring to creation time would let the window lapse before the event
// even took place. The link is still open for sign-ins from the moment
// the event is created (no lower bound), it just keeps counting the
// close-by point from the event's actual end time, not from whenever the
// admin happened to set it up.
// (An event recorded after it took place gets a few days from its creation instead; see eventLinkClosesAt.)
function linkClosesAt(event) {
  return eventLinkClosesAt(event, EVENT_LINK_VISIBILITY_MS);
}

function isLinkExpired(event) {
  return Date.now() > linkClosesAt(event).getTime();
}

// Shared by both the expired and the normal branch of GET /events/:slug
// below, so the two never drift into showing a different field set for
// the same event depending on whether its link happens to still be open.
// An event on the live code takes a signature only with a code from the screen at the venue (or the
// proof one earned) in the request. The people who run the event are not asked: they are not the
// ones the code is there to check, and the organiser's own device may be the one showing it.
function liveRefusal(event, req) {
  if (!event.liveCode || canManageEvent(req.user, event)) return null;
  const c = liveCheck(event, { key: req.body && req.body.liveKey, proof: req.body && req.body.liveProof });
  if (c.ok) return null;
  return { ok: false, error: 'LIVE_CODE_REQUIRED', state: c.state, message: LIVE_REFUSAL[c.state] || LIVE_REFUSAL.MISSING };
}
// What to store about where a signer was, for an event that checks location. Nothing for one that does not.
function geoFields(event, location) {
  const g = geoStatusFor(event, location);
  return g ? { geoStatus: g.status, geoDistanceM: g.distanceM } : {};
}

// For the sign-in page: is a code from the screen needed, and did this visit bring a good one. A good
// code is swapped for a proof that outlasts it, so a slow form does not fail at the last step.
function liveStateFor(event, k) {
  if (!event.liveCode) return undefined;
  const c = liveCheck(event, { key: typeof k === 'string' ? k : '' });
  if (!c.ok) return { required: true, ok: false, state: c.state };
  const p = makeProof(event.liveSecret, event.id);
  return { required: true, ok: true, proof: p.proof, proofExpiresAt: p.expiresAt };
}
function publicEventMeta(event) {
  return {
    id: event.slug,
    name: event.name,
    description: event.description,
    startAt: event.startAt,
    endAt: event.endAt,
    timezone: event.timezone,
    locationType: event.locationType,
    address: event.address,
    latitude: event.latitude,
    longitude: event.longitude,
    meetingLink: event.meetingLink,
    certificatesEnabled: event.certificatesEnabled,
    // Tells the sign in page to ask the phone where it is. The pin itself is not what decides anything.
    geoCheck: Boolean(event.geoCheck),
    // Tells the page that signing needs the code on the screen at the venue.
    liveCode: Boolean(event.liveCode),
    // Only people on the organiser's list can sign, and which details the organiser decided are optional.
    invitedOnly: Boolean(event.invitedOnly),
    optionalFields: ['phone', 'email', 'org'].filter((f) => isOptional(event, f)),
    kind: event.kind
  };
}

// This route has no requireRole guard -- the sheet itself is meant to be
// readable by anyone holding the event link/QR, the same way a physical
// clipboard sitting at a venue is readable by anyone standing there.
// req.user is still populated when a session cookie is present (see
// attachUser in index.js, mounted ahead of every router), so it costs
// nothing to also tell a legitimately logged-in admin "you manage this
// one" -- purely to reveal the on-page kiosk convenience tools (add a row
// on someone's behalf, clear local drafts). Export/print for the record
// are deliberately NOT unlocked here; those go through the audited
// /api/admin/events/:id/attendance path from the admin's own dashboard.
function canManageEvent(user, event) {
  if (!user) return false;
  // A department super admin manages their own department's events only.
  // (and the units beneath it: a directorate's super admin also manages its divisions' events).
  if (user.role === 'SUPER_ADMIN') return !!event.departmentId && (user.scopeDepartmentIds || [user.departmentId]).includes(event.departmentId);
  // County alone isn't enough now that a county can have multiple active
  // admins (see the per-county cap migration, which lets Nairobi run up to
  // 3) -- without also checking ownerId here, any of that county's admins
  // could manage every other one's events, not just their own.
  return user.role === 'COUNTY_ADMIN' && user.county === event.county && event.ownerId === user.id && canAccessKind(user, event.kind);
}

// How the page asking looks: the organisation's name, letterhead, accent colour and
// logo address. Whose it is comes from the page (?org=, ?event=, ?code=) or the person
// signed in. No auth guard: this is what is already printed on the sign-in page for
// anyone at the venue to read.
publicRouter.get('/branding', ah(async (req, res) => {
  res.set('Cache-Control', 'no-cache');
  // A session that began before the loading screen learned to read the organisation cookie gets it here.
  if (req.user && req.user.organisation && req.cookies[ORG_COOKIE_NAME] !== req.user.organisation.slug) setOrgCookie(res, req.user.organisation.slug);
  // viaHost: the person arrived on an organisation's own web address, so its look is the right one
  // for the log in page. Anywhere else the platform's own name belongs there.
  res.json({ ok: true, viaHost: Boolean(req.hostOrg), ...(await resolveBrand(req)) });
}));

// An organisation's logo: the image it uploaded, ICT Authority's own file when it
// has not uploaded one, or a plain monogram in its accent colour. Public by nature.
publicRouter.get('/org-logo/:slug', ah(async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase().slice(0, 60);
  const org = await prisma.organisation.findUnique({ where: { slug }, include: { logo: true } });
  if (!org) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  res.set('X-Content-Type-Options', 'nosniff');
  if (org.logo) {
    res.set('Content-Type', org.logo.mime);
    res.set('Cache-Control', 'public, max-age=86400');
    return res.send(Buffer.from(org.logo.data));
  }
  if (org.slug === DEFAULT_ORG_SLUG) return res.redirect(302, '/assets/icta_logo_cropped.png');
  res.set('Content-Type', 'image/svg+xml; charset=utf-8');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  res.set('Cache-Control', 'public, max-age=3600');
  res.send(monogramSvg(brandFromOrg(org).orgName, org.accentColor));
}));

// A unit's own logo (a division or programme). Public by nature, like the organisation's.
publicRouter.get('/unit-logo/:id', ah(async (req, res) => {
  const logo = await prisma.departmentLogo.findUnique({ where: { departmentId: String(req.params.id || '').slice(0, 64) } });
  if (!logo) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Type', logo.mime);
  res.set('Cache-Control', 'public, max-age=86400');
  res.send(Buffer.from(logo.data));
}));

publicRouter.get('/events/:slug', ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt) return res.json({ ok: false, error: 'Event not found' });

  // ?kiosk=1 is an explicit, one-way downgrade: even a genuine admin
  // session sees this exact link exactly the way an anonymous attendee
  // would. It exists for the physical-device case a pure link/session
  // model can't cover -- an organizer's own laptop, still logged in,
  // handed to a walk-in to type their own row. Without this, that shared
  // device would render the full roster from the admin's own privileged
  // session regardless of how sealed the link is for everyone else. The
  // admin dashboard hands out this exact URL as a distinct "Kiosk link" --
  // see admin.html -- so the choice to use it is deliberate, not a trap
  // toggled by a stray query string on the normal link.
  const kiosk = req.query.kiosk === '1' || req.query.kiosk === 'true';
  const cap = attendeeCap(await orgPlanFor(event.organisationId));
  const manage = kiosk ? false : canManageEvent(req.user, event);

  // The public sign-in link closes after EVENT_LINK_VISIBILITY_MS -- for anyone who
  // isn't the owning admin (including a kiosk-forced view, since that's
  // still meant for a walk-in attendee, not the organizer). The owning
  // admin's own dashboard tools (Open/Export CSV/Print) all still work
  // past this: Export/Print go through the separate, always-open
  // /api/admin/events/:id/attendance route, and Open re-hits this same
  // route with a real admin session, which `manage` above already lets
  // through.
  if (!manage && isLinkExpired(event)) {
    return res.json({
      ok: true,
      event: publicEventMeta(event),
      expired: true,
      rows: [],
      submittedCount: 0,
      capacity: cap,
      canManage: false
    });
  }

  // The roster itself is sealed: a plain visitor holding the event
  // link/QR only ever learns the event details and how many people have
  // signed in so far -- never who else signed in. Only a session that
  // genuinely manages this event (its own county admin, or a super admin --
  // see canManageEvent above) gets the full roster, the same way the old
  // paper clipboard was only ever handed to a stranger, never left with
  // them. Each visitor's own row is recovered separately via
  // POST /events/:slug/my-attendance, keyed by the clientId only their own
  // browser knows.
  // A retired row (duplicate, fraudulent entry, etc.) no longer occupies a
  // seat -- it stays in the roster for the owning admin (manage=true, see
  // below) but doesn't count toward the capacity a plain visitor sees.
  const [submittedCount, attendance, days] = await Promise.all([
    prisma.attendance.count({ where: { eventId: event.id, status: { not: 'RETIRED' } } }),
    manage
      ? prisma.attendance.findMany({
          where: { eventId: event.id },
          orderBy: { createdAt: 'asc' },
          include: { daySignatures: { select: { dayId: true, signature: true, method: true, geoStatus: true } } }
        })
      : Promise.resolve([]),
    prisma.eventDay.findMany({ where: { eventId: event.id }, orderBy: { position: 'asc' } })
  ]);

  res.json({
    ok: true,
    event: publicEventMeta(event),
    days: withCatchUp(days, event).map((d) => ({
      id: d.id,
      position: d.position,
      startAt: d.startAt,
      endAt: d.endAt,
      place: d.place,
      opensAt: dayOpensAt(d),
      closesAt: dayClosesAt(d),
      open: dayIsOpen(d)
    })),
    // For the organiser only (a visitor gets no rows at all): a row that looks like someone who signed in
    // earlier is marked with who, so a repeat that slipped in before the check existed is easy to find.
    rows: (() => {
      const marks = markLookalikes(attendance);
      return attendance.map((r) => {
        const m = marks.get(r.id);
        return m ? { ...publicRow(r), possibleDuplicateOf: { id: m.row.id, name: m.row.name, sure: m.level !== 'LIKELY', changed: whatChanged(m.level, r, m.row) } } : publicRow(r);
      });
    })(),
    live: manage ? undefined : liveStateFor(event, req.query.k),
    submittedCount,
    capacity: cap,
    canManage: manage,
    // Deliberately narrower than canManage: a county admin can still view
    // the full roster and use the kiosk convenience tools for their own
    // event, but correcting an attendee's own submitted details (see the
    // admin-edit endpoint below) is reserved for a super admin only.
    canEditAttendance: manage && req.user.role === 'SUPER_ADMIN',
    // Lets the attendee page give a "closing soon" heads-up in the last
    // stretch of the window -- not sensitive (it's the event's own date
    // plus the fixed public window, see linkClosesAt above), and never
    // sent once already expired (that branch returns above instead).
    linkClosesAt: linkClosesAt(event)
  });
}));

// What a person on a payment sheet needs to sign: the engagement name and each
// day with its date, place and whether signing is open. No names, no counts.
publicRouter.get('/duty/:slug', ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt || event.kind !== 'DUTY_ROLL') return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const days = await prisma.eventDay.findMany({ where: { eventId: event.id }, orderBy: { position: 'asc' } });
  res.json({
    ok: true,
    event: { name: event.name, description: event.description, timezone: event.timezone },
    days: days.map((d) => ({ id: d.id, position: d.position, startAt: d.startAt, endAt: d.endAt, place: d.place, open: dayIsOpen(d), status: dayStatus(d, false) }))
  });
}));

// A person on a payment sheet looking at their own days, and raising a question about
// one. Same proof as signing: the phone number they were registered with. The answer
// is days and status only, never a rate or an amount.
async function findDutyPayee(req) {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt || event.kind !== 'DUTY_ROLL') return { status: 404, body: { ok: false, error: 'NOT_FOUND' } };
  const phoneNormalized = normalizePhone(String(req.body.phone || ''));
  if (!phoneNormalized) return { status: 200, body: { ok: false, error: 'INVALID_PHONE', message: 'Enter a valid phone number. Outside Kenya, start with + and the country code.' } };
  const attendee = await prisma.attendance.findUnique({
    where: { eventId_phoneNormalized: { eventId: event.id, phoneNormalized } },
    include: { dutyPayee: true, daySignatures: { select: { dayId: true } } }
  });
  if (!attendee || attendee.status === 'RETIRED' || !attendee.dutyPayee) {
    return { status: 200, body: { ok: false, error: 'NOT_REGISTERED', message: 'We could not find that number on this sheet.' } };
  }
  return { event, attendee };
}

publicRouter.post('/duty/:slug/mine', checkInLimiter, ah(async (req, res) => {
  const found = await findDutyPayee(req);
  if (found.body) return res.status(found.status).json(found.body);
  const { event, attendee } = found;
  const [days, queries] = await Promise.all([
    prisma.eventDay.findMany({ where: { eventId: event.id }, orderBy: { position: 'asc' } }),
    prisma.dutyQuery.findMany({ where: { payeeId: attendee.dutyPayee.id }, orderBy: { createdAt: 'desc' } })
  ]);
  const signed = new Set(attendee.daySignatures.map((s) => s.dayId));
  res.json({
    ok: true,
    maskedName: maskName(attendee.name),
    stage: event.dutyStage,
    stageLabel: STAGE_LABEL[event.dutyStage],
    days: days.map((d) => ({ id: d.id, position: d.position, startAt: d.startAt, place: d.place, status: dayStatus(d, signed.has(d.id)) })),
    queries: queries.map((q) => ({ dayId: q.dayId, message: q.message, status: q.status, response: q.response }))
  });
}));

publicRouter.post('/duty/:slug/query', checkInLimiter, ah(async (req, res) => {
  const found = await findDutyPayee(req);
  if (found.body) return res.status(found.status).json(found.body);
  const { event, attendee } = found;
  if (event.dutyStage !== 'OPEN' && event.dutyStage !== 'SUBMITTED') {
    return res.json({ ok: false, error: 'TOO_LATE', message: 'This sheet has already been certified. Speak to the organiser.' });
  }
  const day = await prisma.eventDay.findFirst({ where: { id: String(req.body.dayId || ''), eventId: event.id } });
  if (!day) return res.json({ ok: false, error: 'UNKNOWN_DAY', message: 'That day is not part of this sheet.' });
  const signed = attendee.daySignatures.some((s) => s.dayId === day.id);
  if (dayStatus(day, signed) !== 'ABSENT') return res.json({ ok: false, error: 'NOT_DISPUTABLE', message: 'Only a day that closed without your signature can be queried.' });
  const message = String(req.body.message || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (message.length < 5) return res.json({ ok: false, error: 'MESSAGE_REQUIRED', message: 'Say in a few words what happened on that day.' });
  const already = await prisma.dutyQuery.count({ where: { payeeId: attendee.dutyPayee.id, dayId: day.id, status: 'OPEN' } });
  if (already) return res.json({ ok: false, error: 'ALREADY_RAISED', message: 'You already have a question open for that day.' });

  const q = await prisma.dutyQuery.create({ data: { eventId: event.id, payeeId: attendee.dutyPayee.id, dayId: day.id, message } });
  await writeAudit({ actorId: null, action: 'DUTY_QUERY_RAISED', targetType: 'Attendance', targetId: attendee.id, metadata: { eventId: event.id, position: day.position, queryId: q.id }, req, organisationId: event.organisationId }).catch(() => {});
  res.json({ ok: true });
}));

// Lets whoever manages this event (see canManageEvent above) generate a
// one-time link for a specific row that's missing a signature -- e.g. rows
// 154/168, submitted before the server enforced a real signature -- so the
// attendee can add it themselves from their own device. Gated the same way
// the roster GET above is (inline canManageEvent check against the event's
// county, rather than requireRole + the adminRouter's id-keyed routes)
// because the caller only knows this event by slug, same as everything
// else on this page.
publicRouter.post('/events/:slug/attendance/:rowId/request-signature', attendanceLimiter, ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt) return res.json({ ok: false, error: 'Event not found' });
  if (!canManageEvent(req.user, event)) return res.status(403).json({ ok: false, error: 'FORBIDDEN' });

  const row = await prisma.attendance.findFirst({ where: { id: req.params.rowId, eventId: event.id } });
  if (!row) return res.json({ ok: false, error: 'NOT_FOUND' });

  const raw = randomToken();
  const expiresAt = new Date(Date.now() + SIGNATURE_REQUEST_TTL_MS);
  await prisma.attendance.update({
    where: { id: row.id },
    data: { signatureRequestTokenHash: hashToken(raw), signatureRequestExpiresAt: expiresAt }
  });
  await writeAudit({ actorId: req.user.id, action: 'SIGNATURE_REQUESTED', targetType: 'Attendance', targetId: row.id, metadata: { name: row.name, eventId: event.id }, req }).catch(() => {});

  res.json({
    ok: true,
    link: `${await orgBaseUrl(event.organisationId)}/sign?token=${encodeURIComponent(raw)}`,
    expiresAt
  });
}));

// Public check of a printed sheet's seal. Returns only counts and times, never
// names, phones, emails or signatures: the printout is in circulation, and
// the full record stays behind the admin's own session. Three separate
// checks, because each can fail independently: the stored snapshot still
// matches its digest, the audit entry for the seal is still intact, and the
// live data has or hasn't changed since sealing (a change is normal, not a
// failure, so it is reported as a note).
publicRouter.get('/seals/:code', attendanceLimiter, ah(async (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  if (!SEAL_CODE_PATTERN.test(code)) return res.json({ ok: false, error: 'NOT_FOUND' });

  const seal = await prisma.sheetSeal.findUnique({
    where: { id: code },
    include: { event: true, day: true }
  });
  if (!seal) return res.json({ ok: false, error: 'NOT_FOUND' });

  const auditEntry = await prisma.auditLog.findFirst({
    where: { action: 'SHEET_SEALED', targetType: 'SheetSeal', targetId: seal.id }
  });
  // A whole-event seal has no single day; compare against every day as it is
  // now, so a change on any day shows as "changed since sealed".
  const live = seal.day
    ? await buildDaySnapshot(seal.event, seal.day)
    : await buildEventSnapshot(seal.event, await prisma.eventDay.findMany({ where: { eventId: seal.eventId } }));
  const summary = summarizeSnapshot(seal.snapshot);

  res.json({
    ok: true,
    sealedAt: seal.createdAt,
    eventName: seal.event.name,
    scope: summary.scope,
    days: summary.days,
    dayCount: summary.days.length,
    dayPosition: seal.day ? seal.day.position : null,
    rowCount: summary.days[0].rowCount,
    signedCount: summary.days.reduce((n, d) => n + d.signedCount, 0),
    recordMatchesSeal: digestOf(seal.snapshot) === seal.digest,
    auditTrailIntact: !!auditEntry && verifyChain([auditEntry])[0],
    changedSinceSealed: digestOf(live) !== seal.digest
  });
}));

publicRouter.get('/seals/:code/qr', attendanceLimiter, ah(async (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  if (!SEAL_CODE_PATTERN.test(code)) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const seal = await prisma.sheetSeal.findUnique({ where: { id: code }, select: { id: true, event: { select: { organisationId: true } } } });
  if (!seal) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });

  const png = await QRCode.toBuffer(`${await orgBaseUrl(seal.event.organisationId)}/verify?code=${code}`, { width: 120, margin: 1 });
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'public, max-age=86400');
  res.send(png);
}));

// --- Certificates of attendance ---
// An attendee issues their own once the event's last day is over. clientId is
// the same proof of ownership as everywhere else. Issuing again with nothing
// changed returns the same code; signing another day afterwards produces a
// new one, and the earlier one stays valid for what it said.
publicRouter.post('/events/:slug/certificate', attendanceLimiter, ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt) return res.json({ ok: false, error: 'Unknown event' });

  const clientId = String(req.body.clientId || '');
  const attendee = clientId
    ? await prisma.attendance.findUnique({ where: { eventId_clientId: { eventId: event.id, clientId } } })
    : null;
  if (!attendee) return res.json({ ok: false, error: 'NOT_FOUND', message: 'Open this page on the device you signed in on, or use your personal pass link.' });
  if (attendee.status === 'RETIRED') return res.json({ ok: false, error: 'RETIRED', message: 'This entry has been retired, so no certificate can be issued.' });
  if (!event.certificatesEnabled || !(await moduleOn(event.organisationId, 'CERTIFICATES'))) return res.json({ ok: false, error: 'DISABLED', message: 'The organiser has not enabled certificates for this event.' });

  const { days, snapshot } = await loadCertificateSnapshot(event, attendee);
  if (!certificateEligible(event, days)) {
    return res.json({ ok: false, error: 'NOT_YET', message: 'Certificates open once the last day of the event has ended.' });
  }
  if (!snapshot.days.length) return res.json({ ok: false, error: 'NO_DAYS', message: 'There is no signed day on this entry to certify.' });

  const digest = digestOf(snapshot);
  let cert = await prisma.attendanceCertificate.findUnique({ where: { attendanceId_digest: { attendanceId: attendee.id, digest } } });
  if (!cert) {
    cert = await prisma.attendanceCertificate.create({
      data: { id: newSealCode(), attendanceId: attendee.id, eventId: event.id, digest, snapshot }
    });
    await writeAudit({
      actorId: null, action: 'CERTIFICATE_ISSUED', targetType: 'AttendanceCertificate', targetId: cert.id,
      metadata: { digest, eventId: event.id, attendanceId: attendee.id, days: snapshot.days.length }, req, organisationId: event.organisationId
    }).catch(() => {});
  }
  res.json({ ok: true, code: cert.id });
}));

// Public check of a certificate. Shows what the certificate itself says (name,
// organisation, event, days) because the holder shares it on purpose, and
// never phone, email, signatures or ids. Status is judged against the live
// record: VALID, CHANGED (a listed day is no longer signed), WITHDRAWN (the
// entry was retired) or TAMPERED (the stored certificate no longer matches
// its own digest).
publicRouter.get('/certificates/:code', attendanceLimiter, ah(async (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  if (!SEAL_CODE_PATTERN.test(code)) return res.json({ ok: false, error: 'NOT_FOUND' });
  const cert = await prisma.attendanceCertificate.findUnique({ where: { id: code }, include: { event: true, attendance: true } });
  if (!cert) return res.json({ ok: false, error: 'NOT_FOUND' });

  const auditEntry = await prisma.auditLog.findFirst({ where: { action: 'CERTIFICATE_ISSUED', targetType: 'AttendanceCertificate', targetId: cert.id } });
  const recordMatches = digestOf(cert.snapshot) === cert.digest;
  const { snapshot: live } = await loadCertificateSnapshot(cert.event, cert.attendance);

  let status = 'VALID';
  if (!recordMatches) status = 'TAMPERED';
  else if (cert.attendance.status === 'RETIRED') status = 'WITHDRAWN';
  else if (!certificateStillHolds(cert.snapshot, live)) status = 'CHANGED';

  res.json({
    ok: true,
    code: cert.id,
    status,
    issuedAt: cert.issuedAt,
    auditTrailIntact: !!auditEntry && verifyChain([auditEntry])[0],
    certificate: publicCertificateView(cert.snapshot)
  });
}));

publicRouter.get('/certificates/:code/qr', attendanceLimiter, ah(async (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  if (!SEAL_CODE_PATTERN.test(code)) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const cert = await prisma.attendanceCertificate.findUnique({ where: { id: code }, select: { id: true, event: { select: { organisationId: true } } } });
  if (!cert) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const png = await QRCode.toBuffer(`${await orgBaseUrl(cert.event.organisationId)}/certificate?code=${code}`, { width: 240, margin: 1 });
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'public, max-age=86400');
  res.send(png);
}));
// Lets a visitor's own device recover exactly its own row(s) -- and nobody
// else's -- after a reload, refresh, or revisit. clientIds are random
// UUIDs generated client-side at submit time and never echoed back to any
// *other* visitor (see publicRow above), so presenting one back here is
// proof of authorship, not a lookup key anyone could guess or enumerate.
publicRouter.post('/events/:slug/my-attendance', attendanceLimiter, ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt) return res.json({ ok: false, error: 'Unknown event' });

  const clientIds = Array.isArray(req.body.clientIds)
    ? [...new Set(req.body.clientIds.map(String).filter(Boolean))].slice(0, 25)
    : [];
  if (!clientIds.length) return res.json({ ok: true, rows: [] });

  const rows = await prisma.attendance.findMany({
    where: { eventId: event.id, clientId: { in: clientIds } },
    include: { daySignatures: { select: { dayId: true, signature: true, method: true, geoStatus: true } } }
  });
  res.json({ ok: true, rows: rows.map(ownRow) });
}));

// Trades the six digits read off the live code screen for a proof, for people who cannot scan it.
publicRouter.post('/events/:slug/live-code', liveCodeLimiter, ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt || !event.liveCode || !event.liveSecret) return res.json({ ok: false, error: 'NOT_LIVE', message: 'This event does not use a live code.' });
  if (!shortCodeIsValid(event.liveSecret, event.id, req.body && req.body.code)) {
    return res.json({ ok: false, error: 'BAD_CODE', message: 'That code is not right, or it has changed. Read the new one from the screen and try again.' });
  }
  const p = makeProof(event.liveSecret, event.id);
  res.json({ ok: true, proof: p.proof, proofExpiresAt: p.expiresAt });
}));

// "Is this number on the list?" for an invited-only event, asked as the person finishes typing it. The answer is
// the person's own name with all but the first letter of each word hidden, enough to recognise themselves and
// not enough for someone who typed another person's number to learn whose it is.
publicRouter.post('/events/:slug/invitee-check', attendanceLimiter, ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt || !event.invitedOnly) return res.json({ ok: true, required: false });
  const phoneNormalized = normalizePhone(String(req.body.phone || ''));
  if (!phoneNormalized) return res.json({ ok: true, required: true, onList: false });
  const invitee = await prisma.eventInvitee.findUnique({ where: { eventId_phoneNormalized: { eventId: event.id, phoneNormalized } }, select: { name: true } });
  res.json({ ok: true, required: true, onList: Boolean(invitee), maskedName: invitee ? maskName(invitee.name) : undefined });
}));

publicRouter.post('/events/:slug/attendance', attendanceLimiter, ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt) return res.json({ ok: false, error: 'Unknown event' });
  // A duty roll is a closed list: only people the organiser added can sign, so
  // nobody can register themselves onto a payment sheet.
  if (event.kind === 'DUTY_ROLL') {
    return res.json({ ok: false, error: 'CLOSED_ROSTER', message: 'This is a payment sheet for a named list of people. Ask the organiser to add you.' });
  }
  // Mirrors the GET route's cutoff: the client already hides the form once
  // GET reports expired, this is the backstop against calling the API
  // directly. Applied to every submitter, including the owning admin's own
  // "add a row on someone's behalf" kiosk tool -- once the window closes,
  // the roster is final and further changes belong on the admin dashboard,
  // not the public link.
  if (isLinkExpired(event)) {
    return res.json({ ok: false, error: 'LINK_EXPIRED', message: 'Sign-in for this event has closed.' });
  }

  const live = liveRefusal(event, req);
  if (live) return res.json(live);

  const clientId = String(req.body.clientId || '');
  const got = await readPhoneFor(event, req, req.body, null);
  if (got.refusal) return res.json(got.refusal);
  const { phone, phoneNormalized } = got;
  const missing = missingAttendeeField(req.body, event);
  if (missing) return res.json({ ok: false, error: 'MISSING_FIELD', message: `Please provide your ${missing}.` });
  const noContact = noContactProblem(event, { phone, email: req.body.email });
  if (noContact) return res.json({ ok: false, error: 'MISSING_CONTACT', message: noContact });
  if (isBlankSignature(req.body.signature)) {
    return res.json({ ok: false, error: 'MISSING_SIGNATURE', message: 'A signature is required — please draw it before submitting.' });
  }
  if (!isValidConsentAnswer(req.body.photoVideoConsent)) {
    return res.json({ ok: false, error: 'MISSING_CONSENT', message: 'Please indicate whether you consent to being photographed/recorded before submitting.' });
  }
  const emailNormalized = normalizeEmail(req.body.email);

  // Idempotency guard first: if this exact submission (by client-generated
  // id) already made it in -- e.g. the first request succeeded but the
  // response was lost on a flaky connection and the client retried --
  // return the existing row instead of creating a duplicate.
  if (clientId) {
    const existing = await prisma.attendance.findUnique({
      where: { eventId_clientId: { eventId: event.id, clientId } }
    });
    if (existing) return res.json({ ok: true, id: existing.id, duplicate: true });
  }

  // A soft pilot-scale ceiling, not a security invariant like the county
  // admin cap -- a count-then-insert check is good enough here. Worst case
  // under a flood of simultaneous submissions right at the boundary is a
  // handful of rows past 500, not a broken guarantee. Retired rows are
  // excluded so retiring a duplicate/fraudulent entry frees its seat.
  const attendeeCount = await prisma.attendance.count({ where: { eventId: event.id, status: { not: 'RETIRED' } } });
  const cap = attendeeCap(await orgPlanFor(event.organisationId));
  if (attendeeCount >= cap) {
    return res.json({ ok: false, error: 'EVENT_FULL', message: 'This event has reached its maximum of ' + cap + ' attendees.' });
  }

  // The same person again with one detail changed (a phone digit, an email letter, a Gmail dot) passes the
  // exact-match rule below, so look for a close match before saving. See lib/lookalike.js.
  const lookalike = await lookalikeRefusal(event, req, { name: req.body.name, organization: req.body.org, email: req.body.email, emailNormalized, phoneNormalized }, null, req.body.confirmSimilar === true);
  if (lookalike) return res.json(lookalike);

  // A new person signs the day they actually arrived on, not always day 1.
  await ensureFirstDay(event);
  const allDays = withCatchUp(await prisma.eventDay.findMany({ where: { eventId: event.id }, orderBy: { position: 'asc' } }), event);
  const signature = String(req.body.signature || '');
  // Several days at once: an event recorded after it took place has every day open together, and the
  // person was there for more than one. Each day carries its own signature; only days that are open
  // right now can be signed, and a day can appear once.
  let signingDays = [{ day: pickSigningDay(allDays), signature }];
  if (Array.isArray(req.body.daySigns) && req.body.daySigns.length) {
    const byId = new Map(allDays.map((d) => [d.id, d]));
    const seen = new Set();
    const picked = [];
    for (const s of req.body.daySigns.slice(0, 31)) {
      const d = byId.get(String(s && s.dayId));
      const sig = String((s && s.signature) || '');
      if (!d || seen.has(d.id) || !dayIsOpen(d) || isBlankSignature(sig)) continue;
      seen.add(d.id);
      picked.push({ day: d, signature: sig });
    }
    if (!picked.length) return res.json({ ok: false, error: 'DAY_NOT_OPEN', message: 'Signing for those days is not open right now.' });
    signingDays = picked;
  }

  try {
    const row = await prisma.attendance.create({
      data: {
        eventId: event.id,
        clientId: clientId || undefined,
        name: properName(req.body.name),
        organization: (await loadOrganisationCanon(event.id))(req.body.org) || null,
        email: emailNormalized, // always stored lowercase
        emailNormalized,
        phone,
        phoneNormalized,
        signature,
        photoVideoConsent: req.body.photoVideoConsent,
        daySignatures: { create: signingDays.map((s) => ({ dayId: s.day.id, signature: s.signature, ...geoFields(event, req.body.location) })) }
      }
    });
    const dayCount = await prisma.eventDay.count({ where: { eventId: event.id } });
    // One receipt naming the day, or, for several at once, the whole span.
    sendConfirmationIfEmailed(row, event, signingDays.length > 1 ? null : signingDays[0].day, dayCount);
    return res.json({ ok: true, id: row.id });
  } catch (err) {
    // One phone/email = one attendee per event, enforced by the DB unique
    // constraints below rather than a racy read-then-check -- two devices
    // submitting the same phone number at nearly the same instant both
    // attempt the insert, Postgres guarantees exactly one wins.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target || '');
      if (target.includes('clientId')) {
        const existing = await prisma.attendance.findUnique({ where: { eventId_clientId: { eventId: event.id, clientId } } });
        if (existing) return res.json({ ok: true, id: existing.id, duplicate: true });
      }
      return res.json({ ok: false, error: 'ALREADY_REGISTERED', reason: target.includes('email') ? 'EMAIL' : 'PHONE', message: `This ${target.includes('email') ? 'email address' : 'phone number'} is already registered for this event, so this entry was not added. If that was you, open the pass link or QR code that was emailed to you after you first signed in. No pass? Ask the organiser to record your day.` });
    }
    throw err;
  }
}));

// Signs a later day of a multi-day event. Same clientId proof as the
// self-edit route below: only the device that made the first sign-in can add
// signatures to that person's row. Only this route is windowed; the first
// sign-in above stays open for as long as the event link is.
publicRouter.post('/events/:slug/days/:dayId/signatures', attendanceLimiter, ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt) return res.json({ ok: false, error: 'Unknown event' });
  if (isLinkExpired(event)) {
    return res.json({ ok: false, error: 'LINK_EXPIRED', message: 'Sign-in for this event has closed.' });
  }

  const dayRow = await prisma.eventDay.findFirst({ where: { id: req.params.dayId, eventId: event.id } });
  if (!dayRow) return res.json({ ok: false, error: 'UNKNOWN_DAY', message: 'That day is not part of this event.' });
  const day = withCatchUp([dayRow], event)[0];
  const live = liveRefusal(event, req);
  if (live) return res.json(live);

  const clientId = String(req.body.clientId || '');
  const attendee = clientId
    ? await prisma.attendance.findUnique({ where: { eventId_clientId: { eventId: event.id, clientId } } })
    : null;
  if (!attendee) {
    return res.json({ ok: false, error: 'NOT_FOUND', message: 'Sign in from the device you used on the first day to sign other days.' });
  }
  if (attendee.status === 'RETIRED') {
    return res.json({ ok: false, error: 'RETIRED', message: 'This entry has been retired and can no longer sign.' });
  }

  if (isBlankSignature(req.body.signature)) {
    return res.json({ ok: false, error: 'MISSING_SIGNATURE', message: 'A signature is required — please draw it before submitting.' });
  }
  if (!dayIsOpen(day)) {
    return res.json({
      ok: false,
      error: 'DAY_NOT_OPEN',
      message: 'Signing for this day is not open right now.',
      opensAt: dayOpensAt(day),
      closesAt: dayClosesAt(day)
    });
  }

  const existing = await prisma.sessionSignature.findUnique({
    where: { attendanceId_dayId: { attendanceId: attendee.id, dayId: day.id } }
  });
  if (existing) return res.json({ ok: true, id: existing.id, duplicate: true });

  try {
    const sig = await prisma.sessionSignature.create({
      data: { attendanceId: attendee.id, dayId: day.id, signature: String(req.body.signature), ...geoFields(event, req.body.location) }
    });
    notifyDaySigned(attendee, event, day, sig);
    return res.json({ ok: true, id: sig.id });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return res.json({ ok: true, duplicate: true });
    }
    throw err;
  }
}));

// Renders the QR for an attendee's own pass link. POST so the secret id never
// lands in a URL, an access log or a referrer. Whoever holds the clientId
// already holds the pass, so this reveals nothing new.
publicRouter.post('/events/:slug/pass-qr', attendanceLimiter, ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const clientId = String(req.body.clientId || '');
  const row = clientId ? await prisma.attendance.findUnique({ where: { eventId_clientId: { eventId: event.id, clientId } }, select: { id: true } }) : null;
  if (!row) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
  const url = `${await orgBaseUrl(event.organisationId)}/attend?event=${encodeURIComponent(event.slug)}&pass=${encodeURIComponent(clientId)}`;
  const png = await QRCode.toBuffer(url, { width: 220, margin: 1 });
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'no-store');
  res.send(png);
}));
// Emails the attendee a receipt naming the day just recorded. Fire-and-forget
// like the first sign-in's receipt: the signature is already saved.
export async function notifyDaySigned(attendee, event, day, sig) {
  const dayCount = await prisma.eventDay.count({ where: { eventId: event.id } });
  sendConfirmationIfEmailed(attendee, event, day, dayCount, sig.signedAt);
}

// Looks a registered attendee up by phone for a later day, for someone whose
// device doesn't hold their first sign-in. Answers with a masked name only,
// never anything else about the row, so a stranger who types someone else's
// number learns nothing useful. A miss and a retired row look the same.
async function findForPhoneCheckIn(req) {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt) return { error: { ok: false, error: 'Unknown event' } };
  if (isLinkExpired(event)) return { error: { ok: false, error: 'LINK_EXPIRED', message: 'Sign-in for this event has closed.' } };
  // Signing a day by phone number is done by the organiser, from their own sheet, for the person in front
  // of them. It is not open to the public, so a phone number typed by a stranger can never reach a name.
  if (!canManageEvent(req.user, event)) {
    return { error: { ok: false, error: 'FORBIDDEN', message: 'Ask the organiser to record this day for you.' } };
  }

  // A submitted payment sheet no longer takes signatures.
  if (event.kind === 'DUTY_ROLL' && event.dutyStage !== 'OPEN') {
    return { error: { ok: false, error: 'SHEET_SUBMITTED', message: 'This payment sheet has been submitted, so signing is closed. Contact the organiser.' } };
  }
  const dayRow = await prisma.eventDay.findFirst({ where: { id: req.params.dayId, eventId: event.id } });
  if (!dayRow) return { error: { ok: false, error: 'UNKNOWN_DAY', message: 'That day is not part of this event.' } };
  const day = withCatchUp([dayRow], event)[0];
  const live = liveRefusal(event, req);
  if (live) return { error: live };
  if (!dayIsOpen(day)) {
    return { error: { ok: false, error: 'DAY_NOT_OPEN', message: 'Signing for this day is not open right now.', opensAt: dayOpensAt(day), closesAt: dayClosesAt(day) } };
  }

  const phoneNormalized = normalizePhone(String(req.body.phone || ''));
  if (!phoneNormalized) return { error: { ok: false, error: 'INVALID_PHONE', message: 'Enter a valid phone number. Outside Kenya, start with + and the country code.' } };

  const attendee = await prisma.attendance.findUnique({ where: { eventId_phoneNormalized: { eventId: event.id, phoneNormalized } } });
  if (!attendee || attendee.status === 'RETIRED') {
    return { error: { ok: false, error: 'NOT_REGISTERED', message: 'We could not find that number on this event. Use the number you registered with on the first day.' } };
  }
  return { event, day, attendee };
}

publicRouter.post('/events/:slug/days/:dayId/lookup', checkInLimiter, ah(async (req, res) => {
  const found = await findForPhoneCheckIn(req);
  if (found.error) return res.json(found.error);
  const already = await prisma.sessionSignature.findUnique({
    where: { attendanceId_dayId: { attendanceId: found.attendee.id, dayId: found.day.id } }
  });
  res.json({ ok: true, maskedName: maskName(found.attendee.name), alreadySigned: !!already });
}));

// Signs a day from any device by registered phone number. Weaker proof than
// the device-bound route above, so the signature is stored with method PHONE,
// the admin sheet marks it, and the audit trail records it.
publicRouter.post('/events/:slug/days/:dayId/check-in', checkInLimiter, ah(async (req, res) => {
  const found = await findForPhoneCheckIn(req);
  if (found.error) return res.json(found.error);
  const { event, day, attendee } = found;
  if (isBlankSignature(req.body.signature)) {
    return res.json({ ok: false, error: 'MISSING_SIGNATURE', message: 'A signature is required — please draw it before submitting.' });
  }
  const existing = await prisma.sessionSignature.findUnique({
    where: { attendanceId_dayId: { attendanceId: attendee.id, dayId: day.id } }
  });
  if (existing) return res.json({ ok: true, id: existing.id, duplicate: true });

  try {
    const sig = await prisma.sessionSignature.create({
      data: { attendanceId: attendee.id, dayId: day.id, signature: String(req.body.signature), method: 'PHONE', ...geoFields(event, req.body.location) }
    });
    await writeAudit({
      actorId: null, action: 'DAY_CHECKIN_BY_PHONE', targetType: 'Attendance', targetId: attendee.id,
      metadata: { eventId: event.id, dayId: day.id, position: day.position }, req, organisationId: event.organisationId
    }).catch(() => {});
    notifyDaySigned(attendee, event, day, sig);
    // Deliberately no clientId in the response: that id is the proof of
    // ownership for editing the row, and a phone number alone must not hand it out.
    return res.json({ ok: true, id: sig.id });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return res.json({ ok: true, duplicate: true });
    throw err;
  }
}));

// Lets a visitor correct their own already-submitted row (typo in name,
// wrong digit in phone, etc). There are no visitor accounts, so clientId
// -- the random id their browser generated at submit time -- is the only
// proof of "this is my row"; it works because publicRow() below never
// echoes clientId back to anyone, so no other visitor's browser ever
// learns it.
publicRouter.patch('/events/:slug/attendance/:clientId', attendanceLimiter, ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt) return res.json({ ok: false, error: 'Unknown event' });
  if (isLinkExpired(event)) {
    return res.json({ ok: false, error: 'LINK_EXPIRED', message: 'Sign-in for this event has closed.' });
  }

  const clientId = String(req.params.clientId || '');
  const existing = await prisma.attendance.findUnique({
    where: { eventId_clientId: { eventId: event.id, clientId } }
  });
  if (!existing) {
    return res.json({ ok: false, error: 'NOT_FOUND', message: 'This entry can only be edited from the device it was submitted on.' });
  }

  const got = await readPhoneFor(event, req, req.body, existing);
  if (got.refusal) return res.json(got.refusal);
  const { phone, phoneNormalized } = got;
  const missing = missingAttendeeField(req.body, event);
  if (missing) return res.json({ ok: false, error: 'MISSING_FIELD', message: `Please provide your ${missing}.` });
  const noContact = noContactProblem(event, { phone, email: req.body.email });
  if (noContact) return res.json({ ok: false, error: 'MISSING_CONTACT', message: noContact });
  if (isBlankSignature(req.body.signature)) {
    return res.json({ ok: false, error: 'MISSING_SIGNATURE', message: 'A signature is required — please draw it before saving.' });
  }
  if (!isValidConsentAnswer(req.body.photoVideoConsent)) {
    return res.json({ ok: false, error: 'MISSING_CONSENT', message: 'Please indicate whether you consent to being photographed/recorded before saving.' });
  }
  const emailNormalized = normalizeEmail(req.body.email);
  // Editing is not a way round the duplicate check: changing a detail so this row resembles someone else's
  // is refused the same way. The person's own row is left out of the comparison.
  const lookalike = await lookalikeRefusal(event, req, { name: req.body.name, organization: req.body.org, email: req.body.email, emailNormalized, phoneNormalized }, existing.id, false);
  if (lookalike) return res.json(lookalike);
  const firstDay = await anchorDayFor(existing.id, event);
  const signature = String(req.body.signature || '');

  try {
    const row = await prisma.attendance.update({
      where: { id: existing.id },
      data: {
        name: properName(req.body.name),
        organization: (await loadOrganisationCanon(event.id))(req.body.org) || null,
        email: emailNormalized, // always stored lowercase
        emailNormalized,
        phone,
        phoneNormalized,
        signature,
        photoVideoConsent: req.body.photoVideoConsent,
        daySignatures: {
          upsert: {
            where: { attendanceId_dayId: { attendanceId: existing.id, dayId: firstDay.id } },
            create: { dayId: firstDay.id, signature },
            update: { signature }
          }
        },
        // Whatever route got a real signature onto this row -- the
        // attendee's own device via Edit, or a signature-recovery link --
        // any outstanding request for one is satisfied, so it stops
        // showing as pending in the admin dashboard.
        signatureRequestTokenHash: null,
        signatureRequestExpiresAt: null
      }
    });
    return res.json({ ok: true, id: row.id });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return res.json({ ok: false, error: 'ALREADY_SIGNED', message: 'That phone number or email is already used by another attendee for this event.' });
    }
    throw err;
  }
}));

// Fixes a mistake in an attendee's own entry -- a misspelled organization,
// a typo in their name -- without needing that attendee's device/clientId
// the way the self-service PATCH above does. Deliberately restricted to a
// super admin, not just anyone who can manage this event (contrast
// canManageEvent above, which also lets the owning county admin through
// for viewing/kiosk purposes) -- a county admin edits their own event's
// name/date/location via /api/admin/events, but not an attendee's
// submitted personal details. Also deliberately can't touch the
// signature: that stays the attendee's own act, recoverable only via the
// request-signature link above, never something an admin draws on someone
// else's behalf.
publicRouter.patch('/events/:slug/attendance/:rowId/admin-edit', ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt) return res.json({ ok: false, error: 'Event not found' });
  if (!req.user || req.user.role !== 'SUPER_ADMIN' || !canManageEvent(req.user, event)) return res.status(403).json({ ok: false, error: 'FORBIDDEN' });

  const row = await prisma.attendance.findFirst({ where: { id: req.params.rowId, eventId: event.id } });
  if (!row) return res.json({ ok: false, error: 'NOT_FOUND' });

  const got = await readPhoneFor(event, req, req.body, row);
  if (got.refusal) return res.json(got.refusal);
  const { phone, phoneNormalized } = got;
  const emailNormalized = normalizeEmail(req.body.email);

  try {
    const updated = await prisma.attendance.update({
      where: { id: row.id },
      data: {
        name: properName(req.body.name),
        organization: (await loadOrganisationCanon(event.id))(req.body.org) || null,
        email: emailNormalized, // always stored lowercase
        emailNormalized,
        phone,
        phoneNormalized
      }
    });
    await writeAudit({
      actorId: req.user.id,
      action: 'ATTENDANCE_EDIT',
      targetType: 'Attendance',
      targetId: row.id,
      metadata: {
        eventId: event.id,
        before: { name: row.name, organization: row.organization, email: row.email, phone: row.phone },
        after: { name: updated.name, organization: updated.organization, email: updated.email, phone: updated.phone }
      },
      req
    }).catch(() => {});
    return res.json({ ok: true, id: updated.id });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return res.json({ ok: false, error: 'ALREADY_SIGNED', message: 'That phone number or email is already used by another attendee for this event.' });
    }
    throw err;
  }
}));

// Flags a row for removal without deleting it -- the first half of a
// two-step maker-checker: whoever manages this event (owning county admin
// or a super admin, see canManageEvent) can raise the flag with a reason,
// but only a super admin can actually retire it (see /retire below). This
// means a single county admin can never make attendance data disappear on
// their own, and every flag is itself an audited, reasoned act rather than
// a silent toggle.
publicRouter.post('/events/:slug/attendance/:rowId/flag', ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt) return res.json({ ok: false, error: 'Event not found' });
  if (!canManageEvent(req.user, event)) return res.status(403).json({ ok: false, error: 'FORBIDDEN' });

  const reason = String(req.body.reason || '').trim();
  if (reason.length < 3) {
    return res.json({ ok: false, error: 'REASON_REQUIRED', message: 'Please explain why this entry should be removed.' });
  }

  const row = await prisma.attendance.findFirst({ where: { id: req.params.rowId, eventId: event.id } });
  if (!row) return res.json({ ok: false, error: 'NOT_FOUND' });
  if (row.status !== 'ACTIVE') {
    return res.json({ ok: false, error: 'INVALID_STATE', message: 'This entry is not currently active.' });
  }

  const statusAt = new Date();
  const updated = await prisma.attendance.update({
    where: { id: row.id },
    data: { status: 'FLAGGED_FOR_REMOVAL', statusReason: reason, statusAt }
  });
  await writeAudit({
    actorId: req.user.id,
    action: 'ATTENDANCE_FLAGGED',
    targetType: 'Attendance',
    targetId: row.id,
    metadata: { eventId: event.id, name: row.name, reason, previousStatus: 'ACTIVE' },
    req
  }).catch(() => {});

  res.json({ ok: true, status: updated.status, statusReason: updated.statusReason, statusAt: updated.statusAt });
}));

// Confirms a flagged row's removal -- the "checker" half of the flag/retire
// pair above. Gated the same way flagging is (canManageEvent: a super
// admin, or the event's own owning county admin) rather than super-admin
// only -- an admin fully in charge of their own event (e.g. cleaning up a
// row they typed in themselves while testing the sign-in page before
// sharing the real link) shouldn't have to wait on a super admin just to
// finish removing it. Still always a distinct flag-then-confirm pair, so
// every retirement carries a documented reason and a two-step trail in
// AuditLog -- what's dropped is the requirement that a *different* person
// perform each step, not the two steps themselves. Soft-retired, never
// deleted -- see /reopen below to undo this.
publicRouter.post('/events/:slug/attendance/:rowId/retire', ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt) return res.json({ ok: false, error: 'Event not found' });
  if (!canManageEvent(req.user, event)) return res.status(403).json({ ok: false, error: 'FORBIDDEN' });

  const row = await prisma.attendance.findFirst({ where: { id: req.params.rowId, eventId: event.id } });
  if (!row) return res.json({ ok: false, error: 'NOT_FOUND' });
  if (row.status !== 'FLAGGED_FOR_REMOVAL') {
    return res.json({ ok: false, error: 'INVALID_STATE', message: 'This entry must be flagged for removal before it can be retired.' });
  }

  const reason = req.body.reason ? String(req.body.reason).trim() : row.statusReason;
  const statusAt = new Date();
  const updated = await prisma.attendance.update({
    where: { id: row.id },
    data: { status: 'RETIRED', statusReason: reason, statusAt }
  });
  await writeAudit({
    actorId: req.user.id,
    action: 'ATTENDANCE_RETIRED',
    targetType: 'Attendance',
    targetId: row.id,
    metadata: { eventId: event.id, name: row.name, reason, previousStatus: 'FLAGGED_FOR_REMOVAL' },
    req
  }).catch(() => {});

  res.json({ ok: true, status: updated.status, statusReason: updated.statusReason, statusAt: updated.statusAt });
}));

// Reverses either a pending flag (dismiss it, no removal happened) or an
// already-retired row (undo the retirement) back to ACTIVE. Gated the same
// way as retire above (canManageEvent) -- reopening is exactly as
// consequential as retiring, so it gets the same authority, not a
// narrower one.
publicRouter.post('/events/:slug/attendance/:rowId/reopen', ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt) return res.json({ ok: false, error: 'Event not found' });
  if (!canManageEvent(req.user, event)) return res.status(403).json({ ok: false, error: 'FORBIDDEN' });

  const row = await prisma.attendance.findFirst({ where: { id: req.params.rowId, eventId: event.id } });
  if (!row) return res.json({ ok: false, error: 'NOT_FOUND' });
  if (row.status === 'ACTIVE') {
    return res.json({ ok: false, error: 'INVALID_STATE', message: 'This entry is already active.' });
  }

  const previousStatus = row.status;
  const reason = req.body.reason ? String(req.body.reason).trim() : null;
  const updated = await prisma.attendance.update({
    where: { id: row.id },
    data: { status: 'ACTIVE', statusReason: reason, statusAt: new Date() }
  });
  await writeAudit({
    actorId: req.user.id,
    action: 'ATTENDANCE_REOPENED',
    targetType: 'Attendance',
    targetId: row.id,
    metadata: { eventId: event.id, name: row.name, reason, previousStatus },
    req
  }).catch(() => {});

  res.json({ ok: true, status: updated.status, statusReason: updated.statusReason, statusAt: updated.statusAt });
}));

// The record-level timeline behind the flag/retire/reopen buttons -- every
// lifecycle transition for this one row, oldest first, each carrying a
// verified flag computed by walking the tamper-evident hash chain (see
// verifyChain in lib/audit.js) so the UI can show "chain intact" without
// shipping any crypto to the browser. Gated the same as the roster view
// itself (canManageEvent): seeing who touched a row is part of managing
// the event, not a separate privilege.
publicRouter.get('/events/:slug/attendance/:rowId/history', ah(async (req, res) => {
  const event = await prisma.event.findUnique({ where: { slug: req.params.slug } });
  if (!event || event.deletedAt) return res.json({ ok: false, error: 'Event not found' });
  if (!canManageEvent(req.user, event)) return res.status(403).json({ ok: false, error: 'FORBIDDEN' });

  const row = await prisma.attendance.findFirst({ where: { id: req.params.rowId, eventId: event.id } });
  if (!row) return res.json({ ok: false, error: 'NOT_FOUND' });

  const entries = await prisma.auditLog.findMany({
    where: { targetType: 'Attendance', targetId: row.id },
    orderBy: { createdAt: 'asc' }
  });
  const verified = verifyChain(entries);

  res.json({
    ok: true,
    entries: entries.map((e, i) => ({
      action: e.action,
      actorEmail: e.actorEmail,
      actorRole: e.actorRole,
      reason: e.metadata && typeof e.metadata === 'object' ? e.metadata.reason : null,
      createdAt: e.createdAt,
      verified: verified[i]
    }))
  });
}));

// A one-time link an admin generates for a specific attendance row (see
// POST /api/admin/events/:id/attendance/:rowId/request-signature) so
// someone whose row is missing a signature -- see the account of rows 154
// and 168 having gotten through with signature: '' before the check above
// existed -- can add it themselves from their own device, without needing
// the device they originally submitted from. The token is the only proof
// of "this is my row" here, so this deliberately returns nothing about any
// *other* attendee, same discipline as my-attendance above.
publicRouter.get('/signature-requests/:token', attendanceLimiter, ah(async (req, res) => {
  const tokenHash = hashToken(String(req.params.token || ''));
  const row = await prisma.attendance.findUnique({
    where: { signatureRequestTokenHash: tokenHash },
    include: { event: true }
  });
  if (!row || !row.signatureRequestExpiresAt || row.signatureRequestExpiresAt < new Date()) {
    return res.json({ ok: false, error: 'INVALID_TOKEN', message: 'This link has expired or was already used. Ask the event organizer to send a new one.' });
  }
  res.json({ ok: true, name: row.name, eventName: row.event.name, hasSignature: !isBlankSignature(row.signature) });
}));

publicRouter.post('/signature-requests/:token', attendanceLimiter, ah(async (req, res) => {
  const tokenHash = hashToken(String(req.params.token || ''));
  const row = await prisma.attendance.findUnique({
    where: { signatureRequestTokenHash: tokenHash },
    include: { event: true }
  });
  if (!row || !row.signatureRequestExpiresAt || row.signatureRequestExpiresAt < new Date()) {
    return res.json({ ok: false, error: 'INVALID_TOKEN', message: 'This link has expired or was already used. Ask the event organizer to send a new one.' });
  }
  if (isBlankSignature(req.body.signature)) {
    return res.json({ ok: false, error: 'MISSING_SIGNATURE', message: 'Please draw your signature before saving.' });
  }

  // updateMany + a WHERE on the still-live hash is the same
  // compare-and-set trick consumeToken uses: it's what makes the link
  // single-use under concurrency (e.g. opened twice) rather than by
  // convention only.
  const signature = String(req.body.signature);
  const result = await prisma.attendance.updateMany({
    where: { id: row.id, signatureRequestTokenHash: tokenHash },
    data: {
      signature,
      signatureRequestTokenHash: null,
      signatureRequestExpiresAt: null
    }
  });
  if (result.count === 0) {
    return res.json({ ok: false, error: 'INVALID_TOKEN', message: 'This link has already been used.' });
  }
  const firstDay = await anchorDayFor(row.id, row.event);
  await prisma.sessionSignature.upsert({
    where: { attendanceId_dayId: { attendanceId: row.id, dayId: firstDay.id } },
    create: { attendanceId: row.id, dayId: firstDay.id, signature },
    update: { signature }
  });
  res.json({ ok: true });
}));
