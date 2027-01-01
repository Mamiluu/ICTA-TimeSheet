// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { formatEventWhen } from './timezone.js';
import { brandFromOrg, emailBrand, platformEmailBrand } from './brand.js';
import { prisma } from './prisma.js';

// Sent over Brevo's HTTPS API rather than SMTP. Render's free web services
// block all outbound traffic on the SMTP ports (25/465/587) as an
// anti-abuse measure -- see
// https://render.com/changelog/free-web-services-will-no-longer-allow-outbound-traffic-to-smtp-ports
// -- so nodemailer-over-SMTP can never connect from this deployment no
// matter how it's configured. HTTPS on 443 isn't affected, which is what
// every transactional-email API rides on.
const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';

// Notes whether an email went out, for the owner's health view. It keeps the kind and the
// result, never the address: a failure message can mention the recipient, so anything that
// looks like an address is taken out of it first.
function recordDelivery(brand, kind, ok, message) {
  const error = ok ? null : String(message || 'failed').replace(/[\w.+-]+@[\w.-]+/g, '[address]').slice(0, 200);
  prisma.emailDelivery.create({ data: { organisationSlug: brand ? brand.slug : null, kind: kind || 'other', ok, error } }).catch(() => {});
}

async function sendViaBrevo({ to, subject, html, brand, kind, replyTo, attachment }) {
  try {
    await sendViaBrevoRaw({ to, subject, html, brand, replyTo, attachment });
    recordDelivery(brand, kind, true);
  } catch (err) {
    recordDelivery(brand, kind, false, err.message);
    throw err;
  }
}

async function sendViaBrevoRaw({ to, subject, html, brand, replyTo, attachment }) {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) throw new Error('BREVO_API_KEY is not configured');

  const res = await fetch(BREVO_ENDPOINT, {
    method: 'POST',
    headers: {
      'api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({
      sender: { name: brand.productName ? `${brand.orgName} — ${brand.productName}` : brand.orgName, email: process.env.GMAIL_SENDER_ADDRESS },
      to: [{ email: to }],
      subject,
      htmlContent: html,
      // A reply goes to the person who sent it from the platform, not to the platform's own address.
      ...(replyTo ? { replyTo: { email: replyTo } } : {}),
      // [{ name, content }] with content as base64: how a PDF rides along.
      ...(attachment ? { attachment } : {})
    })
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Brevo send failed (${res.status}): ${body}`);
  }
}

// Who the email is from. Every message is sent in the look of the organisation it concerns;
// one with no organisation in hand falls back to the platform default.
function brandOf(given) {
  const b = given || emailBrand(brandFromOrg(null));
  // orgName and productName stay plain for subjects and the sender; the Html versions
  // are for placing inside the message body, since an organisation chooses its own name.
  return { ...b, orgHtml: escapeHtml(b.orgName), productHtml: escapeHtml(b.productName), logoHtml: escapeHtml(b.logoUrl) };
}

// A button that cannot break: a table cell carries the colour, so it stays one solid block when a
// narrow screen or a dark mode would split a link's own background across two lines.
function button(brand, url, label) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:22px 0;"><tr><td bgcolor="${brand.accent}" style="background:${brand.accent};border-radius:8px;"><a href="${url}" style="display:inline-block;padding:13px 24px;font-size:14px;font-weight:600;line-height:1.2;color:#ffffff;text-decoration:none;white-space:nowrap;">${label}</a></td></tr></table>`;
}

function wrapHtml(brand, bodyHtml) {
  return `<!doctype html>
<html><head><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"></head><body style="margin:0;padding:24px;background:#e9e9e9;font-family:'Trebuchet MS',Tahoma,Verdana,Arial,sans-serif;">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:4px;padding:28px 32px;box-shadow:0 4px 24px rgba(0,0,0,.15);">
    <table role="presentation" style="margin:0 0 16px;"><tr><td style="padding-right:10px;"><img src="${brand.logoHtml}" alt="" height="34" style="display:block;height:34px;max-width:120px;"></td><td><h1 style="font-size:16px;margin:0;color:#1a1a1a;">${brand.productHtml ? `${brand.orgHtml} — ${brand.productHtml}` : brand.orgHtml}</h1></td></tr></table>
    ${bodyHtml}
    <p style="font-size:11px;color:#888;margin-top:28px;">© 2026 Asya Hafidh. All rights reserved.</p>
  </div>
</body></html>`;
}

