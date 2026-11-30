// Task 63: a mall pickup desk. The mall admin turns it on (name, floor, a pin on that floor's plan, days before bags go
// back) and invites desk staff (role `desk`: one mall, no store, no organisation; it reaches only its own account and
// the routes below, never a shop's or the mall admin's pages). At mall checkout the customer picks "one place": every
// shop order of that group goes to the desk. Each shop packs its part and hands it over ("Deskka topshirish",
// POST /orders/:id/desk in routes.js); the desk marks it received; when every part that is not cancelled is in, the
// group is ready: one message to the customer (Telegram if linked; the group page shows it anyway) and one QR, the
// group page's own. The desk scans that QR (or types the group's 6-digit code) and hands everything over at once.
// Bags not collected in the mall's N days: each shop is told to take its part back. The desk never takes money and sees
// no price but each group's total.
import { randomInt, timingSafeEqual } from 'node:crypto';
import { fail, text, int, DAY_MS, msOf } from './routes.js';
import { createInvite } from './settings.js';
import { audit, diff } from './audit.js';
import { earnPoints } from '../cart/points.js';
import { setSeller, stamp } from '../cart/cart.js';
import { t } from '../../public/shared/i18n-more.js';

export const DESK_DAYS_MAX = 30;
const ACTIVE_DAYS = 60; // groups older than this leave the board (and the sweeps), handed or not
const iso = (ms) => new Date(ms).toISOString();
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const idOf = (v) => (/^\d{1,9}$/.test(String(v)) ? Number(v) : 0);
export const pickupCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0');
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// The mall's desk as the customer side shows it, or null when it is off: { name, floor, floor_id, pin }.
export async function deskOf(q, mallId) {
  const m = await q('malls as m').leftJoin('mall_floors as f', 'f.id', 'm.desk_floor_id').where('m.id', mallId)
    .first('m.desk_on', 'm.desk_name', 'm.desk_floor_id', 'm.desk_x', 'm.desk_y', 'm.desk_days', 'f.name as floor', 'f.plan_url');
  if (!m?.desk_on) return null;
  return { name: m.desk_name, floor: m.floor ?? null, floor_id: m.desk_floor_id ?? null, days: m.desk_days,
    pin: m.plan_url && m.desk_x != null ? { x: m.desk_x / 100, y: m.desk_y / 100 } : null };
}

// A part: 'cancelled', 'shop' (still at the shop), 'sent' (handed to the desk), 'desk' (received), 'handed', 'back'.
export const partState = (o) => (o.status === 'cancelled' ? 'cancelled' : o.status === 'delivered' && o.desk_received_at ? 'handed'
  : o.desk_back_at ? 'back' : o.desk_received_at ? 'desk' : o.desk_sent_at ? 'sent' : 'shop');
// Ready = at least one live part and every live part is at the desk.
export const isReady = (parts) => {
  const live = parts.filter((o) => o.status !== 'cancelled');
  return live.length > 0 && live.every((o) => o.desk_received_at != null);
};
const partsOf = (q, groupId) => q('orders').where({ group_id: groupId }).orderBy('id').select('id', 'store_id', 'number', 'status', 'payment_status', 'total', 'customer_name', 'desk_sent_at', 'desk_received_at', 'desk_back_at');

// Marks the group ready (once) when every live part is in. Called after a part is received and by the sweep (a part
// cancelled meanwhile can make the rest ready).
export async function syncReady(q, groupId, now = Date.now()) {
  if (!isReady(await partsOf(q, groupId))) return false;
  return (await q('order_groups').where({ id: groupId, pickup: 'desk' }).whereNull('ready_at').whereNull('handed_at').update({ ready_at: iso(now) })) === 1;
}

