// Task 10: order messages to the customer by Telegram bot (SMS later, see sms.js).
// Outbox style: orders.notified holds the last stage the customer was told about. A loop sends every order whose stage
// moved on, whatever moved it (admin, cashier, Click/Payme, expiry), so a status change never waits on or fails with Telegram.
// Linking: the order screen shows t.me/<bot>?start=<notify_token>; the bot gets "/start <token>" and stores the chat id.
import { qrSvg } from '../qr.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { smsSender } from './sms.js';
import { fittingView, dayStart, dayKey, DAY_MS, salesByMode } from '../admin/routes.js';
import { demandItems, funnelStats } from '../demand.js';
import { mallStats } from '../mall-stats.js';
import { dbTime } from '../recommend/routes.js';
import { handleProfileMessage } from '../profile.js';
import { remindExpiring } from '../cart/points.js';
import { flushDesk } from '../admin/desk.js';
import { flushCampaigns, handleCampaignCallback } from '../campaigns.js';
import { t, productName } from '../../public/shared/i18n-more.js';

const DONE = ['delivered', 'cancelled']; // nothing more to say after these
const START = /^\/start(?:@\w+)?\s+([a-f0-9]{32})$/;
const som = (n) => n.toLocaleString('ru-RU').replace(/\s/g, ' ');

// Both are needed: the token to call the API, the username to build the link. Off (null) until both are set.
export function telegramConfig(env = process.env) {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const username = env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, '');
  return token && /^\w{5,32}$/.test(username ?? '') ? { token, username } : null;
}

// What the customer's order screen shows: a button link (phone) and a QR of the same link (kiosk).
export const telegramLink = (cfg) => (notifyToken) => {
  if (!cfg) return null;
  const url = `https://t.me/${cfg.username}?start=${notifyToken}`;
  return { channel: 'telegram', url, svg: qrSvg(url) };
};

// new is split by payment, so "paid" is its own message; a refund after a cancel doesn't repeat the cancel message.
export const stageOf = (o) => (o.status === 'new' ? (o.payment_status === 'paid' ? 'paid' : 'pending') : o.status);

// statusUrl: the public status page (needs PUBLIC_URL, since the notifier has no request to take the host from).
export function message(o, statusUrl = null) {
  const head = `${o.store_name}: buyurtma №${o.number ?? o.id}`;
  const text = {
    pending: `${head} qabul qilindi. Jami: ${som(o.total)} so'm. To'lov kutilmoqda.`,
    paid: `${head} to'landi (${som(o.total)} so'm). Tez orada yig'ishni boshlaymiz.`,
    packing: `${head} yig'ilmoqda.`,
    shipping: `${head} yo'lda. Kuryer siz bilan bog'lanadi.`,
    delivered: `${head} ${o.fulfillment === 'pickup' ? 'topshirildi' : 'yetkazildi'}. Xaridingiz uchun rahmat!`,
    cancelled: `${head} bekor qilindi.${o.payment_status === 'paid' ? " To'langan pul qaytariladi." : ''}`,
  }[stageOf(o)];
  if (!statusUrl) return text;
  // Task 23 / 46: the rating, fit and review form is on the status page (sent once: the delivered stage goes out once).
  return stageOf(o) === 'delivered' ? `${text}\nKiyimlarni baholang (1–5) va o'lchami mos keldimi, shu yerda belgilang:\n${statusUrl}` : `${text}\n${statusUrl}`;
}
const statusUrl = (o, base = process.env.PUBLIC_URL) => (base && o.notify_token ? `${base.replace(/\/+$/, '')}/order/${o.notify_token}` : null);

