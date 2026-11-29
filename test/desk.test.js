// Task 63: a mall pickup desk. The choice at mall checkout only when the mall's desk is on; each shop hands over only its
// own part; the desk sees only its own mall's desk groups; ready only when every live part is in; one hand-over; one
// ready message; bags back to their shops after the mall's N days; the desk role reaches nothing but its board and its
// account (desk ≠ shop admin ≠ mall admin); the group page; migration 046.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { testDb, json } from './helpers/db.js';
import { deskGroup } from './helpers/desk.js';
import { PUBLIC_ACCOUNT, accountWalk } from './helpers/account.js';
import { createApp } from '../src/app.js';
import { seed } from '../src/db/seed.js';
import { createAdmin, createAdminRouter, DESK_ROUTES } from '../src/admin/routes.js';
import { markPaid, releaseExpired } from '../src/cart/cart.js';
import { deskSweep, flushDesk } from '../src/admin/desk.js';

process.env.ADMIN_TOKEN_SECRET = 'test-secret';
const db = testDb();
let server, base, s1, s2, s3, sB, mallA, mallB, floorA, floorNoPlan;
let owner1, staff1, owner2, owner3, mallAdmin, mallAdminB, deskA, deskB, superToken;

const call = async (method, p, body, token) => {
  const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const admin = (method, p, body, token) => call(method, `/api/admin${p}`, body, token);
const login = async (email, password) => (await admin('POST', '/login', { email, password })).body.token;
const group = (opts = {}) => deskGroup(db, call, { mallId: mallA, stores: [s1, s2, s3], ...opts });
const payAll = async (orders) => { for (const o of orders) assert.ok(await markPaid(db, o.id, Date.now(), null, 'cash')); };
const tokenOf = { };
const send = (o) => admin('POST', `/orders/${o.id}/desk`, undefined, tokenOf[o.store_id]);
const receive = (o, token = deskA) => admin('POST', `/desk/parts/${o.id}/receive`, undefined, token);
const handover = (g, body, token = deskA) => admin('POST', '/desk/handover', { group_id: g.id, ...body }, token);
// A desk group with every part paid, handed over by its shop and received at the desk.
async function readyGroup() {
  const g = await group();
  await payAll(g.orders);
  for (const o of g.orders) assert.equal((await send(o)).status, 200);
  for (const o of g.orders) assert.equal((await receive(o)).status, 200);
  return g;
}

before(async () => {
  await db.migrate.latest();
  await seed(db); // the demo mall with two shops (two organisations), floors with plans
  [s1, s2] = (await db('stores').orderBy('id')).map((s) => s.id);
  mallA = (await db('malls').first()).id;
  floorA = (await db('mall_floors').where({ mall_id: mallA }).whereNotNull('plan_url').orderBy('id').first()).id;
  [{ id: floorNoPlan }] = await db('mall_floors').insert({ mall_id: mallA, name: '9' }).returning('id');
  // s3: a third shop (its own organisation) in mall A; sB: a shop of mall B.
  const [{ id: org3 }] = await db('organizations').insert({ name: 'Uchinchi do\'kon', mall_id: mallA }).returning('id');
  [{ id: s3 }] = await db('stores').insert({ name: 'Uchinchi', city: 'Toshkent', address: 'Markaz 3', lat: 41.3, lon: 69.2, organization_id: org3, mall_id: mallA, mall_floor: '1', mall_unit: '120' }).returning('id');
  [{ id: mallB }] = await db('malls').insert({ name: 'Ikkinchi markaz', city: 'Toshkent', address: 'Navoiy 5', desk_on: true, desk_name: 'B desk' }).returning('id');
  const [{ id: orgB }] = await db('organizations').insert({ name: 'B do\'kon', mall_id: mallB }).returning('id');
  [{ id: sB }] = await db('stores').insert({ name: 'B shop', city: 'Toshkent', address: 'Navoiy 5', lat: 41.3, lon: 69.2, organization_id: orgB, mall_id: mallB }).returning('id');
  const people = [['d.owner1', s1, 'owner'], ['d.staff1', s1, 'staff'], ['d.owner2', s2, 'owner'], ['d.owner3', s3, 'owner']];
  for (const [u, storeId, role] of people) await createAdmin(db, { email: `${u}@smartfit.uz`, password: 'pass-12345', storeId, role });
  await createAdmin(db, { email: 'd.mall@smartfit.uz', password: 'pass-12345', mallId: mallA });
  await createAdmin(db, { email: 'd.mallb@smartfit.uz', password: 'pass-12345', mallId: mallB });
  await createAdmin(db, { email: 'd.desk@smartfit.uz', password: 'pass-12345', mallId: mallA, role: 'desk' });
  await createAdmin(db, { email: 'd.deskb@smartfit.uz', password: 'pass-12345', mallId: mallB, role: 'desk' });
  await createAdmin(db, { email: 'd.boss@smartfit.uz', password: 'pass-12345' });
  server = createApp(db, { telegram: null, stylist: null, weather: async () => ({ temperature: 15, raining: false, source: 'live' }), limits: { cart: 0, mall: 0, openCarts: 0 } }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  [owner1, staff1, owner2, owner3, mallAdmin, mallAdminB, deskA, deskB, superToken] = await Promise.all(
    ['d.owner1', 'd.staff1', 'd.owner2', 'd.owner3', 'd.mall', 'd.mallb', 'd.desk', 'd.deskb', 'd.boss'].map((u) => login(`${u}@smartfit.uz`, 'pass-12345')));
  Object.assign(tokenOf, { [s1]: staff1, [s2]: owner2, [s3]: owner3 });
});
after(async () => {
  server.close();
  await db.destroy();
});

test('the desk choice exists only when the mall has a desk on; the mall admin sets it up', async () => {
  const p = await db('products as p').join('product_stock as s', 's.product_id', 'p.id').where('p.store_id', s1).whereRaw('s.quantity - s.reserved > 0').first('p.id', 's.size');
  const cart = (await call('POST', '/api/mall-cart/items', { mall_id: mallA, store_id: s1, items: [{ product_id: p.id, size: p.size }] })).body;
  assert.equal(cart.desk, null, 'off: the cart offers no desk');
  const off = await call('POST', `/api/mall-cart/${cart.token}/checkout`, { name: 'Malika', phone: '+998935554433', pickup: 'desk' });
  assert.deepEqual([off.status, off.body.code], [409, 'desk_off']);
  assert.equal((await call('POST', `/api/mall-cart/${cart.token}/checkout`, { name: 'Malika', phone: '+998935554433', pickup: 'courier' })).status, 400);
  // Setting it up: a name is required to turn it on; a pin only on a floor with a plan; days 1–30; a floor of this mall only.
  assert.equal((await admin('PATCH', '/mall/desk', { on: true }, mallAdmin)).status, 400);
  assert.equal((await admin('PATCH', '/mall/desk', { name: 'Desk', floor_id: floorNoPlan, pin: { x: 10, y: 10 } }, mallAdmin)).body.code, 'map_no_plan');
  assert.equal((await admin('PATCH', '/mall/desk', { days: 0 }, mallAdmin)).status, 400);
  const bFloor = (await db('mall_floors').insert({ mall_id: mallB, name: '1' }).returning('id'))[0].id;
  assert.equal((await admin('PATCH', '/mall/desk', { floor_id: bFloor }, mallAdmin)).status, 400, 'another mall\'s floor');
  const set = await admin('PATCH', '/mall/desk', { on: true, name: 'Yagona desk', floor_id: floorA, pin: { x: 42.5, y: 61 }, days: 3 }, mallAdmin);
  assert.deepEqual(set.body, { on: true, name: 'Yagona desk', floor_id: floorA, days: 3, pin: { x: 42.5, y: 61 } });
  assert.equal((await db('audit_log').where({ action: 'mall.desk' }).orderBy('id', 'desc').first()).entity_id, mallA);
  // The customer side: the mall screen's map pin and the cart's choice.
  const pub = (await call('GET', `/api/malls/${mallA}`)).body.desk;
  assert.deepEqual([pub.name, pub.floor_id, pub.pin], ['Yagona desk', floorA, { x: 42.5, y: 61 }]);
  assert.equal((await call('GET', `/api/mall-cart/${cart.token}`)).body.desk.name, 'Yagona desk');
  const done = await call('POST', `/api/mall-cart/${cart.token}/checkout`, { name: 'Malika', phone: '+998935554433', pickup: 'desk' });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(done.body.pickup, 'desk');
  const g = await db('order_groups').where({ number: done.body.number, mall_id: mallA }).first();
  assert.match(g.pickup_code, /^\d{6}$/);
  assert.equal((await db('orders').where({ group_id: g.id }).first()).desk, db.client.config.client === 'pg' ? true : 1);
  assert.ok(!('code' in done.body.desk), 'the code shows only once everything is in');
  // Per-shop pickup stays the default.
  const shops = await deskGroup(db, call, { mallId: mallA, stores: [s1], pickup: 'shops' });
  assert.equal(shops.group.pickup, 'shops');
  assert.ok(shops.orders.every((o) => !o.desk));
});

test('each shop hands over only its own part, only once it is paid, and once', async () => {
  const g = await group();
  const [o1, o2] = g.orders;
  assert.equal((await send(o1)).body.code, 'pay_first');
  await payAll(g.orders);
  assert.equal((await admin('POST', `/orders/${o1.id}/desk`, undefined, owner2)).status, 404, 'shop 2 never reaches shop 1\'s part');
  const r = await send(o1);
  assert.deepEqual([r.status, r.body.status, Boolean(r.body.desk_sent_at), 'phone' in r.body], [200, 'packing', true, false]);
  assert.equal((await send(o1)).body.code, 'status_conflict', 'once');
  assert.equal((await admin('POST', `/orders/${o1.id}/status`, { status: 'delivered' }, staff1)).status, 409, 'the desk hands it over, not the shop');
  const list = (await admin('GET', '/staff', undefined, staff1)).body.orders;
  assert.ok(!list.some((o) => o.id === o1.id), 'off the shop\'s to-do list');
  assert.equal((await admin('GET', `/orders/${o2.id}`, undefined, owner2)).body.next.includes('delivered'), false);
  // An ordinary pickup order has no desk step.
  const plain = await deskGroup(db, call, { mallId: mallA, stores: [s1], pickup: 'shops' });
  await payAll(plain.orders);
  assert.equal((await send(plain.orders[0])).body.code, 'desk_not_desk');
  assert.equal((await db('audit_log').where({ action: 'order.desk', entity_id: o1.id }).count({ n: '*' }))[0].n, 1);
});

test('the desk sees only its own mall\'s desk groups, with no phone and no price but the total', async () => {
  const g = await group();
  await payAll(g.orders);
  await send(g.orders[0]);
  const board = (await admin('GET', '/desk', undefined, deskA)).body;
  const mine = board.groups.find((x) => x.id === g.group.id);
  assert.ok(mine);
  assert.deepEqual(mine.parts.map((p) => p.state), ['sent', 'shop', 'shop']);
  assert.equal(mine.total, g.orders.reduce((s, o) => s + o.total, 0));
  const text = JSON.stringify(board);
  assert.ok(!text.includes('+998935554433') && !/unit_price|"price"|subtotal|phone|address/.test(text), 'no phone, no prices');
  assert.ok(!board.groups.some((x) => x.parts.some((p) => p.store.name === 'B shop')));
  assert.ok(!(await admin('GET', '/desk', undefined, deskB)).body.groups.some((x) => x.id === g.group.id), 'mall B\'s desk never sees it');
  assert.equal((await receive(g.orders[0], deskB)).status, 404);
  assert.equal((await handover(g.group, { code: g.group.pickup_code }, deskB)).status, 404);
  // A per-shop group is not the desk's.
  const plain = await deskGroup(db, call, { mallId: mallA, stores: [s2], pickup: 'shops' });
  assert.ok(!(await admin('GET', '/desk', undefined, deskA)).body.groups.some((x) => x.id === plain.group.id));
  await payAll(plain.orders);
  assert.equal((await receive(plain.orders[0])).status, 404);
});

test('ready only when every part is in; the hand-over happens once, with the QR or the code', async () => {
  const g = await group();
  await payAll(g.orders);
  const [o1, o2, o3] = g.orders;
  assert.equal((await receive(o1)).body?.code ?? 'ok', 'desk_not_sent', 'not before the shop hands it over');
  await send(o1);
  await send(o2);
  assert.equal((await receive(o1)).body.ready, false);
  assert.equal((await receive(o2)).body.ready, false);
  assert.equal((await handover(g.group, { code: g.group.pickup_code })).body.code, 'desk_not_ready');
  let page = (await call('GET', `/api/order-groups/${g.group.token}`)).body;
  assert.deepEqual([page.desk.ready, 'code' in page.desk, 'qr' in page.desk], [false, false, false]);
  assert.deepEqual(page.orders.map((o) => o.desk_state), ['desk', 'desk', 'shop']);
  await send(o3);
  const last = await receive(o3);
  assert.equal(last.body.ready, true);
  assert.ok((await db('order_groups').where({ id: g.group.id }).first()).ready_at);
  page = (await call('GET', `/api/order-groups/${g.group.token}`)).body;
  assert.deepEqual([page.desk.ready, page.desk.code, page.desk.qr.startsWith('<svg')], [true, g.group.pickup_code, true]);
  // Wrong code / token: refused, nothing handed.
  assert.equal((await handover(g.group, { code: '000000' === g.group.pickup_code ? '111111' : '000000' })).body.code, 'desk_code');
  assert.equal((await handover(g.group, { token: 'f'.repeat(32) })).body.code, 'desk_code');
  assert.equal((await handover(g.group, {})).body.code, 'desk_code');
  // Twice at once: one wins.
  const both = await Promise.all([handover(g.group, { token: g.group.token }), handover(g.group, { code: g.group.pickup_code })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal(both.find((r) => r.status === 409).body.code, 'desk_handed');
  const orders = await db('orders').where({ group_id: g.group.id });
  assert.ok(orders.every((o) => o.status === 'delivered' && o.notified === 'delivered'), 'delivered together; no per-shop "handed" message');
  assert.equal((await handover(g.group, { code: g.group.pickup_code })).body.code, 'desk_handed');
  assert.equal((await db('audit_log').where({ action: 'desk.handover' }).whereIn('entity_id', orders.map((o) => o.id)).count({ n: '*' }))[0].n, 3);
  page = (await call('GET', `/api/order-groups/${g.group.token}`)).body;
  assert.ok(page.desk.handed_at && !('code' in page.desk));
  assert.ok((await admin('GET', '/desk', undefined, deskA)).body.handed.some((x) => x.id === g.group.id));
});

test('a part cancelled meanwhile: the rest is ready (the sweep); an all-cancelled group leaves the board', async () => {
  const g = await group();
  const [o1, o2, o3] = g.orders;
  await payAll([o1, o2]);
  for (const o of [o1, o2]) { await send(o); await receive(o); }
  assert.equal((await db('order_groups').where({ id: g.group.id }).first()).ready_at, null, 'shop 3 has not paid yet');
  await db('orders').where({ id: o3.id }).update({ expires_at: new Date(Date.now() - 1000).toISOString() });
  await releaseExpired(db);
  await deskSweep(db);
  assert.ok((await db('order_groups').where({ id: g.group.id }).first()).ready_at, 'the unpaid part ran out; the rest is ready');
  assert.equal((await handover(g.group, { code: g.group.pickup_code })).status, 200);
  assert.equal((await db('orders').where({ id: o3.id }).first()).status, 'cancelled', 'the cancelled part stays cancelled');
});

test('one ready message to the customer; bags back to their shops after the mall\'s days, once', async () => {
  const g = await readyGroup();
  await db('orders').whereIn('id', g.orders.map((o) => o.id)).update({ telegram_chat_id: 5551 });
  await db('orders').where({ id: g.orders[0].id }).update({ telegram_chat_id: 5552 });
  await db('stores').whereIn('id', [s1, s2, s3]).update({ telegram_chat_id: -100777 });
  const sent = [];
  const tg = async (chat, text) => { sent.push([chat, text]); };
  await flushDesk(db, tg, 'https://smartfit.test');
  const ready = sent.filter(([, text]) => text.includes(g.group.token));
  assert.deepEqual(ready.map(([c]) => c).sort(), [5551, 5552], 'one message per linked chat');
  assert.ok(ready[0][1].includes(g.group.pickup_code) && ready[0][1].includes('Yagona desk'));
  sent.length = 0;
  await flushDesk(db, tg, 'https://smartfit.test');
  assert.equal(sent.filter(([, text]) => text.includes(g.group.token)).length, 0, 'once');
  // Not collected: 3 days after the first bag arrived → back to the shops (orders reappear on their lists).
  assert.equal(await deskSweep(db, Date.now() + 2 * 86400000), 0);
  const back = await deskSweep(db, Date.now() + 3 * 86400000 + 1000);
  assert.ok(back >= 1);
  const row = await db('order_groups').where({ id: g.group.id }).first();
  assert.ok(row.back_at);
  assert.ok((await db('orders').where({ group_id: g.group.id })).every((o) => o.desk_back_at));
  assert.equal(await deskSweep(db, Date.now() + 4 * 86400000), 0, 'once');
  sent.length = 0;
  await flushDesk(db, tg);
  const shops = sent.filter(([chat]) => chat === -100777);
  assert.equal(shops.length, 3, 'each shop once');
  sent.length = 0;
  await flushDesk(db, tg);
  assert.equal(sent.filter(([chat]) => chat === -100777).length, 0);
  const mine = (await admin('GET', '/staff', undefined, staff1)).body.orders.find((o) => o.id === g.orders[0].id);
  assert.ok(mine && mine.desk_back_at, 'the shop sees it again');
  assert.deepEqual(mine.next, ['delivered'], 'and may hand it over at its own counter');
  assert.equal((await admin('GET', '/desk', undefined, deskA)).body.groups.find((x) => x.id === g.group.id).back, true);
  // A bag sent before the deadline but never received: once the shop is told, the desk can't take it in any more.
  const late = await group();
  await payAll(late.orders);
  for (const o of late.orders) await send(o);
  await receive(late.orders[0]);
  await deskSweep(db, Date.now() + 3 * 86400000 + 1000);
  assert.equal((await receive(late.orders[1])).body.code, 'status_conflict');
  await db('stores').whereIn('id', [s1, s2, s3]).update({ telegram_chat_id: null });
});

test('role isolation: the desk reaches only its board and its account', async () => {
  const g = await readyGroup();
  const ids = { '/orders/:id': g.orders[0].id, '/products/:id': 1, '/fitting/:id': 1, '/stores/:id': s1, '/team/:id': 1, '/team/invites/:id': 1, '/sync-keys/:id': 1, '/promos/:id': 1, '/demo-requests/:id': 1 };
  const fill = (p) => p.replace('/desk/parts/:id', `/desk/parts/${g.orders[0].id}`).replace(/^(\/[a-z-]+(?:\/invites)?)\/:id/, (m, head) => `${head}/${ids[`${head}/:id`] ?? 1}`);
  let token = await login('d.desk@smartfit.uz', 'pass-12345');
  const ALLOWED = {
    'GET /me': async () => {
      const me = (await admin('GET', '/me', undefined, token)).body;
      assert.deepEqual([me.role, me.mall_id, me.store_id, me.organization_id, 'plan' in me], ['desk', mallA, null, null, false]);
    },
    'POST /me/password': async () => {
      const r = await admin('POST', '/me/password', { current: 'pass-12345', password: 'pass-12345b' }, token);
      assert.equal(r.status, 200);
      token = r.body.token;
    },
    ...accountWalk(admin, () => token, (t) => { token = t; }, () => 'pass-12345b'),
    'GET /desk': async () => assert.ok((await admin('GET', '/desk', undefined, token)).body.groups.some((x) => x.id === g.group.id)),
    'POST /desk/parts/:id/receive': async () => assert.equal((await admin('POST', `/desk/parts/${g.orders[0].id}/receive`, undefined, token)).status, 200),
    'POST /desk/handover': async () => assert.equal((await admin('POST', '/desk/handover', { group_id: g.group.id, code: g.group.pickup_code }, token)).status, 200),
  };
  const routes = createAdminRouter(db).stack.filter((l) => l.route)
    .flatMap((l) => Object.keys(l.route.methods).filter((m) => m !== '_all' && m !== 'head').map((m) => [m.toUpperCase(), l.route.path]));
  assert.deepEqual(routes.filter(([m, p]) => DESK_ROUTES.some((re) => re.test(`${m} ${fill(p)}`))).map(([m, p]) => `${m} ${p}`).sort(), Object.keys(ALLOWED).sort());
  for (const [name, check] of Object.entries(ALLOWED)) await check().catch((err) => { err.message = `${name}: ${err.message}`; throw err; });
  const PUBLIC = ['POST /login', 'POST /invite/check', 'POST /invite/accept', ...PUBLIC_ACCOUNT];
  const before = (await db('audit_log').max({ id: 'id' }))[0].id;
  let refused = 0;
  for (const [m, p] of routes) {
    const name = `${m} ${p}`;
    if (PUBLIC.includes(name) || ALLOWED[name]) continue;
    const r = await admin(m, fill(p), m === 'GET' ? undefined : { name: 'X', status: 'cancelled', disabled: true, on: false, email: 'x@smartfit.uz' }, token);
    assert.deepEqual([r.status, r.body?.code], [403, 'forbidden'], name);
    refused++;
  }
  assert.ok(refused > 100, `walked ${refused}`);
  assert.equal((await db('audit_log').max({ id: 'id' }))[0].id, before, 'nothing ran');
  // And the other way: neither a shop nor the mall admin reaches the desk board.
  for (const t of [owner1, staff1, mallAdmin, superToken]) assert.equal((await admin('GET', '/desk', undefined, t)).status, 403);
  for (const t of [owner1, staff1, token]) assert.equal((await admin('GET', '/mall/desk', undefined, t)).status, 403);
});

test('the mall admin invites and disables desk staff of their own mall only', async () => {
  const inv = await admin('POST', '/mall/desk/invites', { email: 'new.desk@smartfit.uz' }, mallAdmin);
  assert.equal(inv.status, 201, JSON.stringify(inv.body));
  assert.equal(inv.body.role, 'desk');
  const token = new URL(inv.body.url).hash.split('token=')[1];
  const ok = await admin('POST', '/invite/accept', { token, password: 'desk-pass-1' });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const a = await db('admins').where({ email: 'new.desk@smartfit.uz' }).first();
  assert.deepEqual([a.role, a.mall_id, a.store_id, a.organization_id], ['desk', mallA, null, null]);
  const list = (await admin('GET', '/mall/desk', undefined, mallAdmin)).body.staff;
  assert.ok(list.some((x) => x.id === a.id) && !list.some((x) => x.email === 'd.deskb@smartfit.uz'));
  assert.equal((await admin('PATCH', `/mall/desk/staff/${a.id}`, { disabled: true }, mallAdminB)).status, 404, 'another mall\'s admin');
  assert.equal((await admin('PATCH', `/mall/desk/staff/${a.id}`, { disabled: true }, mallAdmin)).body.disabled, true);
  assert.equal((await admin('GET', '/desk', undefined, ok.body.token)).status, 401, 'out at once');
  // The CHECK: a desk member always has a mall and nothing else.
  await assert.rejects(db('admins').insert({ email: 'bad.desk@smartfit.uz', password_hash: 'x', role: 'desk', store_id: s1, organization_id: 1, mall_id: mallA }));
  await assert.rejects(db('admins').insert({ email: 'bad.desk2@smartfit.uz', password_hash: 'x', role: 'desk' }));
});

test('migration 046 goes down and up', async () => {
  const m = testDb();
  try {
    await m.migrate.latest();
    await seed(m);
    const mall = (await m('malls').first()).id;
    await createAdmin(m, { email: 'mig.desk@smartfit.uz', password: 'pass-12345', mallId: mall, role: 'desk' });
    await m.migrate.down(); // 048
    await m.migrate.down(); // 047
    await m.migrate.down(); // 046
    assert.equal(await m.schema.hasColumn('order_groups', 'pickup'), false);
    assert.equal(await m.schema.hasColumn('malls', 'desk_on'), false);
    assert.equal(await m('admins').where({ email: 'mig.desk@smartfit.uz' }).first(), undefined, 'desk accounts go with it');
    await assert.rejects(m('admins').insert({ email: 'x.desk@smartfit.uz', password_hash: 'x', role: 'desk', mall_id: mall }));
    await m.migrate.latest();
    assert.ok(await m.schema.hasColumn('orders', 'desk_received_at'));
    await createAdmin(m, { email: 'mig.desk@smartfit.uz', password: 'pass-12345', mallId: mall, role: 'desk' });
  } finally {
    await m.destroy();
  }
});
