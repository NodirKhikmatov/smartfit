// Task 66: exports for the accountant ("Hisobot eksporti"). GET /exports/orders|lines|summary?from&to&store_id&sep&lang:
// a period of Tashkent days (≤ 366, default this month so far) as a CSV file for Excel, written as it is read.
//
// Which orders: the ones paid in the period (paid_at), as the profit report (task 49) and the day closing (task 51) count
// sales. A paid order cancelled later is listed with its status; an order never paid moved no money and is left out.
// - orders: one row per order. Its discounts by kind (bundle, promo, points, gift card) add up to subtotal − total +
//   delivery. "Returned" = every return of the order so far (money + gift card part); "net goods" = what the goods
//   brought in after them (0 for a cancelled order). Σ net goods = the profit report's revenue for the same period.
// - lines: one row per order line; net goods per line is the profit report's lineProfit revenue, so the lines add up to
//   their order and to the profit report.
// - summary: per store and day, the day closing's numbers (numbersBy: every event at its own time) and the cash counted
//   when the day was closed. Its net goods = sales + gift card paid − refunds − gift card back − delivery kept; it equals
//   the other two when the period's returns and cancels fall inside the period (the summary counts a refund on its day).
// Customer phones: the owner (and super) see them, a manager gets them masked: a year of phones is the risky part.
// Owners, managers and supers only (staff, mall and desk gates refuse /exports; COST_ROLES checked again). Rate-limited
// per IP in app.js; every download is audit-logged.
import { fail, canSee, inStores, dayKey, msOf, langOf, phoneText, DAY_MS } from './routes.js';
import { COST_ROLES, lineProfit } from './profit.js';
import { numbersBy, METHODS, methodOf } from './cash.js';
import { period } from './sellers.js';
import { BOM, csvLine } from './csv.js';
import { audit } from './audit.js';
import { t } from '../../public/shared/i18n-more.js';

export const EXPORT_KINDS = ['orders', 'lines', 'summary'];
const SEPS = { semicolon: ';', comma: ',' };
const PHONE_ROLES = ['super', 'owner'];
const CHUNK = 500; // rows read per query; each chunk is one write
const iso = (ms) => new Date(ms).toISOString(); // paid_at is written as an ISO string (cart.js)
const tashkent = (v) => (v == null ? '' : new Date(msOf(v)).toLocaleString('sv-SE', { timeZone: 'Asia/Tashkent' }).slice(0, 16));
// '998 90 123 45 67' → '998 90 *** ** 67'
export const maskPhone = (p) => phoneText(p).replace(/\d/g, (d, i, s) => (i < 6 || !/\d\D*\d/.test(s.slice(i + 1)) ? d : '*'));
// Orders don't record the device; this is where the order came from as far as the order knows.
export const CHANNELS = ['mall', 'reserve', 'campaign', 'recommend', 'shop'];
export const channelOf = (o) => (o.group_id ? 'mall' : o.client ? 'reserve' : o.campaign_id ? 'campaign' : o.recommendation_id ? 'recommend' : 'shop');

