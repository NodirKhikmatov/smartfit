// Task 62: gift cards in admin and the staff app. The setting belongs to the organisation (owner, manager or super turn
// it on, pick the amounts the cashier may sell and the validity); the cashier (staff too) sells one for cash or card and
// gets the code once, with a QR card to print. The list (sold, used, left, expired) and its CSV are for owners, managers
// (cards sold at their store) and super; the owner's correction needs a reason and is audit-logged. No code, hash or
// QR ever goes into an audit row or a log line.
import { fail, int, text, inStores, langOf, paging } from './routes.js';
import { audit, diff } from './audit.js';
import { toCsv } from './csv.js';
import { qrSvg, publicBase } from '../qr.js';
import { stamp } from '../cart/cart.js';
import { giftConfig, sellGift, adjustGift, showCode, expired, AMOUNT_MAX, MONTHS_MAX, ADJUST_MAX } from '../cart/gift.js';
import { allows } from '../plans.js';
import { t } from '../../public/shared/i18n-more.js';

const EDIT_ROLES = ['super', 'owner', 'manager'];
export const SELL_WITH = ['cash', 'card'];
const AMOUNTS_MAX = 8;
const EXPORT_MAX = 10000;
const STATUSES = ['active', 'used', 'expired'];
const iso = (ms) => new Date(ms).toISOString();

