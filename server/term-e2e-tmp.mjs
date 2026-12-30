import { prisma } from './src/lib/prisma.js';
import { lockAllEnded, sendTermNotices, handOverEvents } from './src/lib/terms.js';
const out = [];
const ok = (name, cond) => { out.push((cond ? 'PASS ' : 'FAIL ') + name); };
const tag = 'zz' + Date.now();
let made = { users: [], events: [] };
try {
  const org = await prisma.organisation.create({ data: { name: tag, slug: tag } });
  made.org = org.id;
  const dept = await prisma.department.create({ data: { organisationId: org.id, name: tag, slug: tag } });
  made.dept = dept.id;
  const base = { role: 'COUNTY_ADMIN', status: 'ACTIVE', county: 'Mombasa', departmentId: dept.id, organisationId: dept.organisationId, passwordHash: 'x' };
  const day = 86400000;
  const intern = await prisma.user.create({ data: { ...base, email: tag + '-intern@example.org', accountType: 'INTERN', termStartsAt: new Date(Date.now() - 365 * day), termEndsAt: new Date(Date.now() - 1000) } });
  const successor = await prisma.user.create({ data: { ...base, email: tag + '-next@example.org' } });
  const soon = await prisma.user.create({ data: { ...base, email: tag + '-soon@example.org', accountType: 'INTERN', termEndsAt: new Date(Date.now() + 10 * day) } });
  const staff = await prisma.user.create({ data: { ...base, email: tag + '-staff@example.org' } });
  made.users.push(intern.id, successor.id, soon.id, staff.id);
  await prisma.session.create({ data: { id: tag + 's', userId: intern.id, expiresAt: new Date(Date.now() + day) } });
  const ev = await prisma.event.create({ data: { slug: tag + '-ev', name: 'Term test', startAt: new Date(), endAt: new Date(Date.now() + 3600000), timezone: 'Africa/Nairobi', locationType: 'VIRTUAL', meetingLink: 'https://example.org/m', county: 'Mombasa', ownerId: intern.id, departmentId: dept.id, organisationId: dept.organisationId, days: { create: [{ position: 1, startAt: new Date(), endAt: new Date(Date.now() + 3600000) }] } } });
  made.events.push(ev.id);

  const n = await lockAllEnded();
  ok('one ended account locked (got ' + n + ')', n >= 1);
  const i2 = await prisma.user.findUnique({ where: { id: intern.id } });
  ok('intern is DISABLED with reason TERM_ENDED', i2.status === 'DISABLED' && i2.disabledReason === 'TERM_ENDED' && !!i2.disabledAt);
  ok('their session was ended', (await prisma.session.count({ where: { userId: intern.id } })) === 0);
  ok('staff untouched', (await prisma.user.findUnique({ where: { id: staff.id } })).status === 'ACTIVE');
  ok('soon-ending intern still active', (await prisma.user.findUnique({ where: { id: soon.id } })).status === 'ACTIVE');
  ok('an audit entry was written', (await prisma.auditLog.count({ where: { action: 'ADMIN_TERM_ENDED', targetId: intern.id } })) === 1);
  const again = await lockAllEnded();
  ok('locking twice writes one entry', (await prisma.auditLog.count({ where: { action: 'ADMIN_TERM_ENDED', targetId: intern.id } })) === 1);

  const w1 = await sendTermNotices();
  const s1 = await prisma.user.findUnique({ where: { id: soon.id } });
  ok('a 14-day warning is claimed for 10 days left (notice=' + s1.termNoticeDays + ', sent=' + w1 + ')', s1.termNoticeDays === 14 && w1 >= 1);
  const w2 = await sendTermNotices();
  ok('and not claimed again', w2 === 0);

  const r = await handOverEvents(i2, successor);
  ok('event handed over (' + JSON.stringify(r) + ')', r.moved === 1 && r.skipped === 0);
  ok('owner is now the successor', (await prisma.event.findUnique({ where: { id: ev.id } })).ownerId === successor.id);
} catch (e) { out.push('ERROR ' + e.stack); }
finally {
  await prisma.eventDay.deleteMany({ where: { eventId: { in: made.events } } }).catch(() => {});
  await prisma.event.deleteMany({ where: { id: { in: made.events } } }).catch((e) => out.push('cleanup event: ' + e.message));
  await prisma.session.deleteMany({ where: { userId: { in: made.users } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch((e) => out.push('cleanup users: ' + e.message));
  if (made.org) {
    await prisma.auditLog.deleteMany({ where: { organisationId: made.org } }).catch((e) => out.push('cleanup audit: ' + e.message));
    await prisma.department.deleteMany({ where: { id: made.dept } }).catch((e) => out.push('cleanup dept: ' + e.message));
    await prisma.organisation.deleteMany({ where: { id: made.org } }).catch((e) => out.push('cleanup org: ' + e.message));
  }
  console.log(out.join('\n'));
  await prisma.$disconnect();
}