export function exportRoutes(r, db) {
  r.get('/exports/:kind', async (req, res) => {
    if (!COST_ROLES.includes(req.admin.role)) throw fail(403, 'err.forbidden');
    const kind = req.params.kind;
    if (!EXPORT_KINDS.includes(kind)) throw fail(404, 'err.not_found');
    const p = period(req.query);
    const sepKey = req.query.sep || 'comma';
    if (!Object.hasOwn(SEPS, sepKey)) throw fail(400, 'err.invalid', { field: 'field.separator' });
    const sep = SEPS[sepKey];
    let storeId = null;
    if (req.query.store_id) {
      storeId = Number(req.query.store_id);
      if (!Number.isInteger(storeId) || !canSee(req.admin, storeId) || !(await db('stores').where({ id: storeId }).first('id'))) throw fail(404, 'err.store_not_found');
    }
    const scope = (q, col) => (storeId ? q.where(col, storeId) : inStores(req.admin, q, col));
    const lang = langOf(req);
    const tr = (key) => t(key, {}, lang);
    const phone = PHONE_ROLES.includes(req.admin.role) ? phoneText : maskPhone;
    const rows = { orders: orderRows, lines: lineRows, summary: summaryRows }[kind](db, scope, p, tr, phone);

    await audit(db, req.admin, { action: `export.${kind}`, storeId: storeId ?? req.admin.store_id ?? null, label: `${p.from} – ${p.to}`,
      after: { from: p.from, to: p.to, store_id: storeId, sep } });
    res.type('text/csv; charset=utf-8').attachment(`${kind}-${p.from}-${p.to}.csv`);
    let open = true;
    res.on('close', () => { open = false; });
    const write = (s) => res.write(s) || new Promise((ok) => { res.once('drain', ok); res.once('close', ok); });
    try {
      await write(BOM);
      for await (const chunk of rows) {
        if (!open) return; // the browser went away: stop reading
        await write(chunk.map((row) => csvLine(row, sep)).join(''));
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) throw err;
      console.error('export failed mid-file:', err);
      res.destroy(err); // a cut file, never a file that looks whole
    }
  });
}

const paid = (q, p) => q.where('o.paid_at', '>=', iso(p.start)).where('o.paid_at', '<', iso(p.end));
const statusText = (tr, o) => tr(o.status === 'delivered' && o.fulfillment === 'pickup' ? 'adm.status.handed' : `adm.status.${o.status}`);
const methodText = (tr, o) => tr(`adm.method.${methodOf(o)}`);

// Keyset pages over a query ordered by `col` (an id): never holds more than CHUNK rows.
async function* pages(make, col) {
  for (let last = 0; ;) {
    const rows = await make().where(col, '>', last).orderBy(col).limit(CHUNK);
    if (!rows.length) return;
    last = rows.at(-1).id;
    yield rows;
  }
}
const ORDER_FIELDS = ['o.id', 'o.number', 'o.paid_at', 's.name as store_name', 'o.status', 'o.fulfillment', 'o.phone', 'o.subtotal', 'o.bundle_discount', 'o.promo_discount',
  'o.points_discount', 'o.gift_paid', 'o.delivery_fee', 'o.total', 'o.payment_method', 'o.paid_with', 'o.group_id', 'o.client', 'o.campaign_id', 'o.recommendation_id', 'a.email as seller'];

async function* orderRows(db, scope, p, tr, phone) {
  yield [[tr('adm.exp.number'), tr('adm.exp.paid_at'), tr('common.store'), tr('adm.exp.channel'), tr('adm.orders.status'), tr('adm.csv.phone'),
    tr('adm.csv.subtotal'), tr('adm.exp.bundle'), tr('adm.exp.promo'), tr('adm.exp.points'), tr('adm.csv.gift'), tr('adm.csv.fee'), tr('adm.csv.total'),
    tr('adm.exp.method'), tr('adm.exp.seller'), tr('adm.exp.returned'), tr('adm.exp.net')]];
  const make = () => paid(scope(db('orders as o'), 'o.store_id'), p).join('stores as s', 's.id', 'o.store_id').leftJoin('admins as a', 'a.id', 'o.seller_id').select(ORDER_FIELDS);
  for await (const os of pages(make, 'o.id')) {
    const back = new Map((await db('order_returns').where('kind', 'return').whereIn('order_id', os.map((o) => o.id)).groupBy('order_id')
      .select('order_id').sum({ sum: db.raw('refund + gift_back') })).map((x) => [x.order_id, Number(x.sum)]));
    yield os.map((o) => {
      const returned = back.get(o.id) ?? 0;
      return [o.number, tashkent(o.paid_at), o.store_name, tr(`adm.channel.${channelOf(o)}`), statusText(tr, o), phone(o.phone),
        o.subtotal, o.bundle_discount, o.promo_discount, o.points_discount, o.gift_paid, o.delivery_fee, o.total,
        methodText(tr, o), o.seller ?? '', returned, o.status === 'cancelled' ? 0 : o.total - o.delivery_fee + o.gift_paid - returned];
    });
  }
}

