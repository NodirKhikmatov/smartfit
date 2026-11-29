// Task 64: a product's own cut-out and fit box in the live mirror. The box check; which items the mirror draws live
// (own cut-out + box, else a demo drawing, else none); the placement with a custom box; the white-background cut-out
// and first box of the admin page; the upload checks (PNG with alpha only, size, sides, box, role); another shop's
// product refused; the recommendation items carry the cut-out; replace and remove clean up the files.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testDb } from './helpers/db.js';
import { png } from './helpers/png.js';
import { createApp } from '../src/app.js';
import { seed } from '../src/db/seed.js';
import { createAdmin } from '../src/admin/routes.js';
import { filterCandidates } from '../src/recommend/engine.js';
import { garmentBox, GARMENT_ART, fitBoxProblem, liveArt } from '../public/app/pose.js';
import { whiteToClear, startBox } from '../public/admin/util.js';

process.env.ADMIN_TOKEN_SECRET = 'test-secret';
const db = testDb();
let server, base, uploadDir, s1, s2, owner1, owner2, staff1;
const call = async (method, p, body, token, { raw, type } = {}) => {
  const res = await fetch(base + p, { method, headers: { 'content-type': type || 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const admin = (method, p, body, token, opts) => call(method, `/api/admin${p}`, body, token, opts);
const login = async (email) => (await admin('POST', '/login', { email, password: 'pass-12345' })).body.token;
const BOX = { ox: 0.5, oy: 0.2, width: 0.4, hem: 0.85 };
const qsOf = (b) => new URLSearchParams(Object.entries(b).map(([k, v]) => [k, String(v)])).toString();
const upload = (id, buf, box = BOX, token = owner1) => admin('POST', `/products/${id}/mirror?${qsOf(box)}`, undefined, token, { raw: buf, type: 'image/png' });
const files = async () => (await readdir(path.join(uploadDir, 'products')).catch(() => [])).filter((f) => f.startsWith('m'));
const productOf = (store, category, audience = 'adult') => db('products').where({ store_id: store, category, audience }).orderBy('id').first();

// A standing body in a 1000 × 1000 frame (as test/mirror.test.js).
const body = () => {
  const lm = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, visibility: 0.9 }));
  Object.assign(lm, { 11: { x: 0.4, y: 0.3, visibility: 0.9 }, 12: { x: 0.6, y: 0.3, visibility: 0.9 }, 23: { x: 0.43, y: 0.55, visibility: 0.9 },
    24: { x: 0.57, y: 0.55, visibility: 0.9 }, 25: { x: 0.44, y: 0.75, visibility: 0.9 }, 26: { x: 0.56, y: 0.75, visibility: 0.9 },
    27: { x: 0.45, y: 0.95, visibility: 0.9 }, 28: { x: 0.55, y: 0.95, visibility: 0.9 } });
  return lm;
};
const at = (b, u, v) => ({ x: b.x + (u - b.ox) * b.w, y: b.y + (v - b.oy) * b.h });
const near = (a, b, d = 2) => assert.ok(Math.abs(a - b) <= d, `${a} ≈ ${b}`);

before(async () => {
  uploadDir = await mkdtemp(path.join(tmpdir(), 'smartfit-mirror-'));
  await db.migrate.latest();
  await seed(db);
  [s1, s2] = (await db('stores').orderBy('id')).map((s) => s.id);
  await createAdmin(db, { email: 'm.owner1@smartfit.uz', password: 'pass-12345', storeId: s1 });
  await createAdmin(db, { email: 'm.owner2@smartfit.uz', password: 'pass-12345', storeId: s2 });
  await createAdmin(db, { email: 'm.staff1@smartfit.uz', password: 'pass-12345', storeId: s1, role: 'staff' });
  server = createApp(db, { uploadDir, telegram: null, stylist: null, weather: async () => ({ temperature: 15, raining: false, source: 'live' }) }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  [owner1, owner2, staff1] = await Promise.all(['m.owner1', 'm.owner2', 'm.staff1'].map((u) => login(`${u}@smartfit.uz`)));
});
after(async () => {
  server.close();
  await db.destroy();
  await rm(uploadDir, { recursive: true, force: true });
});

test('the fit box: shares 0–1, the shoulder (waist) line above the hem, centred inside the picture', () => {
  assert.equal(fitBoxProblem(BOX), null);
  for (const v of [GARMENT_ART.top, GARMENT_ART.bottom]) assert.equal(fitBoxProblem(v), null, 'the demo boxes pass');
  for (const [b, why] of [[null, 'shape'], [[], 'shape'], [{ ...BOX, extra: 1 }, 'shape'], [{ ox: 0.5, oy: 0.2, width: 0.4 }, 'range'], [{ ...BOX, ox: '0.5' }, 'range'],
    [{ ...BOX, hem: 1.2 }, 'range'], [{ ...BOX, oy: -0.1 }, 'range'], [{ ...BOX, ox: NaN }, 'range'],
    [{ ...BOX, oy: 0.85, hem: 0.2 }, 'order'], [{ ...BOX, oy: 0.8, hem: 0.85 }, 'order'],
    [{ ...BOX, ox: 0.1, width: 0.4 }, 'centre'], [{ ...BOX, ox: 0.9, width: 0.4 }, 'centre'], [{ ...BOX, width: 0.01 }, 'centre']]) {
    assert.equal(fitBoxProblem(b), why, JSON.stringify(b));
  }
});

test('what the live mirror draws: its own cut-out and box, else a demo drawing, else nothing', () => {
  const own = { category: 'top', image_url: '/uploads/products/1-abc.jpg', mirror: { url: '/uploads/products/m1-abcd.png', box: BOX } };
  assert.deepEqual(liveArt(own), { url: own.mirror.url, box: BOX, demo: false });
  const demo = { category: 'bottom', image_url: '/uploads/products/demo-s1-sf-bt-01.svg' };
  assert.deepEqual(liveArt(demo), { url: demo.image_url, box: GARMENT_ART.bottom, demo: true });
  assert.equal(liveArt({ category: 'top', image_url: '/uploads/products/1-abc.jpg' }), null, 'a plain photo: not drawn live');
  assert.equal(liveArt({ ...own, mirror: { url: own.mirror.url, box: { ...BOX, hem: 0.1 } } }), null, 'a bad box is no box');
  assert.equal(liveArt({ ...own, mirror: { url: 'https://evil.example/x.png', box: BOX } }), null, 'only our own uploads');
  assert.equal(liveArt({ ...own, mirror: { url: '/uploads/products/m1.svg', box: BOX } }), null);
  assert.equal(liveArt({ ...own, audience: 'kids' }), null, 'adults only');
  assert.equal(liveArt({ ...own, category: 'shoes' }), null);
  assert.equal(liveArt({ ...demo, mirror: { url: '/uploads/products/m2-ff.png', box: BOX } }).demo, false, 'the own cut-out wins over the drawing');
});

test('placement with a custom box: the cut-out\'s own shoulder line and hem land where the demo drawing\'s would', () => {
  const own = { ox: 0.45, oy: 0.12, width: 0.5, hem: 0.95 };
  const demo = garmentBox(body(), 'top', 1000, 1000);
  const mine = garmentBox(body(), 'top', 1000, 1000, own);
  for (const [u, v, du, dv] of [[own.ox - own.width / 2, own.oy, 0.5 - GARMENT_ART.top.width / 2, GARMENT_ART.top.oy], [own.ox + own.width / 2, own.oy, 0.5 + GARMENT_ART.top.width / 2, GARMENT_ART.top.oy],
    [own.ox, own.hem, 0.5, GARMENT_ART.top.hem]]) {
    near(at(mine, u, v).x, at(demo, du, dv).x);
    near(at(mine, u, v).y, at(demo, du, dv).y);
  }
  const trousers = garmentBox(body(), 'bottom', 1000, 1000, { ox: 0.5, oy: 0.05, width: 0.6, hem: 0.98 });
  near(at(trousers, 0.5, 0.98).y, at(garmentBox(body(), 'bottom', 1000, 1000), 0.5, GARMENT_ART.bottom.hem).y);
  assert.equal(garmentBox(body(), 'shoes', 1000, 1000, own), null, 'a box never makes shoes drawable');
});

test('the admin page\'s cut-out: white joined to the edge goes, white inside stays; a cut-out is left alone; a first box', () => {
  // 6 × 6: white all round, a dark garment in the middle with one white pixel inside it.
  const w = 6, h = 6, data = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 1; y < 5; y++) for (let x = 1; x < 5; x++) data.set([30, 30, 30, 255], (y * w + x) * 4);
  data.set([255, 255, 255, 255], (2 * w + 2) * 4);
  assert.equal(whiteToClear(data, w, h), true);
  assert.equal(data[3], 0, 'the edge white is clear');
  assert.equal(data[(2 * w + 2) * 4 + 3], 255, 'white inside the garment stays');
  assert.equal(data[(1 * w + 1) * 4 + 3], 255);
  assert.equal(whiteToClear(data, w, h), false, 'now a cut-out: left alone');
  const box = startBox(data, w, h, 'top');
  assert.equal(fitBoxProblem(box), null, JSON.stringify(box));
  near(box.ox, 0.5, 0.01);
  near(box.hem, 5 / 6, 0.01);
  assert.equal(fitBoxProblem(startBox(new Uint8ClampedArray(16), 2, 2, 'bottom')), null, 'an empty picture still gets a usable box');
});

test('upload checks: a PNG with alpha only, ≤ 2 MB and 2048 px, a good box, a drawn role; staff and other shops refused', async () => {
  const top = await productOf(s1, 'top');
  for (const [buf, code] of [[Buffer.from('not an image at all, just text'), 'mirror_type'], [png(4, 4, { type: 2 }), 'mirror_type'],
    [Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]), 'mirror_type']]) {
    assert.deepEqual([(await upload(top.id, buf)).status, (await upload(top.id, buf)).body.code], [400, code]);
  }
  assert.equal((await upload(top.id, png(2049, 1))).body.code, 'plan_big');
  assert.equal((await upload(top.id, Buffer.alloc(2 * 1024 * 1024 + 10))).status, 413);
  assert.equal((await upload(top.id, png(4, 4), { ...BOX, hem: 0.1 })).status, 400);
  assert.equal((await admin('POST', `/products/${top.id}/mirror`, undefined, owner1, { raw: png(4, 4), type: 'image/png' })).status, 400, 'no box');
  const shoes = await productOf(s1, 'shoes');
  assert.equal((await upload(shoes.id, png(4, 4))).body.code, 'mirror_role');
  const kids = await db('products').where({ store_id: s1, audience: 'kids' }).whereIn('category', ['top', 'bottom']).first();
  if (kids) assert.equal((await upload(kids.id, png(4, 4))).body.code, 'mirror_role');
  assert.equal((await upload(top.id, png(4, 4), BOX, owner2)).status, 404, 'another shop\'s product');
  assert.equal((await upload(top.id, png(4, 4), BOX, staff1)).status, 403, 'staff never edit products');
  assert.equal((await admin('PATCH', `/products/${top.id}/mirror`, { box: BOX }, owner1)).body.code, 'mirror_none');
  assert.deepEqual(await files(), [], 'nothing written by the refused tries');
  assert.equal((await db('products').where({ id: top.id }).first()).mirror_url, null);
});

