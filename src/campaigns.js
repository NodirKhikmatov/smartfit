// Task 65: Telegram messages to a shop's customers ("Xabarlar"). The owner (a manager: for their store's customers)
// writes a text in uz and/or ru (each customer gets their own language, else the other), an optional picture and an
// optional button (the catalogue, an item page, or the catalogue with a promo code), and picks who gets it. Only
// customers of that organisation who said yes to shop news on their profile page (customer_profiles.news_at, off by
// default) and whose profile has a Telegram chat. Sending: one campaign_recipients row per customer, snapshotted when it
// is sent, worked through in the background at RATE a second (under Telegram's 30/s), a 429 pauses everything for its
// retry_after. A row is claimed ("sending") before the call and never sent again if the process dies there, so a restart
// can lose a message but never sends one twice. Every message has a "Xabarlar kerak emas" button that turns news off at
// once. A plan limit per month (plans.js `campaigns`). Numbers per campaign: sent, failed, opted out, and the orders
// placed within 7 days from carts opened through its link (?c=<token>). Off without the bot.
import express from 'express';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fail, text, int, imageExt, DAY_MS } from './admin/routes.js';
import { audit } from './admin/audit.js';
import { mayDo, monthStart } from './plans.js';
import { stamp } from './cart/cart.js';
import { t } from '../public/shared/i18n-more.js';

export const TEXT_MAX = 700;
export const SEGMENTS = ['all', 'bought', 'not_bought', 'category', 'points', 'back'];
export const ATTRIB_DAYS = 7;
export const RATE = 25; // messages a second
const ATTEMPTS = 5;
const STALE_MS = 2 * 60 * 1000; // a "sending" row older than this was cut off by a crash: counted failed, never resent
const BUTTONS = ['catalog', 'item', 'promo'];
const BUTTON_TEXT = { catalog: 'kiosk.news.btn_catalog', item: 'kiosk.news.btn_item', promo: 'kiosk.news.btn_promo' };
const PHOTO = /^\/uploads\/campaigns\/c(\d+)-[0-9a-f]{16}\.(jpg|png|webp)$/;
const TOKEN = /^[a-f0-9]{32}$/;
const iso = (ms) => new Date(ms).toISOString();
const json = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

// ---------- Who gets it. A manager's campaign (scope.storeId) reaches only customers with an order or a waiting request
// at that store, and its segments look at that store only.
export function audience(db, scope, seg, now = Date.now()) {
  const stores = () => (scope.storeId ? [scope.storeId] : db('stores').where({ organization_id: scope.orgId }).select('id'));
  const orders = () => db('orders as o').whereIn('o.store_id', stores()).where('o.payment_status', 'paid').whereNot('o.status', 'cancelled')
    .where((w) => w.whereRaw('o.profile_id = p.id').orWhereRaw('o.phone = p.phone'));
  const q = db('customer_profiles as p').where('p.organization_id', scope.orgId).whereNotNull('p.news_at');
  if (scope.storeId) q.where((w) => w.whereExists(orders().select(db.raw(1))).orWhereExists(db('stock_alerts as a').whereRaw('a.profile_id = p.id').where('a.store_id', scope.storeId).select(db.raw(1))));
  const since = () => iso(now - seg.days * DAY_MS);
  if (seg.kind === 'bought') q.whereExists(orders().where('o.paid_at', '>=', since()).select(db.raw(1)));
  if (seg.kind === 'not_bought') q.whereNotExists(orders().where('o.paid_at', '>=', since()).select(db.raw(1)));
  if (seg.kind === 'category') {
    q.whereExists(orders().join('order_items as i', 'i.order_id', 'o.id').join('products as pr', 'pr.id', 'i.product_id').where('pr.category_id', seg.category_id).select(db.raw(1)));
  }
  if (seg.kind === 'points') q.whereRaw('(select coalesce(sum(l.amount), 0) from points_ledger l where l.profile_id = p.id) >= ?', [seg.points]);
  if (seg.kind === 'back') {
    q.whereExists(db('stock_alerts as a').join('product_stock as s', (j) => j.on('s.product_id', 'a.product_id').andOn('s.size', 'a.size'))
      .whereRaw('a.profile_id = p.id').whereIn('a.store_id', stores()).whereRaw('s.quantity - s.reserved > 0').select(db.raw(1)));
  }
  return q;
}

