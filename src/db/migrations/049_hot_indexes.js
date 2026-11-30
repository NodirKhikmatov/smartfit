// Audit 2026-11-30: indexes for the queries that run all the time (dashboard, day closing, exports, mall stats, the
// profile page, campaigns, sizing's fit stats, the Telegram outbox every 5 s, the points sweeps).
const INDEXES = [
  ['orders', ['store_id', 'paid_at']],
  ['orders', ['store_id', 'cancelled_at']],
  ['orders', ['phone']],
  ['orders', ['profile_id']],
  ['order_items', ['product_id']],
  ['order_returns', ['order_id']],
  ['order_returns', ['order_item_id']],
  ['points_ledger', ['organization_id', 'created_at']],
];
// The outbox query (telegram.js flushNotifications) uses this exact predicate with literals, so the planner can use it.
const NOTIFY = "create index orders_notify_open_index on orders (id) where telegram_chat_id is not null and (notified is null or notified not in ('delivered','cancelled'))";

export async function up(knex) {
  for (const [table, cols] of INDEXES) await knex.schema.alterTable(table, (t) => t.index(cols));
  await knex.raw(NOTIFY);
}

export async function down(knex) {
  await knex.raw('drop index orders_notify_open_index');
  for (const [table, cols] of INDEXES) await knex.schema.alterTable(table, (t) => t.dropIndex(cols));
}
