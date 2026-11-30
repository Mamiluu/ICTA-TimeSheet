// Throwaway: checks the notification emails of the Owner "fold" on the LOCAL dev database. Deleted after use.
process.env.PORT = '3057';
process.env.BREVO_API_KEY = 'test-key';
process.env.GMAIL_SENDER_ADDRESS = 'noreply@test.local';
process.env.PUBLIC_APP_URL = 'http://localhost:3057';
import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
const realFetch = globalThis.fetch;
const mails = [];
let failFor = null;
globalThis.fetch = async (url, opts) => {
  if (String(url).includes('brevo')) {
    const b = JSON.parse(opts.body);
    if (failFor && b.to[0].email === failFor) return new Response('nope', { status: 500 });
    mails.push({ to: b.to[0].email, subject: b.subject, html: b.htmlContent, from: b.sender.name });
    return new Response('{}', { status: 201 });
  }
  return realFetch(url, opts);
};
await prisma.$executeRawUnsafe('TRUNCATE "Organisation","Department","User","Event" CASCADE');
const out = [];
const t = (n, c, x) => out.push((c ? 'PASS' : 'FAIL') + ' | ' + n + (c ? '' : ' | ' + JSON.stringify(x).slice(0, 700)));
const icta = await prisma.organisation.create({ data: { name: 'ICT Authority', slug: 'icta' } });
const kd = await prisma.organisation.create({ data: { name: 'ICT Authority - KDEAP', slug: 'icta-kdeap' } });
const unit = await prisma.department.create({ data: { organisationId: icta.id, name: 'KDEAP', slug: 'kdeap', kind: 'PROGRAMME' } });
const oldDept = await prisma.department.create({ data: { organisationId: kd.id, name: 'KDEAP', slug: 'kdeap' } });
const owner = await prisma.user.create({ data: { email: 'owner@test.local', role: 'OWNER', status: 'ACTIVE' } });
const mk = (e, role, extra = {}) => prisma.user.create({ data: { email: e, role, status: 'ACTIVE', organisationId: kd.id, departmentId: oldDept.id, passwordHash: 'x', ...extra } });
const a1 = await mk('kdeapinfo@icta.go.ke', 'PLATFORM_ADMIN');
const a2 = await mk('dept@icta.go.ke', 'SUPER_ADMIN', { county: 'Kisumu' });
const a3 = await mk('third@icta.go.ke', 'COUNTY_ADMIN', { county: 'Kisumu' });
await mk('waiting@icta.go.ke', 'COUNTY_ADMIN', { status: 'PENDING', county: 'Kisumu' });
await prisma.event.create({ data: { slug: 'e1', name: 'E1', startAt: new Date(), endAt: new Date(Date.now() + 36e5), timezone: 'Africa/Nairobi', locationType: 'PHYSICAL', county: 'Kisumu', ownerId: a3.id, departmentId: oldDept.id, organisationId: kd.id } });
const sid = (await prisma.session.create({ data: { userId: owner.id, expiresAt: new Date(Date.now() + 36e5) } })).id;
await import('./src/index.js');
await new Promise((r) => setTimeout(r, 1500));
const call = async (method, path, body) => {
  const res = await realFetch('http://localhost:3057' + path, { method, headers: { 'Content-Type': 'application/json', Cookie: 'icta_session=' + sid }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() };
};
const base = '/api/owner/organisations/' + kd.id + '/fold';
const ov = (await call('GET', base)).data;
const assignments = { ...ov.defaults, [(await prisma.user.findUnique({ where: { email: 'waiting@icta.go.ke' } })).id]: 'RETIRE' };
const choose = { targetOrgId: icta.id, unitId: unit.id, assignments, counties: {} };

let r = await call('POST', base, { preview: true, ...choose });
t('preview lists who will be emailed, without the never-activated account', r.data.ok && r.data.plan.willEmail.length === 3 && !r.data.plan.willEmail.includes('waiting@icta.go.ke'), r.data);

failFor = 'third@icta.go.ke';
r = await call('POST', base, choose);
t('the move still succeeds when one email fails, and says who', r.data.ok && r.data.notified.failed.length === 1 && r.data.notified.failed[0] === 'third@icta.go.ke' && r.data.notified.sent.length === 2 && r.data.notified.skipped[0] === 'waiting@icta.go.ke', r.data);
t('the move really happened', (await prisma.user.findUnique({ where: { email: 'kdeapinfo@icta.go.ke' } })).role === 'SUPER_ADMIN', '');
const m = Object.fromEntries(mails.map((x) => [x.to, x]));
t('org account email: unit super admin, same password, ICT Authority look', /now the super admin of <strong>KDEAP/.test(m['kdeapinfo@icta.go.ke'].html) && /password are the same/.test(m['kdeapinfo@icta.go.ke'].html) && /ICT Authority/.test(m['kdeapinfo@icta.go.ke'].from) && /localhost:3057\/login/.test(m['kdeapinfo@icta.go.ke'].html), m['kdeapinfo@icta.go.ke']);
t('county admin email names the county and the super admin', /county admin for <strong>Kisumu/.test(m['dept@icta.go.ke'].html) && /kdeapinfo@icta.go.ke/.test(m['dept@icta.go.ke'].html), m['dept@icta.go.ke']);
failFor = null;

// undo: everyone restored is told; also check the retire wording by moving again without failures
r = await call('POST', base + '/undo', { foldId: (await call('GET', '/api/owner/organisations')).data.organisations.find((o) => o.id === kd.id).fold.id });
t('undo succeeds and emails the three activated accounts', r.data.ok && r.data.notified.sent.length === 3, r.data);
const undoMail = mails.filter((x) => /reversed/.test(x.subject));
t('undo email is sent in the old organisation\'s look and says it was reversed', undoMail.length === 3 && /KDEAP/.test(undoMail[0].from) && /exactly as it was/.test(undoMail[0].html), undoMail[0]);
mails.length = 0;
r = await call('POST', base, { ...choose, notify: true });
const retired = mails.find((x) => x.to === 'third@icta.go.ke');
t('retired account email explains it was closed and who has its events', retired && /has been closed/.test(retired.subject) && /managed by <strong>dept@icta.go.ke/.test(retired.html) && !/Log in/.test(retired.html), retired);
await call('POST', base + '/undo', { foldId: (await call('GET', '/api/owner/organisations')).data.organisations.find((o) => o.id === kd.id).fold.id, notify: false });
mails.length = 0;
r = await call('POST', base, { ...choose, notify: false });
t('with the tick off nobody is emailed', r.data.ok && r.data.notified === null && mails.length === 0, { n: mails.length, r: r.data });

await prisma.$disconnect();
console.log(out.join('\n'));
process.exit(0);