// Local/dev convenience: when BREVO_API_KEY isn't configured for real
// delivery (e.g. running against a scratch DB with no mail account set up
// yet), print the link instead of only logging a send failure -- lets the
// activation/reset flow be exercised end-to-end without email.
function devLogLink(label, url) {
  if (process.env.NODE_ENV !== 'production') {
    console.log(`[dev] ${label}: ${url}`);
  }
}

export async function sendActivationEmail(toEmail, activateUrl, county, department = null, organisation = null, brandIn = null) {
  const brand = brandOf(brandIn);
  devLogLink(`activation link for ${toEmail}`, activateUrl);
  const html = wrapHtml(brand, `
    <p style="font-size:13.5px;color:#333;">An account has been created for you as ${
      organisation
        ? `the administrator of <strong>${escapeHtml(organisation)}</strong> on this platform`
        : department
          ? `the super admin of <strong>${escapeHtml(department)}</strong>`
          : `the <strong>${county}</strong> county admin`
    }.</p>
    <p style="font-size:13.5px;color:#333;">Click the button below to set your own password and activate your account. This link can only be used once and expires in 48 hours.</p>
    ${button(brand, activateUrl, 'Activate your account')}
    <p style="font-size:11.5px;color:#888;">If the button doesn't work, copy this link: ${activateUrl}</p>
  `);
  await sendViaBrevo({ to: toEmail, subject: `Activate your ${brand.orgName} account`, html, brand, kind: 'activation' });
}

export async function sendPasswordResetEmail(toEmail, resetUrl, brandIn = null) {
  const brand = brandOf(brandIn);
  devLogLink(`password reset link for ${toEmail}`, resetUrl);
  const html = wrapHtml(brand, `
    <p style="font-size:13.5px;color:#333;">A password reset was requested for this account. Click below to set a new password. This link can only be used once and expires in 1 hour.</p>
    ${button(brand, resetUrl, 'Reset your password')}
    <p style="font-size:11.5px;color:#888;">If you didn't request this, you can safely ignore this email — your password will not change.</p>
    <p style="font-size:11.5px;color:#888;">If the button doesn't work, copy this link: ${resetUrl}</p>
  `);
  await sendViaBrevo({ to: toEmail, subject: `Reset your ${brand.orgName} password`, html, brand, kind: 'reset' });
}

// Attendee-facing, so unlike the two admin emails above this carries no
// link or CTA at all -- there is nothing to click, only a record to keep.
// Anything interpolated below came from a public, unauthenticated form
// (name/org/event fields), so it's escaped before it ever touches the
// template -- otherwise a name like `<img src=x onerror=...>` would render
// live in the recipient's own inbox.
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// Pinned to Africa/Nairobi rather than the server's own timezone -- Render
// runs this process in UTC, and an attendee reading "recorded at" for an
// event that happened in Kenya should see Kenyan time, not the host's.
function formatRecordedAt(date) {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
    timeZone: 'Africa/Nairobi'
  }).format(date) + ' EAT';
}

