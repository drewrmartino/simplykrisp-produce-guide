// Receipt photo -> AI reader -> parser, against a fake AI Gateway; plus the
// free parser fixes (quantity-only lines, OCR junk, register abbreviations).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { issueToken } from '../api/_crisper/guard.js';

let gwMode = 'ok', gwSeen = null;
const gw = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
    gwSeen = { auth: req.headers.authorization, body: JSON.parse(b) };
    if (gwMode === 'down') { res.writeHead(500); return res.end('boom'); }
    if (gwMode === 'costco') {
      // A warehouse receipt: the parser alone would match "Apple" and "Corn".
      const content = JSON.stringify({ store: 'Costco', lines: [
        { text: 'Apple MacBook Air 13', qty: 1, kind: 'nonfood', produce: 'Apple' },
        { text: 'Argo corn starch', qty: 1, kind: 'food', produce: 'Corn' },
        { text: 'Kirkland organic bananas', qty: 1, kind: 'produce', produce: 'Banana' },
        { text: 'Fuji apples 5 lb', qty: 1, kind: 'produce', produce: 'Apple' },
        { text: 'Orange spice herbal blend', qty: 1, kind: 'food', produce: 'Orange' },
        { text: 'Kale chip crunchers', qty: 1, kind: 'food', produce: 'Kale' },
      ] });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    }
    const content = JSON.stringify({ store: 'Smith\'s', lines: [
      { text: 'Broccoli crowns', qty: 2, produce: 'Broccoli' },
      { text: 'Organic bananas', qty: 1, produce: 'Banana' },
      { text: 'Frozen strawberries', qty: 1, produce: null },
      { text: 'Rainier cherries', qty: 1, produce: 'Cherry' },
      { text: 'Tortilla chips', qty: 1, produce: null },
    ] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '```json\n' + content + '\n```' } }] }));
  });
});
await new Promise((r) => gw.listen(0, r));
process.env.CRISPER_GATEWAY_URL = `http://localhost:${gw.address().port}/v1/chat/completions`;
process.env.AI_GATEWAY_API_KEY = 'test-key';

const { createServer } = await import('./server.mjs');
const { extractItems } = await import('../api/_crisper/parser.js');
const { CATALOG } = await import('../api/_crisper/catalog.js');
const server = createServer();
await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;
const api = async (p, { body, key } = {}) => {
  const res = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(key ? { 'x-crisper-key': key } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() };
};
const IMG = 'data:image/jpeg;base64,' + Buffer.from('fake').toString('base64');
const hasCherry = CATALOG.some((c) => c.name === 'Cherry');
let key;