async function* lineRows(db, scope, p, tr) {
  yield [[tr('adm.exp.number'), tr('adm.exp.paid_at'), tr('common.store'), tr('adm.orders.status'), 'SKU', tr('adm.exp.product'), tr('field.size'),
    tr('adm.exp.quantity'), tr('adm.exp.unit_price'), tr('adm.exp.line_discount'), tr('adm.exp.points'), tr('adm.csv.gift'),
    tr('adm.exp.returned_units'), tr('adm.exp.returned'), tr('adm.exp.net'), tr('adm.exp.unit_cost'), tr('adm.exp.seller')]];
  const make = () => paid(scope(db('order_items as i').join('orders as o', 'o.id', 'i.order_id'), 'o.store_id'), p)
    .join('stores as s', 's.id', 'o.store_id').join('products as pr', 'pr.id', 'i.product_id').leftJoin('admins as a', 'a.id', 'o.seller_id')
    .select('i.id', 'o.number', 'o.paid_at', 's.name as store_name', 'o.status', 'o.fulfillment', 'pr.sku', 'pr.name', 'i.size', 'i.quantity', 'i.unit_price',
      'i.discount', 'i.points', 'i.gift', 'i.unit_cost', 'a.email as seller');
  for await (const ls of pages(make, 'i.id')) {
    // The profit report's returns: units and refund (money + gift card part) per line.
    const back = new Map((await db('order_returns').where('kind', 'return').whereIn('order_item_id', ls.map((l) => l.id)).groupBy('order_item_id')
      .select('order_item_id').sum({ back_units: 'quantity' }).sum({ refund: db.raw('refund + gift_back') })).map((x) => [x.order_item_id, x]));
    yield ls.map((l) => {
      const b = back.get(l.id), x = lineProfit({ ...l, back_units: b?.back_units, refund: b?.refund });
      return [l.number, tashkent(l.paid_at), l.store_name, statusText(tr, l), l.sku ?? '', l.name, l.size, l.quantity, l.unit_price, l.discount, l.points, l.gift,
        l.quantity - x.units, Number(b?.refund ?? 0), l.status === 'cancelled' ? 0 : x.revenue, l.unit_cost ?? '', l.seller ?? ''];
    });
  }
}

async function* summaryRows(db, scope, p, tr) {
  yield [[tr('common.store'), tr('adm.exp.day'), tr('adm.exp.orders'), tr('adm.exp.items'), ...METHODS.map((m) => tr(`adm.exp.m.${m}`)), tr('adm.exp.sales'),
    tr('adm.csv.gift'), tr('adm.exp.refunds'), tr('adm.exp.gift_back'), tr('adm.csv.fee'), tr('adm.exp.net'), tr('adm.exp.gift_sold'),
    tr('adm.exp.expected_cash'), tr('adm.exp.counted_cash'), tr('adm.exp.difference')]];
  const days = [];
  for (let ms = p.start; ms < p.end; ms += DAY_MS) days.push(dayKey(ms));
  for (const s of await scope(db('stores'), 'id').orderBy('id').select('id', 'name')) {
    const by = await numbersBy(db, s.id, p, days, dayKey);
    const closed = new Map((await db('cash_closings').where({ store_id: s.id }).where('day', '>=', p.from).where('day', '<=', p.to).select('day', 'counted_cash', 'difference'))
      .map((c) => [c.day, c]));
    const rows = [];
    for (const day of days) {
      const n = by.get(day), c = closed.get(day), orders = METHODS.reduce((a, m) => a + n.sales[m].orders, 0);
      if (!orders && !n.refunds_total && !n.gift_back && !n.gift.sales_total && !c) continue; // a day with nothing to say
      rows.push([s.name, day, orders, n.items, ...METHODS.map((m) => n.sales[m].sum), n.sales_total, n.gift.paid.sum, n.refunds_total, n.gift_back, n.delivery,
        n.sales_total + n.gift.paid.sum - n.refunds_total - n.gift_back - n.delivery, n.gift.sales_total, n.expected_cash, c?.counted_cash ?? '', c?.difference ?? '']);
    }
    if (rows.length) yield rows;
  }
}
