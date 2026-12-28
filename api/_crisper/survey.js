// Momentum giveaway survey: when it is open, what counts as a valid answer, the
// claim match, the one-time thank-you, and the admin views.
//
// Answers are saved before Klaviyo is asked anything, so a slow or broken lookup
// can never lose them. One matched response per claimed kit and one thank-you
// per response are enforced by the database (see the schema in db.js).

import { createHmac, timingSafeEqual } from 'node:crypto';
import { q, one } from './db.js';
import { secret, cleanEmail } from './core.js';
import { findKitClaims } from './shop.js';
import { bad } from './http.js';

// ---------- open or closed ----------

// The end of March 31, 2027 in Denver (MDT, UTC-6).
export const SURVEY_ENDS_AT = Date.parse('2027-04-01T06:00:00Z');
// Someone who submits just before the end can still pick their thank-you.
const CHOICE_GRACE_MS = 24 * 3600e3;

// 'open' | 'not_yet' | 'ended'. Merging this code opens nothing: any Vercel
// deployment needs CRISPER_SURVEY_OPEN=1. That includes previews, because they
// share the production database. Only local dev and tests are open by default.
export function surveyPhase(now = Date.now()) {
  const flag = process.env.CRISPER_SURVEY_OPEN;
  const local = !process.env.VERCEL_ENV || process.env.VERCEL_ENV === 'development';
  if (flag !== '1' && !(local && !flag)) return 'not_yet';
  return now < SURVEY_ENDS_AT ? 'open' : 'ended';
}

export const CLOSED_COPY = {
  not_yet: "This survey isn't open yet.",
  ended: 'This survey has closed. Thank you to everyone who answered.',
};

// phase check for actions on an already saved response
export function mayFinish(now = Date.now()) {
  const phase = surveyPhase(now);
  return phase === 'open' || (phase === 'ended' && now < SURVEY_ENDS_AT + CHOICE_GRACE_MS);
}

// ---------- questions ----------
// Keys are stored; labels are what people saw. dev/survey.test.mjs checks that
// the page shows exactly these.

export const OPTIONS = {
  cases: { both: 'Both in crisper drawers', one: 'One in a drawer', elsewhere: 'Somewhere else', took_out: 'I took them out', never: 'I never set them up' },
  tossed: { none: 'None', little: 'A little', some: 'Some', lot: 'A lot' },
  problems: { no_difference: "Didn't notice a difference", smell: 'Smell', mess: 'Mess or damage', setup: 'Setup was unclear', when_to_swap: 'Hard to know when to swap', space: 'Took up space', other: 'Other', nothing: 'Nothing went wrong' },
  lastTossedWhy: { forgot: 'Forgot about it', spoiled: 'Spoiled sooner than I expected', too_much: 'Bought too much', disliked: 'Nobody wanted it', none: "Haven't thrown any out", other: 'Other' },
  bought: { containers: 'Containers', bags: 'Bags or wraps', liners: 'Drawer liners', sachets: 'Produce-saver sachets or pods', app: 'An app', nothing: 'Nothing', other: 'Other' },
  appUse: { several: 'Several times', once_twice: 'Once or twice', stopped: 'Opened it once and stopped', never: 'Never opened it' },
  appWhyNot: { unclear: "Didn't know what it was for", slow: 'Adding food took too long', no_account: "Didn't want an account", no_need: "Didn't need it", other: 'Other' },
  next: { stop: 'Stop using them', monthly: 'Buy refills monthly, $8.99 a month', quarterly: 'Buy refills quarterly, $14.99 every 3 months', yearly: 'Buy refills yearly, $49.99 a year', something_else: 'Buy something else', unsure: 'Not sure' },
};
const MULTI = new Set(['problems', 'bought']);
const TEXT = ['casesWhy', 'useful', 'problemsOther', 'lastTossedItem', 'appBetter', 'nextWhy', 'frustrating'];
const TEXT_MAX = 2000;

const has = (map, k) => typeof k === 'string' && Object.hasOwn(map, k);