// The confirmation is modelled as a torn ticket stub rather than another
// "card with a button" -- there's no action left for the attendee to take,
// so the design's job is to read as a kept receipt, not a prompt. The
// perforation is built from a full-bleed 3-cell table (circle / dashed line
// / circle) whose circles match the page background -- that reads as a
// notch cut into the card edge without relying on negative margins or
// absolute positioning, which don't survive Outlook's rendering engine.
export async function sendAttendanceConfirmationEmail(toEmail, details, brandIn = null) {
  const brand = brandOf(brandIn);
  const {
    name, eventName, eventDescription, startAt, endAt, timezone,
    locationType, address, meetingLink, county, recordId, recordedAt,
    dayPosition, dayCount, passUrl
  } = details;
  // Set only for a multi-day event: the receipt then names the day it covers
  // and shows that day's own hours instead of the whole date range.
  const dayTag = dayCount > 1 && dayPosition ? `Day ${dayPosition} of ${dayCount}` : '';

  const refCode = `ICTA-${String(recordId || '').replace(/-/g, '').slice(0, 8).toUpperCase()}`;
  devLogLink(`attendance confirmation for ${toEmail}`, `${refCode} — ${eventName}`);
  const pageBg = '#e9e9e9';
  const divider = '#d8d8d8';

  const metaRow = (label, value) => `
    <tr>
      <td style="padding:7px 0;font:700 10px/1.4 'Trebuchet MS',Tahoma,Verdana,Arial,sans-serif;letter-spacing:.08em;color:#9a9a9a;text-transform:uppercase;white-space:nowrap;vertical-align:top;width:92px;">${label}</td>
      <td style="padding:7px 0;font:600 13.5px/1.4 'Trebuchet MS',Tahoma,Verdana,Arial,sans-serif;color:#1a1a1a;">${escapeHtml(value)}</td>
    </tr>`;

  // The one row that needs an actual link rather than plain escaped text
  // (a virtual event's meeting link) -- kept separate from metaRow above
  // so every other row stays on the "always escapeHtml the value" path by
  // default, and only this one deliberately opts into raw HTML, built
  // entirely from an already-escaped, already-validated (isValidMeetingLink
  // in normalize.js restricts this to http(s) URLs before it's ever
  // stored) href.
  const metaRowHtml = (label, html) => `
    <tr>
      <td style="padding:7px 0;font:700 10px/1.4 'Trebuchet MS',Tahoma,Verdana,Arial,sans-serif;letter-spacing:.08em;color:#9a9a9a;text-transform:uppercase;white-space:nowrap;vertical-align:top;width:92px;">${label}</td>
      <td style="padding:7px 0;font:600 13.5px/1.4 'Trebuchet MS',Tahoma,Verdana,Arial,sans-serif;color:#1a1a1a;">${html}</td>
    </tr>`;

  const whereHtml = locationType === 'VIRTUAL'
    ? `<a href="${escapeHtml(meetingLink)}" style="color:${brand.accent};">${escapeHtml(meetingLink)}</a>`
    : escapeHtml(address || '');

  const perforation = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:22px 0;">
      <tr>
        <td width="16" style="padding:0;line-height:0;"><div style="width:16px;height:16px;border-radius:50%;background:${pageBg};"></div></td>
        <td style="padding:0;border-top:2px dashed ${divider};font-size:0;line-height:0;">&nbsp;</td>
        <td width="16" style="padding:0;line-height:0;"><div style="width:16px;height:16px;border-radius:50%;background:${pageBg};"></div></td>
      </tr>
    </table>`;

  const html = `<!doctype html>
<html><head><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"></head><body style="margin:0;padding:24px;background:${pageBg};font-family:'Trebuchet MS',Tahoma,Verdana,Arial,sans-serif;">
  <div style="max-width:440px;margin:0 auto;">
    <div style="max-width:440px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.15);">
      <div style="height:6px;background:${brand.accent};"></div>
      <div style="padding:26px 30px 0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          <tr>
            <td style="font:700 10px/1 'Trebuchet MS',Tahoma,Verdana,Arial,sans-serif;letter-spacing:.1em;color:#9a9a9a;text-transform:uppercase;">${brand.orgHtml} · ${brand.productHtml}</td>
            <td style="text-align:right;font:700 10px/1 'Courier New',monospace;letter-spacing:.05em;color:#9a9a9a;">REF ${refCode}</td>
          </tr>
        </table>
        <p style="margin:20px 0 4px;font:700 11px/1 'Trebuchet MS',Tahoma,Verdana,Arial,sans-serif;letter-spacing:.1em;color:${brand.accent};text-transform:uppercase;">&#10003; ${dayTag ? escapeHtml(dayTag) + ' attendance' : 'Attendance'} recorded</p>
        <h1 style="margin:6px 0 10px;font-size:21px;color:#1a1a1a;">Hi ${escapeHtml(name) || 'there'},</h1>
        <p style="margin:0;font-size:13.5px;line-height:1.55;color:#555;">Your ${dayTag ? escapeHtml(dayTag.toLowerCase()) + ' ' : ''}sign-in has been received and stored on the official attendance sheet for the event below.</p>
      </div>

      <div style="padding:0 30px;">
        ${perforation}
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          ${metaRow('Event', eventName)}
          ${metaRow('When', formatEventWhen(startAt, endAt, timezone))}
          ${metaRowHtml('Where', whereHtml)}
          ${eventDescription ? metaRow('About', eventDescription) : ''}
          ${metaRow('County', county)}
        </table>
        ${perforation}
      </div>

      <div style="padding:0 30px 26px;text-align:center;">
        <div style="height:26px;border-radius:2px;background-image:repeating-linear-gradient(90deg,#1a1a1a,#1a1a1a 2px,transparent 2px,transparent 5px);opacity:.82;"></div>
        <p style="margin:10px 0 0;font:700 12.5px/1 'Courier New',monospace;letter-spacing:.2em;color:#1a1a1a;">${refCode}</p>
        <p style="margin:6px 0 0;font-size:10.5px;color:#aaa;">Recorded ${formatRecordedAt(recordedAt)}</p>
      </div>
    </div>

    ${passUrl && dayCount > 1 ? `<p style="margin:18px 8px 0;font-size:12px;line-height:1.6;color:#555;">Signing the next day on a different phone? <a href="${escapeHtml(passUrl)}" style="color:${brand.accent};font-weight:700;">Open your personal pass</a> on that phone. Keep this email private: anyone with the link can sign in as you.</p>` : ''}
    <p style="margin:18px 8px 0;font-size:11px;line-height:1.6;color:#888;">Didn't check in for this event? No action is needed — you can ignore this email. Spotted a typo in your entry? Return to the device and browser you signed in on and tap Edit next to your row; this record can't be edited from email.</p>
    <p style="margin:14px 8px 0;font-size:11px;color:#999;">© 2026 Asya Hafidh. All rights reserved.</p>
  </div>
</body></html>`;

  await sendViaBrevo({ to: toEmail, subject: `You're on record — ${eventName}${dayTag ? ' (' + dayTag + ')' : ''}`, html, brand, kind: 'confirmation' });
}