test('saved: the product, the recommendation items and the files; a new box, a new picture, removed', async () => {
  const top = await productOf(s1, 'top');
  const r = await upload(top.id, png(40, 60));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.mirror_url, new RegExp(`^/uploads/products/m${top.id}-[0-9a-f]{16}\\.png$`));
  assert.deepEqual(r.body.mirror_box, BOX);
  assert.deepEqual(await files(), [path.basename(r.body.mirror_url)]);
  const view = (await admin('GET', `/products/${top.id}`, undefined, owner1)).body;
  assert.deepEqual([view.mirror_url, view.mirror_box], [r.body.mirror_url, BOX]);
  assert.equal((await fetch(base + r.body.mirror_url)).status, 200, 'served');
  const audit = await db('audit_log').where({ action: 'product.mirror', entity_id: top.id }).first();
  assert.ok(audit);
  // The recommendation items carry it (and items without one don't carry the key).
  await db('products').where({ id: top.id }).update({ gender: 'unisex', temp_min: -30, temp_max: 40 });
  const size = (await db('product_stock').where({ product_id: top.id }).where('quantity', '>', 0).first()).size;
  await db('product_stock').where({ product_id: top.id, size }).update({ quantity: 5, reserved: 0 });
  const items = await filterCandidates(db, { storeId: s1, gender: 'male', sizes: { top: size, bottom: 'M', shoes: null }, temperature: 15 });
  const mine = items.find((p) => p.id === top.id);
  assert.deepEqual(mine.mirror, { url: r.body.mirror_url, box: BOX });
  assert.ok(liveArt(mine) && !liveArt(mine).demo);
  assert.ok(items.filter((p) => p.id !== top.id).every((p) => !('mirror' in p)));
  // A new box only.
  const moved = await admin('PATCH', `/products/${top.id}/mirror`, { box: { ...BOX, oy: 0.25 } }, owner1);
  assert.deepEqual([moved.body.mirror_url, moved.body.mirror_box.oy], [r.body.mirror_url, 0.25]);
  assert.equal((await admin('PATCH', `/products/${top.id}/mirror`, { box: { ...BOX, ox: 0.05 } }, owner1)).status, 400);
  // A new picture replaces the file; removing takes it away.
  const again = await upload(top.id, png(10, 10));
  assert.deepEqual(await files(), [path.basename(again.body.mirror_url)], 'the old file is gone');
  assert.equal((await admin('DELETE', `/products/${top.id}/mirror`, undefined, owner2)).status, 404);
  assert.equal((await admin('DELETE', `/products/${top.id}/mirror`, undefined, owner1)).status, 204);
  assert.deepEqual(await files(), []);
  const row = await db('products').where({ id: top.id }).first();
  assert.deepEqual([row.mirror_url, row.mirror_box], [null, null]);
});

