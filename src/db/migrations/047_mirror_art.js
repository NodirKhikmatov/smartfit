// Task 64: a product's own picture for the live mirror. mirror_url = a cut-out PNG (transparent background) under
// /uploads/products/; mirror_box = its fit box as JSON { ox, oy, width, hem } (shares of the picture, the shape of
// pose.js GARMENT_ART): the centre, the shoulder (trousers: waist) line, that line's width and the hem.
export async function up(knex) {
  await knex.schema.alterTable('products', (t) => {
    t.string('mirror_url');
    t.text('mirror_box');
  });
}

export async function down(knex) {
  for (const c of ['mirror_url', 'mirror_box']) await knex.raw(`alter table products drop column ${c}`);
}
