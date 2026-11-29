// Task 66: exports for the accountant. Orders, order lines and the daily summary of a period agree with each other and
// with the profit report (task 49); discounts by kind add up to the order's discount; returns and a cancel; a gift card
// part; the counted cash of a closed day; scoping (a manager sees only their store, staff and mall refused); masked
// phones for a manager; BOM, separator, uz/ru headers, the formula guard; the audit log; the rate limit; and a 10 000-order
// period written in many chunks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { testDb } from './helpers/db.js';
import { createApp } from '../src/app.js';
import { seed } from '../src/db/seed.js';
import { createAdmin } from '../src/admin/routes.js';
import { insertOrder, markPaid, storeOf } from '../src/cart/cart.js';
import { sellGift, payWithGift } from '../src/cart/gift.js';
import { parseCsv } from '../src/admin/csv.js';
import { maskPhone, channelOf } from '../src/admin/exports.js';

process.env.ADMIN_TOKEN_SECRET = 'test-secret';
const db = testDb();
let server, base, a1, a2, b1, mall, ownerA, managerA1, staff1, ownerB, superToken, mallToken;
let o1, o2, o3, o4, o5, p1, p2, p3;

const call = async (method, p, body, token, headers = {}) => {
  const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...headers, ...(token && { authorization: `Bearer ${token}` }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer()); // keeps the BOM (res.text() drops it)
  let json = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, text, headers: res.headers };
};
const admin = (method, p, body, token, headers) => call(method, `/api/admin${p}`, body, token, headers);
const login = async (email, password) => (await admin('POST', '/login', { email, password })).body.token;
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
const PERIOD = () => `from=${daysAgo(29)}&to=${today()}`; // the profit report's 30 days

// → [{ header: value }] from a CSV response (checks the BOM).
function table(r) {
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.ok(r.text.startsWith('﻿'), 'UTF-8 BOM');
  const [head, ...rows] = parseCsv(r.text).filter((x) => x.length > 1);
  return rows.map((x) => Object.fromEntries(head.map((h, i) => [h, x[i]])));
}
const exp = async (kind, token = ownerA, q = '') => table(await admin('GET', `/exports/${kind}?${PERIOD()}&lang=uz${q}`, undefined, token));
const n = (v) => (v === '' ? 0 : Number(v));
const sum = (rows, col) => rows.reduce((a, r) => a + n(r[col]), 0);

async function product(store, { price, cost = null, name, sku }) {
  const p = await db('products').where({ store_id: a1, category: 'top' }).orderBy('id').first();
  const { id: _i, sku: _s, barcode: _b, created_at: _c, updated_at: _u, ...rest } = p;
  const [{ id }] = await db('products').insert({ ...rest, store_id: store, name, sku, price, discount_price: null, cost }).returning('id');
  await db('product_stock').insert(['S', 'M', 'L'].map((size) => ({ product_id: id, size, quantity: 100 })));
  return db('products').where({ id }).first();
}
const hold = (trx, lines) => Promise.all(lines.map(([p, q]) => trx('product_stock').where({ product_id: p.id, size: 'M' }).increment('reserved', q)));
async function order(storeId, lines, opts = {}) {
  const store = await storeOf(db, storeId);
  const { phone = '+998901234567', ...o } = opts;
  return db.transaction(async (trx) => (await hold(trx, lines), insertOrder(trx, store, { customer_name: 'Aziz', phone, fulfillment: 'pickup', address: null, lat: null, lon: null },
    lines.map(([p, quantity]) => ({ product_id: p.id, size: 'M', quantity, unit_price: p.price })), { notifyToken: randomBytes(16).toString('hex'), ...o })));
}
const row = (id) => db('orders').where({ id }).first();

