// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import { prisma } from './prisma.js';
import { BRANDING } from './branding.js';
import { darken, wash } from './color.js';
import { SEAL_CODE_PATTERN } from './seal.js';
import { SHEET_DEFAULTS } from './brandInput.js';
import { applyUnitToBrand } from './units.js';

// The organisation whose look is used when a page does not say whose it is. Anything an
// organisation has not filled in falls back to the platform defaults in lib/branding.js,
// which is how ICT Authority looks without having entered anything.
export const DEFAULT_ORG_SLUG = String(process.env.DEFAULT_ORG_SLUG || 'icta').toLowerCase();
export const DEFAULT_ACCENT = '#c8102e';
const DEFAULT_LOGO = '/assets/icta_logo_cropped.png';

function lines(text) {
  return String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

// What the browser, the printouts and the emails are told about an organisation's look.
// Pure: takes an organisation row, returns plain values.
export function brandFromOrg(org) {
  const isDefault = !org || org.slug === DEFAULT_ORG_SLUG;
  const accent = (org && org.accentColor) || DEFAULT_ACCENT;
  const slug = org ? org.slug : DEFAULT_ORG_SLUG;
  let logoUrl;
  if (org && org.logoMime) logoUrl = `/api/org-logo/${slug}?v=${org.logoVersion}`;
  else if (isDefault) logoUrl = DEFAULT_LOGO;
  else logoUrl = `/api/org-logo/${slug}`; // a generated monogram

  const ownAddress = org && org.address ? lines(org.address) : [];
  return {
    slug,
    orgName: (org && org.displayName) || (isDefault ? BRANDING.orgName : org.name),
    shortName: (org && org.shortName) || null,
    productName: BRANDING.productName,
    addressLines: ownAddress.length ? ownAddress : isDefault ? BRANDING.addressLines : [],
    phone: (org && org.phone) || (isDefault ? BRANDING.phone : ''),
    website: (org && org.website) || (isDefault ? BRANDING.website : ''),
    footerLine: (org && org.footerLine) || (isDefault ? BRANDING.footerLine : ''),
    sheet: {
      custom: Boolean(org && (org.logoAlign || org.addressAlign || org.logoSize || org.sheetFont || org.sheetFontSize)),
      logoAlign: (org && org.logoAlign) || SHEET_DEFAULTS.logoAlign,
      addressAlign: (org && org.addressAlign) || SHEET_DEFAULTS.addressAlign,
      logoSize: (org && org.logoSize) || SHEET_DEFAULTS.logoSize,
      font: (org && org.sheetFont) || SHEET_DEFAULTS.sheetFont,
      fontSize: (org && org.sheetFontSize) || SHEET_DEFAULTS.sheetFontSize
    },
    accent,
    accentDark: darken(accent, 0.2),
    accentWash: wash(accent, 0.92),
    logoUrl
  };
}

const TTL_MS = 30 * 1000;
const cache = new Map();

export function invalidateBrandCache() {
  cache.clear();
  unitCache.clear();
}

// An organisation's units, read lightly (no logo bytes) and kept for a few seconds, for working out a letterhead.
const unitCache = new Map();
export async function unitsOfOrg(organisationId) {
  const hit = unitCache.get(organisationId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.units;
  const units = await prisma.department.findMany({
    where: { organisationId },
    select: { id: true, parentId: true, kind: true, name: true, shortName: true, displayName: true, address: true, phone: true, website: true, accentColor: true, logoMime: true, logoVersion: true, brandByDefault: true, active: true }
  });
  unitCache.set(organisationId, { at: Date.now(), units });
  return units;
}

// The brand for an event: the organisation's own, unless the event was set to carry one of its units' letterhead.
export async function brandForEvent(event) {
  const base = await brandForOrgId(event.organisationId);
  if (!event.letterheadUnitId) return base;
  return applyUnitToBrand(base, await unitsOfOrg(event.organisationId), event.letterheadUnitId);
}

async function cached(key, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.brand;
  const brand = brandFromOrg(await load());
  cache.set(key, { at: Date.now(), brand });
  return brand;
}

export const brandForOrgId = (id) => cached('id:' + id, () => prisma.organisation.findUnique({ where: { id } }));
export const brandForSlug = (slug) => cached('slug:' + slug, () => prisma.organisation.findUnique({ where: { slug } }));

async function orgIdOfCode(code) {
  const seal = await prisma.sheetSeal.findUnique({ where: { id: code }, select: { event: { select: { organisationId: true } } } });
  if (seal) return seal.event.organisationId;
  const cert = await prisma.attendanceCertificate.findUnique({ where: { id: code }, select: { event: { select: { organisationId: true } } } });
  return cert ? cert.event.organisationId : null;
}

// Whose look applies to this request: an explicit organisation, the event or record
// the page is about, the person signed in, or failing all that the platform default.
// Only ever returns public branding.
export async function resolveBrand(req) {
  const q = req.query || {};
  if (q.org) {
    const slug = String(q.org).toLowerCase().slice(0, 60);
    return brandForSlug(slug);
  }
  if (q.event) {
    const key = String(q.event).slice(0, 100);
    const ev = await prisma.event.findFirst({ where: { OR: [{ slug: key }, { id: key }], deletedAt: null }, select: { organisationId: true, letterheadUnitId: true } });
    if (ev) return brandForEvent(ev);
  }
  if (q.code) {
    const code = String(q.code).toUpperCase();
    if (SEAL_CODE_PATTERN.test(code)) {
      const orgId = await orgIdOfCode(code);
      if (orgId) return brandForOrgId(orgId);
    }
  }
  // An organisation's own address answers in its look, ahead of anything else about the person.
  if (req.hostOrg) return brandForOrgId(req.hostOrg.id);
  if (req.user && req.user.organisationId) return brandForOrgId(req.user.organisationId);
  return brandForSlug(DEFAULT_ORG_SLUG);
}

// The same brand with the logo as a full web address, for emails, which are opened
// away from this site.
export function emailBrand(brand) {
  const base = String(process.env.PUBLIC_APP_URL || '').replace(/\/$/, '');
  return { ...brand, logoUrl: /^https?:/.test(brand.logoUrl) ? brand.logoUrl : base + brand.logoUrl };
}

// The platform's own look, for email that belongs to no organisation: someone asking to join, or being
// told about that request. Daymark is the product; ICT Authority is only the first customer.
export function platformEmailBrand() {
  const base = String(process.env.PUBLIC_APP_URL || '').replace(/\/$/, '');
  return { orgName: 'Daymark', productName: '', accent: '#1d2433', logoUrl: `${base}/assets/daymark-180.png` };
}
// The first letters of an organisation's name, for the generated logo.
export function monogram(name) {
  const words = String(name || '')
    .replace(/[^A-Za-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[1][0] : (words[0] || '?').slice(0, 2);
  return letters.toUpperCase();
}

export function monogramSvg(name, accent) {
  const hex = /^#[0-9a-f]{6}$/i.test(accent) ? accent : DEFAULT_ACCENT;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120" role="img"><circle cx="60" cy="60" r="56" fill="${hex}"/><text x="60" y="60" text-anchor="middle" dominant-baseline="central" font-family="Trebuchet MS, Tahoma, Arial, sans-serif" font-size="44" font-weight="700" fill="#ffffff">${monogram(name)}</text></svg>`;
}