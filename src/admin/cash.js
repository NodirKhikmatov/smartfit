// Task 51: closing the day at the cashier ("Kassani yopish"). Per store and Tashkent day: sales by method, points spent,
// discounts, refunds and the cash that should be in the drawer; the manager types the counted cash, and the difference
// and a note are saved with a copy of the numbers. A closed day is fixed: its report is that copy from then on.
//
// The day: Asia/Tashkent midnight to midnight, cut by closings. A day closed before midnight ends at its closing, and
// what happens after it (a late sale, a refund) belongs to the next day. Every event counts at its own time: a sale when
// it was paid (paid_at), a return when it was made, a paid order's cancel (its whole total back) when it was cancelled.
// Method: the cashier's (cash | card | instalment), else the online provider (click | payme); a cashier order paid before
// this task has none ("unknown": counted in the totals, never in the drawer). A refund goes back the way the order was
// paid, so only a cash order's refund leaves the drawer: expected cash = cash sales − cash refunds (no opening float).
// Task 62: + gift cards sold for cash here. Orders' sales and refunds are money only (total is after the card's part).
// Owners, managers and supers read and close their stores (canSee); staff and the mall role never reach these routes.
import { fail, canSee, inStores, dayKey, dayStart, msOf, DAY_MS, text, int, paging } from './routes.js';
import { COST_ROLES } from './profit.js';
import { dbTime } from '../recommend/routes.js';
import { audit } from './audit.js';

export const METHODS = ['cash', 'card', 'click', 'payme', 'instalment', 'unknown'];
export const PAID_WITH = ['cash', 'card', 'instalment']; // what the cashier can say
const GIFT_WITH = ['cash', 'card']; // task 62: how a gift card was paid for
const COUNTED_MAX = 2_000_000_000; // integer column
const iso = (ms) => new Date(ms).toISOString(); // paid_at / cancelled_at are written as ISO strings (cart.js)
export const methodOf = (o) => {
  const m = o.paid_with ?? (o.payment_method === 'cashier' ? 'unknown' : o.payment_method);
  return METHODS.includes(m) ? m : 'unknown';
};

// dbTime keeps whole seconds; Postgres keeps milliseconds. Both bounds round up, so a cut at "now" still takes this
// second's returns and two days that meet at a cut neither overlap nor leave a gap.
const upSec = (ms) => Math.ceil(ms / 1000) * 1000;

// The numbers for one store over [start, end).
export async function dayNumbers(db, storeId, w) {
  return (await numbersBy(db, storeId, w, [0], () => 0)).get(0);
}

// The same numbers bucketed: keys = the buckets to fill, keyOf(ms) = the bucket of an event at ms (task 66: per day).
// Task 66 also adds: items (units of the orders paid), delivery (fees of orders paid − fees of paid orders cancelled)
// and gift_back (what went back on gift cards: a return's card part, a cancelled order's whole card part).
// shortcut: reads every order of the store in [start, end) into memory; fine for a shop's year, page it past ~100k orders.
export async function numbersBy(db, storeId, { start, end }, keys, keyOf) {
  const blank = () => ({ sales: Object.fromEntries(METHODS.map((m) => [m, { orders: 0, sum: 0 }])), refunds: Object.fromEntries(METHODS.map((m) => [m, 0])),
    points: 0, discounts: 0, items: 0, delivery: 0,
    // Task 62: gift cards, apart from the orders. Cards sold here (cash ones are in the drawer) and what cards paid of
    // orders paid here (no money moved then: it came in when the card was sold, maybe in another store of the organisation).
    gift: { sales: Object.fromEntries(GIFT_WITH.map((m) => [m, { cards: 0, sum: 0 }])), sales_total: 0, paid: { orders: 0, sum: 0 } }, gift_back: 0 });
  const out = new Map(keys.map((k) => [k, blank()]));
  const at = (v) => out.get(keyOf(msOf(v))) ?? blank(); // an event outside the keys is dropped
  const cols = ['o.total', 'o.paid_with', 'o.payment_method', 'o.delivery_fee', 'o.gift_paid'];
  const units = db('order_items').groupBy('order_id').select('order_id').sum({ units: 'quantity' });
  for (const o of await db('orders as o').leftJoin(units.as('i'), 'i.order_id', 'o.id').where('o.store_id', storeId).where('o.paid_at', '>=', iso(start)).where('o.paid_at', '<', iso(end))
    .select(...cols, 'o.paid_at', 'o.points_discount', 'o.bundle_discount', 'o.promo_discount', 'i.units')) {
    const n = at(o.paid_at), s = n.sales[methodOf(o)];
    s.orders++;
    s.sum += o.total;
    n.points += o.points_discount;
    n.discounts += o.bundle_discount + o.promo_discount;
    n.items += Number(o.units ?? 0);
    n.delivery += o.delivery_fee;
    if (o.gift_paid > 0) {
      n.gift.paid.orders++;
      n.gift.paid.sum += o.gift_paid;
    }
  }
  for (const o of await db('orders as o').where('o.store_id', storeId).where('o.cancelled_at', '>=', iso(start)).where('o.cancelled_at', '<', iso(end)).select(...cols, 'o.cancelled_at')) {
    const n = at(o.cancelled_at);
    n.refunds[methodOf(o)] += o.total;
    n.delivery -= o.delivery_fee;
    n.gift_back += o.gift_paid;
  }
  for (const x of await db('order_returns as x').join('orders as o', 'o.id', 'x.order_id').where('o.store_id', storeId).where('x.kind', 'return')
    .where('x.created_at', '>=', dbTime(upSec(start))).where('x.created_at', '<', dbTime(upSec(end))).select('x.refund', 'x.gift_back', 'x.created_at', 'o.paid_with', 'o.payment_method')) {
    const n = at(x.created_at);
    n.refunds[methodOf(x)] += x.refund;
    n.gift_back += x.gift_back;
  }
  for (const c of await db('gift_cards').where({ store_id: storeId }).where('created_at', '>=', iso(start)).where('created_at', '<', iso(end)).select('amount', 'paid_with', 'created_at')) {
    const g = at(c.created_at).gift, s = g.sales[c.paid_with];
    if (!s) continue;
    s.cards++;
    s.sum += c.amount;
    g.sales_total += c.amount;
  }
  const sum = (vals) => vals.reduce((a, b) => a + b, 0);
  for (const n of out.values()) {
    n.sales_total = sum(Object.values(n.sales).map((s) => s.sum));
    n.refunds_total = sum(Object.values(n.refunds));
    n.net = n.sales_total - n.refunds_total;
    n.expected_cash = n.sales.cash.sum - n.refunds.cash + n.gift.sales.cash.sum;
  }
  return out;
}

