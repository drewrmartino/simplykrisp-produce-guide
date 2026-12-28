// "Send me tips and offers": the right people join the list, nobody else.
// In-memory database, Klaviyo stubbed. No real data and no real email.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from './server.mjs';
import { issueToken } from '../api/_crisper/guard.js';
import { createUser } from '../api/_crisper/core.js';
import { krisperForEmail } from '../api/crisper/shopify.js';

process.env.KLAVIYO_PRIVATE_KEY = 'stub-not-a-real-key';
process.env.KLAVIYO_CRISPER_LIST_ID = 'TESTLIST';
const realFetch = globalThis.fetch;
const joins = [];
let klaviyoStatus = 202;
globalThis.fetch = async (url, opts = {}) => {
  if (!String(url).startsWith('https://a.klaviyo.com/')) return realFetch(url, opts);
  if (String(url).endsWith('/profile-subscription-bulk-create-jobs')) {
    if (klaviyoStatus >= 400) return new Response('{}', { status: klaviyoStatus });
    const d = JSON.parse(opts.body).data;
    const p = d.attributes.profiles.data[0].attributes;
    joins.push({ email: p.email, list: d.relationships.list.data.id, consent: p.subscriptions.email.marketing.consent });
  }
  return new Response('{"data":[]}', { status: 202, headers: { 'content-type': 'application/json' } });
};

const server = createServer();
await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;
let ip = 1;
const post = async (path, body, key) => {
  const res = await realFetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `203.0.113.${ip}`, ...(key ? { 'x-crisper-key': key } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
};
const signup = (email, extra = {}) => { ip++; return post('/api/crisper/signup', { email, tz: 'America/Denver', formToken: issueToken(Date.now() - 5000), ...extra }); };
const addFood = (key) => post('/api/crisper/items', { add: [{ produce: 'Broccoli', qty: 1 }] }, key);
const joined = (email) => joins.filter((j) => j.email === email);

test.after(() => { server.close(); globalThis.fetch = realFetch; });

test('ticked: joins the configured list once, on first use', async () => {
  const { data } = await signup('ticked@example.com', { marketingConsent: true });
  assert.equal(joined('ticked@example.com').length, 0, 'not at sign-up');
  assert.equal((await addFood(data.key)).status, 200);
  await addFood(data.key);
  assert.deepEqual(joined('ticked@example.com'), [{ email: 'ticked@example.com', list: 'TESTLIST', consent: 'SUBSCRIBED' }]);
});

test('ticked: saving a setting or pasting a receipt also counts as first use', async () => {
  const a = await signup('setting@example.com', { marketingConsent: true });
  await post('/api/crisper/me', { settings: { firstName: 'Test' } }, a.data.key);
  assert.equal(joined('setting@example.com').length, 1);
  const b = await signup('receipt@example.com', { marketingConsent: true });
  const r = await post('/api/crisper/receipt', { text: 'Broccoli 2.99\nRomaine lettuce 3.49' }, b.data.key);
  assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 200));
  assert.equal(joined('receipt@example.com').length, 1);
});

test('two requests at once join only once', async () => {
  const { data } = await signup('twice@example.com', { marketingConsent: true });
  await Promise.all([addFood(data.key), addFood(data.key), addFood(data.key)]);
  assert.equal(joined('twice@example.com').length, 1);
});

test('not ticked: never joins', async () => {
  const { data } = await signup('unticked@example.com');
  await addFood(data.key);
  assert.equal(joined('unticked@example.com').length, 0);
});

test('accounts from before the fix never join, even after they use the app or sign up again', async () => {
  // Same shape as the December fakes: consent recorded, no tips_pending.
  const old = await createUser({ email: 'old@example.com', tz: 'Europe/Moscow', hasKrisp: true, marketingConsent: true, source: 'direct' });
  await addFood(old.key);
  await post('/api/crisper/me', { settings: { firstName: 'Old' } }, old.key);
  const again = await signup('old@example.com', { marketingConsent: true });
  assert.equal(again.data.exists, true);
  await addFood(old.key);
  assert.equal(joined('old@example.com').length, 0);
});

test('bots never join: trapped, or let in but never using the app', async () => {
  const trapped = await signup('trapped@example.com', { marketingConsent: true, agree: true });
  assert.equal(trapped.data.key, undefined);
  const slipped = await signup('slipped@example.com', { marketingConsent: true, hasKrisp: true });
  assert.ok(slipped.data.key);
  assert.equal(joined('trapped@example.com').length + joined('slipped@example.com').length, 0);
});

test('Shopify sign-in never shows the box, so it never joins', async () => {
  const { key } = await krisperForEmail('shopper@example.com');
  await addFood(key);
  assert.equal(joined('shopper@example.com').length, 0);
});

test('Klaviyo down or list not set: the person is not blocked, and joins on the next use', async () => {
  const { data } = await signup('retry@example.com', { marketingConsent: true });
  klaviyoStatus = 500;
  assert.equal((await addFood(data.key)).status, 200);
  klaviyoStatus = 202;
  delete process.env.KLAVIYO_CRISPER_LIST_ID;
  assert.equal((await addFood(data.key)).status, 200);
  assert.equal(joined('retry@example.com').length, 0);
  process.env.KLAVIYO_CRISPER_LIST_ID = 'TESTLIST';
  await addFood(data.key);
  assert.equal(joined('retry@example.com').length, 1);
});