// The sweep (server.js, every minute): ready groups, and bags that waited the mall's N days → back to their shops.
// The days count from the first part received at the desk. Safe to run twice and in several processes.
export async function deskSweep(db, now = Date.now()) {
  const recent = iso(now - ACTIVE_DAYS * DAY_MS);
  for (const g of await db('order_groups').where({ pickup: 'desk' }).whereNull('ready_at').whereNull('handed_at').where('created_at', '>', recent).select('id')) {
    await syncReady(db, g.id, now);
  }
  const due = await db('order_groups as g').join('malls as m', 'm.id', 'g.mall_id').join('orders as o', 'o.group_id', 'g.id')
    .where('g.pickup', 'desk').whereNull('g.handed_at').whereNull('g.back_at').where('g.created_at', '>', recent).whereNotNull('o.desk_received_at')
    .groupBy('g.id', 'm.desk_days').select('g.id', 'm.desk_days').min({ first: 'o.desk_received_at' });
  let n = 0;
  for (const g of due) {
    if (msOf(g.first) > now - g.desk_days * DAY_MS) continue;
    await db.transaction(async (trx) => {
      if (!(await trx('order_groups').where({ id: g.id }).whereNull('back_at').whereNull('handed_at').update({ back_at: iso(now) }))) return;
      await trx('orders').where({ group_id: g.id }).whereNotNull('desk_sent_at').whereNot('status', 'cancelled').whereNull('desk_back_at').update({ desk_back_at: iso(now), updated_at: trx.fn.now() });
      n++;
    });
  }
  return n;
}

// Messages (the notifier loop, only with the bot on): the group is ready → once to each customer chat linked to one of
// its orders; bags back → once to each shop's staff chat. Claimed by a conditional UPDATE before sending, like the
// points reminder; a network error gives the claim back, a blocked bot (400/403) keeps it.
export async function flushDesk(db, telegram, base = process.env.PUBLIC_URL) {
  if (!telegram) return;
  const link = (g) => (base ? `\n${base.replace(/\/+$/, '')}/mall-order/${g.token}` : '');
  for (const g of await db('order_groups as g').join('malls as m', 'm.id', 'g.mall_id').leftJoin('mall_floors as f', 'f.id', 'm.desk_floor_id')
    .where('g.pickup', 'desk').whereNotNull('g.ready_at').whereNull('g.handed_at').where('g.ready_notified', false)
    .select('g.id', 'g.number', 'g.token', 'g.pickup_code', 'm.name as mall', 'm.desk_name', 'f.name as floor')) {
    if (!(await db('order_groups').where({ id: g.id, ready_notified: false }).update({ ready_notified: true }))) continue;
    const chats = await db('orders').where({ group_id: g.id }).whereNotNull('telegram_chat_id').distinct('telegram_chat_id').pluck('telegram_chat_id');
    const text = t('kiosk.bot.desk_ready', { mall: g.mall, n: g.number, desk: [g.desk_name, g.floor && t('kiosk.mall.floor', { n: g.floor })].filter(Boolean).join(', '), code: g.pickup_code }) + link(g);
    for (const chat of chats) {
      try {
        await telegram(chat, text);
      } catch (err) {
        console.error(`telegram: desk group ${g.id} not sent:`, err.message);
        if (err.code !== 403 && err.code !== 400) await db('order_groups').where({ id: g.id }).update({ ready_notified: false });
      }
    }
  }
  for (const g of await db('order_groups as g').join('malls as m', 'm.id', 'g.mall_id').where('g.pickup', 'desk').whereNotNull('g.back_at').where('g.back_notified', false)
    .select('g.id', 'g.number', 'm.name as mall', 'm.desk_name', 'm.desk_days')) {
    if (!(await db('order_groups').where({ id: g.id, back_notified: false }).update({ back_notified: true }))) continue;
    const parts = await db('orders as o').join('stores as s', 's.id', 'o.store_id').where('o.group_id', g.id).whereNotNull('o.desk_back_at').whereNotNull('s.telegram_chat_id')
      .select('o.number', 's.name', 's.telegram_chat_id');
    for (const p of parts) {
      try {
        await telegram(p.telegram_chat_id, t('kiosk.bot.desk_back', { store: p.name, n: p.number, group: g.number, mall: g.mall, desk: g.desk_name ?? '', days: g.desk_days }));
      } catch (err) {
        console.error(`telegram: desk back message for group ${g.id} not sent:`, err.message); // the staff app shows it anyway
      }
    }
  }
}

