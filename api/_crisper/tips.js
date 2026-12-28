// "Send me tips and offers": who joins the Klaviyo marketing list, and when.
//
// A tick at sign-up only marks the account tips_pending. The person joins when
// they first use My Krisper (add food, have a receipt read, or save a setting).
// Bots tick the box but never do any of that, so an address typed in by a bot
// is not subscribed to marketing.
//
// tips_pending is false on every account made before this shipped, and nothing
// here reads marketing_consent, so older accounts are never added.

import { one, q } from './db.js';
import { subscribeToList } from './klaviyo.js';

export async function joinTips(user) {
  try {
    // Claim it first so two requests at once can't subscribe twice.
    const row = await one('UPDATE crisper_users SET tips_pending = false WHERE id = $1 AND tips_pending RETURNING email', [user.id]);
    if (!row) return;
    const r = await subscribeToList(row.email);
    // Not set up, or Klaviyo failed: try again next time they use the app.
    if (!r.ok) await q('UPDATE crisper_users SET tips_pending = true WHERE id = $1', [user.id]);
  } catch (e) {
    console.error('tips opt-in failed', e.message); // never block the person's own action
  }
}
