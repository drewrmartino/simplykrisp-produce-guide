// Momentum giveaway survey: claim matching, one thank-you per kit, the on/off
// switch, and the admin views. In-memory database, Klaviyo stubbed, made-up people.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer, db } from './server.mjs';
import { issueToken, SURVEYS_PER_IP_HOUR } from '../api/_crisper/guard.js';
import { createUser } from '../api/_crisper/core.js';
import surveyHandler from '../api/crisper/survey.js';
import { q, setQueryFn } from '../api/_crisper/db.js';
import { kitClaims, FREE_KIT_ID, FREE_KIT_TITLE } from '../api/_crisper/shop.js';
import { OPTIONS, cleanAnswers, parseContact, csvCell, surveyPhase, boxLink, SURVEY_ENDS_AT } from '../api/_crisper/survey.js';

process.env.KLAVIYO_PRIVATE_KEY = 'stub-not-a-real-key';
const realFetch = globalThis.fetch;
const page = readFileSync(new URL('../crisper/survey.html', import.meta.url), 'utf8');

// ---------- Klaviyo stub ----------
const METRICS = { 'Ordered Product': 'M_ORD', 'Cancelled Order': 'M_CAN' };
const people = new Map(); // profile id -> { email, phone, ordered: [], cancelled: [] }
let klaviyoUp = true;
let n = 0;
const kit = (order, extra = {}) => ({ id: `ev${++n}`, at: '2026-12-01T10:00:00+00:00', p: { ProductID: FREE_KIT_ID, Name: FREE_KIT_TITLE, OrderId: order, ...extra } });
const person = (email, ordered, { phone, cancelled = [] } = {}) => people.set(`P${++n}`, { email, phone, ordered, cancelled });
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.hostname !== 'a.klaviyo.com') return realFetch(url, opts);
  assert.equal(opts.method || 'GET', 'GET', 'the survey only reads from Klaviyo');
  if (!klaviyoUp) return new Response('{}', { status: 503 });
  const json = (data) => new Response(JSON.stringify({ data }), { status: 200 });
  const f = u.searchParams.get('filter') || '';
  if (u.pathname.endsWith('/metrics')) return json(Object.entries(METRICS).map(([name, id]) => ({ id, attributes: { name } })));
  if (u.pathname.endsWith('/profiles')) {
    const [, field, value] = /^equals\((\w+),"(.*)"\)$/.exec(f);
    return json([...people].filter(([, p]) => (field === 'email' ? p.email : p.phone) === value).map(([id]) => ({ id })));
  }
  const [, pid, metric] = /profile_id,"(\w+)"\),equals\(metric_id,"(\w+)"/.exec(f);
  const list = people.get(pid)[metric === 'M_ORD' ? 'ordered' : 'cancelled'];
  return json(list.map((e) => ({ id: e.id, attributes: { datetime: e.at, event_properties: e.p } })));
};

