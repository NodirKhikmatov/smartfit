// Task 63: a mall pickup desk. malls.desk_* = the desk's switch, name, floor and pin on that floor's plan (task 44) and
// how many days bags wait before each shop is told to take its part back (default 3). New `desk` admin role: one mall,
// like `mall` (no store, no organisation), so it joins the admins / admin_invites CHECKs the way 024 added `mall`.
// order_groups.pickup = 'shops' (task 38, each shop's own counter) or 'desk'; pickup_code = 6 digits the desk types
// when the customer's QR can't be scanned; ready_at = every part is at the desk; ready_notified = the one message went
// out; handed_at / handed_by = handed over (once); back_at = the bags waited too long and each shop must take its part back (back_notified: its message went out).
// orders.desk = this shop order goes to the desk; desk_sent_at = the shop handed its bag over; desk_received_at = the
// desk took it; desk_back_at = the shop was told to take it back.
export const config = { transaction: false };

const isPg = (knex) => knex.client.config.client === 'pg';
const ADMIN_BASE = "(role = 'super' and store_id is null and organization_id is null) or (role = 'owner' and organization_id is not null) or (role in ('manager','staff') and store_id is not null and organization_id is not null)";
const INVITE_BASE = "(role in ('owner','manager','staff') and (role = 'owner' or store_id is not null) and organization_id is not null)";
const MALL = (roles) => `(${roles} and mall_id is not null and store_id is null and organization_id is null)`;
const OLD_ROLE = "role = 'mall'", NEW_ROLE = "role in ('mall','desk')";
const CHECKS = [['admins', 'admins_role_check', ADMIN_BASE], ['admin_invites', 'admin_invites_role_check', INVITE_BASE]];

async function withFksOff(knex, fn) {
  if (isPg(knex)) return knex.transaction(fn);
  await knex.raw('pragma foreign_keys = off');
  try {
    await knex.transaction(fn);
    const broken = await knex.raw('pragma foreign_key_check');
    if (broken.length) throw new Error(`foreign key check failed: ${JSON.stringify(broken.slice(0, 3))}`);
  } finally {
    await knex.raw('pragma foreign_keys = on');
  }
}
// Postgres swaps the CHECK in place; SQLite recreates the table from its own CREATE text with the role list replaced.
async function swap(trx, [table, name, base], from, to) {
  if (isPg(trx)) {
    await trx.raw(`alter table ${table} drop constraint ${name}`);
    return trx.raw(`alter table ${table} add constraint ${name} check (${base} or ${MALL(to)})`);
  }
  const rows = await trx.raw('select type, sql from sqlite_master where tbl_name = ? and sql is not null', [table]);
  const create = rows.find((r) => r.type === 'table').sql;
  const old = MALL(from);
  if (!create.includes(old)) throw new Error(`${table}: ${name} is not the expected one`);
  await trx.raw(create.replace(old, MALL(to)).replace(/^CREATE TABLE [`"]?\w+[`"]?/, `CREATE TABLE ${table}_v2`));
  await trx.raw(`insert into ${table}_v2 select * from ${table}`);
  await trx.raw(`drop table ${table}`);
  await trx.raw(`alter table ${table}_v2 rename to ${table}`);
  for (const r of rows.filter((x) => x.type === 'index')) await trx.raw(r.sql);
}

export async function up(knex) {
  await knex.schema.alterTable('malls', (t) => {
    t.boolean('desk_on').notNullable().defaultTo(false);
    t.string('desk_name', 80);
    t.integer('desk_floor_id'); // mall_floors.id (no FK, like the other mall columns); a pin needs that floor's plan
    t.integer('desk_x'); // hundredths of a percent of the plan, like stores.map_x
    t.integer('desk_y');
    t.integer('desk_days').notNullable().defaultTo(3);
  });
  await knex.schema.alterTable('order_groups', (t) => {
    t.string('pickup', 8).notNullable().defaultTo('shops');
    t.string('pickup_code', 6);
    t.timestamp('ready_at');
    t.boolean('ready_notified').notNullable().defaultTo(false);
    t.timestamp('handed_at');
    t.integer('handed_by');
    t.timestamp('back_at');
    t.boolean('back_notified').notNullable().defaultTo(false);
  });
  await knex.schema.alterTable('orders', (t) => {
    t.boolean('desk').notNullable().defaultTo(false);
    t.timestamp('desk_sent_at');
    t.timestamp('desk_received_at');
    t.timestamp('desk_back_at');
  });
  await withFksOff(knex, async (trx) => {
    for (const c of CHECKS) await swap(trx, c, OLD_ROLE, NEW_ROLE);
  });
}

export async function down(knex) {
  // Desk accounts can't exist before 046. Deleted with foreign keys on, so their audit rows keep the email.
  await knex.transaction(async (trx) => {
    await trx('admin_invites').where({ role: 'desk' }).del();
    await trx('admins').where({ role: 'desk' }).del();
  });
  await withFksOff(knex, async (trx) => {
    for (const c of CHECKS) await swap(trx, c, NEW_ROLE, OLD_ROLE);
  });
  for (const c of ['desk', 'desk_sent_at', 'desk_received_at', 'desk_back_at']) await knex.raw(`alter table orders drop column ${c}`);
  for (const c of ['pickup', 'pickup_code', 'ready_at', 'ready_notified', 'handed_at', 'handed_by', 'back_at', 'back_notified']) await knex.raw(`alter table order_groups drop column ${c}`);
  for (const c of ['desk_on', 'desk_name', 'desk_floor_id', 'desk_x', 'desk_y', 'desk_days']) await knex.raw(`alter table malls drop column ${c}`);
}
