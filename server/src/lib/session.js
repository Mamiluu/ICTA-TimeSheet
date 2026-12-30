// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.

import crypto from 'node:crypto';
import { prisma } from './prisma.js';
import { SESSION_TTL_MS, SESSION_COOKIE_NAME } from './constants.js';
import { departmentPaused, organisationSuspended } from './userView.js';
import { unitsOfOrg } from './brand.js';
import { descendantIds } from './units.js';
import { termOver } from './termRules.js';
import { lockEndedAccount } from './terms.js';

function randomSessionId() {
  return crypto.randomBytes(32).toString('base64url');
}

const isProd = process.env.NODE_ENV === 'production';

const cookieOptions = {
  httpOnly: true,
  secure: isProd,
  sameSite: 'lax',
  maxAge: SESSION_TTL_MS,
  path: '/'
};

// The signed-in person's organisation, as its public short address, in a cookie the loading screen can read
// before anything else has loaded. It lets the page show the right organisation's logo from the first paint
// instead of the platform's own mark. Not a secret (the address is public) and not used for any access decision.
const ORG_COOKIE = 'icta_org';
export function setOrgCookie(res, slug) {
  res.cookie(ORG_COOKIE, slug, { httpOnly: false, secure: isProd, sameSite: 'lax', maxAge: SESSION_TTL_MS, path: '/' });
}
export const ORG_COOKIE_NAME = ORG_COOKIE;

export async function createSession(res, userId, req) {
  const id = randomSessionId();
  await prisma.session.create({
    data: {
      id,
      userId,
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
      ip: req.ip,
      userAgent: req.get('user-agent') || null
    }
  });
  res.cookie(SESSION_COOKIE_NAME, id, cookieOptions);
  const who = await prisma.user.findUnique({ where: { id: userId }, select: { organisation: { select: { slug: true } } } });
  if (who && who.organisation) setOrgCookie(res, who.organisation.slug);
  else res.clearCookie(ORG_COOKIE, { path: '/' });
  return id;
}

export async function destroySession(req, res) {
  const id = req.cookies && req.cookies[SESSION_COOKIE_NAME];
  if (id) {
    await prisma.session.deleteMany({ where: { id } });
  }
  res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
  res.clearCookie(ORG_COOKIE, { path: '/' });
}

// Revokes every session belonging to a user -- used when disabling an admin
// account or completing a password reset, so a stolen/still-open session
// can't outlive either event.
export function destroyAllSessionsForUser(userId) {
  return prisma.session.deleteMany({ where: { userId } });
}

// Loads the session + its user in one round trip. Every admin-scoped route
// re-checks user.status === 'ACTIVE' here (not just "a session row exists"),
// so a disabled account can't ride out a session created before it was
// disabled and a stale in-memory assumption elsewhere in the code.
export async function loadSessionUser(req) {
  const id = req.cookies && req.cookies[SESSION_COOKIE_NAME];
  if (!id) return null;

  const session = await prisma.session.findUnique({ where: { id }, include: { user: { include: { department: true, organisation: true } } } });
  if (!session) return null;
  if (session.expiresAt < new Date()) {
    await prisma.session.delete({ where: { id } }).catch(() => {});
    return null;
  }
  if (session.user.status !== 'ACTIVE') return null;
  // A term that has just run out ends the session now, without waiting for the hourly job to notice.
  if (termOver(session.user)) {
    lockEndedAccount(session.user).catch(() => {});
    return null;
  }
  if (departmentPaused(session.user)) return null;
  if (organisationSuspended(session.user)) return null;

  // A unit's super admin looks after the unit and everything beneath it (a directorate sees its divisions
  // and their programmes). Worked out once here so every route can use the same list.
  const u = session.user;
  u.scopeDepartmentIds = u.departmentId ? [u.departmentId] : [];
  if (u.role === 'SUPER_ADMIN' && u.departmentId) {
    u.scopeDepartmentIds = descendantIds(await unitsOfOrg(u.organisationId), u.departmentId);
  }
  return u;
}