// One group for the desk board and the hand-over: no phone, no address, no prices but the total of the live parts.
async function boardRows(db, mallId, where = (q) => q) {
  const groups = await where(db('order_groups').where({ mall_id: mallId, pickup: 'desk' })).orderBy('id').select('id', 'number', 'created_at', 'ready_at', 'handed_at', 'back_at');
  if (!groups.length) return [];
  const orders = await db('orders as o').join('stores as s', 's.id', 'o.store_id').whereIn('o.group_id', groups.map((g) => g.id)).orderBy('o.id')
    .select('o.id', 'o.group_id', 'o.number', 'o.status', 'o.total', 'o.customer_name', 'o.desk_sent_at', 'o.desk_received_at', 'o.desk_back_at',
      's.name as store_name', 's.mall_floor as floor', 's.mall_unit as unit');
  const items = await db('order_items as i').join('products as p', 'p.id', 'i.product_id').whereIn('i.order_id', orders.map((o) => o.id)).orderBy('i.id')
    .select('i.order_id', 'p.name', 'p.name_ru', 'p.category', 'i.size', 'i.quantity');
  return groups.map((g) => {
    const parts = orders.filter((o) => o.group_id === g.id);
    const live = parts.filter((o) => o.status !== 'cancelled');
    return {
      id: g.id, number: g.number, customer_name: parts[0]?.customer_name ?? '', created_at: stamp(g.created_at),
      ready: isReady(parts), handed_at: stamp(g.handed_at), back: g.back_at != null,
      total: live.reduce((s, o) => s + o.total, 0),
      parts: parts.map((o) => ({ id: o.id, number: o.number, state: partState(o), store: { name: o.store_name, floor: o.floor ?? null, unit: o.unit ?? null },
        items: items.filter((i) => i.order_id === o.id).map(({ order_id, ...i }) => i) })),
    };
  }).filter((g) => g.parts.some((p) => p.state !== 'cancelled'));
}

