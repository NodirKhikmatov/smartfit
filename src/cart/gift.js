// Task 62: a shop's own gift cards. A card is money a customer already paid to one organisation; any of its stores
// accepts it (kiosk / phone checkout, the cashier), no other store does. The code (16 characters, 80 random bits) is
// shown once at the sale: only its sha256 and last 4 characters are stored, and it never goes in a URL path or a log.
// gift_cards.balance is changed only by conditional UPDATEs that keep it ≥ 0; spending first locks the card row (a
// no-op UPDATE), so two checkouts with one card queue and the second sees what the first left. Every change is a
// gift_card_moves row with a unique ref, written in the same transaction.
// A card is a payment, not a discount: it pays the goods (never the delivery fee), after points; the rest is paid as usual.
import { createHash, randomBytes } from 'node:crypto';
import express from 'express';
import { fail, msOf } from '../admin/routes.js';
import { addMonths } from './points.js';
import { spread } from './promo.js';
import { fmt } from '../../public/shared/i18n-more.js';

export const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32 symbols (no 0 O 1 I): 5 bits each
const CODE = /^[2-9A-HJ-NP-Z]{16}$/;
export const DEFAULT_AMOUNTS = [100000, 200000, 300000, 500000, 1000000];
export const AMOUNT_MAX = 50_000_000;
export const MONTHS_MAX = 36;
export const ADJUST_MAX = 50_000_000;
const iso = (ms) => new Date(ms).toISOString();

export const newCode = () => [...randomBytes(16)].map((b) => ALPHABET[b & 31]).join('');
export const showCode = (c) => c.match(/.{4}/g).join('-');
// What the customer typed: any case, spaces and dashes. Anything else is "doesn't work".
export const normGift = (v) => (typeof v === 'string' ? v.toUpperCase().replace(/[\s-]/g, '') : '');
export const hashGift = (c) => createHash('sha256').update(c).digest('hex');

export const findGift = async (q, code) => {
  const c = normGift(code);
  return CODE.test(c) ? q('gift_cards').where({ code_hash: hashGift(c) }).first() : undefined;
};
export const expired = (card, now = Date.now()) => msOf(card.expires_at) <= now;
// Usable by a store of `orgId` now → null or the error key. Another organisation's card is simply "doesn't work".
export function giftProblem(card, orgId, now = Date.now()) {
  if (!card || card.organization_id !== orgId) return 'err.gift_invalid';
  if (expired(card, now)) return 'err.gift_expired';
  if (card.balance < 1) return 'err.gift_empty';
  return null;
}

// The organisation's setting. Turning cards off (or a plan without them) stops selling only: cards already sold were
// paid for, so they are still accepted and their balance page works.
export function giftConfig(g) {
  let amounts = DEFAULT_AMOUNTS;
  try { if (g.gift_amounts) amounts = JSON.parse(g.gift_amounts); } catch {}
  return { on: Boolean(g.gift_on), amounts, months: g.gift_months };
}

// Locks the card row for the rest of the transaction (0 = gone or another organisation's), then reads it.
async function lockGift(trx, id, orgId) {
  if (!id || !(await trx('gift_cards').where({ id, organization_id: orgId }).update({ balance: trx.ref('balance') }))) return null;
  return trx('gift_cards').where({ id }).first();
}
const move = (trx, row) => trx('gift_card_moves').insert({ created_at: iso(Date.now()), ...row });
// balance += delta, never below 0: false when the card has less than −delta.
const shift = async (trx, id, delta) => (await trx('gift_cards').where({ id }).where('balance', '>=', Math.max(0, -delta)).increment('balance', delta)) === 1;

// Checkout: `want` so'm of card `cardId` for goods of which `cap` so'm are still to pay. 409 rather than charge a total
// the customer didn't see. Returns the locked card; the caller writes the order, then spendGift with its id.
export async function takeGift(trx, cardId, orgId, want, cap, now = Date.now()) {
  const card = await lockGift(trx, cardId, orgId);
  const problem = giftProblem(card, orgId, now);
  if (problem) throw fail(409, problem);
  if (want > cap) throw fail(409, 'err.gift_cap', { sum: fmt.num(Math.max(0, cap)) });
  if (want > card.balance) throw fail(409, 'err.gift_balance', { sum: fmt.num(card.balance) });
  return card;
}
export async function spendGift(trx, card, amount, { orderId, storeId, adminId = null }) {
  if (!(await shift(trx, card.id, -amount))) throw fail(409, 'err.gift_balance', { sum: fmt.num(card.balance) });
  await move(trx, { card_id: card.id, store_id: storeId, order_id: orderId, kind: 'spend', amount: -amount, admin_id: adminId, ref: `spend:${orderId}` });
}

// A cancelled, expired or refunded order: what its card paid goes back. Called only by the step that claimed the
// cancellation; the unique ref makes a second call fail (and roll back) rather than pay twice.
export async function refundGift(trx, orderId) {
  const s = await trx('gift_card_moves').where({ ref: `spend:${orderId}` }).first();
  if (!s) return;
  await shift(trx, s.card_id, -s.amount);
  await move(trx, { card_id: s.card_id, store_id: s.store_id, order_id: orderId, kind: 'refund', amount: -s.amount, ref: `refund:${orderId}` });
}