// Sent to the platform admin each day. Its whole value is that it sits in an
// inbox the application cannot edit: the hash below is the audit chain's
// latest entry at send time, so a later check can show whether anything up to
// it was changed or removed. There is nothing to click.
// Asks someone who has requested an organisation to confirm the email address. Sent in the
// platform's default look: there is no organisation yet.
export async function sendSignupVerifyEmail(toEmail, verifyUrl, contactName, brandIn = null) {
  const brand = brandOf(brandIn || platformEmailBrand());
  devLogLink(`signup confirmation for ${toEmail}`, verifyUrl);
  const html = wrapHtml(
    brand,
    `
    <p style="font-size:13.5px;color:#333;">Hello ${escapeHtml(contactName)},</p>
    <p style="font-size:13.5px;color:#333;">We received a request to add your organisation to the platform. Please confirm that this email address is yours. We review confirmed requests and write back to you.</p>
    ${button(brand, verifyUrl, 'Confirm my email address')}
    <p style="font-size:11.5px;color:#888;">The link works for two days. If you did not ask for this, you can ignore this email.</p>
  `
  );
  await sendViaBrevo({ to: toEmail, subject: 'Confirm your request', html, brand, kind: 'signup' });
}

// What someone gets when they ask again after already having an account or a request waiting. The
// page answers every request the same way, so this is how they learn what actually applies to them.
export async function sendSignupNoticeEmail(toEmail, contactName, kind, url, brandIn = null) {
  const brand = brandOf(brandIn || platformEmailBrand());
  const body = kind === 'EXISTING'
    ? `<p style="font-size:13.5px;color:#333;">You asked to add an organisation, but this email address already has an account.</p>
       ${button(brand, url, 'Log in')}
       <p style="font-size:11.5px;color:#888;">If you forgot your password, use the Forgot password link on the log in page.</p>`
    : `<p style="font-size:13.5px;color:#333;">We already have your request and it is waiting for review. You do not need to send it again. We will write to you at this address.</p>`;
  const html = wrapHtml(brand, `<p style="font-size:13.5px;color:#333;">Hello ${escapeHtml(contactName)},</p>${body}`);
  await sendViaBrevo({ to: toEmail, subject: kind === 'EXISTING' ? 'You already have an account' : 'Your request is waiting', html, brand, kind: 'signup' });
}

