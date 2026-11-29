// Task 63: a mall order whose parts go to the pickup desk, for the desk tests and the route walks.
// `stores` = store ids of one mall; one unit of a product with free stock from each, checked out with pickup 'desk'.
import assert from 'node:assert/strict';

export async function freeProduct(db, store) {
  const p = await db('products as p').join('product_stock as s', 's.product_id', 'p.id').where('p.store_id', store).whereRaw('s.quantity - s.reserved > 0')
    .orderBy('p.id').first('p.id', 's.size');
  if (p) return p;
  const src = await db('products').where({ category: 'top', audience: 'adult' }).orderBy('id').first();
  const { id: _i, sku: _s, barcode: _b, created_at: _c, updated_at: _u, ...rest } = src;
  const [{ id }] = await db('products').insert({ ...rest, store_id: store }).returning('id');
  await db('product_stock').insert({ product_id: id, size: 'M', quantity: 20 });
  return { id, size: 'M' };
}

export async function deskGroup(db, call, { mallId, stores, pickup = 'desk', name = 'Malika', phone = '+998935554433' }) {
  let token = null;
  for (const store of stores) {
    const p = await freeProduct(db, store);
    const r = await call('POST', '/api/mall-cart/items', { mall_id: mallId, token, store_id: store, items: [{ product_id: p.id, size: p.size }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    token = r.body.token;
  }
  const r = await call('POST', `/api/mall-cart/${token}/checkout`, { name, phone, pickup });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const group = await db('order_groups').where({ mall_id: mallId, number: r.body.number }).first();
  const orders = await db('orders').where({ group_id: group.id }).orderBy('id');
  return { body: r.body, group, orders };
}
