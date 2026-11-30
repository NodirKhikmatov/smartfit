// Task 62: a shop's own gift cards. Sold at the till (staff app or admin) for cash or card with the code shown once;
// paying part or all of an order at checkout (kiosk / phone) and at the till; never below zero, even with checkouts at
// once; a cancel, an expiry of the unpaid order or a return puts the card's part back; expired and other organisations'
// cards refused; the code never stored or logged in clear; tries rate-limited; day closing counts card sales and card
// payments apart; a mall cart's card pays only its own shop; the list, CSV, correction and setting; migration 045.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { testDb, json } from './helpers/db.js';
import { createApp } from '../src/app.js';
import { seed } from '../src/db/seed.js';
import { createAdmin } from '../src/admin/routes.js';
import { releaseExpired } from '../src/cart/cart.js';
import { expireGifts, hashGift, normGift, giftShare } from '../src/cart/gift.js';

process.env.ADMIN_TOKEN_SECRET = 'test-secret';
const db = testDb();
let server, base, s1, s2, s3, a2, org1, org2, mall, owner1, manager1, staff1, owner2, managerA2;
const logs = [], responses = [];
const original = { info: console.info, log: console.log, warn: console.warn, error: console.error };
const sold = []; // every code sold in this file, for the "never in clear" check