// Sends one message per order whose stage changed since the last one. telegram/sms: (to, text) => Promise, or null.
export async function flushNotifications(db, { telegram = null, sms = null } = {}) {
  if (!telegram && !sms) return;
  const q = db('orders as o').join('stores as s', 's.id', 'o.store_id')
    .select('o.id', 'o.number', 'o.notify_token', 'o.status', 'o.payment_status', 'o.fulfillment', 'o.total', 'o.phone', 'o.telegram_chat_id', 'o.notified', 's.name as store_name')
    .whereRaw(`(o.notified is null or o.notified not in (${DONE.map((d) => `'${d}'`).join(',')}))`); // literals: matches the partial index of migration 049
  if (!sms) q.whereNotNull('o.telegram_chat_id');
  for (const o of await q) {
    const stage = stageOf(o);
    if (stage === o.notified) continue;
    const text = message(o, statusUrl(o));
    const patch = { notified: stage };
    if (telegram && o.telegram_chat_id != null) {
      try {
        await telegram(o.telegram_chat_id, text);
      } catch (err) {
        console.error(`telegram: order ${o.id} not sent:`, err.message);
        if (err.code !== 403 && err.code !== 400) continue; // network, 429, 5xx: try again next round
        patch.telegram_chat_id = null; // customer blocked the bot or the chat is gone
      }
    }
    if (sms) await sms(o.phone, text).catch((err) => console.error(`sms: order ${o.id} not sent:`, err.message));
    await db('orders').where({ id: o.id }).update(patch);
  }
}

// Fitting-room requests (task 17) → the store's staff chat (stores.telegram_chat_id), once each. Requests made while
// no chat was set are not sent later (the customer is long gone); they still show in the admin orders screen.
const FITTING_SEND_MS = 15 * 60 * 1000;
export async function flushFitting(db, telegram) {
  if (!telegram) return;
  const rows = await db('fitting_requests as f').join('stores as s', 's.id', 'f.store_id').whereNull('f.notified_at').where('f.status', 'new')
    .whereNotNull('s.telegram_chat_id').where('f.created_at', '>', dbTime(Date.now() - FITTING_SEND_MS)).orderBy('f.id')
    .select('f.id', 'f.cabin', 'f.items', 'f.created_at', 's.telegram_chat_id');
  for (const f of await fittingView(db, rows)) {
    const lines = f.items.map((i) => `• ${i.name ?? '?'} — ${i.size === 'ONE' ? 'yagona razmer' : i.size}${i.shelf_location ? ` (javon ${i.shelf_location})` : ''}`);
    try {
      await telegram(f.telegram_chat_id, [`Kabina ${f.cabin}: kiyib ko'rish uchun olib boring`, ...lines].join('\n'));
    } catch (err) {
      console.error(`telegram: fitting request ${f.id} not sent:`, err.message);
      if (err.code !== 403 && err.code !== 400) continue; // try again next round
    }
    await db('fitting_requests').where({ id: f.id }).update({ notified_at: new Date().toISOString() });
  }
}

// Low stock (task 20) → the store's staff chat, once per crossing: product_stock.low_alerted is set when a size is told
// about and cleared when it is above the store's threshold again. One message per store per round, sold-out sizes first.
const LOW_LINES = 30; // Telegram caps a message at 4096 characters
export async function flushLowStock(db, telegram) {
  if (!telegram) return;
  const free = 'ps.quantity - ps.reserved';
  const base = () => db('product_stock as ps').join('products as p', 'p.id', 'ps.product_id').join('stores as s', 's.id', 'p.store_id');
  await db('product_stock').where('low_alerted', true).whereIn('id', base().whereRaw(`${free} > s.low_stock_threshold`).select('ps.id')).update({ low_alerted: false });
  const rows = await base().where('ps.low_alerted', false).whereRaw(`${free} <= s.low_stock_threshold`).whereNotNull('s.telegram_chat_id')
    .orderBy('s.id').orderByRaw(`${free}, p.name, ps.id`)
    .select('ps.id', 'ps.size', 'p.name', 'p.sku', 's.id as store_id', 's.telegram_chat_id', db.raw(`${free} as free`));
  for (const storeId of new Set(rows.map((r) => r.store_id))) {
    const mine = rows.filter((r) => r.store_id === storeId);
    const lines = mine.slice(0, LOW_LINES).map((r) => `• ${r.name}${r.sku ? ` (${r.sku})` : ''} — ${r.size === 'ONE' ? 'yagona razmer' : r.size}: ${r.free > 0 ? `${r.free} dona qoldi` : 'tugadi'}`);
    if (mine.length > LOW_LINES) lines.push(`…va yana ${mine.length - LOW_LINES} ta`);
    try {
      await telegram(mine[0].telegram_chat_id, ['Kam qolgan kiyimlar:', ...lines].join('\n'));
    } catch (err) {
      console.error(`telegram: low-stock alert for store ${storeId} not sent:`, err.message);
      if (err.code !== 403 && err.code !== 400) continue; // try again next round
    }
    await db('product_stock').whereIn('id', mine.map((r) => r.id)).update({ low_alerted: true });
  }
}

