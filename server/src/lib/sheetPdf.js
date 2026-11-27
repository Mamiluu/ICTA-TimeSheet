// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// The attendance sheet as a PDF, for an organiser to email or send on. Laid out like the printed
// register: landscape A4, black ruled lines, one row per person with their signature in its own
// column, and the organisation's name and accent colour on a plain letterhead. A sheet that has been
// sealed carries its seal code and the address that checks it.
//
// Two honest touches:
//   - a person added from a registration list has no hand-drawn signature, only generated initials;
//     those rows are marked with a dagger and the page says so, so nobody reads them as signed by hand;
//   - phone numbers and emails can be left out (includeContacts: false), for a copy going outside the
//     organisation that only needs to show who attended.
//
// collectSheet() reads the data; buildSheetPdf() draws it and has no database access, so it can be tested alone.

import PDFDocument from 'pdfkit';
import { prisma } from './prisma.js';
import { formatEventWhen, formatInZone } from './timezone.js';

const PAGE = { w: 841.89, h: 595.28 };
const M = 36; // page margin
const ROW_H = 30;
const BLACK = '#000000';
const INK = '#1a1a1a';
const MUTED = '#555555';

// Helvetica (built into every PDF reader) covers Latin text and common punctuation. Anything else would
// print as a blank box, so it becomes a question mark rather than silently vanishing.
const latin = (s) => String(s ?? '').replace(/\s+/g, ' ').replace(/[^ -ÿ–—‘’“”•…]/g, '?');

// Everything the sheet shows, for one event. Retired entries are left out. For a multi-day event each
// day lists the people who signed that day, with that day's signature.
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
  const person = (a, sig) => ({
    name: a.name,
    organization: a.organization || '',
    email: a.email || '',
    phone: a.phone || '',
    consent: a.photoVideoConsent,
    signature: sig.signature,
    imported: !!sig.isImportedSignature
  });
  let sections;
  if (days.length > 1) {
    sections = days.map((d) => ({
      label: `Day ${d.position} · ${formatInZone(d.startAt, event.timezone, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}`,
      rows: attendance.filter((a) => a.daySignatures.some((s) => s.dayId === d.id)).map((a) => person(a, a.daySignatures.find((s) => s.dayId === d.id)))
    }));
  } else {
    // One day (or none recorded): everyone on the sheet, with the signature they signed it with.
    sections = [{ label: null, rows: attendance.map((a) => person(a, { signature: (a.daySignatures[0] || a).signature, isImportedSignature: (a.daySignatures[0] || a).isImportedSignature })) }];
  }
  return { sections, people: attendance.length, sealCode: seal ? seal.id : null };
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

