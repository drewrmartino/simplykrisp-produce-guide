// POST /api/crisper/signup
//   { email, firstName, tz, hasKrisp, krispChangedOn, marketingConsent, source }
//     -> new account: { key, dashboardUrl, state }
//     -> existing email: { exists: true, emailed } (link re-sent via Klaviyo)
//   { email, resend: true } -> { ok: true } (always generic; never reveals accounts)
//   Every POST also needs { formToken } from GET /api/crisper/signup and an
//   empty { website } and false { agree } traps; see api/_crisper/guard.js.
// GET /api/crisper/signup -> { formToken }

import { handle, bad } from '../_crisper/http.js';
import { createUser, cleanEmail, buildState, dashboardUrl, inboxAddress } from '../_crisper/core.js';
import { one, logEvent } from '../_crisper/db.js';
import { todayIn } from '../_crisper/shelf.js';
import { trackEvent, klaviyoEnabled } from '../_crisper/klaviyo.js';
import {
  issueToken, checkToken, trapFilled, clientIp, hashOf,
  signupsFromIp, noteSignup, noteBlocked, mayEmailLink, SIGNUPS_PER_IP_HOUR,
} from '../_crisper/guard.js';

async function sendLink(user, ipHash) {
  const gate = await mayEmailLink(ipHash, user.email);
  if (!gate.ok) {
    await noteBlocked(gate.reason, ipHash, user.email);
    return;
  }
  await trackEvent({
    email: user.email,
    firstName: user.first_name,
    metric: 'Krisper Link Requested',
    properties: { dashboard_url: dashboardUrl(user.id) },
  });
  await logEvent(user.id, 'link_requested');
}

export default handle(['GET', 'POST'], async (req) => {
  if (req.method === 'GET') return { formToken: issueToken() };

  const b = req.body;
  const ipHash = hashOf(clientIp(req));
  const email = cleanEmail(b.email);
  if (!email) throw bad('Enter a valid email address.');

  // Bot trap: answer like a normal "already signed up", send nothing.
  if (trapFilled(b)) {
    await noteBlocked('trap', ipHash, email);
    return b.resend ? { ok: true, emailed: klaviyoEnabled() } : { exists: true, emailed: klaviyoEnabled() };
  }
  const tok = checkToken(b.formToken);
  if (!tok.ok) {
    await noteBlocked(tok.reason, ipHash, email);
    if (tok.reason === 'too_fast') throw Object.assign(bad('One moment, then try again.', 429), { retryAfterMs: tok.retryAfterMs });
    throw bad('This page is out of date. Reload it and try again.');
  }

  if (b.resend) {
    const user = await one('SELECT * FROM crisper_users WHERE email = $1', [email]);
    if (user) await sendLink(user, ipHash);
    return { ok: true, emailed: klaviyoEnabled() };
  }

  const existingUser = await one('SELECT * FROM crisper_users WHERE email = $1', [email]);
  if (existingUser) {
    await sendLink(existingUser, ipHash);
    return { exists: true, emailed: klaviyoEnabled() };
  }
  if ((await signupsFromIp(ipHash)) >= SIGNUPS_PER_IP_HOUR) {
    await noteBlocked('ip_limit', ipHash, email);
    throw bad('Too many new sign-ups from this network in the last hour. Try again later.', 429);
  }

  const firstName = String(b.firstName || '').trim().slice(0, 60) || null;
  const source = String(b.source || '').slice(0, 80) || null;
  let krispChangedOn = /^\d{4}-\d{2}-\d{2}$/.test(b.krispChangedOn || '') ? b.krispChangedOn : null;
  // Momentum's QR card is inside the kit: scanning it means the kit is here today.
  if (!krispChangedOn && b.hasKrisp && source === 'momentum') krispChangedOn = todayIn(b.tz);
  const result = await createUser({
    email,
    firstName,
    tz: b.tz,
    hasKrisp: !!b.hasKrisp,
    krispChangedOn,
    marketingConsent: !!b.marketingConsent,
    tipsPending: !!b.marketingConsent, // joins the list on first use, see _crisper/tips.js
    source,
  });

  if (result.existing) {
    const user = await one('SELECT * FROM crisper_users WHERE email = $1', [email]);
    if (user) await sendLink(user, ipHash);
    return { exists: true, emailed: klaviyoEnabled() };
  }

  const { user, key } = result;
  await noteSignup(ipHash);
  await trackEvent({
    email,
    firstName,
    metric: 'Krisper Signed Up',
    uniqueId: `signup-${user.id}`,
    properties: {
      dashboard_url: dashboardUrl(user.id),
      forwarding_address: inboxAddress(user.inbox_slug) || '',
      has_krisp: !!b.hasKrisp,
    },
  });

  return { key, dashboardUrl: dashboardUrl(user.id), state: await buildState(user) };
});
