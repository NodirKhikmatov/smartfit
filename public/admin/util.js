// Pure helpers for the admin (no DOM): hash routes, paging text, deltas, chart scales. Tested in test/admin-ui.test.js.

export const ROUTES = ['dashboard', 'orders', 'cashier', 'closing', 'products', 'categories', 'sizes', 'offers', 'stats', 'profit', 'sellers', 'exports', 'transfers', 'demand', 'reviews', 'campaigns', 'qr', 'settings', 'orgs', 'malls', 'mall', 'mallstats', 'welcome'];

// '#/products?filter=low&page=2' → { route: 'products', params: { filter: 'low', page: '2' } }. Unknown routes → dashboard.
export function parseHash(hash) {
  const [path, qs = ''] = String(hash || '').replace(/^#\/?/, '').split('?');
  const route = path.split('/')[0];
  return { route: ROUTES.includes(route) ? route : 'dashboard', params: Object.fromEntries(new URLSearchParams(qs)) };
}

// Empty values are left out, so the default view has a clean '#/orders'.
export function buildHash(route, params = {}) {
  const p = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v != null && v !== false).map(([k, v]) => [k, String(v)]));
  const qs = p.toString();
  return `#/${route}${qs ? `?${qs}` : ''}`;
}

// Page number (1-based, from the hash) → API offset, and the "21–40 of 77" numbers for the footer.
export const offsetOf = (page, limit) => (Math.max(Number.parseInt(page, 10) || 1, 1) - 1) * limit;
export function pageInfo({ offset, limit, total }) {
  return {
    from: total ? offset + 1 : 0,
    to: Math.min(offset + limit, total),
    page: Math.floor(offset / limit) + 1,
    pages: Math.max(1, Math.ceil(total / limit)),
    prev: offset > 0,
    next: offset + limit < total,
  };
}

// Change against the previous period in whole percent; null when there is nothing to compare with.
export function delta(cur, prev) {
  if (!prev) return null;
  return Math.round(((cur - prev) / prev) * 100);
}

// Share in percent with one decimal below 10 (3.4%), whole above (42%); null when the base is 0.
export function share(part, whole) {
  if (!whole) return null;
  const p = (part / whole) * 100;
  return p < 10 ? Math.round(p * 10) / 10 : Math.round(p);
}

// Axis top and ticks: 0 and 3–4 more at a 1/2/2.5/5 × 10^n step, top ≥ max.
export function niceTicks(max, count = 4) {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const ticks = [];
  for (let v = 0; v < max + step * 0.999; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return ticks;
}

// 1 250 000 → '1,3' + million unit; 12 500 → '12,5' + thousand unit; below 10 000 in full. Units come from the dictionary.
export function compact(n, { k, m }) {
  const abs = Math.abs(n);
  const one = (v) => String(Math.round(v * 10) / 10).replace('.', ',');
  if (abs >= 1e6) return `${one(n / 1e6)} ${m}`;
  if (abs >= 1e4) return `${one(n / 1e3)} ${k}`;
  return new Intl.NumberFormat('ru-RU').format(n);
}

// Stock heat level of one size: 0 = sold out, 1 = running out (≤ low), 2 = fine.
export const stockLevel = (free, low = 1) => (free <= 0 ? 0 : free <= low ? 1 : 2);

// Task 64: a product photo on a white background → a cut-out. data = RGBA bytes (ImageData.data) of a w × h picture,
// changed in place. Near-white pixels joined to the picture's edge become transparent (a flood fill from every edge
// pixel, 4-neighbour), so white inside the garment (a print, a collar) stays. A picture that already has transparent
// edge pixels is left as it is. → true when anything was cleared.
export function whiteToClear(data, w, h, { min = 232, spread = 24 } = {}) {
  const white = (i) => {
    const r = data[i * 4], g = data[i * 4 + 1], b = data[i * 4 + 2];
    return data[i * 4 + 3] > 0 && r >= min && g >= min && b >= min && Math.max(r, g, b) - Math.min(r, g, b) <= spread;
  };
  const edge = [];
  for (let x = 0; x < w; x++) edge.push(x, (h - 1) * w + x);
  for (let y = 1; y < h - 1; y++) edge.push(y * w, y * w + w - 1);
  if (edge.some((i) => data[i * 4 + 3] < 250)) return false; // already a cut-out
  const seen = new Uint8Array(w * h);
  const stack = edge.filter(white);
  let n = 0;
  for (const i of stack) seen[i] = 1;
  while (stack.length) {
    const i = stack.pop();
    data[i * 4 + 3] = 0;
    n++;
    const x = i % w, y = (i - x) / w;
    for (const j of [x > 0 && i - 1, x < w - 1 && i + 1, y > 0 && i - w, y < h - 1 && i + w]) {
      if (j !== false && !seen[j] && white(j)) { seen[j] = 1; stack.push(j); }
    }
  }
  return n > 0;
}

// The opaque part of a cut-out → a first fit box for its role (shares of the picture), for the admin to drag into place:
// the centre, the shoulder (trousers: waist) line a little below the top, the hem at the bottom.
export function startBox(data, w, h, role) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (data[(y * w + x) * 4 + 3] < 128) continue;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) { x0 = 0; y0 = 0; x1 = w - 1; y1 = h - 1; }
  const r = (v) => Math.round(v * 1000) / 1000;
  const bw = (x1 - x0 + 1) / w, bh = (y1 - y0 + 1) / h, top = y0 / h;
  const ox = (x0 + x1 + 1) / 2 / w;
  const width = Math.min(bw * (role === 'bottom' ? 0.85 : 0.6), 2 * Math.min(ox, 1 - ox));
  return { ox: r(ox), oy: r(top + bh * (role === 'bottom' ? 0.03 : 0.15)), width: r(width), hem: r(Math.min(1, top + bh)) }; // a top's collar sits above its shoulders
}