// A return of `qty` units of a line whose card share is line.gift, `before` units of it already returned: the card's
// share of these units, cumulative so parts add up to exactly one whole return (largest-first rounding like points).
export const giftShare = (line, before, qty) => Math.floor((line.gift * (before + qty)) / line.quantity) - Math.floor((line.gift * before) / line.quantity);
export async function returnGift(trx, { retId, orderId, storeId, back }) {
  const s = back > 0 && await trx('gift_card_moves').where({ ref: `spend:${orderId}` }).first();
  if (!s) return;
  await shift(trx, s.card_id, back);
  await move(trx, { card_id: s.card_id, store_id: storeId, order_id: orderId, kind: 'return', amount: back, ref: `return:${retId}` });
}

// The cashier puts a card on a pending cashier order: it pays what it can of the goods still owed (total − delivery).
// One card per order. The order's UPDATE is conditional on it still being pending, unexpired and card-less.
export async function payWithGift(trx, order, code, adminId, now = Date.now()) {
  if (order.payment_status !== 'pending') throw fail(409, order.payment_status === 'paid' ? 'err.already_paid' : 'err.order_expired');
  if (order.payment_method !== 'cashier') throw fail(409, 'err.gift_online');
  if (order.instalment_months != null) throw fail(409, 'err.gift_instalment');
  if (order.gift_card_id != null) throw fail(409, 'err.gift_one');
  const { organization_id: orgId } = await trx('stores').where({ id: order.store_id }).first('organization_id');
  const found = await findGift(trx, code);
  if (giftProblem(found, orgId, now)) throw fail(409, giftProblem(found, orgId, now));
  const card = await lockGift(trx, found.id, orgId);
  if (giftProblem(card, orgId, now)) throw fail(409, giftProblem(card, orgId, now));
  const amount = Math.min(card.balance, order.total - order.delivery_fee);
  if (amount < 1) throw fail(409, 'err.gift_nothing');
  const n = await trx('orders').where({ id: order.id, payment_status: 'pending', total: order.total }).whereNull('gift_card_id').where('expires_at', '>', iso(now))
    .update({ gift_card_id: card.id, gift_last4: card.last4, gift_paid: amount, total: order.total - amount, updated_at: trx.fn.now() });
  if (!n) throw fail(409, 'err.status_conflict');
  const lines = await trx('order_items').where({ order_id: order.id }).orderBy('id').select('id', 'unit_price', 'quantity', 'discount');
  const shares = spread(lines.map((l) => l.unit_price * l.quantity - l.discount), amount);
  for (const [i, l] of lines.entries()) if (shares[i]) await trx('order_items').where({ id: l.id }).update({ gift: shares[i] });
  await spendGift(trx, card, amount, { orderId: order.id, storeId: order.store_id, adminId });
  return { amount, last4: card.last4, balance: card.balance - amount };
}

// Sale at the cashier. → { card, code } (the code only here, never stored).
export async function sellGift(trx, { orgId, storeId, amount, paidWith, adminId, months, now = Date.now() }) {
  const code = newCode();
  const [{ id }] = await trx('gift_cards').insert({ organization_id: orgId, store_id: storeId, code_hash: hashGift(code), last4: code.slice(-4), amount, balance: amount,
    paid_with: paidWith, sold_by: adminId, expires_at: iso(addMonths(now, months)), created_at: iso(now) }).returning('id');
  await move(trx, { card_id: id, store_id: storeId, kind: 'sale', amount, admin_id: adminId, ref: `sale:${id}`, created_at: iso(now) });
  return { card: await trx('gift_cards').where({ id }).first(), code };
}

// The owner's correction: ± so'm with a reason, under the card lock, never below zero. → the new balance.
export async function adjustGift(trx, { card, amount, note, adminId }) {
  const c = await lockGift(trx, card.id, card.organization_id);
  if (!(await shift(trx, c.id, amount))) throw fail(409, 'err.gift_below_zero', { sum: fmt.num(c.balance) });
  await move(trx, { card_id: c.id, kind: 'adjust', amount, admin_id: adminId, note, ref: `adjust:${randomBytes(12).toString('hex')}` });
  return c.balance + amount;
}

// Expiry (server.js, hourly): what is left on a card past its date becomes an 'expire' move. The conditional UPDATE on
// the balance read makes a parallel sweep or a checkout under the same lock win once; the ref names the last move, so
// money given back after an expiry (a refund) expires again on the next round.
export async function expireGifts(db, now = Date.now()) {
  let total = 0;
  for (const id of await db('gift_cards').where('expires_at', '<=', iso(now)).where('balance', '>', 0).pluck('id')) {
    total += await db.transaction(async (trx) => {
      const c = await trx('gift_cards').where({ id }).first();
      if (!c || c.balance < 1 || !expired(c, now)) return 0;
      const last = await trx('gift_card_moves').where({ card_id: id }).max({ m: 'id' }).first();
      if (!(await trx('gift_cards').where({ id, balance: c.balance }).update({ balance: 0 }))) return 0;
      await move(trx, { card_id: id, kind: 'expire', amount: -c.balance, ref: `expire:${id}:${last.m}` });
      return c.balance;
    });
  }
  return total;
}

// Public balance page (/g): { code } in the body (never the URL) → the shop, what is left and until when.
// Wrong, malformed and unknown codes all answer the same 404; tries are rate-limited per IP (app.js).
export function createGiftRouter(db) {
  const r = express.Router();
  r.post('/balance', async (req, res) => {
    const card = await findGift(db, req.body?.code);
    if (!card) throw fail(404, 'err.gift_invalid');
    const org = await db('organizations').where({ id: card.organization_id }).first('name');
    res.json({ shop: org?.name ?? '', last4: card.last4, amount: card.amount, balance: card.balance, expires_at: iso(msOf(card.expires_at)), expired: expired(card) });
  });
  return r;
}