test('photo is read by the AI reader and filtered by the parser', async () => {
  const s = await api('/api/crisper/signup', { body: { formToken: issueToken(Date.now() - 5000), email: 'photo.test@gmail.com', tz: 'America/Denver' } });
  key = s.data.key;
  const r = await api('/api/crisper/receipt', { key, body: { images: [IMG], preview: true } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(gwSeen.auth, 'Bearer test-key');
  assert.equal(gwSeen.body.messages[1].content[1].image_url.url, IMG);
  assert.equal(r.data.ai, true);
  assert.match(r.data.text, /2 x Broccoli crowns/);
  const names = r.data.preview.items.map((i) => i.name);
  assert.ok(names.includes('Broccoli') && names.includes('Banana'));
  assert.equal(r.data.preview.items.find((i) => i.name === 'Broccoli').count, 2);
  assert.ok(!names.includes('Strawberry'), 'frozen skipped by the parser');
  if (hasCherry) assert.ok(names.includes('Cherry'), 'model produce hint used when the parser had no match');
  assert.equal(r.data.preview.retailer, "Smith's");
  // Save with the reviewed list
  const save = await api('/api/crisper/receipt', { key, body: { text: r.data.text, channel: 'photo', keep: [{ name: 'Broccoli', count: 2 }, { name: 'Banana', count: 1 }] } });
  assert.equal(save.status, 200, JSON.stringify(save.data));
  assert.deepEqual(save.data.state.items.map((i) => i.name).sort(), ['Banana', 'Broccoli']);
});

test('gateway failure returns 503 so the page falls back to on-device reading', async () => {
  gwMode = 'down';
  const r = await api('/api/crisper/receipt', { key, body: { images: [IMG], preview: true } });
  assert.equal(r.status, 503);
  gwMode = 'ok';
  const bad = await api('/api/crisper/receipt', { key, body: { images: ['data:text/plain;base64,aGk='], preview: true } });
  assert.equal(bad.status, 400);
});

test('quantity-only lines attach to the item above and are never unknown', () => {
  const r = extractItems('Organic Bananas\n$0.99\n1 bunch\nCelery Hearts\n2 each\nHeavy Whipping Cream\n1 each\nvil KB Fresh Dinnd. %\n|. Bag Points NP 0.00 F\nSC GRN BAG LIMIT, 10');
  assert.deepEqual(r.items.map((i) => [i.name, i.count]), [['Banana', 1], ['Celery', 2]]);
  assert.deepEqual(r.unknown, []);
});

test('more register abbreviations', () => {
  const r = extractItems('BRCLI CRWN 2 @ 1.29\nHNYCRSP APL 3 LB\nAVCDO HASS\nRMN HRTS 3PK\nCLNTRO BNCH');
  assert.deepEqual(r.items.map((i) => i.name), ['Broccoli', 'Apple', 'Avocado', 'Lettuce', 'Cilantro']);
  assert.equal(r.items[0].count, 2);
});

test('the 22 items added in Nov 2026 are recognised, and their packaged look-alikes are not', () => {
  const fresh = {
    'Cuties Clementines 3 lb bag': 'Mandarin', 'Satsuma Mandarins': 'Mandarin', 'Organic Cilantro Bunch': 'Cilantro',
    'Italian Parsley': 'Parsley', 'Thai Basil 0.75 oz': 'Basil', 'Fresh Dill': 'Herbs (Fresh)',
    'Organic Spring Mix 5 oz': 'Bagged Salad', 'Caesar Salad Kit': 'Bagged Salad', 'Baby Arugula 5 oz': 'Arugula',
    'Baby Bok Choy': 'Bok Choy', 'Collard Greens Bunch': 'Collard Greens', 'Rainbow Chard': 'Swiss Chard',
    'Mustard Greens': 'Mustard Greens', 'Red Beets Bunch': 'Beet', 'Ginger Root': 'Ginger', 'Leeks': 'Leek',
    'Globe Artichoke': 'Artichoke', 'Pie Pumpkin': 'Pumpkin', 'Fresh Okra 1 lb': 'Okra', 'Plantains': 'Plantain',
    'Tomatillos': 'Tomatillo', 'Fuyu Persimmons': 'Persimmon', 'Parsnips 1 lb': 'Parsnip', 'Turnips': 'Turnip',
    'Fennel Bulb': 'Fennel', 'Navel Oranges': 'Orange', 'Romaine Hearts': 'Lettuce',
  };
  for (const [line, name] of Object.entries(fresh)) {
    assert.deepEqual(extractItems(line).items.map((i) => i.name), [name], line);
  }
  const packaged = ['Canada Dry Ginger Ale 12 pk', 'McCormick Ground Ginger', 'Libby\'s 100% Pure Pumpkin 15 oz',
    'Marinated Artichoke Hearts 12 oz', 'Italian Sausage with Fennel', 'Dried Parsley Flakes', 'Pumpkin Pie 8 in',
    'Ginger Snaps', 'Mandarin Orange Fruit Cups', 'Pumpkin Spice Creamer', 'Basil Pesto 6 oz'];
  for (const line of packaged) {
    assert.deepEqual(extractItems(line).items.map((i) => i.name), [], line);
  }
});

test('warehouse receipt: an Apple laptop and corn starch are never produce', async () => {
  gwMode = 'costco';
  const r = await api('/api/crisper/receipt', { key, body: { images: [IMG], preview: true } });
  gwMode = 'ok';
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.preview.items.map((i) => i.name).sort(), ['Apple', 'Banana']);
  assert.deepEqual(r.data.preview.items.find((i) => i.name === 'Apple').lines, ['Fuji apples 5 lb']);
  const skipped = Object.fromEntries(r.data.preview.skipped.map((x) => [x.line, x.reason]));
  assert.equal(skipped['Apple MacBook Air 13'], 'not food');
  assert.equal(skipped['Argo corn starch'], 'not fresh produce');
  assert.equal(skipped['Orange spice herbal blend'], 'not fresh produce', 'model says food, parser matched Orange');
  assert.ok(!r.data.preview.items.some((i) => i.name === 'Kale'), 'model produce hint ignored when kind is food');
});

test('look-alikes: brands, prepared foods and packaged goods named after produce', () => {
  const notProduce = [
    // Electronics and other non-food sharing a produce name
    'APPLE MACBOOK AIR 13', 'Apple MacBook Air 13 M5 16GB', 'APPLE IPAD 10TH GEN', 'Apple AirPods Pro', 'Apple Watch Series 11',
    'Apple TV 4K', 'Apple Gift Card $50', 'Blackberry Phone Case', 'Avocado Mattress Topper', 'Cabbage Patch Doll',
    'Kiwi Shoe Polish', 'Pineapple Express DVD', 'Lemon Dish Soap', 'Lemon Pledge Wipes', 'Cucumber Melon Body Wash',
    // Pantry, snacks and drinks
    'Corn Starch 16 oz', 'Argo Corn Starch', 'Corn Tortillas 30 ct', 'Corn Dogs 8 ct', 'Corn Muffin Mix', 'Corn Syrup',
    'Popcorn Kernels', 'Banana Peppers', 'Dr Pepper 12 pk', 'Peach Rings', 'Apple Jacks', 'Cherry Coke', 'Orange Crush 12 pk',
    'Maraschino Cherries', 'Fig Newtons', 'Mint Gum', 'Altoids Mints', 'Watermelon Gum', 'Strawberry Pop Tarts',
    'Raspberry Vinaigrette', 'Veggie Straws Spinach', 'Grape Nuts Cereal', 'Blueberry Muffins', 'Big Apple Bagels', 'Tomato Plants',
    // Prepared foods
    'Orange Chicken', 'Mandarin Orange Chicken', 'Green Bean Casserole', 'Onion Rings', 'Garlic Knots', 'Potato Salad',
    'Mashed Potatoes', 'Spinach Ravioli', 'Salmon with Lemon Dill', 'Lemon Garlic Chicken',
  ];
  for (const line of notProduce) assert.deepEqual(extractItems(line).items.map((i) => i.name), [], line);
  const fresh = {
    'Cherry Tomatoes': 'Tomato', 'KS Organic Bananas': 'Banana', 'Kirkland Signature Avocados 5 ct': 'Avocado',
    'Organic Apples Honeycrisp 4 lb': 'Apple', 'Washington Apples': 'Apple', 'Mandarin Oranges 5 lb bag': 'Mandarin',
    'Organic Spring Mix 5 oz': 'Bagged Salad', 'Coleslaw Mix': 'Cabbage', 'Butter Lettuce': 'Lettuce', 'Cotton Candy Grapes': 'Grape',
    'Sweet Corn 4 ct': 'Corn', 'Corn on the cob': 'Corn', 'Triple Washed Baby Spinach': 'Spinach', 'Petite Potatoes': 'Potato',
    'Pie Pumpkin': 'Pumpkin', 'Honey Mango': 'Mango', 'Plantains': 'Plantain',
  };
  for (const [line, name] of Object.entries(fresh)) assert.deepEqual(extractItems(line).items.map((i) => i.name), [name], line);
});

test.after(() => { server.close(); gw.close(); });

test('feedback is saved and shown on the admin page', async () => {
  const s = await api('/api/crisper/signup', { body: { formToken: issueToken(Date.now() - 5000), email: 'fb.test@gmail.com', tz: 'America/Denver' } });
  const k = s.data.key;
  const empty = await api('/api/crisper/me', { key: k, body: { feedback: { text: ' ' } } });
  assert.equal(empty.status, 400);
  const r = await api('/api/crisper/me', { key: k, body: { feedback: { text: 'Photo missed the cilantro', kind: 'problem', page: 'receipt' } } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const adminKey = process.env.CRISPER_ADMIN_KEY || 'dev-admin';
  const a = await api('/api/crisper/admin?key=' + adminKey);
  assert.equal(a.status, 200);
  const f = a.data.feedback.find((x) => x.email === 'fb.test@gmail.com');
  assert.equal(f.text, 'Photo missed the cilantro');
  assert.equal(f.kind, 'problem');
});