// Task 31: "Kelganda xabar bering" → the customer's own bot chat (a private chat id is the Telegram user id), once per
// request. Outbox by state like the others, so every path that frees stock counts (admin edit, CSV, sync API, a return,
// a cancelled order or an expired cart hold): a waiting request whose size has free stock now is sent and marked; none
// is sent while the size has 0 free. 403/400 (bot blocked) → marked, no endless retries; network/5xx → next round.
export function stockAlertText(a, base = process.env.PUBLIC_URL) {
  const size = a.size === 'ONE' ? t('common.size_one', {}, a.lang) : a.size;
  const head = t('kiosk.bot.back', { store: a.store_name, name: productName(a, a.lang), size }, a.lang);
  return base ? `${head}\n${base.replace(/\/+$/, '')}/m?store=${a.store_id}&item=${a.product_id}` : head;
}
export async function flushStockAlerts(db, telegram, base = process.env.PUBLIC_URL) {
  if (!telegram) return;
  const rows = await db('stock_alerts as a').join('customer_profiles as c', 'c.id', 'a.profile_id')
    .join('products as p', 'p.id', 'a.product_id').join('stores as s', 's.id', 'a.store_id')
    .join('product_stock as ps', (j) => j.on('ps.product_id', 'a.product_id').andOn('ps.size', 'a.size'))
    .whereNull('a.notified_at').whereRaw('ps.quantity - ps.reserved > 0').orderBy('a.id').limit(100)
    .select('a.id', 'a.size', 'a.store_id', 'a.product_id', 'c.telegram_user_id', 'a.lang', 'p.name', 'p.name_ru', 's.name as store_name');
  for (const a of rows) {
    try {
      await telegram(a.telegram_user_id, stockAlertText(a, base));
    } catch (err) {
      console.error(`telegram: stock alert ${a.id} not sent:`, err.message);
      if (err.code !== 403 && err.code !== 400) continue; // try again next round
    }
    await db('stock_alerts').where({ id: a.id }).whereNull('notified_at').update({ notified_at: new Date().toISOString() });
  }
}

// Landing-page demo requests (task 22) → the product owner's chat (TELEGRAM_OWNER_CHAT_ID). Outbox like the others:
// without a chat id nothing is sent or marked, so requests wait until it is set; they also show in the super-admin.
export async function flushDemoRequests(db, telegram, chatId = process.env.TELEGRAM_OWNER_CHAT_ID?.trim()) {
  if (!telegram || !/^-?\d{1,15}$/.test(chatId ?? '')) return;
  for (const d of await db('demo_requests').whereNull('notified_at').orderBy('id').limit(20)) {
    const lines = [`Demo so'rovi #${d.id}: ${d.company}`, `${d.name}, ${d.phone}`, [d.city, d.stores && `${d.stores} ta do'kon`].filter(Boolean).join(', '), d.message].filter(Boolean);
    try {
      await telegram(Number(chatId), lines.join('\n'));
    } catch (err) {
      console.error(`telegram: demo request ${d.id} not sent:`, err.message);
      if (err.code !== 403 && err.code !== 400) continue; // try again next round
    }
    await db('demo_requests').where({ id: d.id }).update({ notified_at: new Date().toISOString() });
  }
}

// Task 24: the weekly owner report, Monday 09:00 Tashkent, to stores.report_chat_id. Outbox like the others:
// stores.report_week holds the Monday of the last report sent, so each week goes once; a network error retries next
// round; without a chat id nothing is sent or marked. Only the newest due week is ever sent (no backlog).
const WEEK_MS = 7 * DAY_MS;
const TZ_MS = 5 * 60 * 60 * 1000; // Asia/Tashkent is UTC+5 all year (no DST)
// The Monday (Tashkent date, YYYY-MM-DD) of the newest report that is due at `now`.
export function reportWeek(now = Date.now()) {
  const local = new Date(now + TZ_MS);
  const monday = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - ((local.getUTCDay() + 6) % 7));
  const key = (ms) => new Date(ms).toISOString().slice(0, 10);
  return now >= Date.parse(`${key(monday)}T09:00:00+05:00`) ? key(monday) : key(monday - WEEK_MS);
}

