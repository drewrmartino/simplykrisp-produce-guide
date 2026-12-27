// Sign-up bot guard: bots get no account and no email; people still get in.
// Runs against the in-memory database with Klaviyo stubbed, so nothing here
// touches production data or sends a real email.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from './server.mjs';
import { issueToken, SIGNUPS_PER_IP_HOUR } from '../api/_crisper/guard.js';

process.env.KLAVIYO_PRIVATE_KEY = 'stub-not-a-real-key';
const realFetch = globalThis.fetch;
const sent = []; // every Klaviyo event the app tried to send
globalThis.fetch = async (url, opts = {}) => {
  if (String(url).startsWith('https://a.klaviyo.com/')) {
    const body = JSON.parse(opts.body || '{}');
    const a = (body.data && body.data.attributes) || {};
    const metric = a.metric && a.metric.data.attributes.name;
    const email = a.profile && a.profile.data.attributes.email;
    sent.push({ path: new URL(url).pathname, metric, email });
    return new Response('{}', { status: 202, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(url, opts);
};

const server = createServer();
await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;
const post = async (body, ip = '203.0.113.7', extra = {}) => {
  const res = await realFetch(base + '/api/crisper/signup', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...extra }, body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
};
const ok = () => issueToken(Date.now() - 5000); // a form that has been open 5 s
const emailsTo = (email) => sent.filter((s) => s.email === email && s.metric);
const users = async () => (await (await realFetch(`${base}/api/crisper/admin?key=dev-admin`)).json()).funnel.signups;

test.after(() => { server.close(); globalThis.fetch = realFetch; });

test('GET hands out a form token', async () => {
  const r = await (await realFetch(base + '/api/crisper/signup')).json();
  assert.match(r.formToken, /^\d+\.[A-Za-z0-9_-]{32}$/);
});

test('bots are blocked and get no account and no email', async () => {
  const before = await users();
  // 1. Filled the hidden trap field: looks like success, nothing happens.
  const trap = await post({ email: 'victim1@example.com', hasKrisp: true, formToken: ok(), website: 'http://spam.example' });
  assert.equal(trap.status, 200);
  assert.equal(trap.data.exists, true);
  assert.equal(trap.data.key, undefined);
  // 2. Replayed the POST with no token (how the current bots look).
  const none = await post({ email: 'victim2@example.com', hasKrisp: true });
  assert.equal(none.status, 400);
  // 3. Forged token.
  const forged = await post({ email: 'victim3@example.com', formToken: `${Date.now() - 9000}.${'A'.repeat(32)}` });
  assert.equal(forged.status, 400);
  // 4. Expired token (older than a day).
  const old = await post({ email: 'victim4@example.com', formToken: issueToken(Date.now() - 25 * 3600e3) });
  assert.equal(old.status, 400);
  // 5. Submitted faster than a person can (token just issued).
  const fast = await post({ email: 'victim5@example.com', formToken: issueToken() });
  assert.equal(fast.status, 429);
  assert.ok(fast.data.retryAfterMs > 0 && fast.data.retryAfterMs <= 3500);
  // 6. Lost-link form without a token.
  const lost = await post({ email: 'victim6@example.com', resend: true });
  assert.equal(lost.status, 400);

  assert.equal(await users(), before, 'no accounts created');
  for (let i = 1; i <= 6; i++) assert.equal(emailsTo(`victim${i}@example.com`).length, 0, `no email to victim${i}`);
});

test('a ticked trap checkbox gets no account and no email, even with a valid token', async () => {
  const before = await users();
  // Same details as the December bot: both optional boxes ticked, plus the trap.
  const r = await post({ email: 'ticker@example.com', tz: 'Europe/Moscow', source: 'direct', hasKrisp: true, marketingConsent: true, formToken: ok(), website: '', agree: true });
  assert.equal(r.status, 200);
  assert.equal(r.data.key, undefined);
  assert.equal(await users(), before);
  assert.equal(emailsTo('ticker@example.com').length, 0);
});

test('iPhone-app requests get no bypass: same token check, same trap', async () => {
  const app = { origin: 'capacitor://localhost' };
  assert.equal((await post({ email: 'appbot@example.com' }, '203.0.113.8', app)).status, 400);
  assert.equal((await post({ email: 'appbot@example.com', resend: true }, '203.0.113.8', app)).status, 400);
  const r = await post({ email: 'app.user@example.com', formToken: ok() }, '203.0.113.8', app);
  assert.equal(r.status, 200);
  assert.ok(r.data.key);
  assert.equal(emailsTo('appbot@example.com').length, 0);
});

test('a real person can sign up (one welcome email)', async () => {
  const r = await post({ email: 'New.Person@Example.com', firstName: '', tz: 'America/Denver', hasKrisp: true, marketingConsent: true, formToken: ok(), website: '', agree: false });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.key && r.data.state);
  assert.deepEqual(emailsTo('new.person@example.com').map((s) => s.metric), ['Krisper Signed Up']);
});

test('a person who submits fast gets in after the short wait', async () => {
  const t = issueToken(Date.now() - 1000);
  const first = await post({ email: 'quick@example.com', formToken: t });
  assert.equal(first.status, 429);
  await new Promise((r) => setTimeout(r, first.data.retryAfterMs));
  const second = await post({ email: 'quick@example.com', formToken: t });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.ok(second.data.key);
});

test('an existing user can get a sign-in link, at most one per 10 minutes', async () => {
  const a = await post({ email: 'new.person@example.com', formToken: ok() });
  assert.equal(a.data.exists, true);
  assert.equal(a.data.key, undefined);
  const b = await post({ email: 'new.person@example.com', resend: true, formToken: ok() });
  assert.deepEqual(b.data, { ok: true, emailed: true }, 'same generic answer when held back');
  const links = emailsTo('new.person@example.com').filter((s) => s.metric === 'Krisper Link Requested');
  assert.equal(links.length, 1);
  // Unknown address: same answer, no email.
  const c = await post({ email: 'nobody-here@example.com', resend: true, formToken: ok() });
  assert.deepEqual(c.data, { ok: true, emailed: true });
  assert.equal(emailsTo('nobody-here@example.com').length, 0);
});

test('several people on one network can all sign up and sign in', async () => {
  const ip = '198.51.100.20';
  for (let i = 1; i <= 6; i++) {
    const r = await post({ email: `house${i}@example.com`, tz: 'America/Denver', formToken: ok() }, ip);
    assert.equal(r.status, 200, `house${i}: ${JSON.stringify(r.data)}`);
    assert.ok(r.data.key);
  }
  for (let i = 1; i <= 6; i++) {
    await post({ email: `house${i}@example.com`, resend: true, formToken: ok() }, ip);
    assert.equal(emailsTo(`house${i}@example.com`).filter((s) => s.metric === 'Krisper Link Requested').length, 1, `house${i} got a link`);
  }
});

test(`one network is capped at ${SIGNUPS_PER_IP_HOUR} new accounts an hour; other networks are not affected`, async () => {
  const ip = '192.0.2.55';
  for (let i = 1; i <= SIGNUPS_PER_IP_HOUR; i++) {
    const r = await post({ email: `burst${i}@example.com`, formToken: ok() }, ip);
    assert.equal(r.status, 200, `burst${i}`);
  }
  const over = await post({ email: 'burst-over@example.com', formToken: ok() }, ip);
  assert.equal(over.status, 429);
  assert.equal(emailsTo('burst-over@example.com').length, 0);
  const elsewhere = await post({ email: 'elsewhere@example.com', formToken: ok() }, '192.0.2.99');
  assert.equal(elsewhere.status, 200);
});

test('rate limits apply to iPhone-app requests too', async () => {
  const app = { origin: 'capacitor://localhost' };
  // 192.0.2.55 used up its hourly sign-ups in the test above.
  const over = await post({ email: 'app-over@example.com', formToken: ok() }, '192.0.2.55', app);
  assert.equal(over.status, 429);
  assert.equal(emailsTo('app-over@example.com').length, 0);
});

test('guard rows do not count as users or activity in the scorecard', async () => {
  const admin = await (await realFetch(`${base}/api/crisper/admin?key=dev-admin`)).json();
  // app.user + new.person + quick + 6 house + 10 burst + elsewhere
  assert.equal(admin.funnel.signups, 20);
});