const call = async (method, p, body, token, url = base) => {
  const res = await fetch(url + p, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  responses.push(text);
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
};
const admin = (method, p, body, token) => call(method, `/api/admin${p}`, body, token);
const login = async (email, password) => (await admin('POST', '/login', { email, password })).body.token;
const hex = () => randomBytes(16).toString('hex');

// A fresh product of `store` at `price` with plenty of stock (copied from the store's first top).
async function product(store, price) {
  const p = await db('products').where({ category: 'top', audience: 'adult' }).orderBy('id').first();
  const { id: _i, sku: _s, barcode: _b, created_at: _c, updated_at: _u, ...rest } = p;
  const [{ id }] = await db('products').insert({ ...rest, store_id: store, name: `Sovg'a ${price}`, price, discount_price: null }).returning('id');
  await db('product_stock').insert({ product_id: id, size: 'M', quantity: 100 });
  return id;
}
async function cartWith(store, price) {
  const r = await call('POST', '/api/cart/items', { store_id: store, items: [{ product_id: await product(store, price), size: 'M' }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
const putGift = (cart, code) => call('POST', `/api/cart/${cart.token}/gift`, { code });
const checkout = (cart, extra = {}) => call('POST', `/api/cart/${cart.token}/checkout`, { fulfillment: 'pickup', name: 'Aziza', phone: '+998901234567', ...extra });
async function sell(amount, { token = staff1, store, paid_with = 'cash' } = {}) {
  const r = await admin('POST', '/gift-cards', { amount, paid_with, ...(store && { store_id: store }) }, token);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  sold.push(r.body.code);
  return r.body;
}
const card = async (code) => db('gift_cards').where({ code_hash: hashGift(normGift(code)) }).first();
const movesOf = async (id) => db('gift_card_moves').where({ card_id: id }).orderBy('id').select('kind', 'amount');
const sumMoves = (moves) => moves.reduce((s, m) => s + m.amount, 0);

before(async () => {
  for (const k of Object.keys(original)) console[k] = (...a) => logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  await db.migrate.latest();
  await seed(db); // two shops of two organisations, both in the demo mall
  [s1, s2] = (await db('stores').orderBy('id')).map((s) => s.id);
  [org1, org2] = (await db('stores').orderBy('id')).map((s) => s.organization_id);
  mall = (await db('malls').first()).id;
  // s3: another store of org 1 outside the mall; a2: one more of org 1 for a clean day-closing report.
  [{ id: s3 }] = await db('stores').insert({ name: 'Tashqi filial', city: 'Toshkent', address: 'Navoiy 5', lat: 41.3, lon: 69.25, organization_id: org1 }).returning('id');
  [{ id: a2 }] = await db('stores').insert({ name: 'Kassa filial', city: 'Toshkent', address: 'Chilonzor 1', lat: 41.28, lon: 69.2, organization_id: org1 }).returning('id');
  await createAdmin(db, { email: 'g.owner1@smartfit.uz', password: 'owner-pass-1', storeId: s1 });
  await createAdmin(db, { email: 'g.mgr1@smartfit.uz', password: 'mgr-pass-1', storeId: s1, role: 'manager' });
  await createAdmin(db, { email: 'g.staff1@smartfit.uz', password: 'staff-pass-1', storeId: s1, role: 'staff' });
  await createAdmin(db, { email: 'g.owner2@smartfit.uz', password: 'owner-pass-2', storeId: s2 });
  await createAdmin(db, { email: 'g.mgr.a2@smartfit.uz', password: 'mgr-pass-2', storeId: a2, role: 'manager' });
  server = createApp(db, { telegram: null, stylist: null, logRequests: true, weather: async () => ({ temperature: 15, raining: false, source: 'live' }),
    limits: { recommend: 0, cart: 0, catalog: 0, mall: 0, promo: 0, gift: 0, openCarts: 0 } }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  [owner1, manager1, staff1, owner2, managerA2] = await Promise.all([['g.owner1', 'owner-pass-1'], ['g.mgr1', 'mgr-pass-1'], ['g.staff1', 'staff-pass-1'], ['g.owner2', 'owner-pass-2'], ['g.mgr.a2', 'mgr-pass-2']]
    .map(([u, p]) => login(`${u}@smartfit.uz`, p)));
  for (const [token, store] of [[owner1, s1], [owner2, s2]]) {
    const r = await admin('PATCH', '/gift-cards/settings', { store_id: store, on: true, amounts: [100000, 300000, 500000, 50000], months: 12 }, token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
});
after(async () => {
  Object.assign(console, original);
  server.close();
  await db.destroy();
});

test('sell → spend part → spend the rest; the rest of an order is paid as usual', async () => {
  const g = await sell(300000);
  assert.match(g.code, /^[2-9A-HJ-NP-Z]{4}(-[2-9A-HJ-NP-Z]{4}){3}$/);
  assert.equal(g.last4, g.code.slice(-4));
  assert.equal(new URL(g.url).hash, `#${g.code.replace(/-/g, '')}`, 'the QR opens the balance page with the code in the #fragment');
  assert.match(g.svg, /^<svg/);
  assert.equal(g.paid_with, 'cash');
  const c = await card(g.code);
  assert.deepEqual([c.amount, c.balance, c.store_id, c.organization_id], [300000, 300000, s1, org1]);
  assert.ok(Date.parse(g.expires_at) - Date.now() > 360 * 86400000, 'valid for the 12 months set');

  // Part: a 200 000 order on the phone, the code typed in any case with spaces.
  const cart = await cartWith(s1, 200000);
  const on = await putGift(cart, ` ${g.code.toLowerCase().replace(/-/g, ' ')} `);
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.deepEqual([on.body.gift.last4, on.body.gift.balance, on.body.gift.error], [g.last4, 300000, null]);
  assert.deepEqual([on.body.totals.pickup.gift_paid, on.body.totals.pickup.total], [200000, 0]);
  const o1 = await checkout(cart, { gift: 200000 });
  assert.equal(o1.status, 201, JSON.stringify(o1.body));
  assert.deepEqual([o1.body.order.gift_paid, o1.body.order.gift_last4, o1.body.order.total], [200000, g.last4, 0]);
  assert.equal((await card(g.code)).balance, 100000);
  const lines = await db('order_items').where({ order_id: o1.body.order.id });
  assert.equal(lines.reduce((s, l) => s + l.gift, 0), 200000, 'the lines carry the card part');
  assert.equal(lines[0].discount, 0, 'a card is a payment, not a discount');

  // The rest: a 150 000 order, the card pays its last 100 000, the customer pays 50 000 in cash.
  const cart2 = await cartWith(s1, 150000);
  const v2 = (await putGift(cart2, g.code)).body;
  assert.deepEqual([v2.totals.pickup.gift_paid, v2.totals.pickup.total], [100000, 50000]);
  assert.equal((await checkout(cart2, { gift: 100001 })).body.code, 'gift_balance', 'never more than the card has');
  assert.equal((await checkout(cart2, { gift: 150001 })).body.code, 'gift_cap', 'nor more than the goods cost');
  const o2 = (await checkout(cart2, { gift: 100000 })).body.order;
  assert.deepEqual([o2.gift_paid, o2.total], [100000, 50000]);
  const paid = await admin('POST', `/orders/${o2.id}/pay`, { method: 'cash' }, staff1);
  assert.deepEqual([paid.status, paid.body.payment_status], [200, 'paid']);
  assert.equal((await card(g.code)).balance, 0);
  // Empty now: refused on the cart and on the balance page it says 0.
  assert.equal((await putGift(await cartWith(s1, 50000), g.code)).body.code, 'gift_empty');
  const bal = await call('POST', '/api/gift/balance', { code: g.code });
  assert.deepEqual([bal.status, bal.body.balance, bal.body.amount, bal.body.expired, bal.body.last4], [200, 0, 300000, false, g.last4]);
  assert.ok(bal.body.shop);
  assert.deepEqual((await movesOf(c.id)).map((m) => [m.kind, m.amount]), [['sale', 300000], ['spend', -200000], ['spend', -100000]]);
  // Another store of the same organisation (outside the mall) takes the organisation's card too.
  const g2 = await sell(50000);
  const there = await cartWith(s3, 80000);
  assert.equal((await putGift(there, g2.code)).body.totals.pickup.gift_paid, 50000);
  assert.equal((await checkout(there, { gift: 50000 })).status, 201);
  // A card on the cart that the customer chose not to use: nothing is taken.
  const g3 = await sell(50000);
  const skip = await cartWith(s1, 40000);
  await putGift(skip, g3.code);
  assert.equal((await checkout(skip, { gift: 0 })).body.order.gift_paid, 0);
  assert.equal((await card(g3.code)).balance, 50000);
  const off = await cartWith(s1, 40000);
  await putGift(off, g3.code);
  assert.equal((await call('DELETE', `/api/cart/${off.token}/gift`)).body.gift, null, 'taken off the cart');
});

test('two checkouts at once never take more than the card has', async () => {
  const g = await sell(100000);
  const carts = [];
  for (let i = 0; i < 4; i++) {
    const c = await cartWith(s1, 100000);
    assert.equal((await putGift(c, g.code)).body.totals.pickup.gift_paid, 100000, 'each cart sees the whole card');
    carts.push(c);
  }
  const results = await Promise.all(carts.map((c) => checkout(c, { gift: 100000 })));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409], JSON.stringify(results.map((r) => r.body.code)));
  assert.ok(results.filter((r) => r.status === 409).every((r) => ['gift_balance', 'gift_empty'].includes(r.body.code)));
  const c = await card(g.code);
  assert.equal(c.balance, 0);
  assert.equal(sumMoves(await movesOf(c.id)), 0, 'the movements add up to the balance');
  // The refused carts are still there: the customer can pay without the card.
  const loser = carts[results.findIndex((r) => r.status === 409)];
  assert.equal((await checkout(loser, { gift: 0 })).status, 201);
  // At the till too: two cashiers with one card on two orders at once.
  const h = await sell(100000);
  const orders = [(await checkout(await cartWith(s1, 100000))).body.order, (await checkout(await cartWith(s1, 100000))).body.order];
  const till = await Promise.all(orders.map((o) => admin('POST', `/orders/${o.id}/gift`, { code: h.code }, manager1)));
  assert.deepEqual(till.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await card(h.code)).balance, 0);
});

test('a cancel, an unpaid order running out and a return put the card part back', async () => {
  // Cancelled unpaid order: all of it back.
  const g = await sell(300000);
  const o = (await checkout(await (async () => { const c = await cartWith(s1, 120000); await putGift(c, g.code); return c; })(), { gift: 120000 })).body.order;
  assert.equal((await card(g.code)).balance, 180000);
  assert.equal((await admin('POST', `/orders/${o.id}/status`, { status: 'cancelled' }, manager1)).status, 200);
  assert.equal((await card(g.code)).balance, 300000);
  // Unpaid order that ran out of time.
  const c2 = await cartWith(s1, 100000);
  await putGift(c2, g.code);
  const o2 = (await checkout(c2, { gift: 100000 })).body.order;
  await db('orders').where({ id: o2.id }).update({ expires_at: new Date(Date.now() - 1000).toISOString() });
  await releaseExpired(db);
  assert.equal((await card(g.code)).balance, 300000);
  // Paid, then cancelled before it left (a refund): back too.
  const c3 = await cartWith(s1, 100000);
  await putGift(c3, g.code);
  const o3 = (await checkout(c3, { gift: 100000 })).body.order;
  assert.equal((await admin('POST', `/orders/${o3.id}/pay`, { method: 'cash' }, manager1)).status, 200);
  assert.equal((await admin('POST', `/orders/${o3.id}/status`, { status: 'cancelled' }, manager1)).status, 200);
  assert.equal((await card(g.code)).balance, 300000);
  // A return of one of three units: the card's share of it goes back on the card, only the rest in money.
  const p = await product(s1, 100000);
  const c4 = (await call('POST', '/api/cart/items', { store_id: s1, items: [{ product_id: p, size: 'M' }, { product_id: p, size: 'M' }, { product_id: p, size: 'M' }] })).body;
  await putGift(c4, g.code);
  const o4 = (await checkout(c4, { gift: 250000 })).body.order;
  assert.equal(o4.total, 50000);
  assert.equal((await admin('POST', `/orders/${o4.id}/pay`, { method: 'cash' }, manager1)).status, 200);
  for (const s of ['packing', 'delivered']) assert.equal((await admin('POST', `/orders/${o4.id}/status`, { status: s }, manager1)).status, 200);
  const line = await db('order_items').where({ order_id: o4.id }).first();
  assert.equal(line.gift, 250000);
  const back1 = giftShare(line, 0, 1); // 83 333
  const ret = (refund) => admin('POST', `/orders/${o4.id}/returns`, { key: hex(), item_id: line.id, kind: 'return', reason: 'disliked', quantity: 1, restock: true, ...(refund !== undefined && { refund }) }, manager1);
  assert.equal((await ret(100000 - back1 + 1)).status, 400, 'money back is at most what was paid in money');
  const r1 = await ret();
  assert.equal(r1.status, 201, JSON.stringify(r1.body));
  assert.equal(r1.body.returns.at(-1).refund, 100000 - back1);
  assert.equal((await card(g.code)).balance, 50000 + back1);
  await ret();
  await ret();
  assert.equal((await card(g.code)).balance, 300000, 'all three returned: the whole card part is back, to the so\'m');
  const r = await db('order_returns').where({ order_id: o4.id });
  assert.equal(r.reduce((s, x) => s + x.refund, 0), 50000, 'and exactly the money paid in money');
  assert.equal(r.reduce((s, x) => s + x.gift_back, 0), 250000);
  const kinds = (await movesOf((await card(g.code)).id)).map((m) => m.kind);
  for (const k of ['refund', 'return']) assert.ok(kinds.includes(k), k);
  assert.equal(sumMoves(await movesOf((await card(g.code)).id)), 300000);

  // Audit 2026-11-30: a discount and a card covering the whole line (2 × 99 999, discount 19 999, card 179 999): the last
  // unit's money part rounds to −1, which used to refuse that return for good.
  const h = await sell(300000);
  const q = await product(s1, 99999);
  const c5 = (await call('POST', '/api/cart/items', { store_id: s1, items: [{ product_id: q, size: 'M' }, { product_id: q, size: 'M' }] })).body;
  await putGift(c5, h.code);
  const o5 = (await checkout(c5, { gift: 199998 })).body.order;
  const line5 = await db('order_items').where({ order_id: o5.id }).first();
  await db('order_items').where({ id: line5.id }).update({ discount: 19999, gift: 179999 }); // as a promo would have left it
  await db('orders').where({ id: o5.id }).update({ payment_status: 'paid', status: 'delivered', paid_at: new Date().toISOString() });
  const ret5 = () => admin('POST', `/orders/${o5.id}/returns`, { key: hex(), item_id: line5.id, kind: 'return', reason: 'disliked', quantity: 1, restock: true }, manager1);
  assert.equal((await ret5()).status, 201);
  const last = await ret5();
  assert.equal(last.status, 201, JSON.stringify(last.body));
  assert.equal(last.body.returns.at(-1).refund, 0, 'nothing in money: the card paid it all');
  assert.equal((await db('order_returns').where({ order_id: o5.id })).reduce((s, x) => s + x.gift_back, 0), 179999, 'the whole card part is back');
});

test('expired cards and other organisations\' cards are refused; the expiry sweep writes what was left', async () => {
  const mine = await sell(100000);
  const theirs = (await admin('POST', '/gift-cards', { amount: 100000, paid_with: 'card' }, owner2)).body;
  sold.push(theirs.code);
  // Org 2's card at org 1's store: "doesn't work", on the cart and at the till.
  const cart = await cartWith(s1, 50000);
  assert.deepEqual([(await putGift(cart, theirs.code)).status, (await putGift(cart, theirs.code)).body.code], [409, 'gift_invalid']);
  const o = (await checkout(cart)).body.order;
  assert.equal((await admin('POST', `/orders/${o.id}/gift`, { code: theirs.code }, manager1)).body.code, 'gift_invalid');
  assert.equal((await card(theirs.code)).balance, 100000);
  // Garbage and unknown codes look the same.
  const fresh = await cartWith(s1, 50000);
  for (const bad of ['', 'abc', 'AAAA-AAAA-AAAA-AAAA', 42, null]) assert.equal((await putGift(fresh, bad)).body.code, 'gift_invalid', String(bad));
  // Expired: put on a cart while valid, then it runs out before checkout.
  const c2 = await cartWith(s1, 50000);
  assert.equal((await putGift(c2, mine.code)).status, 200);
  await db('gift_cards').where({ id: (await card(mine.code)).id }).update({ expires_at: new Date(Date.now() - 1000).toISOString() });
  const view = (await call('GET', `/api/cart/${c2.token}`)).body;
  assert.deepEqual([view.gift.error, view.totals.pickup.gift_paid ?? 0], ['err.gift_expired', 0], 'the cart says so and takes nothing');
  assert.equal((await checkout(c2, { gift: 50000 })).body.code, 'gift_expired');
  assert.equal((await putGift(await cartWith(s1, 50000), mine.code)).body.code, 'gift_expired');
  assert.equal((await call('POST', '/api/gift/balance', { code: mine.code })).body.expired, true);
  // The sweep: what was left becomes an 'expire' move, once.
  const left = (await card(mine.code)).balance;
  assert.ok((await expireGifts(db)) >= left);
  assert.equal((await card(mine.code)).balance, 0);
  assert.equal(await expireGifts(db), 0, 'a second round finds nothing');
  assert.deepEqual((await movesOf((await card(mine.code)).id)).map((m) => [m.kind, m.amount]), [['sale', 100000], ['expire', -100000]]);
});

test('the till: one card per cashier order; not online or instalment orders; staff get no customer details', async () => {
  const g = await sell(500000);
  const o = (await checkout(await cartWith(s1, 200000))).body.order;
  const r = await admin('POST', `/orders/${o.id}/gift`, { code: g.code }, staff1);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.gift.amount, r.body.gift.balance, r.body.order.total, 'phone' in r.body.order], [200000, 300000, 0, false]);
  assert.equal((await admin('POST', `/orders/${o.id}/gift`, { code: g.code }, staff1)).body.code, 'gift_one');
  assert.equal((await admin('POST', `/orders/${o.id}/pay`, { method: 'cash' }, staff1)).body.payment_status, 'paid', 'a zero rest is still marked paid at the till');
  assert.equal((await admin('POST', `/orders/${o.id}/gift`, { code: g.code }, staff1)).body.code, 'already_paid');
  const audit = await db('audit_log').where({ action: 'order.gift', entity_id: o.id }).first();
  assert.deepEqual(json(audit.after), { total: 0, gift_paid: 200000, gift_last4: g.last4 });
  // An online order and an instalment order take no card at the till.
  await db('stores').where({ id: s1 }).update({ instalment_on: true, instalment_terms: JSON.stringify([{ months: 3, percent: 0 }]) });
  const inst = (await checkout(await cartWith(s1, 100000), { instalment: 3 })).body.order;
  assert.equal((await admin('POST', `/orders/${inst.id}/gift`, { code: g.code }, manager1)).body.code, 'gift_instalment');
  const online = (await checkout(await cartWith(s1, 100000))).body.order;
  await db('orders').where({ id: online.id }).update({ payment_method: 'click' });
  assert.equal((await admin('POST', `/orders/${online.id}/gift`, { code: g.code }, manager1)).body.code, 'gift_online');
  await db('stores').where({ id: s1 }).update({ instalment_on: false });
  // A delivery order: the card pays the goods, never the delivery fee.
  const del = await cartWith(s1, 100000);
  await putGift(del, g.code);
  const d = (await call('GET', `/api/cart/${del.token}`)).body.totals.delivery;
  assert.equal(d.gift_paid, 100000);
  assert.equal(d.total, d.delivery_fee);
});

test('the code is never stored or logged in clear, and is shown only by the sale', async () => {
  const g = await sell(100000);
  const c = await cartWith(s1, 50000);
  await putGift(c, g.code);
  await checkout(c, { gift: 50000 });
  await call('POST', '/api/gift/balance', { code: g.code });
  const dump = JSON.stringify([await db('gift_cards'), await db('gift_card_moves'), await db('audit_log'), await db('orders'), await db('order_items'), await db('carts')]);
  const printed = logs.join('\n');
  assert.match(printed, /\/api\/gift\/balance/, 'requests were logged');
  for (const code of sold) {
    const bare = normGift(code);
    assert.ok(!dump.includes(bare) && !dump.includes(code), `stored in clear: …${bare.slice(-4)}`);
    assert.ok(!printed.includes(bare) && !printed.includes(code), `logged in clear: …${bare.slice(-4)}`);
    assert.equal(responses.filter((t) => t.includes(code)).length, 1, 'shown once: in the sale answer');
  }
  assert.equal((await card(g.code)).code_hash.length, 64);
});

test('brute force: code tries are rate-limited per IP on the cart and the balance page', async () => {
  const strict = createApp(db, { telegram: null, stylist: null, weather: async () => ({ temperature: 15, raining: false, source: 'live' }), limits: { cart: 0, gift: 3, openCarts: 0 } }).listen(0);
  await new Promise((r) => strict.once('listening', r));
  const url = `http://127.0.0.1:${strict.address().port}`;
  try {
    const g = await sell(100000);
    const c = await cartWith(s1, 50000);
    for (let i = 0; i < 3; i++) assert.equal((await call('POST', `/api/cart/${c.token}/gift`, { code: `WRONG${i}` }, undefined, url)).status, 409);
    const over = await call('POST', `/api/cart/${c.token}/gift`, { code: g.code }, undefined, url);
    assert.deepEqual([over.status, over.body.code], [429, 'rate_limited'], 'even the right code waits');
    for (let i = 0; i < 3; i++) assert.equal((await call('POST', '/api/gift/balance', { code: `WRONG${i}` }, undefined, url)).status, 404);
    assert.equal((await call('POST', '/api/gift/balance', { code: g.code }, undefined, url)).status, 429);
  } finally {
    strict.close();
  }
});

test('day closing: gift card sales and gift card payments are counted apart from the orders', async () => {
  const cash = await sell(100000, { token: managerA2 });
  await sell(300000, { token: managerA2, paid_with: 'card' });
  const o = (await checkout(await cartWith(a2, 150000))).body.order;
  assert.equal((await admin('POST', `/orders/${o.id}/gift`, { code: cash.code }, managerA2)).body.gift.amount, 100000);
  assert.equal((await admin('POST', `/orders/${o.id}/pay`, { method: 'cash' }, managerA2)).status, 200);
  const r = (await admin('GET', '/cash', undefined, managerA2)).body;
  assert.deepEqual(r.gift, { sales: { cash: { cards: 1, sum: 100000 }, card: { cards: 1, sum: 300000 } }, sales_total: 400000, paid: { orders: 1, sum: 100000 } });
  assert.deepEqual([r.sales.cash.orders, r.sales.cash.sum, r.sales_total], [1, 50000, 50000], 'the order counts only the money paid for it');
  assert.equal(r.expected_cash, 50000 + 100000, 'the card sold for cash is in the drawer');
  // Closed: the copy keeps the gift numbers.
  const closed = await admin('POST', '/cash/close', { counted: 150000 }, managerA2);
  assert.deepEqual([closed.status, closed.body.gift.sales_total, closed.body.closed.difference], [201, 400000, 0]);
});

test('mall cart: a card pays only its own shop\'s order', async () => {
  const g = await sell(500000);
  const pa = await product(s1, 100000), pb = await product(s2, 200000);
  const one = await call('POST', '/api/mall-cart/items', { mall_id: mall, store_id: s1, items: [{ product_id: pa, size: 'M' }] });
  const both = (await call('POST', '/api/mall-cart/items', { mall_id: mall, token: one.body.token, store_id: s2, items: [{ product_id: pb, size: 'M' }] })).body;
  const part = (store) => both.shops.find((s) => s.store.id === store).cart;
  assert.equal((await putGift(part(s2), g.code)).body.code, 'gift_invalid', 'org 1\'s card does not work in org 2\'s shop');
  assert.equal((await putGift(part(s1), g.code)).status, 200);
  const view = (await call('GET', `/api/mall-cart/${both.token}`)).body;
  const mine = view.shops.find((s) => s.store.id === s1).cart.totals.pickup, other = view.shops.find((s) => s.store.id === s2).cart.totals.pickup;
  assert.deepEqual([mine.gift_paid, mine.total, other.gift_paid ?? 0, other.total], [100000, 0, 0, 200000]);
  const wrong = await call('POST', `/api/mall-cart/${both.token}/checkout`, { name: 'Malika', phone: '+998935554433', shops: [{ store_id: s2, gift: 100000 }] });
  assert.deepEqual([wrong.status, wrong.body.code, wrong.body.store.id], [409, 'gift_invalid', s2], 'no card on that shop\'s part');
  const done = await call('POST', `/api/mall-cart/${both.token}/checkout`, { name: 'Malika', phone: '+998935554433', shops: [{ store_id: s1, gift: 100000 }] });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  const orders = await db('orders').where({ group_number: done.body.number }).whereIn('store_id', [s1, s2]).orderBy('store_id');
  assert.deepEqual(orders.map((o) => [o.store_id, o.gift_paid, o.total]), [[s1, 100000, 0], [s2, 0, 200000]]);
  assert.equal((await card(g.code)).balance, 400000);
});

test('the setting, the list with CSV, the owner\'s correction and the plan', async () => {
  // Who may set it up; bad values.
  assert.equal((await admin('PATCH', '/gift-cards/settings', { on: true }, staff1)).status, 403);
  for (const bad of [{ amounts: [] }, { amounts: [999] }, { amounts: Array(9).fill(100000) }, { months: 0 }, { months: 37 }, { amounts: ['100000'] }]) {
    assert.equal((await admin('PATCH', '/gift-cards/settings', bad, manager1)).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual((await admin('PATCH', '/gift-cards/settings', { amounts: [300000, 100000, 100000, 500000, 50000] }, manager1)).body.amounts, [50000, 100000, 300000, 500000], 'a manager may; sorted, no repeats');
  assert.equal((await admin('POST', '/gift-cards', { amount: 123000, paid_with: 'cash' }, staff1)).status, 400, 'only the set amounts');
  assert.equal((await admin('POST', '/gift-cards', { amount: 100000, paid_with: 'click' }, staff1)).status, 400);
  // The list: totals, statuses, last-4 search, CSV; a manager sees the cards sold at their store.
  const g = await sell(100000);
  const all = (await admin('GET', '/gift-cards?limit=100', undefined, owner1)).body;
  assert.ok(all.totals.sold >= 100000 && all.totals.count === all.total);
  assert.ok(all.items.every((c) => [s1, s3, a2].includes(c.store_id)), 'only the organisation\'s cards');
  const found = (await admin('GET', `/gift-cards?q=${g.last4}`, undefined, manager1)).body.items;
  assert.ok(found.some((c) => c.last4 === g.last4 && c.status === 'active' && c.balance === 100000));
  assert.ok((await admin('GET', '/gift-cards?status=expired', undefined, owner1)).body.items.every((c) => c.status === 'expired'));
  assert.ok(!(await admin('GET', '/gift-cards?limit=100', undefined, managerA2)).body.items.some((c) => c.store_id !== a2), 'manager: their store only');
  assert.equal((await admin('GET', '/gift-cards?status=lost', undefined, owner1)).status, 400);
  const csv = await admin('GET', '/gift-cards/export', undefined, owner1);
  assert.equal(csv.status, 200);
  assert.ok(csv.body.includes(`…${g.last4}`) && !csv.body.includes(normGift(g.code)));
  assert.equal((await admin('GET', '/gift-cards', undefined, staff1)).status, 403, 'staff sell, they don\'t list');
  // The correction: owner only, a reason, never below zero, audited.
  const c = await card(g.code);
  assert.equal((await admin('POST', `/gift-cards/${c.id}/adjust`, { amount: -1000, reason: 'Xato' }, manager1)).status, 403);
  assert.equal((await admin('POST', `/gift-cards/${c.id}/adjust`, { amount: -1000, reason: 'x' }, owner1)).status, 400);
  assert.equal((await admin('POST', `/gift-cards/${c.id}/adjust`, { amount: -100001, reason: 'Xato sotuv' }, owner1)).body.code, 'gift_below_zero');
  const adj = await admin('POST', `/gift-cards/${c.id}/adjust`, { amount: -30000, reason: 'Xato sotuv' }, owner1);
  assert.deepEqual([adj.status, adj.body.balance, adj.body.adjusted], [200, 70000, -30000]);
  const detail = (await admin('GET', `/gift-cards/${c.id}`, undefined, owner1)).body;
  assert.deepEqual(detail.moves.map((m) => [m.kind, m.amount, m.note]), [['adjust', -30000, 'Xato sotuv'], ['sale', 100000, null]]);
  const a = await db('audit_log').where({ action: 'gift.adjust', entity_id: c.id }).first();
  assert.deepEqual(json(a.after), { balance: 70000, amount: -30000, reason: 'Xato sotuv' });
  // Off: no more sales; cards already sold still work. A plan without gift cards: the same.
  await admin('PATCH', '/gift-cards/settings', { on: false }, owner1);
  assert.equal((await admin('POST', '/gift-cards', { amount: 100000, paid_with: 'cash' }, staff1)).body.code, 'gift_off');
  assert.equal((await putGift(await cartWith(s1, 10000), g.code)).status, 200, 'an old card is still taken');
  await admin('PATCH', '/gift-cards/settings', { on: true }, owner1);
  await db('organizations').where({ id: org1 }).update({ plan: 'start' });
  const plan = await admin('POST', '/gift-cards', { amount: 100000, paid_with: 'cash' }, staff1);
  assert.deepEqual([plan.status, plan.body.code], [403, 'plan_feature']);
  assert.equal((await admin('GET', '/gift-cards/options', undefined, staff1)).body.plan, false);
  assert.equal((await putGift(await cartWith(s1, 10000), g.code)).status, 200);
  await db('organizations').where({ id: org1 }).update({ plan: 'biznes' });
  // The store page tells the kiosk to show the field.
  assert.equal((await call('GET', `/api/stores/${s1}`)).body.gift, true);
});

test('migration 045: the orders CHECK holds the card part; down folds it into points_discount; up again', async () => {
  const m = testDb();
  try {
    await m.migrate.latest();
    await seed(m);
    const store = await m('stores').orderBy('id').first();
    const row = { store_id: store.id, customer_name: 'A', phone: '+998901112233', fulfillment: 'pickup', subtotal: 100000, delivery_fee: 0 };
    await m('orders').insert({ ...row, number: 1, gift_paid: 30000, total: 70000 });
    await assert.rejects(m('orders').insert({ ...row, number: 2, gift_paid: 30000, total: 100000 }));
    await assert.rejects(m('orders').insert({ ...row, number: 3, gift_paid: 100001, total: -1 }));
    await m('gift_cards').insert({ organization_id: store.organization_id, store_id: store.id, code_hash: 'a'.repeat(64), last4: 'AAAA', amount: 1000, balance: 1000, paid_with: 'cash', expires_at: new Date().toISOString() });
    await assert.rejects(m('gift_cards').where({ last4: 'AAAA' }).update({ balance: -1 }), 'the balance CHECK');
    await m.migrate.down(); // 048
    await m.migrate.down(); // 047
    await m.migrate.down(); // 046
    await m.migrate.down(); // 045
    assert.equal(await m.schema.hasTable('gift_cards'), false);
    assert.equal(await m.schema.hasColumn('orders', 'gift_paid'), false);
    const o = await m('orders').where({ number: 1, store_id: store.id }).first();
    assert.deepEqual([o.points_discount, o.total], [30000, 70000]);
    await m.migrate.latest();
    assert.ok(await m.schema.hasTable('gift_card_moves'));
    assert.equal((await m('orders').where({ number: 1, store_id: store.id }).first()).gift_paid, 0);
  } finally {
    await m.destroy();
  }
});