const sizeText = (size) => (size === 'ONE' ? 'yagona razmer' : size);
const ddmm = (ms) => new Date(ms + TZ_MS).toISOString().slice(5, 10).split('-').reverse().join('.');
// The text for the 7 days before `week` (its Monday 00:00): sales, conversion, top items, missed demand top 5, low stock.
export async function weeklyReport(db, store, week) {
  const to = dayStart(week), from = to - WEEK_MS;
  const iso = (ms) => new Date(ms).toISOString();
  const paid = () => db('orders as o').where('o.store_id', store.id).where('o.payment_status', 'paid').whereNot('o.status', 'cancelled')
    .where('o.paid_at', '>=', iso(from)).where('o.paid_at', '<', iso(to));
  const [{ n, revenue }] = await paid().count({ n: '*' }).sum({ revenue: 'o.total' });
  const by = await salesByMode(db, paid());
  const top = await paid().join('order_items as i', 'i.order_id', 'o.id').join('products as p', 'p.id', 'i.product_id')
    .groupBy('i.product_id', 'p.name').select('p.name').sum({ units: 'i.quantity' })
    .orderBy([{ column: 'units', order: 'desc' }, { column: 'i.product_id' }]).limit(3);
  const scope = (q, col) => q.where(col, store.id);
  const { total: f } = await funnelStats(db, scope, { from, to });
  const missed = await demandItems(db, scope, { from, to, limit: 5, waiting: false });
  const free = 'ps.quantity - ps.reserved';
  const low = await db('product_stock as ps').join('products as p', 'p.id', 'ps.product_id').where('p.store_id', store.id)
    .whereRaw(`${free} <= ?`, [store.low_stock_threshold]).orderByRaw(`${free}, p.name, ps.id`).select('p.name', 'ps.size', db.raw(`${free} as free`));
  const list = (rows, line, none) => (rows.length ? rows.map(line) : [`• ${none}`]);
  return [
    `${store.name}: haftalik hisobot, ${ddmm(from)}–${ddmm(to - 1)}`,
    `Savdo: ${Number(n)} ta buyurtma, ${som(Number(revenue ?? 0))} so'm`,
    `Obraz: ${by.outfit.orders} ta, alohida kiyim: ${by.single.orders} ta, katalog: ${by.other.orders} ta`,
    f.start ? `Konversiya: ${Math.round((f.order / f.start) * 100)}% (${f.start} ta tashrifdan ${f.order} ta buyurtma)` : "Konversiya: tashriflar bo'lmadi",
    '', 'Eng ko\'p sotilgan:', ...list(top, (x) => `• ${x.name} — ${Number(x.units)} dona`, "yo'q"),
    '', 'Talab bor, lekin qolmagan (top 5):', ...list(missed, (x) => `• ${x.name} — ${sizeText(x.size)}: ${x.missed} marta`, "yo'q"),
    '', `Kam qolgan o'lchamlar: ${low.length} ta`, ...low.slice(0, 5).map((x) => `• ${x.name} — ${sizeText(x.size)}: ${Number(x.free) > 0 ? `${x.free} dona qoldi` : 'tugadi'}`),
  ].join('\n');
}

export async function flushWeeklyReport(db, telegram, now = Date.now()) {
  if (!telegram) return;
  const week = reportWeek(now);
  const due = await db('stores').whereNotNull('report_chat_id').where((w) => w.whereNull('report_week').orWhere('report_week', '<', week))
    .orderBy('id').select('id', 'name', 'report_chat_id', 'low_stock_threshold');
  for (const s of due) {
    try {
      await telegram(s.report_chat_id, await weeklyReport(db, s, week));
    } catch (err) {
      console.error(`telegram: weekly report for store ${s.id} not sent:`, err.message);
      if (err.code !== 403 && err.code !== 400) continue; // network, 429, 5xx, a failed query: try again next round
    }
    await db('stores').where({ id: s.id }).update({ report_week: week });
  }
}

