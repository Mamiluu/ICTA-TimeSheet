// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// The attendance sheet as a PDF, for an organiser to email or send on. It is the same document as the
// printed sheet people already know, not a new design: the organisation's own letterhead (name, address,
// phone, website and logo, laid out and set in the font it chose), the centred underlined ATTENDANCE SHEET
// title, the boxed event details with WHEN and WHERE, and the roster table with the same columns in the same
// order (# / NAME / ORGANIZATION / EMAIL / PHONE / PHOTO-VIDEO CONSENT / SIGN, with a column per day for a
// multi-day event), all inside the same outer border on A4.
//
// Two honest touches:
//   - a person added from a registration list has no hand-drawn signature, only generated initials; those
//     rows are marked with a dagger and a note, so nobody reads them as signed by hand;
//   - phone numbers and emails can be left out (includeContacts: false), for a copy going outside the
//     organisation that only needs to show who attended.
//
// collectSheet() reads the data and loadLogo() the logo; buildSheetPdf() draws it and has no database
// access, so it can be tested alone.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { prisma } from './prisma.js';
import { formatEventWhen, formatInZone } from './timezone.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LOGO_FILE = path.resolve(HERE, '../../../assets/icta_logo_cropped.png');

const INK = '#000000';
const MUTED = '#555555';

// The built-in PDF fonts stand in for the organisation's chosen sheet font (a PDF reader always has these).
const FONTS = {
  sans: { regular: 'Helvetica', bold: 'Helvetica-Bold', italic: 'Helvetica-Oblique' },
  serif: { regular: 'Times-Roman', bold: 'Times-Bold', italic: 'Times-Italic' },
  mono: { regular: 'Courier', bold: 'Courier-Bold', italic: 'Courier-Oblique' }
};
const fontsFor = (key) => (key === 'TIMES' || key === 'GEORGIA' ? FONTS.serif : key === 'COURIER' ? FONTS.mono : FONTS.sans);
const TEXT_SCALE = { SMALL: 0.9, MEDIUM: 1, LARGE: 1.15 };
const LOGO_SCALE = { SMALL: 0.75, MEDIUM: 1, LARGE: 1.4 };

// Those fonts cover Latin text and common punctuation. Anything else would print as a blank box, so it becomes
// a question mark rather than silently vanishing.
const latin = (s) => String(s ?? '').replace(/\s+/g, ' ').replace(/[^ -ÿ–—‘’“”•…]/g, '?').trim();

// Everything the sheet shows for one event, in the order people signed in. Retired entries are left out.
// `sigs` is keyed by day id; a one-day event has the single key 'one'.
export async function collectSheet(event) {
  const [attendance, days, seal] = await Promise.all([
    prisma.attendance.findMany({
      where: { eventId: event.id, status: { not: 'RETIRED' } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, organization: true, email: true, phone: true, photoVideoConsent: true, signature: true, isImportedSignature: true, daySignatures: { select: { dayId: true, signature: true, isImportedSignature: true } } }
    }),
    prisma.eventDay.findMany({ where: { eventId: event.id }, orderBy: { position: 'asc' }, select: { id: true, position: true, startAt: true } }),
    prisma.sheetSeal.findFirst({ where: { eventId: event.id, dayId: null }, orderBy: { createdAt: 'desc' }, select: { id: true } })
  ]);
  const multi = days.length > 1;
  const people = attendance.map((a) => {
    const sigs = {};
    if (multi) {
      for (const s of a.daySignatures) sigs[s.dayId] = { signature: s.signature, imported: !!s.isImportedSignature };
    } else {
      const s = a.daySignatures[0] || a;
      sigs.one = { signature: s.signature, imported: !!s.isImportedSignature };
    }
    return { name: a.name, organization: a.organization || '', email: a.email || '', phone: a.phone || '', consent: a.photoVideoConsent, sigs };
  });
  return {
    days: multi ? days.map((d) => ({ id: d.id, position: d.position, label: formatInZone(d.startAt, event.timezone, { day: '2-digit', month: '2-digit', year: '2-digit' }) })) : [],
    people,
    sealCode: seal ? seal.id : null
  };
}