// Raw form answers -> clean answers. Unknown choices are refused; answers to
// questions this person should have skipped are dropped.
export function cleanAnswers(raw, { signedIn = false } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const a = {};
  for (const [k, map] of Object.entries(OPTIONS)) {
    const v = src[k];
    if (v == null || v === '') continue;
    if (MULTI.has(k)) {
      if (!Array.isArray(v) || !v.every((x) => has(map, x))) throw bad('One of the answers was not recognised. Reload the page and try again.');
      const picks = Object.keys(map).filter((x) => v.includes(x));
      const real = picks.filter((x) => x !== 'nothing'); // "Nothing" plus something else = something else
      if (picks.length) a[k] = real.length ? real : picks;
    } else {
      if (!has(map, v)) throw bad('One of the answers was not recognised. Reload the page and try again.');
      a[k] = v;
    }
  }
  for (const k of TEXT) {
    const t = typeof src[k] === 'string' ? src[k].replace(/\u0000/g, '').trim().slice(0, TEXT_MAX) : '';
    if (t) a[k] = t;
  }
  if (!a.cases) throw bad('Please answer question 1: where are your two Krisp cases now?');
  if (!a.tossed) throw bad('Please answer question 2: how much produce did you throw out?');

  const drop = (...ks) => ks.forEach((k) => delete a[k]);
  if (a.cases !== 'took_out' && a.cases !== 'never') drop('casesWhy');
  if (a.cases === 'never') drop('useful', 'problems', 'problemsOther', 'next', 'nextWhy');
  if (!(a.problems || []).includes('other')) drop('problemsOther');
  if (a.lastTossedWhy === 'none') drop('lastTossedItem');
  if (signedIn) drop('appUse');
  const uses = signedIn || a.appUse === 'several' || a.appUse === 'once_twice';
  if (!uses) drop('appBetter');
  if (a.appUse !== 'stopped' && a.appUse !== 'never') drop('appWhyNot');
  return a;
}

// "Email or phone" -> { email } | { phone } (E.164, US unless it starts with +) | null
export function parseContact(input) {
  const s = String(input || '').trim();
  if (s.includes('@')) {
    const email = cleanEmail(s);
    return email ? { email } : null;
  }
  if (!/^\+?[\d\s().-]{7,25}$/.test(s)) return null;
  const digits = s.replace(/\D/g, '');
  if (s.startsWith('+')) return /^[1-9]\d{7,14}$/.test(digits) ? { phone: `+${digits}` } : null;
  if (/^1?[2-9]\d{9}$/.test(digits)) return { phone: `+1${digits.slice(-10)}` };
  return null;
}

// ---------- response tokens ----------
// Handed out after a submit so this browser can finish the thank-you step later.

const sign = (id) => createHmac('sha256', secret()).update(`crisper-survey:${id}`).digest('base64url').slice(0, 32);
const tokenFor = (id) => `${id}.${sign(id)}`;

export async function responseFromToken(token) {
  const m = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{32})$/.exec(String(token || ''));
  if (!m || !timingSafeEqual(Buffer.from(sign(m[1])), Buffer.from(m[2]))) throw bad('We could not find that survey. Reload the page and try again.', 404);
  const r = await one('SELECT * FROM crisper_survey_responses WHERE id = $1', [m[1]]);
  if (!r) throw bad('We could not find that survey. Reload the page and try again.', 404);
  return r;
}

// ---------- submit and match ----------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function saveResponse({ submissionId, user, contact, answers, contactOk, quoteOk }) {
  if (!UUID.test(String(submissionId || ''))) throw bad('This page is out of date. Reload it and try again.');
  await q(
    `INSERT INTO crisper_survey_responses (submission_id, user_id, contact, answers, contact_ok, quote_ok)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6) ON CONFLICT (submission_id) DO NOTHING`,
    [submissionId, user ? user.id : null, contact.email || contact.phone, JSON.stringify(answers), !!contactOk, !!quoteOk],
  );
  return one('SELECT * FROM crisper_survey_responses WHERE submission_id = $1', [submissionId]);
}

// Look the claim up for a response that hasn't been checked yet. Safe to repeat.
export async function checkClaim(r) {
  if (r.status !== 'unchecked' || !r.contact) return r;
  const claims = await findKitClaims(r.contact.includes('@') ? { email: r.contact } : { phone: r.contact });
  if (!claims) return r; // Klaviyo can't say: stays unchecked
  for (const c of claims) {
    try {
      await q(
        `UPDATE crisper_survey_responses SET status = 'matched', claim_ref = $2, claim_at = $3 WHERE id = $1 AND status = 'unchecked'`,
        [r.id, c.ref, c.at],
      );
      return one('SELECT * FROM crisper_survey_responses WHERE id = $1', [r.id]);
    } catch (e) {
      // This claim already has its response. Try the person's next kit, if any.
      if (e.code !== '23505' && !/unique|duplicate/i.test(e.message)) throw e;
    }
  }
  await q(`UPDATE crisper_survey_responses SET status = $2 WHERE id = $1 AND status = 'unchecked'`, [r.id, claims.length ? 'duplicate' : 'unmatched']);
  return one('SELECT * FROM crisper_survey_responses WHERE id = $1', [r.id]);
}