export function giftRoutes(r, db, { resolveStore }) {
  async function orgOf(req, storeId) {
    const s = await db('stores as s').join('organizations as g', 'g.id', 's.organization_id').where('s.id', await resolveStore(db, req.admin, storeId))
      .first('s.id as store_id', 's.name as store_name', 'g.id', 'g.name', 'g.gift_on', 'g.gift_amounts', 'g.gift_months');
    if (!s) throw fail(404, 'err.store_not_found');
    return s;
  }
  const lister = (req) => {
    if (!EDIT_ROLES.includes(req.admin.role)) throw fail(403, 'err.forbidden');
  };

  // ?store_id → { store_id, on, amounts, months, plan (the plan sells cards), can_edit, can_adjust }. Every team role.
  r.get('/gift-cards/options', async (req, res) => {
    const g = await orgOf(req, req.query.store_id);
    res.json({ store_id: g.store_id, ...giftConfig(g), plan: await allows(db, g.id, 'gifts'), can_edit: EDIT_ROLES.includes(req.admin.role), can_adjust: ['super', 'owner'].includes(req.admin.role) });
  });

  // { store_id?, on, amounts: [so'm, …] (1–8, each 1 000 … 50 000 000), months: 1–36 } for the store's organisation.
  r.patch('/gift-cards/settings', async (req, res) => {
    lister(req);
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const g = await orgOf(req, b.store_id);
    const before = giftConfig(g);
    const amounts = b.amounts ?? before.amounts;
    if (!Array.isArray(amounts) || !amounts.length || amounts.length > AMOUNTS_MAX) throw fail(400, 'err.invalid', { field: 'field.gift_amounts' });
    const next = {
      on: typeof b.on === 'boolean' ? b.on : before.on,
      amounts: [...new Set(amounts.map((a) => int(a, 1000, AMOUNT_MAX, 'field.gift_amounts')))].sort((x, y) => x - y),
      months: int(b.months ?? before.months, 1, MONTHS_MAX, 'field.gift_months'),
    };
    const d = diff(before, next);
    if (d) {
      await db.transaction(async (trx) => {
        await trx('organizations').where({ id: g.id }).update({ gift_on: next.on, gift_amounts: JSON.stringify(next.amounts), gift_months: next.months });
        await audit(trx, req.admin, { action: 'org.gifts', storeId: g.store_id, entityId: g.id, ...d });
      });
    }
    res.json(next);
  });

  // The sale: { store_id?, amount (one of the organisation's amounts), paid_with: cash | card } → the code, shown only
  // here, with its QR card. The plan check (feature 'gifts') runs in the admin middleware.
  r.post('/gift-cards', async (req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const g = await orgOf(req, b.store_id);
    const cfg = giftConfig(g);
    if (!cfg.on) throw fail(409, 'err.gift_off');
    if (!cfg.amounts.includes(b.amount)) throw fail(400, 'err.invalid', { field: 'field.gift_amount' });
    if (!SELL_WITH.includes(b.paid_with)) throw fail(400, 'err.invalid', { field: 'field.paid_with' });
    const { card, code } = await db.transaction(async (trx) => {
      const sold = await sellGift(trx, { orgId: g.id, storeId: g.store_id, amount: b.amount, paidWith: b.paid_with, adminId: req.admin.id, months: cfg.months });
      await audit(trx, req.admin, { action: 'gift.sell', storeId: g.store_id, entityId: sold.card.id, label: `…${sold.card.last4}`,
        after: { amount: b.amount, paid_with: b.paid_with, last4: sold.card.last4, expires_at: iso(Date.parse(stamp(sold.card.expires_at))) } });
      return sold;
    });
    const url = `${publicBase(req)}/g#${code}`; // the fragment never reaches a server or its logs
    res.status(201).json({ id: card.id, code: showCode(code), last4: card.last4, amount: card.amount, expires_at: stamp(card.expires_at),
      paid_with: card.paid_with, shop: g.name, store_name: g.store_name, url, svg: qrSvg(url, 4) });
  });

  // Cards with what each one did: sold (amount), used (spent less given back), expired, corrected, left (balance).
  function cards(req) {
    const f = req.query;
    const moves = db('gift_card_moves').groupBy('card_id').select('card_id',
      db.raw("sum(case when kind in ('spend', 'refund', 'return') then -amount else 0 end) as used"),
      db.raw("sum(case when kind = 'expire' then -amount else 0 end) as expired_sum"),
      db.raw("sum(case when kind = 'adjust' then amount else 0 end) as adjusted"));
    const q = inStores(req.admin, db('gift_cards as c').leftJoin('stores as s', 's.id', 'c.store_id').leftJoin(moves.as('m'), 'm.card_id', 'c.id'), 'c.store_id');
    if (f.store_id) q.where('c.store_id', Number(f.store_id) || 0);
    const now = iso(Date.now());
    const status = f.status || '';
    if (status && !STATUSES.includes(status)) throw fail(400, 'err.invalid', { field: 'field.status' });
    if (status === 'expired') q.where('c.expires_at', '<=', now);
    if (status === 'active') q.where('c.expires_at', '>', now).where('c.balance', '>', 0);
    if (status === 'used') q.where('c.expires_at', '>', now).where('c.balance', 0);
    const last4 = typeof f.q === 'string' ? f.q.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(-4) : '';
    if (last4) q.where('c.last4', 'like', `%${last4}%`);
    return q;
  }
  const row = (c) => ({ id: c.id, last4: c.last4, store_id: c.store_id, store_name: c.store_name ?? null, amount: c.amount, balance: c.balance, paid_with: c.paid_with,
    used: Number(c.used ?? 0), expired: Number(c.expired_sum ?? 0), adjusted: Number(c.adjusted ?? 0),
    status: expired(c) ? 'expired' : c.balance > 0 ? 'active' : 'used', created_at: stamp(c.created_at), expires_at: stamp(c.expires_at) });
  const COLS = ['c.*', 's.name as store_name', 'm.used', 'm.expired_sum', 'm.adjusted'];

  // ?store_id&status=active|used|expired&q (last 4)&limit&offset → { totals: { count, sold, used, left, expired }, items, total }.
  r.get('/gift-cards', async (req, res) => {
    lister(req);
    const { limit, offset } = paging(req.query);
    const [s] = await cards(req).clone().count({ n: '*' }).sum({ sold: 'c.amount' }).sum({ used: 'm.used' }).sum({ expired: 'm.expired_sum' })
      .sum({ left: db.raw('case when c.expires_at > ? then c.balance else 0 end', [iso(Date.now())]) });
    const items = await cards(req).select(COLS).orderBy('c.id', 'desc').limit(limit).offset(offset);
    res.json({
      totals: { count: Number(s.n), sold: Number(s.sold ?? 0), used: Number(s.used ?? 0), left: Number(s.left ?? 0), expired: Number(s.expired ?? 0) },
      items: items.map(row), total: Number(s.n), limit, offset,
    });
  });

  r.get('/gift-cards/export', async (req, res) => {
    lister(req);
    const tr = (key) => t(key, {}, langOf(req));
    const day = (v) => (v ? new Date(v).toLocaleString('sv-SE', { timeZone: 'Asia/Tashkent' }).slice(0, 16) : '');
    const rows = (await cards(req).select(COLS).orderBy('c.id', 'desc').limit(EXPORT_MAX)).map(row);
    res.type('text/csv; charset=utf-8').attachment(`gift-cards-${new Date().toISOString().slice(0, 10)}.csv`).send(toCsv([
      [tr('adm.gift.card'), tr('common.store'), tr('adm.gift.sold_at'), tr('adm.gift.paid_with'), tr('adm.gift.amount'), tr('adm.gift.used'), tr('adm.gift.expired'), tr('adm.gift.adjusted'), tr('adm.gift.left'), tr('adm.gift.valid_to'), tr('adm.gift.status')],
      ...rows.map((c) => [`…${c.last4}`, c.store_name, day(c.created_at), tr(`adm.method.${c.paid_with}`), c.amount, c.used, c.expired, c.adjusted, c.balance, day(c.expires_at), tr(`adm.gift_status.${c.status}`)]),
    ]));
  });

  async function findCard(req) {
    lister(req);
    const id = Number(req.params.id);
    const c = Number.isInteger(id) && id > 0 ? await cards(req).where('c.id', id).first(COLS) : null;
    if (!c) throw fail(404, 'err.not_found');
    return c;
  }
  // One card and every movement, newest first, with the order number and who did it.
  r.get('/gift-cards/:id', async (req, res) => {
    const c = await findCard(req);
    const moves = await db('gift_card_moves as m').leftJoin('orders as o', 'o.id', 'm.order_id').leftJoin('stores as s', 's.id', 'm.store_id').leftJoin('admins as a', 'a.id', 'm.admin_id')
      .where('m.card_id', c.id).orderBy('m.id', 'desc').limit(200)
      .select('m.id', 'm.kind', 'm.amount', 'm.note', 'm.created_at', 'o.number', 's.name as store_name', 'a.email');
    res.json({ ...row(c), moves: moves.map((m) => ({ ...m, created_at: stamp(m.created_at) })) });
  });

  // { amount: ±so'm (not 0), reason: 3–200 characters } → the card. Owner (their organisation's cards) or super.
  r.post('/gift-cards/:id/adjust', async (req, res) => {
    const c = await findCard(req);
    if (!['super', 'owner'].includes(req.admin.role)) throw fail(403, 'err.forbidden');
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const amount = int(b.amount, -ADJUST_MAX, ADJUST_MAX, 'field.gift_adjust');
    if (!amount) throw fail(400, 'err.invalid', { field: 'field.gift_adjust' });
    const reason = text(b.reason, 200, 'field.points_reason', true);
    if (reason.length < 3) throw fail(400, 'err.invalid', { field: 'field.points_reason' });
    await db.transaction(async (trx) => {
      const balance = await adjustGift(trx, { card: c, amount, note: reason, adminId: req.admin.id });
      await audit(trx, req.admin, { action: 'gift.adjust', storeId: c.store_id, entityId: c.id, label: `…${c.last4}`,
        before: { balance: c.balance }, after: { balance, amount, reason } });
    });
    req.params.id = String(c.id);
    res.json(row(await cards(req).where('c.id', c.id).first(COLS)));
  });
}