// The organisation's logo as bytes, or null when there is none the PDF can draw (PDFs take PNG and JPEG).
// ICT Authority's own file when the organisation is the default one and has uploaded nothing.
export async function loadLogo(organisationId, brand) {
  try {
    if (brand && brand.unitLogoId) {
      const own = await prisma.departmentLogo.findUnique({ where: { departmentId: brand.unitLogoId }, select: { mime: true, data: true } });
      if (own && /^image\/(png|jpe?g)$/i.test(own.mime)) return Buffer.from(own.data);
    }
    const org = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { logo: { select: { mime: true, data: true } } } });
    if (org?.logo && /^image\/(png|jpe?g)$/i.test(org.logo.mime)) return Buffer.from(org.logo.data);
    if (brand && brand.logoUrl === '/assets/icta_logo_cropped.png') return fs.readFileSync(DEFAULT_LOGO_FILE);
  } catch {
    // no logo is better than no PDF
  }
  return null;
}

function signatureBuffer(dataUri) {
  const m = /^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUri || ''));
  return m ? Buffer.from(m[2], 'base64') : null;
}

function initialsOf(dataUri) {
  const m = /^data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUri || ''));
  if (!m) return null;
  const t = /<text[^>]*>([^<]{1,6})<\/text>/.exec(Buffer.from(m[1], 'base64').toString('utf8'));
  return t ? t[1] : null;
}

// Greedy line wrapping that also breaks a single over-long word (an email address) wherever it must, the way the
// sheet on screen does. The font and size are set on the document before this is called.
function wrap(doc, text, maxW) {
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      const attempt = line ? `${line} ${word}` : word;
      if (doc.widthOfString(attempt) <= maxW) {
        line = attempt;
        continue;
      }
      if (line) out.push(line);
      let rest = word;
      while (doc.widthOfString(rest) > maxW && rest.length > 1) {
        let k = rest.length;
        while (k > 1 && doc.widthOfString(rest.slice(0, k)) > maxW) k--;
        out.push(rest.slice(0, k));
        rest = rest.slice(k);
      }
      line = rest;
    }
    out.push(line);
  }
  return out;
}