// ---------- thank-you ----------

const STORE = 'https://simplykrisp.com';
export const BOX_VARIANT = '67936528073023';
export const BOX_SELLING_PLAN = '10358456639'; // Quarterly refills

// Shopify's cart permalinks (/cart/VARIANT:1) don't support selling plans, so
// that form would sell a one-time box. This applies the code with Shopify's
// discount link, then adds the item with its plan and stops at the cart, where
// the plan and price show before checkout.
// https://shopify.dev/docs/apps/build/checkout/create-cart-permalinks#limitations
export function boxLink(code) {
  const add = `/cart/add?id=${BOX_VARIANT}&quantity=1&selling_plan=${BOX_SELLING_PLAN}&return_to=/cart`;
  return `${STORE}/discount/${encodeURIComponent(code)}?redirect=${encodeURIComponent(add)}`;
}

const codesLeft = async () => (await one('SELECT count(*)::int AS n FROM crisper_reward_codes WHERE response_id IS NULL')).n;

// Everything the page may know about a saved response. Never the claim itself.
export async function responseView(r) {
  const v = { token: tokenFor(r.id), status: r.status, choice: r.thank_you || null };
  if (r.status !== 'matched') return v;
  if (r.thank_you === 'box') {
    const c = await one('SELECT code FROM crisper_reward_codes WHERE response_id = $1', [r.id]);
    if (c) { v.code = c.code; v.link = boxLink(c.code); }
  } else if (!r.thank_you) v.boxAvailable = (await codesLeft()) > 0;
  return v;
}

export async function chooseThankYou(r, choice) {
  if (choice !== 'swap' && choice !== 'box') throw bad('Pick one of the two options.');
  if (r.status !== 'matched') throw bad('There is no thank-you to choose for this survey.', 409);
  if (r.thank_you) return r; // already chosen: stays as it was
  if (choice === 'swap') {
    await q(`UPDATE crisper_survey_responses SET thank_you = 'swap', chosen_at = now() WHERE id = $1 AND status = 'matched' AND thank_you IS NULL`, [r.id]);
  } else {
    // One statement, so the choice and the code are saved together or not at all.
    // The row lock on r stops a second tab; SKIP LOCKED stops two people from
    // getting the same code.
    await q(
      `WITH r AS (
         SELECT id FROM crisper_survey_responses WHERE id = $1 AND status = 'matched' AND thank_you IS NULL FOR UPDATE
       ), c AS (
         SELECT code FROM crisper_reward_codes WHERE response_id IS NULL AND EXISTS (SELECT 1 FROM r)
          ORDER BY added_at, code LIMIT 1 FOR UPDATE SKIP LOCKED
       ), used AS (
         UPDATE crisper_reward_codes k SET response_id = r.id, assigned_at = now() FROM r, c WHERE k.code = c.code RETURNING k.response_id
       )
       UPDATE crisper_survey_responses s SET thank_you = 'box', chosen_at = now() FROM used WHERE s.id = used.response_id`,
      [r.id],
    );
  }
  const after = await one('SELECT * FROM crisper_survey_responses WHERE id = $1', [r.id]);
  if (!after.thank_you) throw bad('The free 3-month boxes just ran out. Your answers are saved, and the free swap is still available.', 409);
  return after;
}

// "Delete my Krisper" removes everything. A used claim keeps only its order
// reference and thank-you, so a mailing isn't lost and a kit can't be used twice.
export async function forgetSurvey(user) {
  const mine = '(user_id = $1 OR contact = $2)';
  await q(`DELETE FROM crisper_survey_responses WHERE ${mine} AND claim_ref IS NULL`, [user.id, user.email]);
  await q(`UPDATE crisper_survey_responses SET user_id = NULL, contact = NULL, contact_ok = false, quote_ok = false, answers = '{}'::jsonb WHERE ${mine}`, [user.id, user.email]);
}

// ---------- admin ----------

