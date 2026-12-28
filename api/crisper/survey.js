// Momentum giveaway survey (page: /krisper/survey).
// GET  /api/crisper/survey -> { phase, message?, formToken?, account? }
//   account = { email } when the X-Crisper-Key header is a valid My Krisper key
// POST { submissionId, contact, answers, contactOk, quoteOk, formToken, website, agree }
//   -> { token, status, choice, boxAvailable? }  status: matched | unmatched | unchecked | duplicate
// POST { token }                 -> the same, for coming back later
// POST { token, recheck: true }  -> looks up an unchecked claim again
// POST { token, choice: 'swap' | 'box' } -> stores the thank-you once; box adds { code, link }
// Claim details are never returned.

import { handle, bad } from '../_crisper/http.js';
import { userFromKey } from '../_crisper/core.js';
import { issueToken, checkToken, trapFilled, clientIp, hashOf, noteBlocked, noteSurvey, surveysFromIp, SURVEYS_PER_IP_HOUR } from '../_crisper/guard.js';
import {
  surveyPhase, mayFinish, CLOSED_COPY, cleanAnswers, parseContact,
  saveResponse, checkClaim, responseFromToken, responseView, chooseThankYou,
} from '../_crisper/survey.js';

async function limitLookups(ipHash, contact) {
  if ((await surveysFromIp(ipHash)) >= SURVEYS_PER_IP_HOUR) {
    await noteBlocked('survey_ip_limit', ipHash, contact);
    throw bad('Too many surveys from this network in the last hour. Your answers are still on this page. Try again later.', 429);
  }
  await noteSurvey(ipHash);
}

export default handle(['GET', 'POST'], async (req) => {
  const phase = surveyPhase();
  if (req.method === 'GET') {
    if (phase !== 'open') return { phase, message: CLOSED_COPY[phase] };
    const user = await userFromKey(req.headers['x-crisper-key']);
    return { phase, formToken: issueToken(), account: user ? { email: user.email } : null };
  }

  const b = req.body;
  const closed = () => bad(CLOSED_COPY[phase] || CLOSED_COPY.ended, 403);
  if (phase === 'not_yet') throw closed();
  const ipHash = hashOf(clientIp(req));

  if (b.token) {
    let r = await responseFromToken(b.token);
    if (b.recheck === true && r.status === 'unchecked') {
      if (!mayFinish()) throw closed();
      await limitLookups(ipHash, r.contact);
      r = await checkClaim(r);
    } else if ('choice' in b) {
      if (!mayFinish()) throw closed();
      r = await chooseThankYou(r, b.choice);
    }
    return responseView(r);
  }

  if (phase !== 'open') throw closed();
  // Bot trap: look like an ordinary "no match", save nothing.
  if (trapFilled(b)) {
    await noteBlocked('survey_trap', ipHash);
    return { token: null, status: 'unmatched', choice: null };
  }
  const tok = checkToken(b.formToken);
  if (!tok.ok) {
    await noteBlocked(`survey_${tok.reason}`, ipHash);
    if (tok.reason === 'too_fast') throw Object.assign(bad('One moment, then try again.', 429), { retryAfterMs: tok.retryAfterMs });
    throw bad('This page is out of date. Reload it and try again.');
  }

  const user = await userFromKey(req.headers['x-crisper-key']);
  const contact = parseContact(b.contact) || (user && !String(b.contact || '').trim() ? { email: user.email } : null);
  if (!contact) throw bad('Enter the email or phone number from your kit claim.');
  const answers = cleanAnswers(b.answers, { signedIn: !!user });
  await limitLookups(ipHash, contact.email || contact.phone);
  const saved = await saveResponse({ submissionId: b.submissionId, user, contact, answers, contactOk: b.contactOk === true, quoteOk: b.quoteOk === true });
  return responseView(await checkClaim(saved));
});