test('a product moved between trousers and the rest loses its cut-out (its line is a waist or a shoulder line)', async () => {
  const p = await productOf(s1, 'outerwear');
  const r = await upload(p.id, png(8, 8));
  assert.equal(r.status, 200);
  const topCat = await db('categories').where({ organization_id: (await db('stores').where({ id: s1 }).first()).organization_id, role: 'top', audience: 'adult' }).first();
  assert.equal((await admin('PATCH', `/products/${p.id}`, { category_id: topCat.id }, owner1)).body.mirror_url, r.body.mirror_url, 'outerwear → top keeps it');
  const bottomCat = await db('categories').where({ organization_id: topCat.organization_id, role: 'bottom', audience: 'adult' }).first();
  const moved = await admin('PATCH', `/products/${p.id}`, { category_id: bottomCat.id }, owner1);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual([moved.body.mirror_url, moved.body.mirror_box], [null, null]);
  assert.ok(!(await files()).includes(path.basename(r.body.mirror_url)), 'its file is gone');
});

test('migration 047 goes down and up', async () => {
  const m = testDb();
  try {
    await m.migrate.latest();
    await m.migrate.down(); // 048
    await m.migrate.down(); // 047
    assert.equal(await m.schema.hasColumn('products', 'mirror_url'), false);
    await m.migrate.latest();
    assert.ok(await m.schema.hasColumn('products', 'mirror_box'));
  } finally {
    await m.destroy();
  }
});