// Tells the platform owner that an organisation asked to change plan. Sent in the platform's own look.
export async function sendPlanRequestEmail(toEmail, d, brandIn = null) {
  const brand = brandOf(brandIn || platformEmailBrand());
  const html = wrapHtml(
    brand,
    `
    <p style="font-size:13.5px;color:#333;"><strong>${escapeHtml(d.organisation)}</strong> asked to move from <strong>${escapeHtml(d.from)}</strong> to <strong>${escapeHtml(d.to)}</strong>.</p>
    ${d.note ? `<p style="font-size:13.5px;color:#333;border-left:3px solid #ddd;padding-left:12px;">${escapeHtml(d.note)}</p>` : ''}
    <p style="font-size:13.5px;color:#333;">Nothing changes until you apply it.</p>
    ${button(brand, escapeHtml(d.url), 'Review the request')}
  `
  );
  await sendViaBrevo({ to: toEmail, subject: `Plan change: ${d.organisation}`, html, brand, kind: 'plan' });
}

// Tells someone their account was moved when an organisation was folded into a unit of another one (or that the
// move was reversed). d.kind is SUPER_ADMIN, COUNTY_ADMIN, RETIRE or UNDO. Sent in the look of the organisation
// they now belong to (the old one, for an undo).
export async function sendFoldNoticeEmail(toEmail, d, brandIn = null) {
  const brand = brandOf(brandIn);
  const p = (t) => `<p style="font-size:13.5px;color:#333;">${t}</p>`;
  const org = `<strong>${escapeHtml(d.organisation)}</strong>`;
  const unit = `<strong>${escapeHtml(d.unit)}</strong>`;
  let subject, body, cta = true;
  if (d.kind === 'SUPER_ADMIN') {
    subject = `${d.unit} is now part of ${d.organisation}`;
    body = p(`${escapeHtml(d.previousOrganisation)} has been brought into ${org} as the ${unit} unit.`)
      + p(`<strong>What changes for you:</strong> you are now the super admin of ${unit}. Your email address and password are the same, so you log in as before. You look after the unit's county admins and events. Billing, plans and the organisation's structure are handled by ${org}'s own administrators.`)
      + p('Every event and attendance record is exactly as you left it.');
  } else if (d.kind === 'COUNTY_ADMIN') {
    subject = `Your account now belongs to ${d.unit}`;
    body = p(`${escapeHtml(d.previousOrganisation)} has been brought into ${org} as the ${unit} unit.`)
      + p(`<strong>What changes for you:</strong> you are now a county admin${d.county ? ` for <strong>${escapeHtml(d.county)}</strong>` : ''} in ${unit}. Your email address and password are the same.${d.superAdminEmail ? ` Your super admin is ${escapeHtml(d.superAdminEmail)}.` : ''}`)
      + p('Your events and their records are all still there.');
  } else if (d.kind === 'RETIRE') {
    cta = false;
    subject = `Your ${d.previousOrganisation} account has been closed`;
    body = p(`${escapeHtml(d.previousOrganisation)} has been brought into ${org} as the ${unit} unit, and this account has been closed as part of the move.`)
      + p(`Nothing was deleted. Your events and their records are kept${d.heirEmail ? ` and are now managed by <strong>${escapeHtml(d.heirEmail)}</strong>` : ''}.`)
      + p('If you think this is a mistake, reply to this email or contact your administrator.');
  } else {
    subject = `The move of ${d.previousOrganisation} was reversed`;
    body = p(`The move of ${escapeHtml(d.previousOrganisation)} into ${escapeHtml(d.organisation)} was reversed. Your account is back exactly as it was before, with the same role, events and records.`)
      + p('You were signed out once. Log in again as usual.');
  }
  const html = wrapHtml(brand, `${body}${cta ? button(brand, escapeHtml(d.loginUrl), 'Log in') : ''}`);
  await sendViaBrevo({ to: toEmail, subject, html, brand, kind: 'fold' });
}

