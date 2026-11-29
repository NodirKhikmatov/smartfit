// Task 65: Telegram messages to a shop's customers, with a fake Telegram (never the real API). Only opted-in customers of
// that organisation; each segment; each customer's language; pacing and the 429 pause; the opt-out button; the plan's
// monthly limit; an order attributed to the campaign's link; a manager's own store; nothing sent twice across a restart
// or two workers; the profile page's switch; the picture uploaded once; off without the bot; migration 048.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testDb } from './helpers/db.js';
import { png } from './helpers/png.js';
import { createApp } from '../src/app.js';
import { seed } from '../src/db/seed.js';
import { createAdmin } from '../src/admin/routes.js';
import { markPaid } from '../src/cart/cart.js';
import { flushCampaigns, handleCampaignCallback, resetCampaignPause } from '../src/campaigns.js';
import { handleUpdate } from '../src/notify/telegram.js';

process.env.ADMIN_TOKEN_SECRET = 'test-secret';
const db = testDb();
let server, off, base, offBase, uploadDir, s1, s2, s3, orgA, orgB, owner1, manager3, owner2, ownerOff;
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const DAY = 86400000;

const call = async (url, method, p, body, token, { raw, type } = {}) => {
  const res = await fetch(url + p, { method, headers: { 'content-type': type || 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const admin = (method, p, body, token, opts) => call(base, method, `/api/admin${p}`, body, token, opts);
const login = async (email) => (await admin('POST', '/login', { email, password: 'pass-12345' })).body.token;

// A fake Bot API: records every call; `fail` = a queue of errors to throw next ({ code, retry }).
function fakeTelegram() {
  const calls = [], fail = [];
  const api = async (method, body) => {
    calls.push({ method, body });
    const e = fail.shift();
    if (e) throw Object.assign(new Error(`${method} failed: ${e.code}`), e);
    return method === 'sendPhoto' ? { photo: [{ file_id: 'small' }, { file_id: 'BIG-ID' }] } : { message_id: calls.length };
  };
  return { api, calls, fail, to: () => calls.filter((c) => c.method.startsWith('send')).map((c) => c.body.chat_id) };
}
const drain = async (api, opts = {}) => { for (let i = 0; i < 20; i++) await flushCampaigns(db, api, { now: NOW + i * 1000, uploadDir, base: 'https://shop.test', ...opts }); };

let tg = 7000;
async function profile(org, { news = true, lang = 'uz', phone } = {}) {
  const id = ++tg;
  const [{ id: pid }] = await db('customer_profiles').insert({ organization_id: org, telegram_user_id: id, phone: phone ?? `+9989000${id}`, name: `Mijoz ${id}`, lang,
    consent_at: iso(NOW), news_at: news ? iso(NOW) : null }).returning('id');
  return { id: pid, chat: id, phone: phone ?? `+9989000${id}` };
}
// A paid order of `store` for this phone, `daysAgo` ago, of a product of `category_id` (or any).
async function bought(store, phone, daysAgo, categoryId = null) {
  const q = db('products').where({ store_id: store });
  if (categoryId) q.where({ category_id: categoryId });
  const p = await q.orderBy('id').first();
  await db('stores').where({ id: store }).increment('order_seq', 1); // the number a checkout would take
  const { order_seq: number } = await db('stores').where({ id: store }).first('order_seq');
  const [{ id }] = await db('orders').insert({ store_id: store, number, customer_name: 'X', phone, fulfillment: 'pickup', subtotal: 100, delivery_fee: 0, total: 100,
    payment_status: 'paid', status: 'delivered', paid_at: iso(NOW - daysAgo * DAY) }).returning('id');
  await db('order_items').insert({ order_id: id, product_id: p.id, size: 'M', quantity: 1, unit_price: 100 });
  return id;
}
const send = (body, token = owner1) => admin('POST', '/campaigns', { store_id: s1, text_uz: 'Yangi kolleksiya', segment: { kind: 'all' }, ...body }, token);
const preview = (segment, token = owner1, store = s1) => admin('POST', '/campaigns/preview', { store_id: store, segment }, token);
const recipients = async (cid) => (await db('campaign_recipients').where({ campaign_id: cid }).orderBy('id')).map((r) => ({ ...r, chat_id: Number(r.chat_id) }));

before(async () => {
  uploadDir = await mkdtemp(path.join(tmpdir(), 'smartfit-camp-'));
  await db.migrate.latest();
  await seed(db);
  [s1, s2] = (await db('stores').orderBy('id')).map((s) => s.id);
  [orgA, orgB] = (await db('stores').orderBy('id')).map((s) => s.organization_id);
  [{ id: s3 }] = await db('stores').insert({ name: 'A filial', city: 'Toshkent', address: 'Chilonzor', lat: 41.3, lon: 69.2, organization_id: orgA }).returning('id');
  const { id: _i, sku: _s, barcode: _b, created_at: _c, updated_at: _u, ...copy } = await db('products').where({ store_id: s1 }).orderBy('id').first();
  const [{ id: p3 }] = await db('products').insert({ ...copy, store_id: s3 }).returning('id');
  await db('product_stock').insert({ product_id: p3, size: 'M', quantity: 5 });
  await db('organizations').update({ plan: 'biznes', trial_until: null, paid_until: null });
  await createAdmin(db, { email: 'c.owner1@smartfit.uz', password: 'pass-12345', storeId: s1 });
  await createAdmin(db, { email: 'c.mgr3@smartfit.uz', password: 'pass-12345', storeId: s3, role: 'manager' });
  await createAdmin(db, { email: 'c.owner2@smartfit.uz', password: 'pass-12345', storeId: s2 });
  const opts = { uploadDir, stylist: null, weather: async () => ({ temperature: 15, raining: false, source: 'live' }), limits: { cart: 0, profile: 0, openCarts: 0 } };
  server = createApp(db, { ...opts, telegram: { token: '1:fake', username: 'fakebot' } }).listen(0);
  off = createApp(db, { ...opts, telegram: null }).listen(0);
  await Promise.all([server, off].map((s) => new Promise((r) => s.once('listening', r))));
  base = `http://127.0.0.1:${server.address().port}`;
  offBase = `http://127.0.0.1:${off.address().port}`;
  [owner1, manager3, owner2] = await Promise.all(['c.owner1', 'c.mgr3', 'c.owner2'].map((u) => login(`${u}@smartfit.uz`)));
  ownerOff = owner1;
});
beforeEach(async () => {
  resetCampaignPause();
  await db('campaign_recipients').del();
  await db('orders').whereNotNull('campaign_id').update({ campaign_id: null });
  await db('campaigns').del();
  await db('customer_profiles').del();
});
after(async () => {
  server.close();
  off.close();
  await db.destroy();
  await rm(uploadDir, { recursive: true, force: true });
});

test('only customers of that organisation who said yes; each in their language', async () => {
  const uz = await profile(orgA), ru = await profile(orgA, { lang: 'ru' });
  await profile(orgA, { news: false }); // never said yes (every existing profile starts here)
  await profile(orgB); // another organisation's customer
  assert.deepEqual((await preview({ kind: 'all' })).body, { count: 2, uz: 1, ru: 1 });
  const r = await send({ text_uz: 'Yangi kolleksiya keldi', text_ru: 'Новая коллекция', button: 'catalog' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([r.body.total, r.body.status, r.body.waiting], [2, 'sending', 2]);
  const f = fakeTelegram();
  await drain(f.api);
  assert.deepEqual(f.to().sort(), [uz.chat, ru.chat].sort());
  const toRu = f.calls.find((c) => c.body.chat_id === ru.chat).body, toUz = f.calls.find((c) => c.body.chat_id === uz.chat).body;
  assert.match(toRu.text, /Новая коллекция/);
  assert.match(toUz.text, /Yangi kolleksiya keldi/);
  // The buttons: the catalogue with the campaign's link, and "Xabarlar kerak emas" in the customer's language.
  const [[link], [stop]] = toUz.reply_markup.inline_keyboard;
  const c = await db('campaigns').first();
  assert.equal(link.url, `https://shop.test/m?store=${s1}&c=${c.token}`);
  assert.deepEqual([stop.text, stop.callback_data], ['Xabarlar kerak emas', `n0:${c.id}`]);
  assert.equal(toRu.reply_markup.inline_keyboard[1][0].text, 'Не присылать');
  // A text only in uz: the ru customer gets it in uz.
  await send({ text_uz: 'Faqat ozbekcha' });
  const g = fakeTelegram();
  await drain(g.api);
  assert.ok(g.calls.every((x) => x.body.text.includes('Faqat ozbekcha')));
  const list = (await admin('GET', `/campaigns?store_id=${s1}`, undefined, owner1)).body;
  assert.deepEqual([list.enabled, list.items[1].sent, list.items[1].status], [true, 2, 'done']);
  // No one to send to → refused, nothing queued.
  await db('customer_profiles').update({ news_at: null });
  assert.equal((await send({})).body.code, 'campaign_empty');
});

test('each segment: bought / not bought in N days, a category, a points balance, an item back in stock', async () => {
  const recent = await profile(orgA), old = await profile(orgA), never = await profile(orgA), rich = await profile(orgA), waiter = await profile(orgA);
  await bought(s1, recent.phone, 3);
  await bought(s1, old.phone, 60);
  const cat = (await db('products').where({ store_id: s1 }).whereNotNull('category_id').orderBy('id').first()).category_id;
  const other = await db('products').where({ store_id: s1 }).whereNot('category_id', cat).whereNotNull('category_id').first();
  await bought(s1, rich.phone, 10, other.category_id);
  const [{ id: order }] = await db('orders').where({ phone: rich.phone }).select('id');
  await db('points_ledger').insert({ organization_id: orgA, profile_id: rich.id, order_id: order, kind: 'earn', amount: 50000, ref: `earn:t${rich.id}` });
  const p = await db('products').where({ store_id: s1 }).orderBy('id').first();
  const st = await db('product_stock').where({ product_id: p.id }).first();
  await db('product_stock').where({ id: st.id }).update({ quantity: 5, reserved: 0 });
  await db('stock_alerts').insert({ profile_id: waiter.id, store_id: s1, product_id: p.id, size: st.size, lang: 'uz' });
  const who = async (segment) => {
    const r = await preview(segment);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.count;
  };
  assert.equal(await who({ kind: 'all' }), 5);
  assert.equal(await who({ kind: 'bought', days: 30 }), 2, 'recent + rich');
  assert.equal(await who({ kind: 'bought', days: 90 }), 3);
  assert.equal(await who({ kind: 'not_bought', days: 30 }), 3, 'old, never, waiter');
  assert.equal(await who({ kind: 'category', category_id: other.category_id }), 1);
  assert.equal(await who({ kind: 'points', points: 50000 }), 1);
  assert.equal(await who({ kind: 'points', points: 50001 }), 0);
  assert.equal(await who({ kind: 'back' }), 1);
  await db('product_stock').where({ id: st.id }).update({ reserved: 5 });
  assert.equal(await who({ kind: 'back' }), 0, 'not free again yet');
  void never;
  for (const bad of [{ kind: 'everyone' }, { kind: 'bought' }, { kind: 'bought', days: 0 }, { kind: 'points', points: -1 }, { kind: 'category', category_id: 999999 }, null]) {
    assert.equal((await preview(bad)).status, 400, JSON.stringify(bad));
  }
  const bCat = (await db('categories').where({ organization_id: orgB }).first()).id;
  assert.equal((await preview({ kind: 'category', category_id: bCat })).status, 400, 'another organisation\'s category');
});

test('a manager speaks to their own store\'s customers only', async () => {
  const mine = await profile(orgA), theirs = await profile(orgA), waiting = await profile(orgA);
  await bought(s3, mine.phone, 5);
  await bought(s1, theirs.phone, 5);
  const p = await db('products').where({ store_id: s1 }).first();
  await db('stock_alerts').insert({ profile_id: waiting.id, store_id: s1, product_id: p.id, size: 'M', lang: 'uz' });
  assert.equal((await preview({ kind: 'all' }, manager3, s3)).body.count, 1);
  assert.equal((await preview({ kind: 'all' }, manager3, s1)).status, 403, 'not their store');
  const r = await send({ store_id: s3 }, manager3);
  assert.equal(r.body.total, 1);
  assert.deepEqual((await recipients(r.body.id)).map((x) => x.chat_id), [mine.chat]);
  assert.equal((await admin('GET', `/campaigns?store_id=${s3}`, undefined, manager3)).body.items.length, 1);
  assert.equal((await preview({ kind: 'all' }, owner1)).body.count, 3, 'the owner speaks for the organisation');
});

test('pacing: RATE a second; a 429 pauses for its retry_after and the row goes back; 5xx retried, 403 and network errors not', async () => {
  const people = [];
  for (let i = 0; i < 5; i++) people.push(await profile(orgA));
  const c = (await send({})).body;
  const f = fakeTelegram();
  await flushCampaigns(db, f.api, { now: NOW, rate: 2, uploadDir });
  assert.equal(f.calls.length, 2, 'two this second');
  f.fail.push({ code: 429, retry: 30 });
  await flushCampaigns(db, f.api, { now: NOW + 1000, rate: 2, uploadDir });
  assert.equal(f.calls.length, 3, 'the 429 stopped the round');
  await flushCampaigns(db, f.api, { now: NOW + 10_000, rate: 2, uploadDir });
  assert.equal(f.calls.length, 3, 'paused for retry_after');
  await flushCampaigns(db, f.api, { now: NOW + 32_000, rate: 2, uploadDir });
  assert.equal(f.calls.length, 5, 'the row that got 429 is sent after the pause');
  f.fail.push({ code: 502 }, { code: 403 });
  await flushCampaigns(db, f.api, { now: NOW + 33_000, rate: 2, uploadDir });
  await flushCampaigns(db, f.api, { now: NOW + 40_000, rate: 2, uploadDir });
  const rows = await recipients(c.id);
  assert.deepEqual(rows.map((r) => r.state).sort(), ['failed', 'sent', 'sent', 'sent', 'sent']);
  assert.equal(new Set(f.to().filter((x, i, a) => a.indexOf(x) !== i)).size, 2, 'only the 429 row and the 502 row were tried twice');
  // A network error (or a timeout): Telegram may have sent it, so it is never retried.
  await db('campaigns').del();
  resetCampaignPause();
  const d = (await send({})).body;
  const g = fakeTelegram();
  g.fail.push({ code: undefined });
  await drain(g.api);
  assert.equal((await recipients(d.id)).filter((r) => r.state === 'failed').length, 1);
  assert.equal(g.to().length, 5);
});

test('nothing is sent twice: a restart mid-send, and two workers at once', async () => {
  for (let i = 0; i < 4; i++) await profile(orgA);
  const c = (await send({})).body;
  // A crash right after claiming a row: it stays "sending". After a restart it is counted failed, never resent.
  const [first] = await recipients(c.id);
  await db('campaign_recipients').where({ id: first.id }).update({ state: 'sending', next_at: iso(NOW - 5 * 60_000), attempts: 1 });
  const f = fakeTelegram();
  await Promise.all([drain(f.api), drain(f.api)]); // two workers (or two loops) on the same rows
  const rows = await recipients(c.id);
  assert.deepEqual(rows.map((r) => r.state), ['failed', 'sent', 'sent', 'sent']);
  assert.equal(f.to().length, 3);
  assert.equal(new Set(f.to()).size, 3, 'each chat once');
  assert.equal((await db('campaigns').where({ id: c.id }).first()).status, 'done');
});

test('"Xabarlar kerak emas" turns news off at once, counts once, and the rest of the queue skips them', async () => {
  const a = await profile(orgA), b = await profile(orgA);
  const c = (await send({})).body;
  const f = fakeTelegram();
  await handleUpdate(db, { callback_query: { id: 'q1', data: `n0:${c.id}`, from: { id: a.chat } } }, async () => {}, { api: f.api });
  assert.equal((await db('customer_profiles').where({ id: a.id }).first()).news_at, null);
  assert.deepEqual(f.calls.map((x) => [x.method, x.body.callback_query_id, x.body.text]), [['answerCallbackQuery', 'q1', "Yaxshi, endi yangilik yubormaymiz. Profil sahifangizda qayta yoqish mumkin."]]);
  await handleCampaignCallback(db, { id: 'q2', data: `n0:${c.id}`, from: { id: a.chat } }, f.api);
  await drain(f.api);
  assert.deepEqual(f.to(), [b.chat], 'a is skipped');
  const v = (await admin('GET', `/campaigns?store_id=${s1}`, undefined, owner1)).body.items[0];
  assert.deepEqual([v.sent, v.skipped, v.opted_out], [1, 1, 1], 'counted once');
  // Another organisation's campaign id never touches this organisation's profile.
  const bp = await profile(orgB);
  await handleCampaignCallback(db, { id: 'q3', data: `n0:${c.id}`, from: { id: bp.chat } }, f.api);
  assert.ok((await db('customer_profiles').where({ id: bp.id }).first()).news_at);
  assert.equal(await handleCampaignCallback(db, { id: 'q4', data: 'something else', from: { id: 1 } }, f.api), false);
});

test('the profile page\'s switch: off by default, on, off', async () => {
  const p = await profile(orgA, { news: false });
  const token = 'a'.repeat(32);
  await db('customer_profiles').where({ id: p.id }).update({ access_hash: createHash('sha256').update(token).digest('hex'), access_expires_at: iso(NOW + DAY) });
  assert.equal((await call(base, 'GET', `/api/profile/me/${token}`)).body.news, false);
  assert.deepEqual((await call(base, 'PATCH', `/api/profile/me/${token}/news`, { news: true })).body, { news: true });
  assert.ok((await db('customer_profiles').where({ id: p.id }).first()).news_at);
  assert.equal((await call(base, 'PATCH', `/api/profile/me/${token}/news`, { news: 'yes' })).status, 400);
  assert.equal((await call(base, 'PATCH', `/api/profile/me/${'b'.repeat(32)}/news`, { news: true })).status, 404);
  await call(base, 'PATCH', `/api/profile/me/${token}/news`, { news: false });
  assert.equal((await db('customer_profiles').where({ id: p.id }).first()).news_at, null);
});

test('the plan\'s monthly limit', async () => {
  await profile(orgA);
  await db('organizations').where({ id: orgA }).update({ plan: 'start' });
  try {
    for (let i = 0; i < 2; i++) assert.equal((await send({})).status, 201);
    const r = await send({});
    assert.deepEqual([r.status, r.body.code], [403, 'plan_limit']);
    assert.deepEqual((await admin('GET', `/campaigns?store_id=${s1}`, undefined, owner1)).body.limit, { used: 2, max: 2 });
    // Last month's don't count.
    await db('campaigns').update({ queued_at: iso(NOW - 40 * DAY) });
    assert.equal((await send({})).status, 201);
  } finally {
    await db('organizations').where({ id: orgA }).update({ plan: 'biznes' });
  }
});

test('an order placed through the campaign\'s link within 7 days is counted for it', async () => {
  await profile(orgA);
  const c = (await send({ button: 'catalog' })).body;
  const { token } = await db('campaigns').where({ id: c.id }).first('token');
  const p = await db('products as p').join('product_stock as s', 's.product_id', 'p.id').where('p.store_id', s1).whereRaw('s.quantity - s.reserved > 0').first('p.id', 's.size');
  const order = async (campaign, store = s1, item = p) => {
    const cart = await call(base, 'POST', '/api/cart/items', { store_id: store, items: [{ product_id: item.id, size: item.size }], campaign });
    assert.equal(cart.status, 200, JSON.stringify(cart.body));
    const r = await call(base, 'POST', `/api/cart/${cart.body.token}/checkout`, { fulfillment: 'pickup', name: 'Aziz', phone: '+998901234567' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.order;
  };
  const o = await order(token);
  assert.equal((await db('orders').where({ id: o.id }).first()).campaign_id, c.id);
  await markPaid(db, o.id, Date.now(), null, 'cash');
  assert.equal((await order(undefined)).id > 0, true);
  const bItem = await db('products as p').join('product_stock as s', 's.product_id', 'p.id').where('p.store_id', s2).whereRaw('s.quantity - s.reserved > 0').first('p.id', 's.size');
  const other = await order(token, s2, bItem);
  assert.equal((await db('orders').where({ id: other.id }).first()).campaign_id, null, 'another organisation\'s shop ignores the link');
  const v = (await admin('GET', `/campaigns?store_id=${s1}`, undefined, owner1)).body.items[0];
  assert.deepEqual([v.orders, v.revenue], [1, o.total]);
  // A week later the link no longer counts.
  await db('campaigns').where({ id: c.id }).update({ queued_at: iso(Date.now() - 8 * DAY) });
  assert.equal((await db('orders').where({ id: (await order(token)).id }).first()).campaign_id, null);
});

test('a picture is uploaded once and reused; promo and item buttons; input checks', async () => {
  await profile(orgA);
  await profile(orgA);
  const ph = await admin('POST', `/campaigns/photo?store_id=${s1}`, undefined, owner1, { raw: png(8, 8), type: 'image/png' });
  assert.equal(ph.status, 201);
  assert.match(ph.body.photo_url, new RegExp(`^/uploads/campaigns/c${orgA}-[0-9a-f]{16}\\.png$`));
  assert.equal((await admin('POST', `/campaigns/photo?store_id=${s1}`, undefined, owner1, { raw: Buffer.from('hello'), type: 'text/plain' })).status, 400);
  const promo = (await db('promo_codes').where({ organization_id: orgA, active: true }).first()) ?? (await db('promo_codes').insert({ organization_id: orgA, code: 'YANGI10', kind: 'percent', value: 10 }).returning('*'))[0];
  const r = await send({ photo_url: ph.body.photo_url, button: 'promo', promo_code_id: promo.id });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const f = fakeTelegram();
  await drain(f.api);
  assert.deepEqual(f.calls.map((x) => [x.method, x.body.photo instanceof Blob ? 'file' : x.body.photo]), [['sendPhoto', 'file'], ['sendPhoto', 'BIG-ID']]);
  assert.match(f.calls[0].body.caption, new RegExp(`Promo-kod: ${promo.code}`));
  const item = await db('products').where({ store_id: s3 }).first() ?? await db('products').where({ store_id: s1 }).first();
  const it = await send({ button: 'item', product_id: item.id });
  assert.equal(it.status, 201);
  const g = fakeTelegram();
  await drain(g.api);
  assert.match(g.calls[0].body.reply_markup.inline_keyboard[0][0].url, new RegExp(`/m\\?store=${item.store_id}&item=${item.id}&c=[0-9a-f]{32}$`));
  const bProduct = await db('products').where({ store_id: s2 }).first();
  for (const [body, status] of [[{ text_uz: '', text_ru: '' }, 400], [{ text_uz: 'x'.repeat(701) }, 400], [{ button: 'call' }, 400], [{ button: 'item', product_id: bProduct.id }, 404],
    [{ photo_url: '/uploads/campaigns/c999-0123456789abcdef.png' }, 400], [{ photo_url: 'https://evil.example/x.png' }, 400], [{ segment: { kind: 'x' } }, 400]]) {
    assert.equal((await send(body)).status, status, JSON.stringify(body));
  }
  assert.equal((await send({}, owner2)).status, 403, 'another organisation\'s store');
});

test('off without the bot: the page says so and nothing is queued', async () => {
  await profile(orgA);
  const list = await call(offBase, 'GET', `/api/admin/campaigns?store_id=${s1}`, undefined, ownerOff);
  assert.deepEqual([list.status, list.body.enabled], [200, false]);
  const r = await call(offBase, 'POST', '/api/admin/campaigns', { store_id: s1, text_uz: 'X', segment: { kind: 'all' } }, ownerOff);
  assert.deepEqual([r.status, r.body.code], [409, 'campaigns_off']);
  assert.equal((await db('campaigns').count({ n: '*' }))[0].n, 0);
  await flushCampaigns(db, null); // no bot: the loop does nothing
});

test('migration 048 goes down and up', async () => {
  const m = testDb();
  try {
    await m.migrate.latest();
    await m.migrate.down(); // 048
    assert.equal(await m.schema.hasTable('campaigns'), false);
    assert.equal(await m.schema.hasColumn('customer_profiles', 'news_at'), false);
    await m.migrate.latest();
    assert.ok(await m.schema.hasColumn('orders', 'campaign_id'));
  } finally {
    await m.destroy();
  }
});