before(async () => {
  await db.migrate.latest();
  await seed(db);
  [a1, b1] = (await db('stores').orderBy('id')).map((s) => s.id);
  mall = (await db('malls').first()).id;
  const orgA = (await db('stores').where({ id: a1 }).first()).organization_id;
  [{ id: a2 }] = await db('stores').insert({ name: 'A filial', city: 'Toshkent', address: 'Chilonzor 1', lat: 41.28, lon: 69.2, organization_id: orgA }).returning('id');
  await createAdmin(db, { email: 'owner.a@smartfit.uz', password: 'owner-pass-1', storeId: a1 });
  await createAdmin(db, { email: 'mgr.a1@smartfit.uz', password: 'mgr-pass-1', storeId: a1, role: 'manager' });
  await createAdmin(db, { email: 'staff.a1@smartfit.uz', password: 'staff-pass-1', storeId: a1, role: 'staff' });
  await createAdmin(db, { email: 'owner.b@smartfit.uz', password: 'owner-pass-2', storeId: b1 });
  await createAdmin(db, { email: 'boss@smartfit.uz', password: 'boss-pass-1' });
  await createAdmin(db, { email: 'mall@smartfit.uz', password: 'mall-pass-1', mallId: mall });
  server = createApp(db, { telegram: null, stylist: null, weather: async () => ({ temperature: 15, raining: false, source: 'live' }),
    limits: { recommend: 0, cart: 0, catalog: 0, mall: 0, promo: 0, export: 0 } }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  ownerA = await login('owner.a@smartfit.uz', 'owner-pass-1');
  managerA1 = await login('mgr.a1@smartfit.uz', 'mgr-pass-1');
  staff1 = await login('staff.a1@smartfit.uz', 'staff-pass-1');
  ownerB = await login('owner.b@smartfit.uz', 'owner-pass-2');
  superToken = await login('boss@smartfit.uz', 'boss-pass-1');
  mallToken = await login('mall@smartfit.uz', 'mall-pass-1');

  const staffId = (await db('admins').where({ email: 'staff.a1@smartfit.uz' }).first('id')).id;
  p1 = await product(a1, { price: 100000, cost: 60000, name: 'Eksport koylak', sku: 'EXP-1' });
  p2 = await product(a1, { price: 50000, name: '=HYPERLINK("http://x")', sku: 'EXP-2' }); // no cost; a name that looks like a formula
  p3 = await product(a2, { price: 80000, cost: 30000, name: 'Filial shim', sku: 'EXP-3' });
  // o1: bundle + promo + points, paid in cash, sold by staff.
  o1 = await order(a1, [[p1, 2], [p2, 1]], { pr: { bundle_discount: 10000, promo_discount: 5000, discounts: [12000, 3000] }, promo: { id: null, code: 'SALE5' }, points: 3000 });
  assert.equal(await markPaid(db, o1, Date.now(), null, 'cash'), true);
  await db('orders').where({ id: o1 }).update({ seller_id: staffId });
  // o2: a gift card pays 60 000, the rest by card; one of two units returned later.
  o2 = await order(a1, [[p1, 2]]);
  const { code } = await db.transaction((trx) => sellGift(trx, { orgId: orgA, storeId: a1, amount: 60000, paidWith: 'cash', adminId: null, months: 12 }));
  await db.transaction(async (trx) => payWithGift(trx, await trx('orders').where({ id: o2 }).first(), code, null));
  assert.equal((await admin('POST', `/orders/${o2}/pay`, { method: 'card' }, managerA1)).status, 200);
  await db('orders').where({ id: o2 }).update({ status: 'delivered' }); // handed over (returns need that)
  const line = await db('order_items').where({ order_id: o2 }).first();
  const ret = await admin('POST', `/orders/${o2}/returns`, { key: randomBytes(16).toString('hex'), item_id: line.id, kind: 'return', reason: 'disliked', quantity: 1, restock: true }, managerA1);
  assert.equal(ret.status, 201, JSON.stringify(ret.body));
  // o3: store a2, paid online (Click), another phone.
  o3 = await order(a2, [[p3, 1]], { method: 'click', phone: '+998935556677' });
  assert.equal(await markPaid(db, o3), true);
  // o4: paid, then cancelled (all of it back); o5: never paid.
  o4 = await order(a1, [[p1, 1]]);
  assert.equal(await markPaid(db, o4, Date.now(), null, 'cash'), true);
  assert.equal((await admin('POST', `/orders/${o4}/status`, { status: 'cancelled' }, managerA1)).status, 200);
  o5 = await order(a1, [[p2, 1]]);
  // a1's day is closed with 1 000 so'm less than expected.
  const cash = await admin('GET', `/cash?store_id=${a1}`, undefined, ownerA);
  assert.equal((await admin('POST', '/cash/close', { store_id: a1, counted: cash.body.expected_cash - 1000 }, ownerA)).status, 201);
});
after(async () => {
  server.close();
  await db.destroy();
});

test('the three exports agree with each other and with the profit report', async () => {
  const orders = await exp('orders'), lines = await exp('lines'), days = await exp('summary');
  const nums = (rows) => rows.map((r) => Number(r['Buyurtma №'])).sort();
  const want = await Promise.all([o1, o2, o3, o4].map(row));
  assert.deepEqual(nums(orders), want.map((o) => o.number).sort(), 'paid orders only (o5 never paid)');
  assert.equal(lines.length, 5);
  const profit = (await admin('GET', '/profit?days=30', undefined, ownerA)).body;
  const revenue = profit.totals.revenue + profit.totals.no_cost_revenue;
  const NET = "Kiyimlardan tushum, so'm";
  assert.ok(revenue > 0);
  assert.equal(sum(orders, NET), revenue, 'orders = profit report');
  assert.equal(sum(lines, NET), revenue, 'lines = profit report');
  assert.equal(sum(days, NET), revenue, 'summary = profit report (the returns and the cancel are inside the period)');
  assert.equal(sum(days, "Tushum jami, so'm"), sum(orders, "Jami, so'm"), 'money taken: summary = orders');
  assert.equal(sum(days, 'Buyurtmalar'), 4);
  assert.equal(sum(days, 'Kiyimlar, dona'), sum(lines, 'Soni'));
  // Per order: the lines add up to their order.
  for (const o of orders) {
    const ls = lines.filter((l) => l['Buyurtma №'] === o['Buyurtma №'] && l["Do'kon"] === o["Do'kon"]);
    assert.equal(sum(ls, NET), n(o[NET]), `order ${o['Buyurtma №']}`);
    assert.equal(sum(ls, "Ballar bilan, so'm"), n(o["Ballar bilan, so'm"]));
    assert.equal(sum(ls, "Sovg'a kartasi bilan, so'm"), n(o["Sovg'a kartasi bilan, so'm"]));
    assert.equal(sum(ls, "Qaytarilgan, so'm"), n(o["Qaytarilgan, so'm"]));
  }
});

test('discounts by kind add up to the order discount; the gift card part, returns and the cancel', async () => {
  const orders = await exp('orders'), lines = await exp('lines');
  const by = async (id) => {
    const o = await row(id), { name } = await db('stores').where({ id: o.store_id }).first('name');
    return orders.find((r) => Number(r['Buyurtma №']) === o.number && r["Do'kon"] === name);
  };
  for (const o of orders) {
    const kinds = ["To'plam chegirmasi, so'm", "Promo-kod chegirmasi, so'm", "Ballar bilan, so'm", "Sovg'a kartasi bilan, so'm"].map((c) => n(o[c]));
    assert.equal(kinds.reduce((a, b) => a + b, 0), n(o["Kiyimlar, so'm"]) + n(o["Yetkazish, so'm"]) - n(o["Jami, so'm"]), `order ${o['Buyurtma №']}`);
  }
  const r1 = await by(o1);
  assert.deepEqual([r1["To'plam chegirmasi, so'm"], r1["Promo-kod chegirmasi, so'm"], r1["Ballar bilan, so'm"], r1['Sotuvchi'], r1["To'lov usuli"], r1['Qayerdan']],
    ['10000', '5000', '3000', 'staff.a1@smartfit.uz', 'naqd', "Do'kon"]);
  const l1 = lines.filter((l) => l['Buyurtma №'] === r1['Buyurtma №'] && l.SKU.startsWith('EXP-'));
  assert.equal(sum(l1, "Chegirma ulushi, so'm"), 10000 + 5000 + 3000, 'line discount shares = bundle + promo + points');
  assert.equal(l1.find((l) => l.SKU === 'EXP-1')["Tannarxi, so'm"], '60000');
  assert.equal(l1.find((l) => l.SKU === 'EXP-2')["Tannarxi, so'm"], '', 'no cost known');
  const r2 = await by(o2), x = await db('order_returns').where({ order_id: o2 }).first();
  assert.equal(r2["Sovg'a kartasi bilan, so'm"], '60000');
  assert.ok(x.gift_back > 0 && x.refund > 0);
  assert.equal(n(r2["Qaytarilgan, so'm"]), x.refund + x.gift_back);
  assert.equal(n(r2["Kiyimlar, so'm"]) - n(r2["Qaytarilgan, so'm"]), n(r2["Kiyimlardan tushum, so'm"]));
  const r4 = await by(o4);
  assert.deepEqual([r4.Holati, r4["Kiyimlardan tushum, so'm"]], ['Bekor qilindi', '0']);
  assert.equal((await by(o3))['Qayerdan'], "Do'kon");
  // Summary: a1's day — refunds = the cancel + the return's money; the card part apart; the counted cash.
  const day = (await exp('summary')).find((d) => d["Do'kon"] === r1["Do'kon"]);
  const c4 = await row(o4);
  assert.equal(n(day["Qaytarilgan pul, so'm"]), c4.total + x.refund);
  assert.equal(n(day["Sovg'a kartasiga qaytgan, so'm"]), x.gift_back);
  assert.equal(n(day["Sotilgan sovg'a kartalari, so'm"]), 60000);
  assert.equal(n(day["Farq, so'm"]), -1000);
  assert.equal(n(day["Sanalgan naqd, so'm"]), n(day["Kassada bo'lishi kerak, so'm"]) - 1000);
  assert.equal(n(day["Karta, so'm"]), (await row(o2)).total);
  assert.equal(channelOf({ group_id: 3 }), 'mall');
});

test('scoping: a manager gets their store with masked phones; staff, mall and other stores refused', async () => {
  const mine = await exp('orders', managerA1);
  assert.ok(mine.length === 3 && mine.every((r) => r["Do'kon"] !== 'A filial'), 'only store a1');
  assert.ok(mine.every((r) => r.Telefon === '998 90 *** ** 67'), 'masked for a manager');
  assert.ok((await exp('orders')).some((r) => r.Telefon === '998 93 555 66 77'), 'the owner sees the phone');
  assert.equal(maskPhone('+998901234567'), '998 90 *** ** 67');
  assert.equal((await exp('summary', managerA1)).every((d) => d["Do'kon"] !== 'A filial'), true);
  for (const kind of ['orders', 'lines', 'summary']) {
    assert.equal((await admin('GET', `/exports/${kind}?store_id=${a2}`, undefined, managerA1)).status, 404, 'another store of the organisation');
    assert.equal((await admin('GET', `/exports/${kind}?store_id=${a1}`, undefined, ownerB)).status, 404, 'another organisation');
    for (const tok of [staff1, mallToken]) assert.equal((await admin('GET', `/exports/${kind}`, undefined, tok)).status, 403);
  }
  assert.equal((await exp('orders', ownerB)).length, 0);
  assert.equal((await exp('orders', superToken)).length, 4, 'super sees every store');
  assert.equal((await exp('orders', ownerA, `&store_id=${a2}`)).length, 1);
});

test('CSV format: BOM, separator, uz/ru headers, the formula guard, plain numbers, Tashkent time; bad input', async () => {
  const comma = await admin('GET', `/exports/lines?${PERIOD()}`, undefined, ownerA, { 'accept-language': 'ru' });
  const semi = await admin('GET', `/exports/lines?${PERIOD()}&sep=semicolon&lang=uz`, undefined, ownerA);
  assert.match(comma.headers.get('content-type'), /^text\/csv; charset=utf-8/);
  assert.match(comma.headers.get('content-disposition'), new RegExp(`lines-${daysAgo(29)}-${today()}\\.csv`));
  const head = (r) => r.text.slice(1, r.text.indexOf('\r\n'));
  assert.ok(head(comma).startsWith('"Заказ №","Время оплаты","Магазин"'), head(comma));
  assert.ok(head(semi).startsWith('"Buyurtma №";"To\'langan vaqti";"Do\'kon"'), head(semi));
  assert.ok(comma.text.includes(`"'=HYPERLINK(""http://x"")"`), 'a formula-looking product name gets an apostrophe');
  const p = (await exp('lines')).find((l) => l.SKU === 'EXP-1');
  assert.match(p["To'langan vaqti"], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  const paid = (await row(o1)).paid_at;
  assert.equal((await exp('orders')).find((r) => r['Sotuvchi'])["To'langan vaqti"], new Date(paid).toLocaleString('sv-SE', { timeZone: 'Asia/Tashkent' }).slice(0, 16));
  assert.equal(p["Narxi, so'm"], '100000', 'a plain integer');
  for (const q of [`from=${today()}&to=${daysAgo(1)}`, `from=${daysAgo(366)}&to=${today()}`, 'from=2026-02-30', `${PERIOD()}&sep=tab`, `${PERIOD()}&sep=__proto__`]) {
    const r = await admin('GET', `/exports/orders?${q}`, undefined, ownerA);
    assert.deepEqual([r.status, r.body.code], [400, 'invalid'], q);
  }
  assert.equal((await admin('GET', `/exports/orders?from=${daysAgo(365)}&to=${today()}`, undefined, ownerA)).status, 200, '366 days is fine');
  assert.equal((await admin('GET', '/exports/everything', undefined, ownerA)).status, 404);
});

test('every download is audit-logged; the rate limit', async () => {
  const before = await db('audit_log').where({ action: 'export.summary' }).count({ c: '*' });
  await admin('GET', `/exports/summary?${PERIOD()}&store_id=${a2}`, undefined, ownerA);
  const [{ c }] = await db('audit_log').where({ action: 'export.summary' }).count({ c: '*' });
  assert.equal(Number(c), Number(before[0].c) + 1);
  const log = await db('audit_log').where({ action: 'export.summary' }).orderBy('id', 'desc').first();
  assert.deepEqual([log.entity, log.store_id, log.admin_email, log.entity_label], ['export', a2, 'owner.a@smartfit.uz', `${daysAgo(29)} – ${today()}`]);
  const shown = await admin('GET', '/audit?entity=export', undefined, ownerA);
  assert.ok(shown.body.items.some((x) => x.action === 'export.summary'), 'the owner reads it in the audit log');
  // A second app with the limit on: 2 a minute per IP.
  const limited = createApp(db, { telegram: null, stylist: null, limits: { export: 2 } }).listen(0);
  await new Promise((r) => limited.once('listening', r));
  const url = `http://127.0.0.1:${limited.address().port}/api/admin/exports/summary`;
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push((await fetch(url, { headers: { authorization: `Bearer ${ownerA}` } })).status);
  limited.close();
  assert.deepEqual(codes, [200, 200, 429]);
});

test('a 10 000-order period is written in many chunks, never as one string', async () => {
  const p = await product(b1, { price: 1000, cost: 400, name: 'Mayda', sku: 'BULK-1' });
  const at = new Date().toISOString(), N = 10000;
  const seq = (await db('stores').where({ id: b1 }).first('order_seq')).order_seq;
  for (let i = 0; i < N; i += 500) {
    const ids = await db('orders').insert(Array.from({ length: Math.min(500, N - i) }, (_, k) => ({ store_id: b1, number: seq + i + k + 1, customer_name: 'Bulk', phone: '+998901112233',
      fulfillment: 'pickup', status: 'delivered', payment_status: 'paid', subtotal: 1000, delivery_fee: 0, total: 1000, payment_method: 'cashier', paid_with: 'card', paid_at: at }))).returning('id');
    await db('order_items').insert(ids.map((x) => ({ order_id: x.id ?? x, product_id: p.id, size: 'M', quantity: 1, unit_price: 1000, discount: 0, unit_cost: 400 })));
  }
  await db('stores').where({ id: b1 }).update({ order_seq: seq + N });
  const res = await fetch(`${base}/api/admin/exports/orders?${PERIOD()}`, { headers: { authorization: `Bearer ${ownerB}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), null, 'no length up front: the file is streamed');
  assert.equal(res.headers.get('transfer-encoding'), 'chunked');
  let chunks = 0, text = '';
  const dec = new TextDecoder('utf-8', { ignoreBOM: true });
  for await (const c of res.body) { chunks++; text += dec.decode(c, { stream: true }); }
  assert.ok(chunks > 5, `written in parts (${chunks})`);
  const rows = parseCsv(text).slice(1).filter((x) => x.length > 1);
  assert.equal(rows.length, N);
  assert.equal(new Set(rows.map((r) => r[0])).size, N, 'every order once (keyset pages)');
  const lines = table(await admin('GET', `/exports/lines?${PERIOD()}`, undefined, ownerB));
  assert.equal(lines.length, N);
  const day = table(await admin('GET', `/exports/summary?${PERIOD()}`, undefined, ownerB));
  assert.deepEqual([day.length, n(day[0].Buyurtmalar), n(day[0]["Karta, so'm"])], [1, N, N * 1000]);
  const profit = (await admin('GET', '/profit?days=30', undefined, ownerB)).body;
  assert.equal(sum(lines, "Kiyimlardan tushum, so'm"), profit.totals.revenue);
});
