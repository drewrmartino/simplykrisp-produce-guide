// Sign-up bot guard.
//
// Since mid-December bots have been posting the sign-up form with other
// people's addresses, so every fake sign-up sent a real welcome or sign-in
// email (list-bombing). Three cheap checks stop that without a CAPTCHA:
//   1. A hidden trap field and a hidden trap checkbox people never see. The
//      December bot ticked every optional box on the form.
//   2. A signed form token from GET /api/crisper/signup. The form must have
//      been open at least MIN_FORM_MS, and bots that only replay the POST
//      have no token at all.
//   3. Limits per network (hashed IP) on new accounts and link emails, and one
//      link email per address per LINK_COOLDOWN_MIN minutes.
// Guard rows go in crisper_events with user_id NULL, so they never count as
// user activity in the admin scorecard. IPs and emails are stored only as
// short one-way hashes.

import crypto from 'node:crypto';
import { one, logEvent } from './db.js';

export const MIN_FORM_MS = 3000;
export const TOKEN_MAX_AGE_MS = 24 * 3600e3;
export const SIGNUPS_PER_IP_HOUR = 10;
export const LINKS_PER_IP_HOUR = 10;
export const SURVEYS_PER_IP_HOUR = 10;
export const LINK_COOLDOWN_MIN = 10;

// Token secret: derived from a server-only secret that production already has.
// 'dev' is only reached in local tests, where neither is set.
function secret() {
  const base = process.env.CRISPER_ADMIN_KEY || process.env.DATABASE_URL || process.env.POSTGRES_URL || 'dev';
  return crypto.createHash('sha256').update('krisper-signup-token:' + base).digest();
}

function sign(ts) {
  return crypto.createHmac('sha256', secret()).update(String(ts)).digest('base64url').slice(0, 32);
}

export function issueToken(now = Date.now()) {
  return `${now}.${sign(now)}`;
}

// -> { ok: true } | { ok: false, reason: 'no_token' | 'bad_token' | 'too_fast', retryAfterMs? }
export function checkToken(token, now = Date.now()) {
  const m = /^(\d{10,16})\.([A-Za-z0-9_-]{32})$/.exec(String(token || ''));
  if (!m) return { ok: false, reason: token ? 'bad_token' : 'no_token' };
  const ts = Number(m[1]);
  const a = Buffer.from(sign(ts));
  const b = Buffer.from(m[2]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad_token' };
  const age = now - ts;
  if (age < 0 || age > TOKEN_MAX_AGE_MS) return { ok: false, reason: 'bad_token' };
  if (age < MIN_FORM_MS) return { ok: false, reason: 'too_fast', retryAfterMs: MIN_FORM_MS - age + 250 };
  return { ok: true };
}

export function trapFilled(body) {
  if (!body) return false;
  return !!String(body.website || '').trim() || !!body.agree;
}

export function clientIp(req) {
  const h = (req && req.headers) || {};
  const fwd = String(h['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(h['x-real-ip'] || '').trim() || (req.socket && req.socket.remoteAddress) || 'unknown';
}

export function hashOf(value) {
  return crypto.createHash('sha256').update('krisper-guard:' + String(value).toLowerCase()).digest('hex').slice(0, 24);
}

async function countRecent(type, field, value, minutes) {
  const r = await one(
    `SELECT count(*)::int AS n FROM crisper_events WHERE type = $1 AND meta->>'${field}' = $2 AND at > now() - make_interval(mins => $3::int)`,
    [type, value, minutes],
  );
  return r ? r.n : 0;
}

export async function signupsFromIp(ipHash) {
  return countRecent('guard_signup', 'ip', ipHash, 60);
}

export async function noteSignup(ipHash) {
  await logEvent(null, 'guard_signup', { ip: ipHash });
}

// Claim checks: a survey submit or a re-check. Capped so the form can't be used
// to test long lists of emails and phone numbers.
export async function surveysFromIp(ipHash) {
  return countRecent('guard_survey', 'ip', ipHash, 60);
}

export async function noteSurvey(ipHash) {
  await logEvent(null, 'guard_survey', { ip: ipHash });
}

export async function noteBlocked(reason, ipHash, email) {
  await logEvent(null, 'guard_blocked', { reason, ip: ipHash, ...(email ? { em: hashOf(email) } : {}) });
}

// Decide whether a sign-in link email may go out now. Callers always answer
// the visitor with the same generic message either way.
export async function mayEmailLink(ipHash, email) {
  const em = hashOf(email);
  if ((await countRecent('guard_link', 'em', em, LINK_COOLDOWN_MIN)) > 0) return { ok: false, reason: 'link_cooldown' };
  if ((await countRecent('guard_link', 'ip', ipHash, 60)) >= LINKS_PER_IP_HOUR) return { ok: false, reason: 'link_ip_limit' };
  await logEvent(null, 'guard_link', { ip: ipHash, em });
  return { ok: true };
}