export async function loadCodes(pasted) {
  const all = String(pasted || '').split(/[\s,;]+/).filter(Boolean);
  if (!all.length) throw bad('Paste at least one code.');
  if (all.length > 5000) throw bad('Paste 5,000 codes or fewer at a time.');
  const valid = [...new Set(all.filter((c) => /^[A-Za-z0-9_-]{4,64}$/.test(c)).map((c) => c.toUpperCase()))]; // Shopify ignores case
  const added = valid.length
    ? await q('INSERT INTO crisper_reward_codes (code) SELECT unnest($1::text[]) ON CONFLICT (code) DO NOTHING RETURNING code', [valid])
    : [];
  return { ok: true, added: added.length, skipped: all.length - added.length, left: await codesLeft() };
}

const COLUMNS = [
  ['cases', '1. Where are the cases'], ['casesWhy', '1. What got in the way'], ['tossed', '2. Thrown out, last 2 weeks'],
  ['useful', '3. Most useful'], ['problems', "3. Didn't work well"], ['problemsOther', '3. Other'],
  ['lastTossedItem', '4. Last item thrown out'], ['lastTossedWhy', '4. Why'], ['bought', '5. Bought in the past year'],
  ['appUse', '6. My Krisper use'], ['appBetter', '6. Do better'], ['appWhyNot', '6. Main reason not'],
  ['next', '7. When used up'], ['nextWhy', '7. Main reason'], ['frustrating', '8. Most frustrating part'],
];
const THANKS = { swap: 'Free swap (mail 2 sachets)', box: 'Free 3-month box' };
const show = (k, v) => (Array.isArray(v) ? v.map((x) => OPTIONS[k]?.[x] || x).join('; ') : OPTIONS[k]?.[v] || v || '');
const iso = (t) => (t ? new Date(t).toISOString() : '');

async function rows() {
  const list = await q(`SELECT r.*, c.code FROM crisper_survey_responses r LEFT JOIN crisper_reward_codes c ON c.response_id = r.id ORDER BY r.created_at DESC`);
  return list.map((r) => ({
    submitted_at: iso(r.created_at), status: r.status, contact: r.contact || '(deleted)', signed_in: !!r.user_id,
    ...Object.fromEntries(COLUMNS.map(([k]) => [k, show(k, (r.answers || {})[k])])),
    ok_to_contact: r.contact_ok, ok_to_quote: r.quote_ok,
    thank_you: THANKS[r.thank_you] || '', chosen_at: iso(r.chosen_at), code: r.code || '', claim_ref: r.claim_ref || '', claimed_at: iso(r.claim_at),
  }));
}

export async function surveyAdmin() {
  const responses = await rows();
  const n = (f) => responses.filter(f).length;
  const codes = await one('SELECT count(*)::int AS loaded, count(response_id)::int AS given FROM crisper_reward_codes');
  return {
    phase: surveyPhase(),
    counts: {
      total: responses.length,
      ...Object.fromEntries(['matched', 'unmatched', 'unchecked', 'duplicate'].map((s) => [s, n((r) => r.status === s)])),
      swap: n((r) => r.thank_you === THANKS.swap), box: n((r) => r.thank_you === THANKS.box),
      notChosen: n((r) => r.status === 'matched' && !r.thank_you),
    },
    codes: { loaded: codes.loaded, given: codes.given, left: codes.loaded - codes.given },
    toMail: responses.filter((r) => r.thank_you === THANKS.swap).map((r) => ({ claim_ref: r.claim_ref, claimed_at: r.claimed_at, chosen_at: r.chosen_at, sachets: 2 })),
    labels: Object.fromEntries(COLUMNS),
    responses,
  };
}

// Text that starts like a formula would run when the file opens in a
// spreadsheet, so it gets a leading apostrophe.
export function csvCell(v) {
  let s = v === true ? 'yes' : v === false ? 'no' : String(v ?? '');
  if (/^\s*[=+\-@]|^[\t\r\n]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export async function surveyCsv() {
  const list = await rows();
  const keys = ['submitted_at', 'status', 'contact', 'signed_in', ...COLUMNS.map(([k]) => k), 'ok_to_contact', 'ok_to_quote', 'thank_you', 'chosen_at', 'code', 'claim_ref', 'claimed_at'];
  const labels = Object.fromEntries(COLUMNS);
  const line = (cells) => cells.map(csvCell).join(',');
  return `\ufeff${[line(keys.map((k) => labels[k] || k)), ...list.map((r) => line(keys.map((k) => r[k])))].join('\r\n')}\r\n`;
}