export async function sendSignupDeclinedEmail(toEmail, contactName, organisationName, reason, brandIn = null) {
  const brand = brandOf(brandIn || platformEmailBrand());
  const html = wrapHtml(
    brand,
    `
    <p style="font-size:13.5px;color:#333;">Hello ${escapeHtml(contactName)},</p>
    <p style="font-size:13.5px;color:#333;">Thank you for asking to add <strong>${escapeHtml(organisationName)}</strong>. We are not able to go ahead with it at the moment.</p>
    <p style="font-size:13.5px;color:#333;">${escapeHtml(reason)}</p>
    <p style="font-size:13.5px;color:#333;">You are welcome to reply to this email, or to ask again later.</p>
  `
  );
  await sendViaBrevo({ to: toEmail, subject: 'About your request', html, brand, kind: 'signup' });
}

export async function sendChainAnchorEmail(toEmail, head, brandIn = null) {
  const brand = brandOf(brandIn);
  devLogLink(`chain anchor for ${toEmail}`, head.hash);
  const html = wrapHtml(brand, `
    <p style="font-size:13.5px;color:#333;">Daily record-integrity anchor. Keep this email: it is your independent copy of the audit trail's latest entry.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="font-size:13px;color:#1a1a1a;margin:14px 0;">
      <tr><td style="padding:3px 14px 3px 0;color:#888;">Entries on record</td><td><strong>${escapeHtml(head.count)}</strong></td></tr>
      <tr><td style="padding:3px 14px 3px 0;color:#888;">Latest entry time</td><td>${escapeHtml(formatRecordedAt(new Date(head.at)))}</td></tr>
    </table>
    <p style="font-size:11px;color:#888;margin:0 0 4px;">LATEST ENTRY HASH</p>
    <p style="font-family:'Courier New',monospace;font-size:12px;word-break:break-all;background:#f4f4f4;padding:10px;border-radius:4px;color:#1a1a1a;">${escapeHtml(head.hash)}</p>
    <p style="font-size:11.5px;color:#888;">To check it later, open the platform page, paste this hash into "Check an anchor" and the system will tell you whether that entry, and everything before it, is still intact.</p>
  `);
  await sendViaBrevo({ to: toEmail, subject: `${brand.orgName} audit anchor — ${head.count} entries`, html, brand, kind: 'anchor' });
}
// An organiser sending an attendance sheet on to someone, with the PDF attached. It says who sent it,
// for which event and how many signed in, and carries the organiser's own note if they wrote one. A reply
// goes to the organiser. Never carries names or contact details in the body, only in the attachment.
export async function sendSheetEmail(toEmail, d, brandIn = null) {
  const brand = brandOf(brandIn);
  const rows = [
    ['Event', d.eventName],
    d.when ? ['When', d.when] : null,
    d.venue ? ['Where', d.venue] : null,
    ['Signed in', String(d.people)]
  ].filter(Boolean);
  const table = rows.map(([k, v]) => `<tr><td style="padding:3px 14px 3px 0;color:#888;vertical-align:top;">${escapeHtml(k)}</td><td><strong>${escapeHtml(v)}</strong></td></tr>`).join('');
  const html = wrapHtml(brand, `
    <p style="font-size:15px;font-weight:700;color:#1a1a1a;margin:0 0 6px;">Attendance sheet attached</p>
    <p style="font-size:13.5px;color:#333;"><strong>${escapeHtml(d.senderEmail)}</strong> has sent you the attendance sheet for this event as a PDF.</p>
    ${d.note ? `<p style="font-size:13px;color:#333;background:#f4f4f4;padding:10px 12px;border-radius:4px;white-space:pre-line;">&ldquo;${escapeHtml(d.note)}&rdquo;</p>` : ''}
    <table role="presentation" cellpadding="0" cellspacing="0" style="font-size:13px;color:#1a1a1a;margin:14px 0;">${table}</table>
    <p style="font-size:11.5px;color:#888;">The PDF may contain people's names, phone numbers and signatures. Please keep it to those who need it. Reply to this email to reach the sender.</p>
  `);
  await sendViaBrevo({
    to: toEmail,
    subject: `Attendance sheet: ${d.eventName}`,
    html,
    brand,
    kind: 'sheet',
    replyTo: d.senderEmail,
    attachment: [{ name: d.fileName, content: d.pdf.toString('base64') }]
  });
}