// head: { orgName, accent, eventName, when, venue, generatedAt, preparedBy, verifyUrl, includeContacts }
export function buildSheetPdf(head, sheet) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: [PAGE.w, PAGE.h], margin: M, bufferPages: true, info: { Title: `Attendance sheet: ${latin(head.eventName)}`, Author: latin(head.orgName), Creator: 'Daymark' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const accent = /^#[0-9a-f]{6}$/i.test(head.accent || '') ? head.accent : '#c8102e';
    const W = PAGE.w - M * 2;
    const withContacts = head.includeContacts !== false;
    // Column widths as shares of the table width: a person's contact details are optional.
    const shape = withContacts
      ? [['#', 0.03], ['Name', 0.2], ['Organization', 0.17], ['Phone', 0.115], ['Email', 0.205], ['Consent', 0.075], ['Signature', 0.205]]
      : [['#', 0.04], ['Name', 0.27], ['Organization', 0.27], ['Consent', 0.11], ['Signature', 0.31]];
    const cols = [];
    let cx = M;
    for (const [label, share] of shape) {
      cols.push({ label, x: cx, w: W * share });
      cx += W * share;
    }
    const colOf = (label) => cols.find((c) => c.label === label);

    let y = M;
    let anyImported = false;

    function tableHead() {
      doc.save().rect(M, y, W, 20).fill('#f1f1f1').restore();
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor(INK);
      for (const c of cols) doc.text(c.label.toUpperCase(), c.x + 5, y + 6.5, { width: c.w - 8, height: 10, ellipsis: true, lineBreak: false });
      doc.lineWidth(0.7).strokeColor(BLACK).rect(M, y, W, 20).stroke();
      for (const c of cols.slice(1)) doc.moveTo(c.x, y).lineTo(c.x, y + 20).stroke();
      y += 20;
    }

    function pageTop(first) {
      y = M;
      doc.save().rect(0, 0, PAGE.w, 5).fill(accent).restore();
      y = M - 8;
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor(MUTED).text(latin(head.orgName).toUpperCase(), M, y, { characterSpacing: 1.1, lineBreak: false });
      doc.font('Helvetica').text('ATTENDANCE SHEET', M, y, { width: W, align: 'right', characterSpacing: 1.1, lineBreak: false });
      y += 18;
      if (first) {
        doc.font('Helvetica-Bold').fontSize(20).fillColor(INK).text(latin(head.eventName), M, y, { width: W - 150, lineGap: 1 });
        y = doc.y + 4;
        doc.font('Helvetica').fontSize(9.5).fillColor(MUTED);
        const meta = [head.when, head.venue].filter(Boolean).map(latin).join('   ·   ');
        if (meta) { doc.text(meta, M, y, { width: W - 150 }); y = doc.y + 2; }
        // The head count, boxed at the right of the title like a register's running total.
        const bx = M + W - 128;
        doc.lineWidth(0.7).strokeColor(BLACK).rect(bx, M + 8, 128, 46).stroke();
        doc.font('Helvetica-Bold').fontSize(22).fillColor(INK).text(String(sheet.people), bx, M + 13, { width: 128, align: 'center', lineBreak: false });
        doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(sheet.people === 1 ? 'PERSON SIGNED IN' : 'PEOPLE SIGNED IN', bx, M + 40, { width: 128, align: 'center', characterSpacing: 0.6, lineBreak: false });
        y = Math.max(y, M + 62) + 8;
        doc.lineWidth(0.7).strokeColor(BLACK).moveTo(M, y).lineTo(M + W, y).stroke();
        y += 12;
      } else {
        y += 4;
      }
    }

    function ensure(need) {
      if (y + need <= PAGE.h - M - 18) return;
      doc.addPage();
      pageTop(false);
      tableHead();
    }

    function row(n, p) {
      ensure(ROW_H);
      doc.lineWidth(0.7).strokeColor(BLACK).rect(M, y, W, ROW_H).stroke();
      for (const c of cols.slice(1)) doc.moveTo(c.x, y).lineTo(c.x, y + ROW_H).stroke();
      const cell = (label, text, opts = {}) => {
        const c = colOf(label);
        doc.font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(opts.size || 9).fillColor(opts.color || INK);
        doc.text(latin(text), c.x + 5, y + (opts.top ?? 9), { width: c.w - 10, height: ROW_H - 8, ellipsis: true, lineBreak: opts.wrap === true });
      };
      cell('#', String(n), { color: MUTED, size: 8.5 });
      cell('Name', p.name, { bold: true });
      cell('Organization', p.organization);
      if (withContacts) {
        cell('Phone', p.phone, { size: 8.5 });
        cell('Email', p.email, { size: 8 });
      }
      // "Consent" is to being photographed and recorded at the event, as on the printed sheet.
      cell('Consent', p.consent === true ? 'Yes' : p.consent === false ? 'No' : 'Not recorded', { size: 8, color: p.consent === false ? '#8a1c1c' : INK });

      const sc = colOf('Signature');
      const png = signatureBuffer(p.signature);
      let drawn = false;
      if (png) {
        try {
          doc.image(png, sc.x + 6, y + 3, { fit: [sc.w - 12, ROW_H - 6], align: 'center', valign: 'center' });
          drawn = true;
        } catch {
          drawn = false;
        }
      }
      if (!drawn) {
        const initials = initialsOf(p.signature);
        if (initials) {
          doc.font('Helvetica-Oblique').fontSize(15).fillColor('#16213e').text(latin(initials), sc.x, y + 8, { width: sc.w - 14, align: 'center', lineBreak: false });
        } else {
          doc.font('Helvetica').fontSize(8).fillColor(MUTED).text('no signature', sc.x, y + 11, { width: sc.w, align: 'center', lineBreak: false });
        }
      }
      if (p.imported) {
        anyImported = true;
        doc.font('Helvetica').fontSize(8).fillColor(MUTED).text('†', sc.x + sc.w - 10, y + 4, { lineBreak: false });
      }
      y += ROW_H;
    }

    pageTop(true);
    for (const s of sheet.sections) {
      if (s.label) {
        ensure(20 + 20 + ROW_H);
        doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(latin(s.label), M, y, { continued: true, lineBreak: false });
        doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(`   ${s.rows.length} signed`, { lineBreak: false });
        y += 18;
      }
      ensure(20 + ROW_H);
      tableHead();
      if (!s.rows.length) {
        ensure(ROW_H);
        doc.lineWidth(0.7).strokeColor(BLACK).rect(M, y, W, ROW_H).stroke();
        doc.font('Helvetica-Oblique').fontSize(9).fillColor(MUTED).text('Nobody signed in on this day.', M + 8, y + 10, { lineBreak: false });
        y += ROW_H;
      }
      s.rows.forEach((p, i) => row(i + 1, p));
      y += 16;
    }
    if (anyImported) {
      ensure(24);
      doc.font('Helvetica').fontSize(8).fillColor(MUTED).text('† Added from a registration list by the organiser: shown with the person’s initials, not a hand-drawn signature.', M, y, { width: W });
    }

    // Footer on every page, drawn last so "page x of y" is right.
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      const keep = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const fy = PAGE.h - 24;
      doc.lineWidth(0.5).strokeColor('#999999').moveTo(M, fy - 6).lineTo(M + W, fy - 6).stroke();
      const left = [
        `Prepared ${head.generatedAt}`,
        head.preparedBy ? `by ${head.preparedBy}` : null,
        sheet.sealCode ? `Sealed sheet ${sheet.sealCode}${head.verifyUrl ? ` · check at ${head.verifyUrl}` : ''}` : null
      ].filter(Boolean).map(latin).join('   ·   ');
      doc.font('Helvetica').fontSize(7.5).fillColor(MUTED).text(left, M, fy, { width: W - 80, lineBreak: false });
      doc.text(`Page ${i + 1} of ${range.count}`, M, fy, { width: W, align: 'right', lineBreak: false });
      doc.page.margins.bottom = keep;
    }
    doc.end();
  });
}

// The headline facts the page and the email both use.
export function sheetHead(event, brand, extra) {
  return {
    orgName: brand.orgName,
    accent: brand.accent,
    eventName: event.name,
    when: formatEventWhen(event.startAt, event.endAt, event.timezone),
    venue: event.locationType === 'VIRTUAL' ? 'Virtual event' : event.address || '',
    ...extra
  };
}