export function deskRoutes(r, db) {
  const mallOnly = (admin) => {
    if (admin.role !== 'mall' || !admin.mall_id) throw fail(403, 'err.forbidden');
  };
  const deskOnly = (admin) => {
    if (admin.role !== 'desk' || !admin.mall_id) throw fail(403, 'err.forbidden');
  };
  const settingsOf = (m) => ({ on: Boolean(m.desk_on), name: m.desk_name ?? '', floor_id: m.desk_floor_id ?? null, pin: m.desk_x == null ? null : { x: m.desk_x / 100, y: m.desk_y / 100 }, days: m.desk_days });
  const mallRow = (id) => db('malls').where({ id }).first('id', 'name', 'desk_on', 'desk_name', 'desk_floor_id', 'desk_x', 'desk_y', 'desk_days');

  // ---------- The mall admin: the desk's setting and its staff.

  // → { on, name, floor_id, pin, days, staff: [{ id, email, disabled }], invites: n open }
  r.get('/mall/desk', async (req, res) => {
    mallOnly(req.admin);
    const m = await mallRow(req.admin.mall_id);
    const [staff, [{ n }]] = await Promise.all([
      db('admins').where({ role: 'desk', mall_id: m.id }).orderBy('id').select('id', 'email', 'disabled_at'),
      db('admin_invites').where({ role: 'desk', mall_id: m.id }).whereNull('used_at').where('expires_at', '>', iso(Date.now())).count({ n: '*' }),
    ]);
    res.json({ ...settingsOf(m), staff: staff.map((a) => ({ id: a.id, email: a.email, disabled: a.disabled_at != null })), invites: Number(n) });
  });

  // { on?, name?, floor_id?, pin?: { x, y } | null, days? }. Turning it on needs a name; a pin needs the floor's plan.
  // Groups already placed keep their choice whatever happens to the setting.
  r.patch('/mall/desk', async (req, res) => {
    mallOnly(req.admin);
    const m = await mallRow(req.admin.mall_id);
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const before = settingsOf(m);
    const next = {
      on: b.on === undefined ? before.on : b.on,
      name: b.name === undefined ? before.name : text(b.name, 80, 'field.desk_name', false) ?? '',
      floor_id: b.floor_id === undefined ? before.floor_id : b.floor_id,
      days: b.days === undefined ? before.days : int(b.days, 1, DESK_DAYS_MAX, 'field.desk_days'),
    };
    if (typeof next.on !== 'boolean') throw fail(400, 'err.invalid', { field: 'field.status' });
    if (next.on && !next.name) throw fail(400, 'err.required', { field: 'field.desk_name' });
    const floor = next.floor_id == null ? null : Number.isInteger(next.floor_id) && next.floor_id > 0 && next.floor_id <= 2147483647
      ? await db('mall_floors').where({ id: next.floor_id, mall_id: m.id }).first('id', 'plan_url') : undefined;
    if (floor === undefined) throw fail(400, 'err.invalid', { field: 'field.floor' });
    let pin = next.floor_id === before.floor_id ? before.pin : null; // a pin belongs to its floor's plan
    if (b.pin === null) pin = null;
    else if (b.pin !== undefined) {
      const n = (x) => {
        if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 100) throw fail(400, 'err.invalid', { field: 'field.pin' });
        return Math.round(x * 100) / 100;
      };
      if (!b.pin || typeof b.pin !== 'object') throw fail(400, 'err.invalid', { field: 'field.pin' });
      if (!floor?.plan_url) throw fail(409, 'err.map_no_plan');
      pin = { x: n(b.pin.x), y: n(b.pin.y) };
    }
    next.pin = pin;
    const d = diff(before, next);
    if (d) {
      await db.transaction(async (trx) => {
        await trx('malls').where({ id: m.id }).update({ desk_on: next.on, desk_name: next.name || null, desk_floor_id: next.floor_id, desk_x: pin ? Math.round(pin.x * 100) : null,
          desk_y: pin ? Math.round(pin.y * 100) : null, desk_days: next.days, updated_at: trx.fn.now() });
        await audit(trx, req.admin, { action: 'mall.desk', entityId: m.id, label: m.name, ...d });
      });
    }
    res.json(next);
  });

  // { email } → a desk staff member's one-time link (shown once), like a shop's team invite.
  r.post('/mall/desk/invites', async (req, res) => {
    mallOnly(req.admin);
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!EMAIL.test(email) || email.length > 200) throw fail(400, 'err.invalid', { field: 'field.email' });
    res.status(201).json(await createInvite(req, db, { email, role: 'desk', storeId: null, orgId: null, mallId: req.admin.mall_id }));
  });

  // { disabled } for one of this mall's desk staff: disabling ends their sessions at once.
  r.patch('/mall/desk/staff/:id', async (req, res) => {
    mallOnly(req.admin);
    const a = idOf(req.params.id) ? await db('admins').where({ id: idOf(req.params.id), role: 'desk', mall_id: req.admin.mall_id }).first() : undefined;
    if (!a) throw fail(404, 'err.not_found');
    const disabled = req.body?.disabled;
    if (typeof disabled !== 'boolean') throw fail(400, 'err.invalid', { field: 'field.status' });
    if (disabled !== (a.disabled_at != null)) {
      await db.transaction(async (trx) => {
        await trx('admins').where({ id: a.id }).update(disabled
          ? { disabled_at: iso(Date.now()), token_version: trx.raw('token_version + 1'), updated_at: trx.fn.now() }
          : { disabled_at: null, updated_at: trx.fn.now() });
        if (disabled) await trx('admin_resets').where({ admin_id: a.id }).whereNull('used_at').del();
        await audit(trx, req.admin, { action: disabled ? 'team.disable' : 'team.enable', entityId: a.id, label: a.email, before: { disabled: !disabled }, after: { disabled } });
      });
    }
    res.json({ id: a.id, email: a.email, disabled });
  });

  // ---------- The desk.

  // The board: this mall's desk groups not handed over yet (newest last), and the last ones handed over today.
  r.get('/desk', async (req, res) => {
    deskOnly(req.admin);
    const recent = iso(Date.now() - ACTIVE_DAYS * DAY_MS);
    const desk = await deskOf(db, req.admin.mall_id);
    const mall = await db('malls').where({ id: req.admin.mall_id }).first('name');
    const open = await boardRows(db, req.admin.mall_id, (q) => q.whereNull('handed_at').where('created_at', '>', recent));
    const done = await boardRows(db, req.admin.mall_id, (q) => q.whereNotNull('handed_at').where('handed_at', '>', iso(Date.now() - DAY_MS)));
    res.json({ mall: mall?.name ?? '', desk, groups: open, handed: done.reverse().slice(0, 20) });
  });

  // A shop's bag arrived: only a part of this mall's desk group that its shop has handed over.
  r.post('/desk/parts/:id/receive', async (req, res) => {
    deskOnly(req.admin);
    const id = idOf(req.params.id);
    const o = id ? await db('orders as o').join('order_groups as g', 'g.id', 'o.group_id').where({ 'o.id': id, 'o.desk': true, 'g.mall_id': req.admin.mall_id, 'g.pickup': 'desk' })
      .first('o.id', 'o.number', 'o.store_id', 'o.group_id', 'o.status', 'o.desk_sent_at', 'o.desk_received_at', 'o.desk_back_at', 'g.number as group_number') : undefined;
    if (!o) throw fail(404, 'err.order_not_found');
    if (o.status === 'cancelled' || o.desk_back_at) throw fail(409, 'err.status_conflict'); // its shop was told to take it back
    if (!o.desk_sent_at) throw fail(409, 'err.desk_not_sent');
    await db.transaction(async (trx) => {
      if (!(await trx('orders').where({ id: o.id }).whereNull('desk_received_at').whereNull('desk_back_at').whereNot('status', 'cancelled').update({ desk_received_at: iso(Date.now()), updated_at: trx.fn.now() }))) return;
      await audit(trx, req.admin, { action: 'desk.receive', storeId: o.store_id, entityId: o.id, label: o.number, after: { group: o.group_number } });
      await syncReady(trx, o.group_id);
    });
    res.json((await boardRows(db, req.admin.mall_id, (q) => q.where({ id: o.group_id })))[0] ?? null);
  });

  // { group_id, token | code }: the customer's QR (the group page's link, its token) or the 6-digit code. Only a ready
  // group, once: every live part becomes handed over (delivered) together, earning points like a shop's hand-over.
  r.post('/desk/handover', async (req, res) => {
    deskOnly(req.admin);
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const g = Number.isInteger(b.group_id) && b.group_id > 0 && b.group_id <= 2147483647
      ? await db('order_groups').where({ id: b.group_id, mall_id: req.admin.mall_id, pickup: 'desk' }).first() : undefined;
    if (!g) throw fail(404, 'err.order_not_found');
    if (!(same(b.token, g.token) || same(typeof b.code === 'string' ? b.code.replace(/\D/g, '') : b.code, g.pickup_code))) throw fail(409, 'err.desk_code');
    if (g.handed_at) throw fail(409, 'err.desk_handed');
    const now = Date.now();
    await db.transaction(async (trx) => {
      const parts = await partsOf(trx, g.id);
      if (!isReady(parts)) throw fail(409, 'err.desk_not_ready');
      if (!(await trx('order_groups').where({ id: g.id }).whereNull('handed_at').update({ handed_at: iso(now), handed_by: req.admin.id, ready_at: g.ready_at ?? iso(now) }))) throw fail(409, 'err.desk_handed');
      for (const o of parts.filter((x) => x.status !== 'cancelled')) {
        // The desk hands it over; the shop's per-order "topshirildi" message is left out (the customer got one ready message).
        const n = await trx('orders').where({ id: o.id, status: 'packing', payment_status: 'paid' }).whereNotNull('desk_received_at')
          .update({ status: 'delivered', notified: 'delivered', updated_at: trx.fn.now() });
        if (!n) throw fail(409, 'err.status_conflict');
        await earnPoints(trx, o.id);
        await setSeller(trx, o.id, null);
        await audit(trx, req.admin, { action: 'desk.handover', storeId: o.store_id, entityId: o.id, label: o.number, after: { group: g.number } });
      }
    });
    res.json((await boardRows(db, req.admin.mall_id, (q) => q.where({ id: g.id })))[0]);
  });
}
