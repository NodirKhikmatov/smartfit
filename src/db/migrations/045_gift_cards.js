// Task 62: a shop's own gift cards ("sovg'a kartasi"). A card belongs to one organisation and is accepted only by its
// stores. The code is shown once: gift_cards keeps its sha256 (an 80-bit random code, like reset tokens) and the last 4
// characters. balance is the money left on it, changed only by conditional UPDATEs that keep it ≥ 0 (also a CHECK);
// gift_card_moves holds every movement (sale, spend, refund, return, expire, adjust), each with a unique ref.
// organizations: gift_on, gift_amounts (JSON list of the amounts the cashier may sell) and gift_months (validity).
// orders.gift_paid = what the card paid of the goods: the total CHECK becomes
// total = subtotal − bundle − promo − points − gift + delivery (rebuilt like 016 / 026); orders.gift_card_id names the card.
// order_items.gift = the line's share (not in order_items.discount: a card is a payment, so profit still counts it as a
// sale); order_returns.gift_back = what a return put back on the card. carts.gift_card_id = the card typed at checkout.
import { withFksOff, setTotalCheck } from './016_promos.js';
import { POINTS_CHECK } from './026_points.js';

export const config = { transaction: false };

export const GIFT_CHECK = 'subtotal >= 0 and delivery_fee >= 0 and bundle_discount >= 0 and promo_discount >= 0 and points_discount >= 0 and gift_paid >= 0'
  + ' and bundle_discount + promo_discount + points_discount + gift_paid <= subtotal'
  + ' and total = subtotal - bundle_discount - promo_discount - points_discount - gift_paid + delivery_fee';

export const up = (knex) => withFksOff(knex, async (knex) => {
  await knex.schema.alterTable('organizations', (t) => {
    t.boolean('gift_on').notNullable().defaultTo(false);
    t.text('gift_amounts'); // JSON [so'm, …]; null = the default list
    t.integer('gift_months').notNullable().defaultTo(12);
  });
  await knex.schema.createTable('gift_cards', (t) => {
    t.increments('id');
    t.integer('organization_id').notNullable().references('organizations.id').onDelete('CASCADE');
    t.integer('store_id').references('stores.id').onDelete('SET NULL'); // where it was sold
    t.string('code_hash', 64).notNullable().unique();
    t.string('last4', 4).notNullable();
    t.integer('amount').notNullable();
    t.integer('balance').notNullable();
    t.string('paid_with', 12).notNullable(); // cash | card
    t.integer('sold_by'); // no FK: admins are disabled, not deleted
    t.timestamp('expires_at').notNullable();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.index(['organization_id', 'created_at']);
    t.index(['store_id', 'created_at']);
    t.check('?? > 0 and ?? >= 0', ['amount', 'balance'], 'gift_cards_balance_check');
  });
  await knex.schema.createTable('gift_card_moves', (t) => {
    t.increments('id');
    t.integer('card_id').notNullable().references('gift_cards.id').onDelete('CASCADE');
    t.integer('store_id'); // where it happened (the sale's or the order's store); null for an expiry or a correction
    t.integer('order_id'); // no FK: an order is never deleted, and "delete my data" keeps the sale record
    t.string('kind', 10).notNullable();
    t.integer('amount').notNullable(); // so'm: + sold, given back or added; − spent, expired or taken
    t.integer('admin_id');
    t.string('note', 200);
    t.string('ref', 60).notNullable().unique();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.index(['card_id']);
    t.index(['order_id']);
    t.check("?? in ('sale','spend','refund','return','expire','adjust')", ['kind'], 'gift_card_moves_kind_check');
  });
  await knex.schema.alterTable('orders', (t) => {
    t.integer('gift_card_id'); // no FK, as promo_code_id
    t.string('gift_last4', 4);
    t.integer('gift_paid').notNullable().defaultTo(0);
  });
  await knex.schema.alterTable('order_items', (t) => t.integer('gift').notNullable().defaultTo(0));
  await knex.schema.alterTable('order_returns', (t) => t.integer('gift_back').notNullable().defaultTo(0));
  await knex.schema.alterTable('carts', (t) => t.integer('gift_card_id'));
  await setTotalCheck(knex, POINTS_CHECK, GIFT_CHECK);
});

export const down = (knex) => withFksOff(knex, async (knex) => {
  await knex.schema.dropTable('gift_card_moves');
  await knex.schema.dropTable('gift_cards');
  // What a card paid is folded into points_discount (one UPDATE, so both CHECKs hold), then 026's CHECK comes back.
  await knex('orders').update({ points_discount: knex.raw('points_discount + gift_paid'), gift_paid: 0 });
  await setTotalCheck(knex, GIFT_CHECK, POINTS_CHECK);
  // Native DROP COLUMN (see 009): knex's SQLite rebuild would cascade-delete through the foreign keys.
  await knex.raw('alter table carts drop column gift_card_id');
  await knex.raw('alter table order_returns drop column gift_back');
  await knex.raw('alter table order_items drop column gift');
  for (const c of ['gift_card_id', 'gift_last4', 'gift_paid']) await knex.raw(`alter table orders drop column ${c}`);
  for (const c of ['gift_on', 'gift_amounts', 'gift_months']) await knex.raw(`alter table organizations drop column ${c}`);
});
