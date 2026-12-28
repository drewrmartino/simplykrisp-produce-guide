// Giveaway kits: the swap reminder counts from the date the person gives, never
// from the claim. Subscription status with the real Appstle event names.
// Made-up people, in-memory database, no email.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from './server.mjs';
import { setShopReader, summarizeShop, fromEvents } from '../api/_crisper/shop.js';
import { issueToken } from '../api/_crisper/guard.js';
import { q } from '../api/_crisper/db.js';
import { todayIn } from '../api/_crisper/shelf.js';

const TZ = 'America/Denver';
const iso = (d) => new Date(Date.now() - d * 864e5).toISOString();
const kit = (d) => ({ orders: [{ at: iso(d), productId: '15643529937215', name: 'Free Double Krisp — Momentum Recycling' }], lifecycle: [] });
let data = kit(11);
setShopReader(async () => data);
const server = createServer();
await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;
test.after(() => { server.close(); setShopReader(null); });
let n = 0;
const call = async (p, body, key) => (await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${n}`, ...(key ? { 'x-crisper-key': key } : {}) }, body: body && JSON.stringify(body) })).json();
const signup = (extra) => { n++; return call('/api/crisper/signup', { email: `kit${n}@example.com`, tz: TZ, formToken: issueToken(Date.now() - 5000), ...extra }); };

for (const ago of [11, 40]) {
  test(`kit claimed ${ago} days ago, box not ticked: we ask, and count from the answer`, async () => {
    data = kit(ago);
    const { key } = await signup({});
    let me = await call('/api/crisper/me?refreshShop=1', null, key);
    assert.equal(me.krisp.owned, false);
    assert.equal(me.shop.kitOnly, true);
    me = await call('/api/crisper/me', { settings: { hasKrisp: true, krispChangedOn: todayIn(TZ) } }, key);
    assert.equal(me.krisp.dueInDays, 30);
  });
}

test('Momentum card, Krisp ticked, no date: counts from sign-up day', async () => {
  data = kit(20);
  const { key } = await signup({ source: 'momentum', hasKrisp: true });
  const me = await call('/api/crisper/me?refreshShop=1', null, key);
  assert.equal(me.krisp.changedOn, todayIn(TZ));
});

test('a chosen date is kept; other sources never get a made-up date', async () => {
  const chosen = iso(3).slice(0, 10);
  const a = await signup({ source: 'momentum', hasKrisp: true, krispChangedOn: chosen });
  assert.equal(a.state.krisp.changedOn, chosen);
  const b = await signup({ source: 'direct', hasKrisp: true });
  assert.equal(b.state.krisp.changedOn, null);
});

test('an account already given the claim date has it cleared once', async () => {
  data = kit(15);
  const { key } = await signup({});
  const claim = data.orders[0].at.slice(0, 10);
  await q(`UPDATE crisper_users SET has_krisp = true, krisp_changed_on = $1, shop_status = '{"available":true,"autoSet":true}'::jsonb, shop_checked_at = NULL WHERE email = $2`, [claim, `kit${n}@example.com`]);
  assert.equal((await call('/api/crisper/me', null, key)).krisp.changedOn, null);
  await call('/api/crisper/me', { settings: { krispChangedOn: claim } }, key);
  await q('UPDATE crisper_users SET shop_checked_at = NULL WHERE email = $1', [`kit${n}@example.com`]);
  assert.equal((await call('/api/crisper/me', null, key)).krisp.changedOn, claim, 'their own answer stays');
});

test('a bought Double Krisp still counts from its order', () => {
  const s = summarizeShop({ orders: [...kit(20).orders, { at: iso(5), productId: '10023847821631', name: 'Double Krisp' }] }, todayIn(TZ));
  assert.equal(s.doubleKrisp.kitOnly, false);
  assert.equal(s.doubleKrisp.lastBoughtOn, iso(5).slice(0, 10));
});

const ev = (at, p = {}) => [{ at: `${at}T12:00:00Z`, p: { subscriptionContractId: 'Q', deliveryInterval: 'MONTH', deliveryIntervalCount: '3', ...p } }];
const C = 'Create Subscription Event from Appstle';
const sub = (pairs, today) => summarizeShop(fromEvents(pairs), today).subscription;

test('real Appstle names: cancelled, paused, resumed', () => {
  const made = [C, ev('2027-01-20', { nextOrderDateISO: '2027-04-20' })];
  assert.equal(sub([made, ['Subscription canceled Event from Appstle', ev('2027-01-25')]], '2027-02-01').status, 'cancelled');
  const paused = ['Subscription paused Event from Appstle', ev('2027-01-25')];
  assert.equal(sub([made, paused], '2027-02-01').status, 'paused');
  assert.equal(sub([made, paused, ['Subscription resumed Event from Appstle', ev('2027-01-28', { nextOrderDateISO: '2027-04-28' })]], '2027-02-01').nextOn, '2027-04-28');
});

test('a changed date or frequency moves the date and never revives a paused plan', () => {
  const made = [C, ev('2027-01-20', { nextOrderDateISO: '2027-04-20' })];
  const moved = ['Next Order Date Updated Event from Appstle', ev('2027-01-26', { nextOrderDateISO: '2027-05-02' })];
  assert.equal(sub([made, moved], '2027-02-01').nextOn, '2027-05-02');
  assert.equal(sub([made, ['Subscription paused Event from Appstle', ev('2027-01-25')], moved], '2027-02-01').status, 'paused');
});

test('Quarterly and yearly stay active all cycle, then go quiet', () => {
  const made = [[C, ev('2027-01-20', { nextOrderDateISO: '2027-04-20' })]];
  assert.deepEqual([sub(made, '2027-04-10').status, sub(made, '2027-04-10').nextOn, sub(made, '2027-04-10').every], ['active', '2027-04-20', '3 months']);
  assert.equal(sub(made, '2027-07-20').status, 'unknown');
  const yearly = [[C, ev('2027-01-20', { deliveryInterval: 'YEAR', deliveryIntervalCount: '1', nextOrderDateISO: '2028-01-20' })]];
  assert.equal(sub(yearly, '2027-12-20').status, 'active');
});

test('Quarterly order with no plan events: next box is three months out', () => {
  const s = summarizeShop({ orders: [{ at: '2027-01-20T12:00:00Z', productId: '1', name: 'Krisp Refills — Quarterly' }] }, '2027-04-10').subscription;
  assert.deepEqual([s.status, s.nextOn], ['active', '2027-04-20']);
});
