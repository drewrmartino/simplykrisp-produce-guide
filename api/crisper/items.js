// POST /api/crisper/items
//   { add: [{ produce, qty, date }] }         -> adds items by hand
//   { id, op: used|tossed|finish|trim|undo|delete|arrived|ripening|edit|count, days?, qty?, date?, portion?, trim?, count?, kind? }
//   count: ate (kind=used) or tossed (kind=tossed) `count` of a multi-count item; returns lastId for undo
//   { check: true }                           -> weekly fridge check finished
//   { add: [...], source: 'repeat' }          -> "Same as last trip"
//   { shopDay: Fri|Sat|Sun|Mon|Thu|off }       -> before-you-shop email day
//   { id, op: 'reason', reason: forgot|spoiled|too_much|disliked|skip } -> why it was tossed; returns last.fix
//   { id, op: 'eatfirst', on: true|false }    -> flag for the Eat First zone
//   { eatFirst: [ids], on: true|false }       -> flag several at once (the "Forgot" fix)
//   via: 'rescue_card' on used/finish/count is logged so the pilot can count card rescues
//   finish: portion = share of the edible part tossed (0, .25, .5, .75, 1); trim = trash|compost|used|null
// Returns fresh dashboard state.

import { handle, bad } from '../_crisper/http.js';
import { requireUser, buildState, addItem, itemAction } from '../_crisper/core.js';
import { logEvent, q } from '../_crisper/db.js';
import { joinTips } from '../_crisper/tips.js';

const SHOP_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'off'];

export default handle(['POST'], async (req) => {
  const user = await requireUser(req);
  const b = req.body;
  if (Array.isArray(b.add)) {
    if (!b.add.length || b.add.length > 40) throw bad('Add between 1 and 40 items at a time.');
    const source = b.source === 'repeat' ? 'repeat' : 'manual';
    for (const it of b.add) await addItem(user, { produce: it.produce, qty: it.qty, date: it.date, source });
    await logEvent(user.id, source === 'repeat' ? 'repeat_add' : 'manual_add', { count: b.add.length });
    await joinTips(user);
  } else if (b.check) {
    await q('UPDATE crisper_users SET last_check_at = now() WHERE id = $1', [user.id]);
    user.last_check_at = new Date().toISOString();
    await logEvent(user.id, 'fridge_check', { reviewed: Math.max(0, Math.min(200, parseInt(b.reviewed, 10) || 0)) });
  } else if (b.shopDay) {
    if (!SHOP_DAYS.includes(b.shopDay)) throw bad('Pick a day.');
    await q('UPDATE crisper_users SET shop_day = $1 WHERE id = $2', [b.shopDay, user.id]);
    user.shop_day = b.shopDay;
  } else if (Array.isArray(b.eatFirst)) {
    const ids = b.eatFirst.filter((x) => typeof x === 'string').slice(0, 40);
    if (!ids.length) throw bad('Pick something first.');
    const on = b.on !== false;
    await q(`UPDATE crisper_items SET eat_first = $1 WHERE user_id = $2 AND id = ANY($3::uuid[]) AND state IN ('active','pending')`, [on, user.id, ids]);
    await logEvent(user.id, 'item_eatfirst', { count: ids.length, on, bulk: true });
  } else if (b.id && b.op) {
    const r = await itemAction(user, b);
    if (r) return { ...(await buildState(user, { touch: false })), last: r };
  } else {
    throw bad('Nothing to do.');
  }
  return buildState(user, { touch: false });
});