// Where the day starts: midnight, or the previous day's closing if that came before midnight.
async function windowOf(db, storeId, day) {
  let start = dayStart(day);
  const prev = await db('cash_closings').where({ store_id: storeId, day: dayKey(start - DAY_MS) }).first('closed_at');
  if (prev && msOf(prev.closed_at) < start) start = msOf(prev.closed_at);
  return { start, end: dayStart(day) + DAY_MS };
}

const closingView = (c) => ({ id: c.id, store_id: c.store_id, store_name: c.store_name, day: c.day, closed_at: iso(msOf(c.closed_at)), closed_by: c.closed_by, closed_email: c.closed_email ?? null,
  expected_cash: c.expected_cash, counted_cash: c.counted_cash, difference: c.difference, note: c.note });
const closings = (db) => db('cash_closings as c').join('stores as s', 's.id', 'c.store_id').leftJoin('admins as a', 'a.id', 'c.closed_by')
  .select('c.*', 's.name as store_name', 'a.email as closed_email');

export function cashRoutes(r, db) {
  // { store_id?, day? } → a store the caller sees (the only one if they have one) and a Tashkent day up to today.
  async function target(req, src) {
    if (!COST_ROLES.includes(req.admin.role)) throw fail(403, 'err.forbidden');
    const only = req.admin.stores?.length === 1 ? req.admin.stores[0] : null;
    const storeId = src.store_id == null || src.store_id === '' ? only : Number(src.store_id);
    if (storeId == null) throw fail(400, 'err.required', { field: 'common.store' });
    if (!Number.isInteger(storeId) || !canSee(req.admin, storeId) || !(await db('stores').where({ id: storeId }).first('id'))) throw fail(404, 'err.store_not_found');
    const today = dayKey(Date.now()), day = src.day || today;
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(dayStart(day)) || dayKey(dayStart(day)) !== day || day > today) {
      throw fail(400, 'err.invalid', { field: 'field.date' });
    }
    return { storeId, day };
  }
  async function report(storeId, day, now = Date.now()) {
    const c = await closings(db).where({ 'c.store_id': storeId, 'c.day': day }).first();
    if (c) return { ...JSON.parse(c.report), closed: closingView(c) };
    const w = await windowOf(db, storeId, day);
    w.end = Math.min(w.end, now);
    return { store_id: storeId, day, from: iso(w.start), to: iso(Math.max(w.start, w.end)), ...(await dayNumbers(db, storeId, w)), closed: null };
  }

  r.get('/cash', async (req, res) => {
    const { storeId, day } = await target(req, req.query);
    res.json(await report(storeId, day));
  });

  // { store_id?, day?, counted, note? }: once per store and day; the report is copied as it is now.
  r.post('/cash/close', async (req, res) => {
    const b = req.body ?? {};
    const { storeId, day } = await target(req, b);
    const counted = int(b.counted, 0, COUNTED_MAX, 'field.counted_cash');
    const note = text(b.note, 500, 'field.note', false);
    const taken = () => db('cash_closings').where({ store_id: storeId, day }).first('id');
    if (await taken()) throw fail(409, 'err.day_closed');
    const now = Date.now(); // the cut: a day closed before midnight ends here, and the next one starts here
    const { closed: _, ...rep } = await report(storeId, day, now);
    try {
      await db.transaction(async (trx) => {
        const row = { store_id: storeId, day, closed_at: iso(now), closed_by: req.admin.id, expected_cash: rep.expected_cash, counted_cash: counted,
          difference: counted - rep.expected_cash, note, report: JSON.stringify(rep) };
        const [{ id }] = await trx('cash_closings').insert(row).returning('id');
        await audit(trx, req.admin, { action: 'cash.close', storeId, entityId: id, label: day,
          after: { expected_cash: row.expected_cash, counted_cash: counted, difference: row.difference, note } });
      });
    } catch (err) {
      if (await taken()) throw fail(409, 'err.day_closed'); // lost the race to a second click
      throw err;
    }
    res.status(201).json(await report(storeId, day));
  });

  // History, newest day first. ?store_id narrows; it never widens past the caller's stores.
  r.get('/cash/closings', async (req, res) => {
    if (!COST_ROLES.includes(req.admin.role)) throw fail(403, 'err.forbidden');
    const { limit, offset } = paging(req.query);
    const q = inStores(req.admin, db('cash_closings as c'), 'c.store_id');
    if (req.query.store_id) q.where('c.store_id', Number(req.query.store_id) || 0);
    const [{ n }] = await q.clone().count({ n: '*' });
    const items = await closings(db).whereIn('c.id', q.clone().select('c.id')).orderBy('c.day', 'desc').orderBy('c.id', 'desc').limit(limit).offset(offset);
    res.json({ total: Number(n), limit, offset, items: items.map(closingView) });
  });
}
