// Task 65: Telegram messages to a shop's customers. customer_profiles.news_at = when the customer said yes to shop news
// (null = no; every existing profile starts at no). campaigns = one message of an organisation (texts per language, an
// optional picture and button, who gets it, its link token for attribution, its numbers). campaign_recipients = one row
// per customer the campaign was queued for: the send state machine that survives a restart (queued → sending → sent |
// failed | skipped; a row left in "sending" by a crash is never sent again). carts / orders.campaign_id = the campaign
// whose link the customer came from (attribution, within 7 days of sending).
export async function up(knex) {
  await knex.schema.alterTable('customer_profiles', (t) => t.timestamp('news_at'));
  await knex.schema.createTable('campaigns', (t) => {
    t.increments('id');
    t.integer('organization_id').notNullable().references('organizations.id').onDelete('CASCADE');
    t.integer('store_id'); // a manager's campaign: their store's customers only; null = the whole organisation
    t.integer('created_by'); // no FK: admins are disabled, not deleted
    t.string('text_uz', 700);
    t.string('text_ru', 700);
    t.string('photo_url');
    t.string('photo_file_id', 200); // Telegram's id after the first upload, reused for the rest
    t.string('button', 10); // null | catalog | item | promo
    t.integer('button_store_id');
    t.integer('product_id');
    t.integer('promo_code_id');
    t.text('segment').notNullable(); // JSON { kind, days?, category_id?, points? }
    t.string('status', 10).notNullable().defaultTo('draft'); // draft | sending | done
    t.string('token', 32).notNullable().unique(); // the ?c= of its links
    t.integer('total').notNullable().defaultTo(0);
    t.timestamp('queued_at');
    t.timestamp('finished_at');
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.index(['organization_id', 'queued_at']);
    t.check("?? in ('draft','sending','done')", ['status'], 'campaigns_status_check');
  });
  await knex.schema.createTable('campaign_recipients', (t) => {
    t.increments('id');
    t.integer('campaign_id').notNullable().references('campaigns.id').onDelete('CASCADE');
    t.integer('profile_id').notNullable(); // no FK: "delete my data" removes the profile; the row only counts
    t.bigInteger('chat_id').notNullable();
    t.string('lang', 2).notNullable();
    t.string('state', 10).notNullable().defaultTo('queued');
    t.integer('attempts').notNullable().defaultTo(0);
    t.timestamp('next_at');
    t.timestamp('sent_at');
    t.timestamp('opted_out_at');
    t.unique(['campaign_id', 'profile_id']);
    t.index(['state', 'next_at']);
    t.check("?? in ('queued','sending','sent','failed','skipped')", ['state'], 'campaign_recipients_state_check');
  });
  await knex.schema.alterTable('carts', (t) => t.integer('campaign_id'));
  await knex.schema.alterTable('orders', (t) => {
    t.integer('campaign_id');
    t.index(['campaign_id']);
  });
}

export async function down(knex) {
  await knex.schema.dropTable('campaign_recipients');
  await knex.schema.dropTable('campaigns');
  await knex.raw('drop index if exists orders_campaign_id_index');
  for (const [t, c] of [['orders', 'campaign_id'], ['carts', 'campaign_id'], ['customer_profiles', 'news_at']]) await knex.raw(`alter table ${t} drop column ${c}`);
}