// { kind, days?, category_id?, points? } of this organisation → the clean segment.
export async function validSegment(db, orgId, s) {
  if (!s || typeof s !== 'object' || !SEGMENTS.includes(s.kind)) throw fail(400, 'err.invalid', { field: 'field.segment' });
  if (s.kind === 'bought' || s.kind === 'not_bought') return { kind: s.kind, days: int(s.days, 1, 365, 'field.segment_days') };
  if (s.kind === 'points') return { kind: s.kind, points: int(s.points, 1, 1e9, 'field.segment_points') };
  if (s.kind === 'category') {
    const c = Number.isInteger(s.category_id) && s.category_id > 0 && s.category_id <= 2147483647 ? await db('categories').where({ id: s.category_id, organization_id: orgId }).first('id') : null;
    if (!c) throw fail(400, 'err.invalid', { field: 'field.category' });
    return { kind: s.kind, category_id: c.id };
  }
  return { kind: s.kind };
}

// ---------- The message as one customer gets it.
export function messageOf(c, lang, { shop, base, promo }) {
  const body = (lang === 'ru' ? c.text_ru || c.text_uz : c.text_uz || c.text_ru) ?? '';
  const textOut = [shop, body, promo && t('kiosk.news.promo', { code: promo }, lang)].filter(Boolean).join('\n\n');
  const link = base && c.button && `${base.replace(/\/+$/, '')}/m?store=${c.button_store_id}${c.button === 'item' ? `&item=${c.product_id}` : ''}&c=${c.token}`;
  const rows = [...(link ? [[{ text: t(BUTTON_TEXT[c.button], {}, lang), url: link }]] : []), [{ text: t('kiosk.news.stop', {}, lang), callback_data: `n0:${c.id}` }]];
  return { text: textOut, reply_markup: { inline_keyboard: rows } };
}