// ---------- helpers ----------
const server = createServer();
await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;
test.after(() => { server.close(); globalThis.fetch = realFetch; });
let ip = 0;
const post = async (path, body, headers = {}) => {
  const res = await realFetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${++ip % 250}`, ...headers }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
};
const survey = (body, headers) => post('/api/crisper/survey', body, headers);
const form = (contact, extra = {}) => ({ submissionId: randomUUID(), contact, answers: { cases: 'both', tossed: 'little' }, formToken: issueToken(Date.now() - 5000), ...extra });
const rowsFor = (contact) => q('SELECT * FROM crisper_survey_responses WHERE contact = $1', [contact]);
const admin = async (extra = '', key = 'dev-admin') => realFetch(`${base}/api/crisper/admin?key=${key}&view=survey${extra}`);
const loadCodes = (rewardCodes, key = 'dev-admin') => post('/api/crisper/admin', { key, rewardCodes });
const clearCodes = () => q('DELETE FROM crisper_reward_codes WHERE response_id IS NULL');

// ---------- matching ----------

test('a claim found by email is matched, and no claim details come back', async () => {
  person('ana@example.com', [kit('9000000000001')]);
  const r = await survey(form(' Ana@Example.com ', { contactOk: true }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.status, 'matched');
  assert.deepEqual(Object.keys(r.data).sort(), ['boxAvailable', 'choice', 'status', 'token']);
  assert.doesNotMatch(JSON.stringify(r.data), /9000000000001|Momentum/);
  const [row] = await rowsFor('ana@example.com');
  assert.equal(row.claim_ref, 'order:9000000000001');
  assert.equal(row.contact_ok, true);
  assert.equal(row.quote_ok, false);
});

test('a claim found by phone is matched however the number is typed', async () => {
  person('phone@example.com', [kit('9000000000002')], { phone: '+15555550102' });
  // 555 is not a valid US area code to dial, but it is a safe made-up number.
  assert.equal((await survey(form('(555) 555-0102'))).data.status, 'matched');
  assert.deepEqual(parseContact('1-555-555-0102'), { phone: '+15555550102' });
  assert.deepEqual(parseContact('+44 20 7946 0958'), { phone: '+442079460958' });
  for (const bad of ['', '12345', 'ana@', 'call me', '555-0102']) assert.equal(parseContact(bad), null, bad);
});

test('no claim: answers are saved as unmatched and there is no thank-you', async () => {
  person('buyer@example.com', [{ id: 'x1', at: '2026-12-01T10:00:00+00:00', p: { ProductID: '10023847821631', Name: 'Double Krisp', OrderId: '9000000000003' } }]);
  for (const who of ['nobody@example.com', 'buyer@example.com']) {
    const r = await survey(form(who));
    assert.equal(r.data.status, 'unmatched');
    assert.equal('boxAvailable' in r.data, false);
    assert.equal((await survey({ token: r.data.token, choice: 'swap' })).status, 409);
    const [row] = await rowsFor(who);
    assert.equal(row.answers.tossed, 'little');
    assert.equal(row.thank_you, null);
  }
});

test('one response and one thank-you per claim, whoever submits second', async () => {
  person('dup@example.com', [kit('9000000000004')], { phone: '+15555550104' });
  const a = await survey(form('dup@example.com'));
  const b = await survey(form('+1 555 555 0104'));
  assert.equal(a.data.status, 'matched');
  assert.equal(b.data.status, 'duplicate');
  assert.equal((await survey({ token: b.data.token, choice: 'swap' })).status, 409);
  await assert.rejects(q(`UPDATE crisper_survey_responses SET claim_ref = 'order:9000000000004' WHERE contact = '+15555550104'`), /unique|duplicate/i);
  // Two at once.
  person('twin@example.com', [kit('9000000000005')]);
  const both = await Promise.all([survey(form('twin@example.com')), survey(form('twin@example.com'))]);
  assert.deepEqual(both.map((r) => r.data.status).sort(), ['duplicate', 'matched']);
});

test('a retried submit is the same response, not a second one', async () => {
  person('retry@example.com', [kit('9000000000006')]);
  const f = form('retry@example.com');
  const a = await survey(f);
  const b = await survey(f);
  assert.deepEqual(a.data, b.data);
  assert.equal((await rowsFor('retry@example.com')).length, 1);
});

test('someone with two kits can answer once for each', async () => {
  person('two@example.com', [kit('9000000000007'), kit('9000000000008')]);
  const s = [];
  for (let i = 0; i < 3; i++) s.push((await survey(form('two@example.com'))).data.status);
  assert.deepEqual(s, ['matched', 'matched', 'duplicate']);
});

test('Klaviyo down: saved as unchecked, then matched on a re-check', async () => {
  person('later@example.com', [kit('9000000000009')]);
  klaviyoUp = false;
  const r = await survey(form('later@example.com'));
  assert.equal(r.status, 200);
  assert.equal(r.data.status, 'unchecked');
  assert.equal((await rowsFor('later@example.com'))[0].answers.cases, 'both');
  assert.equal((await survey({ token: r.data.token, choice: 'swap' })).status, 409);
  assert.equal((await survey({ token: r.data.token, recheck: true })).data.status, 'unchecked');
  klaviyoUp = true;
  assert.equal((await survey({ token: r.data.token, recheck: true })).data.status, 'matched');
});

test('no Klaviyo key at all is also unchecked, not unmatched', async () => {
  const key = process.env.KLAVIYO_PRIVATE_KEY;
  delete process.env.KLAVIYO_PRIVATE_KEY;
  assert.equal((await survey(form('nokey@example.com'))).data.status, 'unchecked');
  process.env.KLAVIYO_PRIVATE_KEY = key;
});

test('reading claims: order ids, missing order ids, cancelled orders', () => {
  const at = '2026-12-01T10:00:00+00:00';
  const p = { ProductID: FREE_KIT_ID, Name: FREE_KIT_TITLE };
  const refs = (x) => kitClaims(x).map((c) => c.ref);
  // Order number at the front of $event_id.
  assert.deepEqual(refs({ ordered: [{ id: 'a', at, p: { ...p, $event_id: '6000000000001:14000000000001:0' } }] }), ['order:6000000000001']);
  // A leading product id is not an order number, or everyone would share one claim.
  assert.deepEqual(refs({ ordered: [{ id: 'a', at, p: { ...p, $event_id: `${FREE_KIT_ID}:1` } }] }), ['event:a']);
  // No id: units from one order (same moment) are one claim.
  assert.deepEqual(refs({ ordered: [{ id: 'b', at, p }, { id: 'a', at, p }, { id: 'c', at: '2026-12-05T10:00:00+00:00', p }] }), ['event:a', 'event:c']);
  // Title alone counts only when there is no product id.
  assert.equal(refs({ ordered: [{ id: 'a', at, p: { Name: FREE_KIT_TITLE } }] }).length, 1);
  assert.equal(refs({ ordered: [{ id: 'a', at, p: { ProductID: '1', Name: FREE_KIT_TITLE } }] }).length, 0);
  // Cancelled: by order id, or when there is only one kit it could be.
  const later = '2026-12-02T10:00:00+00:00';
  assert.deepEqual(refs({ ordered: [{ id: 'a', at, p: { ...p, OrderId: '1' } }, { id: 'b', at, p: { ...p, OrderId: '2' } }], cancelled: [{ id: 'z', at: later, p: { OrderId: '1' } }] }), ['order:2']);
  assert.deepEqual(refs({ ordered: [{ id: 'a', at, p }], cancelled: [{ id: 'z', at: later, p: { Items: [FREE_KIT_TITLE] } }] }), []);
  assert.deepEqual(refs({ ordered: [{ id: 'a', at, p }], cancelled: [{ id: 'z', at: later, p: { Items: ['Something else'] } }] }), ['event:a']);
});

test('a cancelled claim gets no thank-you', async () => {
  person('cancelled@example.com', [kit('9000000000010')], { cancelled: [{ id: 'c1', at: '2026-12-02T10:00:00+00:00', p: { $event_id: '9000000000010' } }] });
  assert.equal((await survey(form('cancelled@example.com'))).data.status, 'unmatched');
});

// ---------- My Krisper account ----------

test('a signed-in browser uses the account email and links the response', async () => {
  person('member@example.com', [kit('9000000000011')]);
  const { user, key } = await createUser({ email: 'member@example.com', tz: 'America/Denver' });
  const h = { 'x-crisper-key': key };
  const g = await (await realFetch(base + '/api/crisper/survey', { headers: h })).json();
  assert.deepEqual(g.account, { email: 'member@example.com' });
  const r = await survey(form('', { answers: { cases: 'one', tossed: 'some', appUse: 'never', appBetter: 'Scan faster' } }), h);
  assert.equal(r.data.status, 'matched');
  const [row] = await rowsFor('member@example.com');
  assert.equal(row.user_id, user.id);
  assert.deepEqual(row.answers, { cases: 'one', tossed: 'some', appBetter: 'Scan faster' });
  // Bad key: treated as signed out.
  assert.equal((await (await realFetch(base + '/api/crisper/survey', { headers: { 'x-crisper-key': 'x'.repeat(32) } })).json()).account, null);

  // Deleting the account removes the answers and email but keeps the claim used.
  await survey({ token: r.data.token, choice: 'swap' });
  await post('/api/crisper/me', { deleteAccount: true }, h);
  const left = await q(`SELECT * FROM crisper_survey_responses WHERE claim_ref = 'order:9000000000011'`);
  assert.equal(left.length, 1);
  assert.deepEqual([left[0].contact, left[0].user_id, left[0].answers, left[0].thank_you], [null, null, {}, 'swap']);
  assert.equal((await survey(form('member@example.com'))).data.status, 'duplicate');
});

// ---------- thank-you ----------

test('with no codes loaded the box is unavailable and the swap still works', async () => {
  await clearCodes();
  person('nocodes@example.com', [kit('9000000000012')]);
  const { data } = await survey(form('nocodes@example.com'));
  assert.equal(data.boxAvailable, false);
  const box = await survey({ token: data.token, choice: 'box' });
  assert.equal(box.status, 409);
  assert.match(box.data.error, /ran out/);
  assert.equal((await rowsFor('nocodes@example.com'))[0].thank_you, null);
  assert.equal((await survey({ token: data.token, choice: 'swap' })).data.choice, 'swap');
});

test('two people, one code: exactly one gets it', async () => {
  await clearCodes();
  assert.equal((await loadCodes('TESTCODE-RACE')).data.added, 1);
  person('race1@example.com', [kit('9000000000013')]);
  person('race2@example.com', [kit('9000000000014')]);
  const [a, b] = await Promise.all([survey(form('race1@example.com')), survey(form('race2@example.com'))]);
  assert.ok(a.data.boxAvailable && b.data.boxAvailable);
  const r = await Promise.all([a, b].map((x) => survey({ token: x.data.token, choice: 'box' })));
  assert.deepEqual(r.map((x) => x.status).sort(), [200, 409]);
  const won = r.find((x) => x.status === 200).data;
  assert.equal(won.code, 'TESTCODE-RACE');
  assert.equal(won.link, boxLink('TESTCODE-RACE'));
  assert.equal((await q(`SELECT count(*)::int AS n FROM crisper_survey_responses WHERE thank_you = 'box'`))[0].n, 1);
});

test('the choice is stored once, even from two tabs at once', async () => {
  await clearCodes();
  await loadCodes('TESTCODE-A\nTESTCODE-B');
  person('tabs@example.com', [kit('9000000000015')]);
  const { data } = await survey(form('tabs@example.com'));
  assert.equal((await survey({ token: data.token, choice: 'both' })).status, 400);
  const r = await Promise.all(['box', 'box', 'swap'].map((choice) => survey({ token: data.token, choice })));
  assert.equal(new Set(r.map((x) => x.data.choice)).size, 1);
  const first = r[0].data;
  const again = await survey({ token: data.token, choice: first.choice === 'box' ? 'swap' : 'box' });
  assert.deepEqual(again.data, first);
  assert.deepEqual((await survey({ token: data.token })).data, first, 'coming back shows the same thing');
  const used = await q(`SELECT count(response_id)::int AS n FROM crisper_reward_codes WHERE code IN ('TESTCODE-A','TESTCODE-B')`);
  assert.equal(used[0].n, first.choice === 'box' ? 1 : 0);
  const forged = data.token.slice(0, -1) + (data.token.endsWith('A') ? 'B' : 'A');
  assert.equal((await survey({ token: forged })).status, 404);
});

test('the box link applies the code, then adds the quarterly plan', () => {
  const u = new URL(boxLink('TEST-1'));
  assert.equal(u.origin + u.pathname, 'https://simplykrisp.com/discount/TEST-1');
  const add = new URL(u.searchParams.get('redirect'), u.origin);
  assert.equal(add.pathname, '/cart/add');
  assert.deepEqual(Object.fromEntries(add.searchParams), { id: '67936528073023', quantity: '1', selling_plan: '10358456639', return_to: '/cart' });
});

// ---------- answers ----------

test('questions a person should skip are not stored', () => {
  const all = { casesWhy: 'w', useful: 'u', problems: ['smell', 'other'], problemsOther: 'o', lastTossedItem: 'Kale', lastTossedWhy: 'forgot', next: 'monthly', nextWhy: 'n', appUse: 'several', appBetter: 'b', appWhyNot: 'slow', frustrating: 'f' };
  const never = cleanAnswers({ ...all, cases: 'never', tossed: 'none' });
  for (const k of ['useful', 'problems', 'problemsOther', 'next', 'nextWhy', 'appWhyNot']) assert.equal(k in never, false, k);
  assert.equal(never.casesWhy, 'w');
  const both = cleanAnswers({ ...all, cases: 'both', tossed: 'none' });
  assert.equal('casesWhy' in both, false);
  assert.equal(both.next, 'monthly');
  const stopped = cleanAnswers({ ...all, cases: 'both', tossed: 'none', appUse: 'stopped' });
  assert.equal('appBetter' in stopped, false);
  assert.equal(stopped.appWhyNot, 'slow');
  assert.equal('lastTossedItem' in cleanAnswers({ ...all, cases: 'both', tossed: 'none', lastTossedWhy: 'none' }), false);
  assert.deepEqual(cleanAnswers({ cases: 'both', tossed: 'none', problems: ['nothing', 'smell'], bought: ['nothing'] }), { cases: 'both', tossed: 'none', problems: ['smell'], bought: ['nothing'] });
});

test('only question 1, question 2 and the contact are required; unknown choices are refused', async () => {
  assert.throws(() => cleanAnswers({ tossed: 'none' }), /question 1/);
  assert.throws(() => cleanAnswers({ cases: 'both' }), /question 2/);
  for (const bad of [{ cases: 'toString' }, { next: 'free' }, { problems: 'smell' }, { bought: ['x'] }]) assert.throws(() => cleanAnswers({ cases: 'both', tossed: 'none', ...bad }), /not recognised/);
  assert.equal((await survey(form(''))).status, 400);
  assert.equal(cleanAnswers({ cases: 'both', tossed: 'none', useful: 'x'.repeat(5000) }).useful.length, 2000);
});

test('the page shows the same options the server stores, with nothing pre-ticked and no em dashes', () => {
  const shown = {};
  for (const m of page.matchAll(/<input type="(?:radio|checkbox)" name="(\w+)" value="(\w+)" \/> <span>([^<]+)/g)) (shown[m[1]] ||= {})[m[2]] = m[3];
  delete shown.choice;
  assert.deepEqual(shown, OPTIONS);
  assert.doesNotMatch(page, /<input[^>]* checked/);
  assert.doesNotMatch(page, /\u2014/);
  assert.match(page, /<meta name="robots" content="noindex" \/>/);
});

// ---------- guard ----------

test('bots: no token, too fast, traps and too many tries', async () => {
  assert.equal((await survey(form('bot@example.com', { formToken: '' }))).status, 400);
  assert.equal((await survey(form('bot@example.com', { formToken: issueToken() }))).status, 429);
  for (const trap of [{ website: 'http://spam.example' }, { agree: true }]) assert.equal((await survey(form('bot@example.com', trap))).data.status, 'unmatched');
  assert.equal((await rowsFor('bot@example.com')).length, 0);
  const h = { 'x-forwarded-for': '192.0.2.77' };
  for (let i = 0; i < SURVEYS_PER_IP_HOUR; i++) assert.equal((await survey(form(`burst${i}@example.com`), h)).status, 200);
  assert.equal((await survey(form('burst-over@example.com'), h)).status, 429);
});

// ---------- switch and end date ----------

test('merging alone opens nothing: production and previews need the switch', async () => {
  const phases = {};
  for (const env of ['production', 'preview', undefined]) for (const flag of ['1', '0', undefined]) {
    if (env) process.env.VERCEL_ENV = env; else delete process.env.VERCEL_ENV;
    if (flag) process.env.CRISPER_SURVEY_OPEN = flag; else delete process.env.CRISPER_SURVEY_OPEN;
    phases[`${env}/${flag}`] = surveyPhase(SURVEY_ENDS_AT - 1);
  }
  assert.deepEqual(phases, {
    'production/1': 'open', 'production/0': 'not_yet', 'production/undefined': 'not_yet',
    'preview/1': 'open', 'preview/0': 'not_yet', 'preview/undefined': 'not_yet',
    'undefined/1': 'open', 'undefined/0': 'not_yet', 'undefined/undefined': 'open',
  });
  process.env.CRISPER_SURVEY_OPEN = '0';
  const g = await (await realFetch(base + '/api/crisper/survey')).json();
  assert.deepEqual(g, { phase: 'not_yet', message: "This survey isn't open yet." });
  assert.equal((await survey(form('early@example.com'))).status, 403);
  assert.equal((await rowsFor('early@example.com')).length, 0);
  delete process.env.CRISPER_SURVEY_OPEN;
});

test('closes after March 31, 2027 in Denver', async () => {
  const denver = (t) => new Date(t).toLocaleString('en-US', { timeZone: 'America/Denver' });
  assert.equal(denver(SURVEY_ENDS_AT), '4/1/2027, 12:00:00 AM');
  person('last@example.com', [kit('9000000000016')]);
  person('late@example.com', [kit('9000000000017')]);
  // The handler sees the pretend date. The HTTP layer is skipped and the
  // database keeps the real time, or their own timers would wait for months.
  const realNow = Date.now;
  const setNow = (t) => { Date.now = () => t; };
  setQueryFn(async (text, params) => {
    const pretend = Date.now; Date.now = realNow;
    try { return (await db.query(text, params)).rows; } finally { Date.now = pretend; }
  });
  const call = async (body) => {
    const out = { status: 200 };
    const res = { setHeader() {}, status(c) { out.status = c; return res; }, json(o) { out.data = JSON.parse(JSON.stringify(o)); return res; } };
    await surveyHandler({ method: body ? 'POST' : 'GET', headers: { 'x-forwarded-for': '198.51.100.251' }, body }, res);
    return { status: out.status, data: out.data };
  };
  setNow(SURVEY_ENDS_AT - 1000);
  try {
    const last = await call(form('last@example.com'));
    assert.equal(last.data.status, 'matched');
    setNow(SURVEY_ENDS_AT);
    assert.equal((await call()).data.phase, 'ended');
    assert.equal((await call(form('late@example.com'))).status, 403);
    // Submitted in time: a day to finish the last step, then closed.
    setNow(SURVEY_ENDS_AT + 25 * 3600e3);
    assert.equal((await call({ token: last.data.token, choice: 'swap' })).status, 403);
    setNow(SURVEY_ENDS_AT + 3600e3);
    assert.equal((await call({ token: last.data.token, choice: 'swap' })).data.choice, 'swap');
  } finally {
    Date.now = realNow;
    setQueryFn(async (text, params) => (await db.query(text, params)).rows);
  }
});

// ---------- admin ----------

test('admin: key required for reading, exporting and loading codes', async () => {
  for (const key of ['', 'wrong']) {
    assert.equal((await admin('', key)).status, 403);
    assert.equal((await admin('&format=csv', key)).status, 403);
    assert.equal((await loadCodes('TESTCODE-NO', key)).status, 403);
  }
  assert.equal((await q(`SELECT 1 FROM crisper_reward_codes WHERE code = 'TESTCODE-NO'`)).length, 0);
});

test('admin: codes load once each, and the mail list has order references only', async () => {
  await clearCodes();
  const r = await loadCodes('testcode-1\nTESTCODE-1, TESTCODE-2\n<b>\nab');
  assert.deepEqual([r.data.added, r.data.skipped, r.data.left], [2, 3, 2]);
  assert.equal((await loadCodes('TESTCODE-2')).data.added, 0);
  assert.equal((await loadCodes('  ')).status, 400);
  const a = await (await admin()).json();
  assert.equal(a.codes.left, 2);
  assert.equal(a.codes.loaded, a.codes.given + a.codes.left);
  assert.equal(a.counts.swap, a.toMail.length);
  assert.ok(a.toMail.length >= 2);
  for (const m of a.toMail) assert.deepEqual(Object.keys(m).sort(), ['chosen_at', 'claim_ref', 'claimed_at', 'sachets']);
});

test('admin: the CSV has every response and disarms spreadsheet formulas', async () => {
  await survey(form('csv@example.com', { answers: { cases: 'took_out', casesWhy: '=HYPERLINK("http://x.example","hi")', tossed: 'lot', frustrating: 'Commas, "quotes"\nand lines' } }));
  const res = await admin('&format=csv');
  assert.match(res.headers.get('content-type'), /text\/csv/);
  const csv = await res.text();
  assert.ok(csv.includes(`"'=HYPERLINK(""http://x.example"",""hi"")"`));
  assert.ok(csv.includes('"Commas, ""quotes""\nand lines"'));
  assert.ok(csv.includes('"I took them out"'));
  assert.doesNotMatch(csv, /(^|,)"\s*[=+@-]/m);
  for (const s of ['=1', '+1', '-1', '@x', '\t=1', '  =1']) assert.match(csvCell(s), /^"'/);
  assert.equal(csvCell('kale'), '"kale"');
});

// ---------- routes ----------

test('/krisper/survey serves the page and /feedback points to it', async () => {
  assert.match(await (await realFetch(base + '/krisper/survey')).text(), /How did your free Krisp kit work out\?/);
  const f = await realFetch(base + '/feedback', { redirect: 'manual' });
  assert.equal(f.headers.get('location'), '/krisper/survey');
  const v = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.deepEqual(v.redirects, [{ source: '/feedback', destination: '/krisper/survey', permanent: false }]);
  assert.ok(v.rewrites.some((r) => r.source === '/krisper/survey' && r.destination === '/crisper/survey.html'));
});