// Told to the person who has to act next on a payment sheet, or to the preparer when it comes
// back or is paid. Carries the sheet's name and one button, never the names or pay of the people on it.
const DUTY_COPY = {
  SUBMITTED: { subject: 'A payment sheet is waiting for you to certify', heading: 'Ready for certification', body: 'A payment sheet has been sent up and is waiting for you to certify it.', button: 'Review the sheet' },
  CERTIFIED: { subject: 'A payment sheet is waiting for finance', heading: 'Ready for verification', body: 'The authorising officer has certified a payment sheet. It is now with finance to verify for payment.', button: 'Review the sheet' },
  RETURNED: { subject: 'A payment sheet was sent back to you', heading: 'Sent back for changes', body: 'A payment sheet you prepared has been sent back. Make the changes below, then send it again.', button: 'Open the sheet' },
  VERIFIED: { subject: 'A payment sheet is verified and ready to pay', heading: 'Verified for payment', body: 'Finance has verified a payment sheet. It is ready to be paid.', button: 'Open the sheet' },
  PAID: { subject: 'A payment sheet has been marked as paid', heading: 'Marked as paid', body: 'Finance has marked a payment sheet as paid.', button: 'Open the sheet' }
};

export async function sendDutyStepEmail(toEmail, d, brandIn = null) {
  const brand = brandOf(brandIn);
  const copy = DUTY_COPY[d.kind];
  if (!copy) throw new Error('Unknown payment sheet email kind');
  devLogLink(`payment sheet ${d.kind} for ${toEmail}`, d.url);
  const waiting = d.reminder ? `<p style="font-size:13px;color:#8a5a00;background:#fdf3dc;padding:9px 12px;border-radius:4px;">This sheet has been waiting${d.waitingDays ? ' ' + escapeHtml(d.waitingDays) + (Number(d.waitingDays) === 1 ? ' day' : ' days') : ''} for you.</p>` : '';
  const rows = [
    ['Sheet', d.eventName],
    d.department ? ['Department', d.department] : null,
    d.authorityRef ? ['Reference', d.authorityRef] : null,
    d.people != null ? ['People', String(d.people)] : null,
    d.amount != null ? ['Total', 'KES ' + Number(d.amount).toLocaleString('en-KE')] : null,
    d.reference ? ['Payment reference', d.reference] : null
  ].filter(Boolean);
  const table = rows.map(([k, v]) => `<tr><td style="padding:3px 14px 3px 0;color:#888;">${escapeHtml(k)}</td><td><strong>${escapeHtml(v)}</strong></td></tr>`).join('');
  const html = wrapHtml(brand, `
    <p style="font-size:15px;font-weight:700;color:#1a1a1a;margin:0 0 6px;">${escapeHtml(copy.heading)}</p>
    <p style="font-size:13.5px;color:#333;">${escapeHtml(copy.body)}</p>
    ${waiting}
    <table role="presentation" cellpadding="0" cellspacing="0" style="font-size:13px;color:#1a1a1a;margin:14px 0;">${table}</table>
    ${d.note ? `<p style="font-size:13px;color:#333;background:#f4f4f4;padding:10px 12px;border-radius:4px;">&ldquo;${escapeHtml(d.note)}&rdquo;</p>` : ''}
    ${button(brand, escapeHtml(d.url), escapeHtml(copy.button))}
    <p style="font-size:11.5px;color:#888;">You need to be logged in. If the button does not work, copy this link: ${escapeHtml(d.url)}</p>
  `);
  await sendViaBrevo({ to: toEmail, subject: (d.reminder ? 'Reminder: ' : '') + copy.subject, html, brand, kind: 'payment' });
}