// ---------- The background sender (startNotifications, every second). api(method, body) → Telegram's result or throws
// { code, retry }. One call per row; a row is claimed first, so a second worker or a restart never sends it again.
let pausedUntil = 0;
export async function flushCampaigns(db, api, { now = Date.now(), base = process.env.PUBLIC_URL, rate = RATE, uploadDir = process.env.UPLOAD_DIR || 'uploads' } = {}) {
  if (!api) return;
  // Rows a crash left half done: we can't know whether Telegram got them, so they count failed and are never resent.
  await db('campaign_recipients').where({ state: 'sending' }).where('next_at', '<', iso(now - STALE_MS)).update({ state: 'failed' });
  if (now < pausedUntil) return;
  const rows = await db('campaign_recipients as r').join('campaigns as c', 'c.id', 'r.campaign_id').where('c.status', 'sending').where('r.state', 'queued')
    .where((w) => w.whereNull('r.next_at').orWhere('r.next_at', '<=', iso(now))).orderBy('r.id').limit(rate).select('r.*');
  const shops = new Map();
  for (const r of rows) {
    if (!(await db('campaign_recipients').where({ id: r.id, state: 'queued' }).update({ state: 'sending', next_at: iso(now), attempts: r.attempts + 1 }))) continue;
    const done = (state, extra = {}) => db('campaign_recipients').where({ id: r.id }).update({ state, ...extra });
    const p = await db('customer_profiles').where({ id: r.profile_id }).first('id', 'news_at');
    if (!p?.news_at) { await done('skipped'); continue; } // said no (or deleted) since it was queued
    if (!shops.has(r.campaign_id)) { // once per campaign per tick, not per recipient
      const c = await db('campaigns').where({ id: r.campaign_id }).first();
      const org = await db('organizations').where({ id: c.organization_id }).first('name');
      const store = c.store_id ? await db('stores').where({ id: c.store_id }).first('name') : null;
      const promo = c.promo_code_id ? (await db('promo_codes').where({ id: c.promo_code_id }).first('code'))?.code : null;
      shops.set(c.id, { c, shop: store?.name ?? org?.name ?? '', promo });
    }
    const { c, ...who } = shops.get(r.campaign_id);
    const m = messageOf(c, r.lang, { ...who, base });
    try {
      if (c.photo_url) {
        const photo = c.photo_file_id ?? new Blob([await readFile(path.join(uploadDir, 'campaigns', path.basename(c.photo_url)))]);
        const res = await api('sendPhoto', { chat_id: r.chat_id, photo, caption: m.text, reply_markup: m.reply_markup });
        const id = !c.photo_file_id && res?.photo?.at(-1)?.file_id;
        if (id) {
          await db('campaigns').where({ id: c.id }).whereNull('photo_file_id').update({ photo_file_id: id });
          c.photo_file_id = id; // the rest of this tick reuses the upload too
        }
      } else await api('sendMessage', { chat_id: r.chat_id, text: m.text, reply_markup: m.reply_markup });
      await done('sent', { sent_at: iso(now) });
    } catch (err) {
      if (err.code === 429) { // Telegram's own pause: everything waits, this row goes back in the queue
        pausedUntil = now + (err.retry ?? 5) * 1000;
        await done(r.attempts + 1 >= ATTEMPTS ? 'failed' : 'queued', { next_at: iso(pausedUntil) });
        break;
      }
      // 5xx: Telegram said it did not send; retry later. Blocked (403), bad request (400), a network error or a timeout
      // (Telegram may have sent it): failed, never retried, so nobody gets it twice.
      const retry = err.code >= 500 && r.attempts + 1 < ATTEMPTS;
      await done(retry ? 'queued' : 'failed', retry ? { next_at: iso(now + 2 ** (r.attempts + 1) * 1000) } : {});
      if (!retry) console.error(`telegram: campaign ${c.id} message ${r.id} not sent:`, err.message);
    }
  }
  // A campaign with nothing left to send is done.
  const open = db('campaign_recipients').whereRaw('campaign_recipients.campaign_id = campaigns.id').whereIn('state', ['queued', 'sending']).select(db.raw(1));
  await db('campaigns').where({ status: 'sending' }).whereNotExists(open).update({ status: 'done', finished_at: iso(now) });
}
export const resetCampaignPause = () => { pausedUntil = 0; }; // tests

// ---------- "Xabarlar kerak emas" (the button's callback_data n0:<campaign>): news off for this Telegram user in that
// campaign's organisation, at once; counted as opted out once per customer and campaign.
export async function handleCampaignCallback(db, q, api, now = Date.now()) {
  const m = /^n0:(\d{1,9})$/.exec(q?.data ?? '');
  if (!m || !q.from?.id) return false;
  const c = await db('campaigns').where({ id: Number(m[1]) }).first('id', 'organization_id');
  const p = c && await db('customer_profiles').where({ organization_id: c.organization_id, telegram_user_id: q.from.id }).first('id', 'lang');
  if (p) {
    await db('customer_profiles').where({ id: p.id }).update({ news_at: null });
    await db('campaign_recipients').where({ campaign_id: c.id, profile_id: p.id }).whereNull('opted_out_at').update({ opted_out_at: iso(now) });
  }
  await api?.('answerCallbackQuery', { callback_query_id: q.id, text: t('kiosk.news.stopped', {}, p?.lang ?? 'uz') }).catch(() => {});
  return true;
}

// ---------- Attribution: a cart opened (or used) through a campaign's link keeps it; checkout copies it to the order if
// the campaign was sent within ATTRIB_DAYS and belongs to the cart's shop's organisation.
export async function campaignFor(q, token, storeId, now = Date.now()) {
  if (typeof token !== 'string' || !TOKEN.test(token)) return null;
  const c = await q('campaigns as c').join('stores as s', 's.organization_id', 'c.organization_id').where({ 'c.token': token, 's.id': storeId })
    .whereNotNull('c.queued_at').where('c.queued_at', '>', iso(now - ATTRIB_DAYS * DAY_MS)).first('c.id');
  return c?.id ?? null;
}
export async function stillCounts(q, campaignId, now = Date.now()) {
  return Boolean(campaignId && await q('campaigns').where({ id: campaignId }).where('queued_at', '>', iso(now - ATTRIB_DAYS * DAY_MS)).first('id'));
}