// Task 53: the mall admin's weekly digest, Monday 09:00 Tashkent, to malls.report_chat_id; the same outbox rules as the
// shop report above (malls.report_week, retries, no backlog). Counts only, as on the analytics page.
export async function mallDigest(db, mall, week) {
  const to = dayStart(week) - DAY_MS, from = to - 6 * DAY_MS;
  const keys = Array.from({ length: 7 }, (_, i) => dayKey(from + i * DAY_MS));
  const prev = { from: dayKey(from - 7 * DAY_MS), to: dayKey(from - DAY_MS) };
  const s = await mallStats(db, mall.id, { from: keys[0], to: keys[6], days: 7, keys, prev });
  const T = s.totals, P = s.prev_totals;
  const vs = (cur, old) => (old ? ` (${cur >= old ? '+' : '−'}${Math.round((Math.abs(cur - old) / old) * 100)}%)` : '');
  const list = (rows, line) => (rows.length ? rows.map(line) : ["• yo'q"]);
  const shops = s.shops.filter((x) => x.opens).slice(0, 3);
  return [
    `${mall.name}: haftalik tahlil, ${ddmm(from)}–${ddmm(to)}`,
    `Tashriflar: ${T.visits}${vs(T.visits, P.visits)} — kiosk ${T.kiosk_visits}, telefon ${T.phone_visits}`,
    `Qidiruvlar: ${T.searches}, markazda yo'q: ${T.nothing}`,
    `Do'kon sahifasi ochildi: ${T.shop_opens}, xaritada: ${T.pin_opens}`,
    `Aksiyalar: ${T.offer_shown} ko'rildi, ${T.offer_tapped} bosildi`,
    `Butun markazdan obraz: ${T.outfits} (savatga: ${T.outfits_cart})`,
    `SM buyurtmalari: ${T.groups}, do'konlar buyurtmalari: ${T.orders}${vs(T.orders, P.orders)}`,
    '', "Ko'p qidirilgan:", ...list(s.words.slice(0, 5), (w) => `• ${w.word} — ${w.n}`),
    '', "Markazda yo'q:", ...list(s.nothing.slice(0, 5), (w) => `• ${w.word} — ${w.n}`),
    '', "Ko'p ochilgan do'konlar:", ...list(shops, (x) => `• ${x.name} — ${x.opens}`),
  ].join('\n');
}

export async function flushMallReport(db, telegram, now = Date.now()) {
  if (!telegram) return; // off without the bot
  const week = reportWeek(now);
  const due = await db('malls').whereNotNull('report_chat_id').where((w) => w.whereNull('report_week').orWhere('report_week', '<', week)).orderBy('id').select('id', 'name', 'report_chat_id');
  for (const m of due) {
    try {
      await telegram(m.report_chat_id, await mallDigest(db, m, week));
    } catch (err) {
      console.error(`telegram: weekly digest for mall ${m.id} not sent:`, err.message);
      if (err.code !== 403 && err.code !== 400) continue; // network, 429, 5xx, a failed query: try again next round
    }
    await db('malls').where({ id: m.id }).update({ report_week: week });
  }
}

// "/start <token>" from the order link → the order's messages go to this chat. The first chat to link keeps it.
// Profile deep links, shared contacts, /delete and /profile (task 27) go to src/profile.js first.
export async function handleUpdate(db, update, send, opts) {
  if (update?.callback_query) return handleCampaignCallback(db, update.callback_query, opts?.api); // task 65: "Xabarlar kerak emas"
  const m = update?.message;
  if (m?.chat?.type !== 'private') return;
  if (await handleProfileMessage(db, m, send, opts)) return;
  if (typeof m.text !== 'string') return;
  const token = START.exec(m.text.trim())?.[1];
  const chat = m.chat.id;
  if (!token) return send(chat, "Salom! Buyurtmani kuzatish uchun buyurtma ekranidagi Telegram tugmasini bosing yoki QR kodni skanerlang.");
  const n = await db('orders').where({ notify_token: token })
    .where((w) => w.whereNull('telegram_chat_id').orWhere('telegram_chat_id', chat))
    .update({ telegram_chat_id: chat, notified: null }); // null = (re)send the current status
  if (!n) return send(chat, 'Buyurtma topilmadi yoki boshqa Telegram hisobiga ulangan.');
}