// One email to a super admin when several accounts have locked together (a cohort whose contracts ended), in
// place of one email each. d.accounts lists each account's email, county and the date its term ended.
export async function sendTermSummaryEmail(toEmail, d, brandIn = null) {
  const brand = brandOf(brandIn);
  const day = (x) => new Date(x).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Nairobi' });
  const rows = d.accounts.map((a) => `<tr><td style="padding:5px 12px 5px 0;font-size:13px;color:#222;">${escapeHtml(a.email)}</td><td style="padding:5px 12px 5px 0;font-size:13px;color:#555;">${escapeHtml(a.county || '')}</td><td style="padding:5px 0;font-size:13px;color:#555;white-space:nowrap;">ended ${day(a.endsAt)}</td></tr>`).join('');
  const n = d.accounts.length;
  const html = wrapHtml(brand, `
    <p style="font-size:13.5px;color:#333;"><strong>${n} accounts</strong> have been locked because their terms ended. Each person has been emailed.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:14px 0;">${rows}</table>
    <p style="font-size:13.5px;color:#333;">Nothing they created is deleted. Hand each person's events to whoever takes over from <strong>County admins</strong>, then <strong>More</strong>, or renew a term there if the engagement continues.</p>
  `);
  await sendViaBrevo({ to: toEmail, subject: `${n} accounts locked: terms ended`, html, brand, kind: 'term-summary' });
}

// A heads-up that an intern's or contract holder's access is about to end, or has ended. `forSelf` is true
// for the person themselves and false for the super admin who looks after them.
export async function sendTermNoticeEmail(toEmail, d, brandIn = null) {
  const brand = brandOf(brandIn);
  const when = new Date(d.endsAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Nairobi' });
  const person = d.forSelf ? 'Your' : `${escapeHtml(d.email)}'s`;
  const left = d.ended
    ? `${person} access ended on <strong>${when}</strong>.`
    : `${person} access ends on <strong>${when}</strong>, in ${d.daysLeft} ${d.daysLeft === 1 ? 'day' : 'days'}.`;
  const next = d.forSelf && d.ended
    ? 'Your account is now locked, so you can no longer sign in. Nothing you created is deleted: your events and their attendance stay on the system and will be handed to the person taking your place. If you think this is a mistake, please contact your department admin.'
    : d.forSelf
    ? 'Please finish what you are doing and hand your events over to the person taking your place. Nothing you created is deleted: your events and their attendance stay on the system.'
    : d.ended
      ? 'The account has been locked. Nothing they created is deleted. Hand their events to another admin from <strong>County admins</strong>, then <strong>More</strong>, or renew the term there if the engagement continues.'
      : 'Before it ends, hand their events to the person taking over, or extend the term if the engagement is continuing. You can do both from <strong>County admins</strong>, then <strong>More</strong>.';
  const html = wrapHtml(brand, `
    <p style="font-size:13.5px;color:#333;">${left}</p>
    <p style="font-size:13.5px;color:#333;">${next}</p>
    <p style="font-size:11.5px;color:#888;">${escapeHtml(d.countyLabel || '')}</p>
  `);
  const subject = d.ended
    ? (d.forSelf ? `Your ${brand.orgName} access has ended` : `${d.email}: access has ended`)
    : (d.forSelf ? `Your ${brand.orgName} access ends in ${d.daysLeft} ${d.daysLeft === 1 ? 'day' : 'days'}` : `${d.email}: access ends in ${d.daysLeft} ${d.daysLeft === 1 ? 'day' : 'days'}`);
  await sendViaBrevo({ to: toEmail, subject, html, brand, kind: 'term-notice' });
}