// head: { orgName, addressLines[], phone, website, logo (Buffer|null), style { logoAlign, addressAlign, logoSize,
//   font, fontSize }, eventName, description, when, venue, directionsUrl, generatedAt, preparedBy, verifyUrl,
//   includeContacts }
export function buildSheetPdf(head, sheet) {
  return new Promise((resolve, reject) => {
    const multi = sheet.days.length > 1;
    const landscape = sheet.days.length > 3;
    const size = landscape ? [841.89, 595.28] : [595.28, 841.89];
    const doc = new PDFDocument({ size, margin: 0, bufferPages: true, info: { Title: `Attendance sheet: ${latin(head.eventName)}`, Author: latin(head.orgName), Creator: 'Daymark' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const style = head.style || {};
    const F = fontsFor(style.font);
    const ts = TEXT_SCALE[style.fontSize] || 1;
    const ls = LOGO_SCALE[style.logoSize] || 1;
    const PW = size[0];
    const PH = size[1];
    const M = 36; // the outer border sits this far in from the paper edge
    const PAD = 14; // and the content this far in from the border
    const X0 = M + PAD;
    const W = PW - 2 * X0;
    const BOTTOM = PH - M - PAD - 18; // below this a new page starts
    const withContacts = head.includeContacts !== false;
    const TXT = 8.4 * ts;
    const LINE = TXT * 1.28;

    let y = M + PAD;
    let anyImported = false;

    const set = (font, sz, color = INK) => doc.font(font).fontSize(sz).fillColor(color);

    // ---- letterhead: address block and logo in the zones the organisation chose ----
    function letterhead() {
      const addrLines = [];
      const orgSize = 9.8 * ts;
      const addrSize = 9 * ts;
      set(F.bold, orgSize);
      const orgW = doc.widthOfString(latin(head.orgName));
      set(F.regular, addrSize);
      const lines = [...(head.addressLines || []).map(latin), head.phone ? `Tel: ${latin(head.phone)}` : null].filter(Boolean);
      const site = head.website ? latin(head.website).replace(/^https?:\/\//, '') : '';
      if (site) lines.push(site);
      let aw = orgW;
      for (const l of lines) aw = Math.max(aw, doc.widthOfString(l));
      const ah = orgSize * 1.35 + lines.length * addrSize * 1.4;

      let logo = null;
      if (head.logo) {
        try {
          const img = doc.openImage(head.logo);
          const lh = 42 * ls;
          logo = { buf: head.logo, w: Math.min((img.width / img.height) * lh, W * 0.45), h: lh };
          logo.h = (img.height / img.width) * logo.w;
        } catch {
          logo = null;
        }
      }
      const xFor = (align, w) => (align === 'CENTER' ? X0 + (W - w) / 2 : align === 'RIGHT' ? X0 + W - w : X0);
      const logoAlign = ['LEFT', 'CENTER', 'RIGHT'].includes(style.logoAlign) ? style.logoAlign : 'RIGHT';
      const addrAlign = ['LEFT', 'CENTER', 'RIGHT'].includes(style.addressAlign) ? style.addressAlign : 'LEFT';
      const same = logo && logoAlign === addrAlign;
      const top = y;
      let ay = top;
      if (logo) {
        doc.image(logo.buf, xFor(logoAlign, logo.w), top, { width: logo.w, height: logo.h });
        if (same) ay = top + logo.h + 8;
      }
      const ax = xFor(addrAlign, aw);
      const alignOpt = addrAlign === 'CENTER' ? 'center' : addrAlign === 'RIGHT' ? 'right' : 'left';
      set(F.bold, orgSize);
      doc.text(latin(head.orgName), ax, ay, { width: aw + 1, align: alignOpt, lineBreak: false });
      let ly = ay + orgSize * 1.35;
      set(F.regular, addrSize);
      for (const l of lines) {
        const isSite = l === site && site;
        if (isSite) doc.fillColor(INK);
        doc.text(l, ax, ly, { width: aw + 1, align: alignOpt, lineBreak: false, underline: !!isSite, link: isSite ? head.website : undefined });
        ly += addrSize * 1.4;
      }
      void addrLines;
      const bottom = same ? ay + ah : Math.max(top + (logo ? logo.h : 0), ay + ah);
      y = bottom;
    }

    // ---- title and the boxed event details ----
    function titleAndEvent() {
      y += 16;
      set(F.bold, 13 * ts);
      doc.text('ATTENDANCE SHEET', X0, y, { width: W, align: 'center', underline: true, lineBreak: false });
      y += 13 * ts * 1.3 + 14;

      const labelSize = 7.2 * ts;
      const valSize = 10 * ts;
      const pad = 7;
      // Row 1: the event's name (and its description, when it has one).
      set(F.bold, valSize);
      const nameLines = wrap(doc, latin(head.eventName), W - 2 * pad);
      set(F.regular, 8.6 * ts);
      const descLines = head.description ? wrap(doc, latin(head.description), W - 2 * pad).slice(0, 4) : [];
      const h1 = pad + labelSize * 1.5 + nameLines.length * valSize * 1.3 + (descLines.length ? 3 + descLines.length * 8.6 * ts * 1.3 : 0) + pad;
      // Row 2: WHEN and WHERE side by side.
      const half = W / 2;
      set(F.regular, valSize);
      const whenLines = wrap(doc, latin(head.when), half - 2 * pad);
      const whereLines = wrap(doc, latin(head.venue || '-'), half - 2 * pad);
      const linkRow = head.directionsUrl ? 13 : 0;
      const h2 = pad + labelSize * 1.5 + Math.max(whenLines.length, whereLines.length + 0) * valSize * 1.3 + linkRow + pad;

      doc.lineWidth(0.7).strokeColor(INK).rect(X0, y, W, h1 + h2).stroke();
      doc.moveTo(X0, y + h1).lineTo(X0 + W, y + h1).stroke();
      doc.moveTo(X0 + half, y + h1).lineTo(X0 + half, y + h1 + h2).stroke();

      set(F.bold, labelSize);
      doc.text('EVENT DETAILS:', X0 + pad, y + pad, { lineBreak: false });
      let ty = y + pad + labelSize * 1.5;
      set(F.bold, valSize);
      for (const l of nameLines) {
        doc.text(l, X0 + pad, ty, { lineBreak: false });
        ty += valSize * 1.3;
      }
      if (descLines.length) {
        ty += 3;
        set(F.regular, 8.6 * ts, MUTED);
        for (const l of descLines) {
          doc.text(l, X0 + pad, ty, { lineBreak: false });
          ty += 8.6 * ts * 1.3;
        }
      }

      const y2 = y + h1;
      set(F.bold, labelSize);
      doc.text('WHEN:', X0 + pad, y2 + pad, { lineBreak: false });
      doc.text('WHERE:', X0 + half + pad, y2 + pad, { lineBreak: false });
      set(F.regular, valSize);
      let wy = y2 + pad + labelSize * 1.5;
      for (const l of whenLines) {
        doc.text(l, X0 + pad, wy, { lineBreak: false });
        wy += valSize * 1.3;
      }
      wy = y2 + pad + labelSize * 1.5;
      for (const l of whereLines) {
        doc.text(l, X0 + half + pad, wy, { lineBreak: false });
        wy += valSize * 1.3;
      }
      if (head.directionsUrl) {
        const dy = wy + 2;
        set(F.bold, 8.4 * ts);
        const label = 'Get directions';
        // (an underline or a link needs an explicit width in this PDF library, or the page object ends up with NaN)
        doc.text(label, X0 + half + pad, dy, { width: doc.widthOfString(label) + 2, lineBreak: false, underline: true, link: head.directionsUrl });
        // the little north-east arrow the screen version shows, drawn rather than typed (it is not in the PDF fonts)
        const ax = X0 + half + pad + doc.widthOfString(label) + 4;
        doc.lineWidth(0.8).moveTo(ax, dy + 7).lineTo(ax + 5, dy + 2).stroke();
        doc.moveTo(ax + 1.5, dy + 2).lineTo(ax + 5, dy + 2).lineTo(ax + 5, dy + 5.5).stroke();
      }
      y += h1 + h2 + 14;
    }

    // ---- roster columns ----
    // The proportions of the sheet on screen: a narrow signature column, and room for a whole phone number on one line.
    const fixed = withContacts
      ? multi
        ? [['#', 0.035], ['NAME', 0.15], ['ORGANIZATION', 0.115], ['EMAIL', 0.15], ['PHONE', 0.125], ['PHOTO/VIDEO CONSENT', 0.11]]
        : [['#', 0.043], ['NAME', 0.196], ['ORGANIZATION', 0.153], ['EMAIL', 0.182], ['PHONE', 0.151], ['PHOTO/VIDEO CONSENT', 0.155]]
      : [['#', 0.05], ['NAME', 0.28], ['ORGANIZATION', 0.27], ['PHOTO/VIDEO CONSENT', 0.14]];
    const fixedShare = fixed.reduce((n, c) => n + c[1], 0);
    const signW = W * (1 - fixedShare);
    const cols = [];
    let cx = X0;
    for (const [label, share] of fixed) {
      cols.push({ key: label, label, x: cx, w: W * share });
      cx += W * share;
    }
    const dayCols = multi ? sheet.days : [{ id: 'one', position: 1, label: null }];
    const dayW = signW / dayCols.length;
    dayCols.forEach((d) => {
      cols.push({ key: 'sign', day: d, label: 'SIGN', x: cx, w: dayW });
      cx += dayW;
    });
    const nameIdx = 1;
    void nameIdx;
    const col = (k) => cols.find((c) => c.key === k);

    function tableHead() {
      const hh = multi ? 34 : 26;
      doc.lineWidth(0.7).strokeColor(INK).rect(X0, y, W, hh).stroke();
      for (const c of cols.slice(1)) {
        if (c.key === 'sign' && multi) continue;
        doc.moveTo(c.x, y).lineTo(c.x, y + hh).stroke();
      }
      set(F.bold, 6.9 * ts);
      for (const c of cols) {
        if (c.key === 'sign' && !multi) {
          doc.text('SIGN', c.x + 5, y + (hh - 7) / 2, { width: c.w - 8, lineBreak: false });
        } else if (c.key !== 'sign') {
          const lines = wrap(doc, c.label, c.w - 8).slice(0, 2);
          const th = lines.length * 6.9 * ts * 1.25;
          lines.forEach((l, i) => doc.text(l, c.x + 5, y + (hh - th) / 2 + i * 6.9 * ts * 1.25, { lineBreak: false }));
        }
      }
      if (multi) {
        const sx = col('sign').x;
        doc.moveTo(sx, y + hh / 2 - 1).lineTo(X0 + W, y + hh / 2 - 1).stroke();
        doc.moveTo(sx, y).lineTo(sx, y + hh).stroke();
        set(F.bold, 7.2 * ts);
        doc.text('SIGNATURE', sx, y + 3.5, { width: signW, align: 'center', lineBreak: false });
        for (const c of cols.filter((k) => k.key === 'sign')) {
          doc.moveTo(c.x, y + hh / 2 - 1).lineTo(c.x, y + hh).stroke();
          set(F.bold, 6.6 * ts);
          doc.text(c.day.label, c.x, y + hh / 2 + 2, { width: c.w, align: 'center', lineBreak: false });
          set(F.regular, 5.8 * ts, MUTED);
          doc.text(`DAY ${c.day.position}`, c.x, y + hh / 2 + 9, { width: c.w, align: 'center', lineBreak: false });
        }
      }
      y += hh;
    }

    function newPage() {
      doc.addPage({ size, margin: 0 });
      y = M + PAD;
      tableHead();
    }

    const MIN_ROW = 36;
    function row(n, p) {
      set(F.regular, TXT);
      const cellText = { NAME: p.name, ORGANIZATION: p.organization, EMAIL: p.email, PHONE: p.phone };
      const wrapped = {};
      let textH = 0;
      for (const c of cols) {
        if (c.key === 'sign' || c.key === '#' || c.key === 'PHOTO/VIDEO CONSENT') continue;
        set(c.key === 'NAME' ? F.regular : F.regular, TXT);
        wrapped[c.key] = wrap(doc, latin(cellText[c.key]), c.w - 10);
        textH = Math.max(textH, wrapped[c.key].length * LINE);
      }
      const rh = Math.max(MIN_ROW, textH + 16);
      if (y + rh > BOTTOM) newPage();

      doc.lineWidth(0.7).strokeColor(INK).rect(X0, y, W, rh).stroke();
      for (const c of cols.slice(1)) doc.moveTo(c.x, y).lineTo(c.x, y + rh).stroke();

      set(F.regular, TXT, MUTED);
      doc.text(String(n), col('#').x + 5, y + 10, { lineBreak: false });
      set(F.regular, TXT);
      for (const c of cols) {
        if (!wrapped[c.key]) continue;
        wrapped[c.key].forEach((l, i) => doc.text(l, c.x + 5, y + 10 + i * LINE, { lineBreak: false }));
      }
      const cc = col('PHOTO/VIDEO CONSENT');
      set(F.regular, 7.8 * ts, p.consent === false ? '#8a1c1c' : INK);
      doc.text(p.consent === true ? 'Consented' : p.consent === false ? 'Declined' : 'Not recorded', cc.x, y + rh / 2 - 4, { width: cc.w, align: 'center', lineBreak: false });

      for (const c of cols.filter((k) => k.key === 'sign')) {
        const s = p.sigs[c.day.id];
        if (!s) {
          set(F.regular, 9, '#999999');
          doc.text('–', c.x, y + rh / 2 - 5, { width: c.w, align: 'center', lineBreak: false });
          continue;
        }
        let drawn = false;
        const png = signatureBuffer(s.signature);
        if (png) {
          try {
            doc.image(png, c.x + 5, y + 4, { fit: [c.w - 10, rh - 8], align: 'center', valign: 'center' });
            drawn = true;
          } catch {
            drawn = false;
          }
        }
        if (!drawn) {
          const initials = initialsOf(s.signature);
          if (initials) {
            set(F.italic, 14 * ts, '#16213e');
            doc.text(latin(initials), c.x, y + rh / 2 - 7, { width: c.w, align: 'center', lineBreak: false });
          } else {
            set(F.regular, 7, MUTED);
            doc.text('no signature', c.x, y + rh / 2 - 4, { width: c.w, align: 'center', lineBreak: false });
          }
        }
        if (s.imported) {
          anyImported = true;
          set(F.regular, 8, MUTED);
          doc.text('†', c.x + c.w - 9, y + 3, { lineBreak: false });
        }
      }
      y += rh;
    }

    // ---- draw ----
    letterhead();
    titleAndEvent();
    tableHead();
    if (!sheet.people.length) {
      doc.lineWidth(0.7).strokeColor(INK).rect(X0, y, W, MIN_ROW).stroke();
      set(F.italic, 9, MUTED);
      doc.text('Nobody has signed in yet.', X0 + 8, y + 13, { lineBreak: false });
      y += MIN_ROW;
    }
    sheet.people.forEach((p, i) => row(i + 1, p));

    // Notes under the table, inside the border. They carry on to a fresh page (without the table heading) if they do not fit.
    const notes = [];
    if (anyImported) notes.push('† Added from a registration list by the organiser: shown with the person’s initials, not a hand-drawn signature.');
    if (sheet.sealCode) notes.push(`Sealed sheet ${sheet.sealCode}${head.verifyUrl ? `. Check it at ${head.verifyUrl}` : ''}`);
    notes.push(['Generated ' + head.generatedAt, head.preparedBy ? 'by ' + head.preparedBy : null].filter(Boolean).join(' '));
    set(F.regular, 7.2 * ts, MUTED);
    y += 8;
    for (const n of notes) {
      const lines = wrap(doc, latin(n), W);
      if (y + lines.length * 9.5 > BOTTOM + 14) {
        doc.addPage({ size, margin: 0 });
        y = M + PAD;
        set(F.regular, 7.2 * ts, MUTED);
      }
      for (const l of lines) {
        doc.text(l, X0, y, { lineBreak: false });
        y += 9.5;
      }
    }

    // The outer border and the page number, on every page, drawn last so "page x of y" is right.
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      doc.lineWidth(0.7).strokeColor(INK).rect(M, M, PW - 2 * M, PH - 2 * M).stroke();
      if (range.count > 1) {
        set(F.regular, 7, MUTED);
        doc.text(`Page ${i + 1} of ${range.count}`, X0, PH - M - 14, { width: W, align: 'right', lineBreak: false });
      }
    }
    doc.end();
  });
}

// The headline facts for the page and the email, from the event and the organisation's brand (what
// brandForOrgId returns: already worked out, not an organisation row).
export function sheetHead(event, brand, extra) {
  const where = event.locationType === 'VIRTUAL' ? 'Virtual event' : event.address || '';
  const q = event.latitude != null && event.longitude != null ? `${event.latitude},${event.longitude}` : event.address || '';
  return {
    orgName: brand.orgName,
    addressLines: brand.addressLines || [],
    phone: brand.phone || '',
    website: brand.website || '',
    style: brand.sheet || {},
    eventName: event.name,
    description: event.description || '',
    when: formatEventWhen(event.startAt, event.endAt, event.timezone),
    venue: where,
    directionsUrl: event.locationType !== 'VIRTUAL' && q ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}` : null,
    ...extra
  };
}