// Bot API call; errors carry Telegram's error_code (403 = blocked by the user) and, on 429, its retry_after (seconds).
// A Blob in the body (task 65: a campaign's picture) goes as multipart; objects in it as JSON. Messages never contain the token.
// TELEGRAM_API_BASE (task 65): another Bot API host, for a local fake bot in testing; unset = Telegram's own.
export const telegramApi = (token, fetchFn = fetch, base = process.env.TELEGRAM_API_BASE?.trim() || 'https://api.telegram.org') => async (method, body, timeoutMs = 10_000) => {
  const multipart = Object.values(body ?? {}).some((v) => v instanceof Blob);
  const form = multipart && new FormData();
  if (form) for (const [k, v] of Object.entries(body)) form.append(k, v instanceof Blob ? v : typeof v === 'object' ? JSON.stringify(v) : String(v), ...(v instanceof Blob ? ['photo'] : []));
  const res = await fetchFn(`${base.replace(/\/+$/, '')}/bot${token}/${method}`, {
    method: 'POST', ...(form ? { body: form } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw Object.assign(new Error(`${method} failed: ${data.error_code ?? res.status}`), { code: data.error_code ?? res.status, retry: data.parameters?.retry_after });
  return data.result;
};

// shortcut: long polling (getUpdates) and an in-process outbox need exactly one app instance; switch to a webhook
// (setWebhook + secret_token) and a DB lock on the outbox if the app ever runs as several instances.
export function startNotifications(db, { telegram = telegramConfig(), sms = smsSender(), everyMs = 5000 } = {}) {
  const api = telegram && telegramApi(telegram.token);
  const send = api && ((chat_id, text, extra) => api('sendMessage', { chat_id, text, ...extra })); // extra: reply_markup
  if (!send && !sms) return console.log('Notifications off: set TELEGRAM_BOT_TOKEN and TELEGRAM_BOT_USERNAME to enable');
  let busy = false, lowAt = 0;
  const flush = async () => {
    if (busy) return; // a slow round is still sending; never send the same stage twice
    busy = true;
    await flushNotifications(db, { telegram: send, sms }).catch((err) => console.error('notify failed:', err.message));
    await flushFitting(db, send).catch((err) => console.error('fitting notify failed:', err.message));
    if (Date.now() >= lowAt) { // it reads every stock row, so once a minute is plenty for a staff alert
      lowAt = Date.now() + 60_000;
      await flushLowStock(db, send).catch((err) => console.error('low-stock notify failed:', err.message));
    }
    await flushStockAlerts(db, send).catch((err) => console.error('stock alert notify failed:', err.message));
    await flushDemoRequests(db, send).catch((err) => console.error('demo request notify failed:', err.message));
    await flushWeeklyReport(db, send).catch((err) => console.error('weekly report failed:', err.message));
    await flushMallReport(db, send).catch((err) => console.error('mall digest failed:', err.message)); // task 53
    await flushDesk(db, send).catch((err) => console.error('desk notify failed:', err.message)); // task 63
    busy = false;
  };
  setInterval(flush, everyMs).unref();
  // Task 39: the expiry reminder replays the ledger per customer, so every 10 min and in its own loop: a long pass
  // never holds up order messages.
  let reminding = false;
  setInterval(async () => {
    if (reminding) return;
    reminding = true;
    await remindExpiring(db, send).catch((err) => console.error('points reminder failed:', err.message));
    reminding = false;
  }, 10 * 60_000).unref();
  if (!api) return;
  // Task 65: campaigns in their own loop, once a second (RATE messages a tick), so a long one never holds up order messages.
  let sending = false;
  setInterval(async () => {
    if (sending) return;
    sending = true;
    await flushCampaigns(db, api).catch((err) => console.error('campaign send failed:', err.message));
    sending = false;
  }, 1000).unref();
  (async () => {
    let offset = 0;
    for (;;) {
      try {
        const updates = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, 35_000);
        for (const u of updates) {
          offset = u.update_id + 1;
          await handleUpdate(db, u, send, { api }).catch((err) => console.error('telegram update failed:', err.message));
        }
        if (updates.length) flush(); // answer a fresh link at once
      } catch (err) {
        console.error('telegram poll failed:', err.message);
        await sleep(5000);
      }
    }
  })();
}