// ---------- Admin routes: owner (their organisation), manager (their store), super (a store's organisation).
export function campaignRoutes(r, db, { resolveStore, telegram = false, uploadDir = 'uploads', now = Date.now }) {
  const ROLES = ['super', 'owner', 'manager'];
  async function scopeOf(req, storeId) {
    if (!ROLES.includes(req.admin.role)) throw fail(403, 'err.forbidden');
    const sid = await resolveStore(db, req.admin, storeId);
    const s = await db('stores').where({ id: sid }).first('id', 'organization_id');
    if (!s?.organization_id) throw fail(404, 'err.store_not_found');
    // A manager's campaigns are their store's; an owner (and super) speak for the organisation.
    return { orgId: s.organization_id, storeId: req.admin.role === 'manager' ? s.id : null, defaultStore: s.id };
  }
  const counts = async (q) => {
    const rows = await q.clone().select('p.lang').count({ n: '*' }).groupBy('p.lang');
    const by = Object.fromEntries(rows.map((x) => [x.lang, Number(x.n)]));
    return { count: Object.values(by).reduce((a, b) => a + b, 0), uz: by.uz ?? 0, ru: by.ru ?? 0 };
  };
  async function view(c) {
    const by = Object.fromEntries((await db('campaign_recipients').where({ campaign_id: c.id }).groupBy('state').select('state').count({ n: '*' })).map((x) => [x.state, Number(x.n)]));
    const [{ n: out }] = await db('campaign_recipients').where({ campaign_id: c.id }).whereNotNull('opted_out_at').count({ n: '*' });
    const [o] = await db('orders').where({ campaign_id: c.id }).whereNot('status', 'cancelled').count({ n: '*' }).sum({ s: db.raw("case when payment_status = 'paid' then total else 0 end") });
    return {
      id: c.id, store_id: c.store_id, text_uz: c.text_uz, text_ru: c.text_ru, photo_url: c.photo_url, button: c.button, segment: json(c.segment), status: c.status,
      queued_at: stamp(c.queued_at), finished_at: stamp(c.finished_at), total: c.total,
      sent: by.sent ?? 0, failed: by.failed ?? 0, skipped: by.skipped ?? 0, waiting: (by.queued ?? 0) + (by.sending ?? 0), opted_out: Number(out),
      orders: Number(o.n), revenue: Number(o.s ?? 0),
    };
  }

  // ?store_id → { enabled (the bot is set), limit: { used, max } this month, items (newest first) }
  r.get('/campaigns', async (req, res) => {
    const sc = await scopeOf(req, req.query.store_id);
    const plan = await mayDo(db, sc.orgId, 'read', { now: now() });
    const q = db('campaigns').where({ organization_id: sc.orgId });
    if (sc.storeId) q.where({ store_id: sc.storeId });
    const items = await q.orderBy('id', 'desc').limit(50);
    const [{ n }] = await db('campaigns').where({ organization_id: sc.orgId }).where('queued_at', '>=', iso(monthStart(now()))).count({ n: '*' });
    res.json({ enabled: Boolean(telegram), limit: { used: Number(n), max: plan?.campaigns ?? null }, items: await Promise.all(items.map(view)) });
  });

  // { store_id?, segment } → { count, uz, ru }: how many would get it now.
  r.post('/campaigns/preview', async (req, res) => {
    const sc = await scopeOf(req, req.body?.store_id);
    const seg = await validSegment(db, sc.orgId, req.body?.segment);
    res.json(await counts(audience(db, sc, seg, now())));
  });

  // The picture, before the campaign: raw body, type from the magic bytes, ≤ 2 MB (the product photo checks).
  r.post('/campaigns/photo', express.raw({ type: () => true, limit: '2mb' }), async (req, res) => {
    const sc = await scopeOf(req, req.query.store_id);
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const ext = imageExt(buf);
    if (!ext) throw fail(400, 'err.image_type');
    const file = `c${sc.orgId}-${randomBytes(8).toString('hex')}.${ext}`;
    await mkdir(path.join(uploadDir, 'campaigns'), { recursive: true });
    await writeFile(path.join(uploadDir, 'campaigns', file), buf);
    res.status(201).json({ photo_url: `/uploads/campaigns/${file}` });
  });

  // { store_id?, text_uz?, text_ru?, photo_url?, button?: catalog|item|promo, product_id?, promo_code_id?, segment }
  // → the campaign, queued now for everyone the segment finds (at least one). The plan's monthly limit counts it.
  r.post('/campaigns', async (req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const sc = await scopeOf(req, b.store_id);
    if (!telegram) throw fail(409, 'err.campaigns_off');
    const texts = { text_uz: text(b.text_uz, TEXT_MAX, 'field.text_uz', false), text_ru: text(b.text_ru, TEXT_MAX, 'field.text_ru', false) };
    if (!texts.text_uz && !texts.text_ru) throw fail(400, 'err.required', { field: 'field.text_uz' });
    const photoM = b.photo_url == null || b.photo_url === '' ? null : PHOTO.exec(String(b.photo_url));
    if (b.photo_url && (!photoM || Number(photoM[1]) !== sc.orgId)) throw fail(400, 'err.invalid', { field: 'field.photo' });
    const btn = { button: null, button_store_id: null, product_id: null, promo_code_id: null };
    if (b.button != null && b.button !== '') {
      if (!BUTTONS.includes(b.button)) throw fail(400, 'err.invalid', { field: 'field.button' });
      btn.button = b.button;
      btn.button_store_id = sc.storeId ?? sc.defaultStore;
      if (b.button === 'item') {
        const p = Number.isInteger(b.product_id) && b.product_id > 0 && b.product_id <= 2147483647 ? await db('products').where({ id: b.product_id })
          .whereIn('store_id', sc.storeId ? [sc.storeId] : db('stores').where({ organization_id: sc.orgId }).select('id')).first('id', 'store_id') : null;
        if (!p) throw fail(404, 'err.product_not_found');
        Object.assign(btn, { product_id: p.id, button_store_id: p.store_id });
      }
      if (b.button === 'promo') {
        const p = Number.isInteger(b.promo_code_id) && b.promo_code_id > 0 && b.promo_code_id <= 2147483647
          ? await db('promo_codes').where({ id: b.promo_code_id, organization_id: sc.orgId, active: true }).first('id', 'store_id') : null;
        if (!p || (sc.storeId && p.store_id && p.store_id !== sc.storeId)) throw fail(404, 'err.not_found');
        Object.assign(btn, { promo_code_id: p.id, button_store_id: p.store_id ?? btn.button_store_id });
      }
    }
    const seg = await validSegment(db, sc.orgId, b.segment);
    const t0 = now();
    const id = await db.transaction(async (trx) => {
      await mayDo(trx, sc.orgId, 'campaigns', { now: t0, admin: req.admin }); // this month's count, under the plan
      const people = await audience(trx, sc, seg, t0).select('p.id', 'p.telegram_user_id', 'p.lang');
      if (!people.length) throw fail(409, 'err.campaign_empty');
      const [{ id: cid }] = await trx('campaigns').insert({ organization_id: sc.orgId, store_id: sc.storeId, created_by: req.admin.id, ...texts, photo_url: b.photo_url || null,
        ...btn, segment: JSON.stringify(seg), status: 'sending', token: randomBytes(16).toString('hex'), total: people.length, queued_at: iso(t0), created_at: iso(t0) }).returning('id');
      for (let i = 0; i < people.length; i += 200) {
        await trx('campaign_recipients').insert(people.slice(i, i + 200).map((p) => ({ campaign_id: cid, profile_id: p.id, chat_id: p.telegram_user_id, lang: p.lang === 'ru' ? 'ru' : 'uz' })));
      }
      await audit(trx, req.admin, { action: 'campaign.send', storeId: sc.storeId ?? sc.defaultStore, entityId: cid, label: (texts.text_uz ?? texts.text_ru).slice(0, 60),
        after: { segment: seg, total: people.length, button: btn.button } });
      return cid;
    });
    res.status(201).json(await view(await db('campaigns').where({ id }).first()));
  });
}
