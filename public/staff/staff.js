// Staff app (task 28): the shop floor's phone. One poll of GET /api/admin/staff every few seconds: fitting-room requests
// (accept → brought), paid orders to collect with a pick list by shelf, sizes running low and kiosks gone quiet.
// A new request rings and vibrates. Same login and token as admin; the staff role can reach only these routes.
import { t, fmt, initLang, langSwitch, getLang, productName, colorName } from '/shared/i18n-more.js';
import { icon, toast, confirmDialog, printGift, svgNode } from '/shared/ui.js';

export const POLL_MS = 5000;
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter((k) => k != null && k !== false));
  return n;
};
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};
let me = null, data = null, seen = null, timer = 0, tab = 'fitting', audio = null;

async function call(path, opts = {}) {
  let res;
  try {
    res = await fetch('/api/admin' + path, {
      method: opts.method || 'GET',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + store.get('sfToken'), 'accept-language': getLang() },
      body: opts.body && JSON.stringify(opts.body),
    });
  } catch {
    throw Object.assign(new Error(t('adm.offline')), { offline: true });
  }
  if (res.status === 401 && !path.startsWith('/login')) { store.set('sfToken', null); show(); throw new Error(t('adm.relogin')); }
  const body = res.status === 204 ? null : await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || t('common.error')), { status: res.status, code: body.code });
  return body;
}

async function show() {
  clearTimeout(timer);
  me = null;
  seen = null;
  if (store.get('sfToken')) { try { me = await call('/me'); } catch {} }
  $('login').hidden = !!me;
  $('app').hidden = !me;
  stopCam();
  current = detail = null;
  sessions = [];
  $('stockSession').hidden = $('sessionForm').hidden = true;
  $('stockHome').hidden = false;
  if (!me) return $('login').email.focus();
  // Task 54: the organisation requires two-step login and this account has none yet: set it up on the account page first.
  if (me.two_step?.setup) return location.assign('/admin/#/settings?tab=account');
  // Task 63: the mall's pickup desk has only its board here.
  $('tabs').hidden = me.role === 'desk';
  $('deskBoard').hidden = me.role !== 'desk';
  if (me.role === 'desk') $('sound').hidden = true; // nothing rings on the desk board
  for (const sct of document.querySelectorAll('[data-section]')) if (me.role === 'desk') sct.hidden = true;
  if (me.role === 'desk') return deskPoll();
  renderStock();
  $('salesBody').replaceChildren(); // another person may have signed in
  if (tab === 'sales') loadSales();
  poll();
}

$('login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  $('loginError').textContent = '';
  try {
    const r = ticket ? await call('/login/code', { method: 'POST', body: { ticket, code: f.code.value } })
      : await call('/login', { method: 'POST', body: { email: f.email.value, password: f.password.value } });
    f.password.value = '';
    if (r.two_step) {
      loginStep(true);
      ticket = r.ticket;
      return;
    }
    store.set('sfToken', r.token);
    if (ticket) loginStep(false);
    show();
  } catch (err) {
    if (err.code === 'login_again') loginStep(false); // the 5 minutes for the code ran out
    $('loginError').textContent = err.message;
  }
});
// Task 54: the second step (authenticator code or a recovery code) when the account has two-step login on.
let ticket = null;
function loginStep(code) {
  const f = $('login');
  $('loginEmail').hidden = $('loginPass').hidden = code;
  f.email.required = f.password.required = !code;
  $('loginCode').hidden = $('loginBack').hidden = !code;
  f.code.required = code;
  f.code.value = '';
  if (!code) ticket = null;
  (code ? f.code : f.email).focus();
}
$('loginBack').onclick = () => {
  $('loginError').textContent = '';
  loginStep(false);
};
$('logout').onclick = () => { store.set('sfToken', null); show(); };

// ---------- Polling. Hidden tabs keep polling (a phone in a pocket should still ring); a returning tab polls at once.
async function poll() {
  clearTimeout(timer);
  if (!me) return;
  try {
    const d = await call('/staff');
    $('offline').hidden = true;
    ringOnNew(d);
    data = d;
    render();
    if (queue().length) flush(); // task 47: scans waiting since the network dropped
  } catch (err) {
    if (!me) return;
    if (err.offline) $('offline').hidden = false;
    else toast(err.message, { tone: 'danger' });
  }
  if (me) timer = setTimeout(poll, POLL_MS);
}
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && me && (me.role === 'desk' ? deskPoll() : poll()));

// ---------- Sound and vibration. Browsers allow both only after a tap on the page, hence the one-time button.
const unlock = () => {
  if (!audio) try { audio = new AudioContext(); } catch {}
  audio?.resume?.();
  $('sound').hidden = true;
};
document.addEventListener('pointerdown', unlock, { capture: true, passive: true });
$('soundOn').onclick = () => { unlock(); ring(); };
function ring() {
  navigator.vibrate?.([200, 100, 200]);
  if (!audio) return;
  for (const at of [0, 0.3]) { // two short beeps
    const o = audio.createOscillator(), g = audio.createGain(), t0 = audio.currentTime + at;
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.3, t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.25);
    o.connect(g).connect(audio.destination);
    o.start(t0);
    o.stop(t0 + 0.26);
  }
}
// New since the last poll: a fitting request, or a paid order nobody has started. The first poll only remembers.
function ringOnNew(d) {
  const keys = [...d.fitting.map((f) => `f${f.id}`), ...d.orders.filter((o) => o.status === 'new').map((o) => `o${o.id}`)];
  const fresh = seen ? keys.filter((k) => !seen.has(k)) : [];
  seen = new Set(keys);
  if (!fresh.length) return;
  ring();
  toast(t(fresh.some((k) => k[0] === 'f') ? 'staff.new_fitting' : 'staff.new_order'));
}

// ---------- Tabs
$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  tab = b.dataset.tab;
  if (tab === 'low') loadSessions();
  else stopCam();
  if (tab === 'sales') loadSales();
  if (tab === 'gift') loadGift();
  render();
});

// ---------- Render. Re-drawn on every poll, so the focused button (by its data-key) gets focus back.
const many = () => (data?.stores.length ?? 0) > 1;
const storeOf = (x) => (many() ? x.store_name : null);
const waited = (iso) => fmt.countdown(Date.now() - Date.parse(iso)); // m:ss since then
const count = (id, n) => { $(id).hidden = !n; $(id).textContent = n; };

function render() {
  if (!data) return;
  const focused = document.activeElement?.dataset?.key;
  for (const b of $('tabs').querySelectorAll('[data-tab]')) b.setAttribute('aria-pressed', String(b.dataset.tab === tab));
  for (const s of document.querySelectorAll('[data-section]')) s.hidden = s.id !== tab;
  count('nFitting', data.fitting.length);
  count('nOrders', data.orders.length);
  count('nPay', data.pending.length);
  count('nLow', data.low.total);
  $('kiosks').replaceChildren(...data.kiosks.map((k) => el('p', { className: 'notice danger' }, icon('alert'),
    el('span', { textContent: t('staff.kiosk_off', { name: t('adm.dash.kiosk_name', { id: k.id }), at: fmt.dateTime(k.last_seen_at) }) }))));
  $('fitList').replaceChildren(...(data.fitting.length ? data.fitting.map(fittingCard) : [empty('staff.fit.empty', 'staff.fit.empty_text')]));
  $('payList').replaceChildren(...(data.pending.length ? data.pending.map(payCard) : [empty('staff.pay.empty', 'staff.pay.empty_text')]));
  $('orderList').replaceChildren(...(data.orders.length ? data.orders.map(orderCard) : [empty('staff.orders.empty', 'staff.orders.empty_text')]));
  $('lowList').replaceChildren(data.low.items.length ? lowList(data.low) : empty('staff.low.empty', 'staff.low.empty_text'));
  $('statsBody').replaceChildren(...stats(data.stats));
  renderIncoming();
  if (focused) document.querySelector(`[data-key="${focused}"]`)?.focus();
}

const empty = (title, text) => el('div', { className: 'empty' }, icon('check'), el('h3', { textContent: t(title) }), el('p', { textContent: t(text) }));
const sizeText = (s) => (s === 'ONE' ? t('common.size_one') : s);
const pick = (i) => el('li', {},
  el('span', { className: 'shelf', textContent: i.shelf_location || '—' }),
  el('span', { className: 'what' }, el('strong', { textContent: productName(i) }), el('span', { className: 'muted', textContent: ` · ${colorName(i.color)}` })),
  el('span', { className: 'size', textContent: i.quantity > 1 ? `${sizeText(i.size)} × ${i.quantity}` : sizeText(i.size) }));

function fittingCard(f) {
  const who = f.accepted_at && (f.mine ? t('staff.fit.mine') : t('staff.fit.taken', { who: f.accepted_email?.split('@')[0] ?? '—' }));
  return el('article', { className: `card req${f.mine ? ' mine' : ''}` },
    el('header', {}, el('h3', { textContent: t('adm.fit.cabin', { cabin: f.cabin }) }),
      el('span', { className: `badge ${f.accepted_at ? 'ok' : 'warn'}`, textContent: t('staff.waiting', { t: waited(f.created_at) }) })),
    storeOf(f) && el('p', { className: 'muted', textContent: storeOf(f) }),
    el('ul', { className: 'picks' }, ...f.items.map((i) => pick({ ...i, quantity: 1 }))),
    who && el('p', { className: 'muted who', textContent: who }),
    el('div', { className: 'actions' }, f.accepted_at
      ? act(`fd${f.id}`, t('adm.fit.done'), () => call(`/fitting/${f.id}/done`, { method: 'POST' }), t('staff.fit.done_toast', { cabin: f.cabin }), !f.mine)
      : act(`fa${f.id}`, t('staff.fit.accept'), () => call(`/fitting/${f.id}/accept`, { method: 'POST' }), t('staff.fit.accept_toast', { cabin: f.cabin }))));
}

// Labels for the server's allowed next steps: a pickup order's "delivered" is "handed to the customer".
const handed = (o, s) => s === 'delivered' && o.fulfillment === 'pickup';
const stepLabel = (o, s) => t(handed(o, s) ? 'adm.step.handed' : `adm.step.${s}`);
const statusLabel = (o, s) => t(handed(o, s) ? 'adm.status.handed' : `adm.status.${s}`);
// Task 63: a mall desk order: the shop packs it and hands the bag to the mall's pickup desk (not to the customer).
// Told to take it back (not collected in time): it is an ordinary pickup here again.
const deskStep = (o) => (o.desk && !o.desk_sent_at && !o.desk_back_at && ['new', 'packing'].includes(o.status)
  ? [act(`d${o.id}`, t('staff.desk.send'), () => call(`/orders/${o.id}/desk`, { method: 'POST' }), t('staff.desk.sent', { n: o.number }))] : []);
function orderCard(o) {
  return el('article', { className: 'card req' },
    el('header', {}, el('h3', { textContent: `№ ${o.number}` }), el('span', { className: `badge ${o.status === 'new' ? 'warn' : 'ok'}`, textContent: t(`adm.status.${o.status}`) })),
    el('p', { className: 'muted', textContent: [o.customer_name, t(o.fulfillment === 'pickup' ? 'adm.orders.pickup' : 'adm.orders.delivery'), o.instalment_months && t('adm.order.instalment_short', { n: o.instalment_months }), o.group_number && t('adm.order.mall_group', { n: o.group_number }), storeOf(o)].filter(Boolean).join(' · ') }),
    o.desk && el('p', { className: `notice${o.desk_back_at ? ' warn' : ''}`, textContent: t(o.desk_back_at ? 'staff.desk.back' : 'staff.desk.for_desk') }),
    el('ul', { className: 'picks' }, ...o.items.map(pick)),
    el('div', { className: 'actions' }, ...deskStep(o), ...o.next.map((s, i) => act(`o${o.id}${s}`, stepLabel(o, s),
      () => call(`/orders/${o.id}/status`, { method: 'POST', body: { status: s } }), t('staff.order_toast', { n: o.number, status: statusLabel(o, s) }), i > 0 || deskStep(o).length > 0))));
}

// Task 51: an order waiting at the till. The customer pays; staff say how (an instalment order only by instalment).
function payCard(o) {
  const pay = (m, secondary) => act(`p${o.id}${m}`, t(`adm.paid_with.${m}`), () => call(`/orders/${o.id}/pay`, { method: 'POST', body: { method: m } }),
    t('staff.pay.done', { n: o.number, method: t(`adm.method.${m}`) }), secondary);
  return el('article', { className: 'card req' },
    el('header', {}, el('h3', { textContent: `№ ${o.number}` }), el('span', { className: 'badge warn', textContent: t('staff.pay.left', { t: fmt.countdown(o.pay_ms) }) })),
    el('p', { className: 'muted', textContent: [o.customer_name, t(o.fulfillment === 'pickup' ? 'adm.orders.pickup' : 'adm.orders.delivery'), o.payment_method !== 'cashier' && t('staff.pay.online', { m: t(`adm.method.${o.payment_method}`) }), o.group_number && t('adm.order.mall_group', { n: o.group_number }), storeOf(o)].filter(Boolean).join(' · ') }),
    el('ul', { className: 'picks' }, ...o.items.map(pick)),
    o.gift_paid > 0 && el('p', { className: 'muted', textContent: `${t('common.gift_paid', { last4: o.gift_last4 })}: −${fmt.som(o.gift_paid)}` }),
    el('p', { className: 'pay-sum' }, el('span', { textContent: t('adm.receipt.total') }), el('strong', { textContent: fmt.som(o.total) })),
    o.instalment_months && el('p', { className: 'muted', textContent: t('staff.pay.instalment', { n: o.instalment_months, sum: fmt.som(o.instalment_monthly) }) }),
    el('div', { className: 'actions' }, ...(o.instalment_months ? [pay('instalment')] : [pay('cash'), pay('card', true)]),
      // Task 62: a gift card pays first (one per order, cashier orders only); the rest is then paid as usual.
      !o.instalment_months && o.payment_method === 'cashier' && !o.gift_last4 && giftPayBtn(o)));
}
function giftPayBtn(o) {
  const b = el('button', { type: 'button', className: 'ghost' }, icon('gift'), el('span', { textContent: t('staff.gift.pay') }));
  b.dataset.key = `g${o.id}`;
  b.onclick = () => {
    giftPaying = o;
    $('giftPayForm').reset();
    $('giftPayError').textContent = '';
    $('giftPayTitle').textContent = t('staff.gift.pay_title', { n: o.number });
    $('giftPayDlg').showModal();
  };
  return b;
}
let giftPaying = null;
$('giftPayCancel').onclick = () => $('giftPayDlg').close();
$('giftPayForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target, o = giftPaying;
  $('giftPayError').textContent = '';
  if (!f.code.value.trim()) return f.code.focus();
  $('giftPayGo').disabled = true;
  try {
    const r = await call(`/orders/${o.id}/gift`, { method: 'POST', body: { code: f.code.value } });
    $('giftPayDlg').close();
    toast(t('staff.gift.paid', { n: o.number, sum: fmt.som(r.gift.amount), left: fmt.som(r.order.total) }));
    poll();
  } catch (err) {
    $('giftPayError').textContent = err.message;
  } finally {
    $('giftPayGo').disabled = false;
  }
});

// ---------- Task 62: selling a gift card. The amounts and validity are the organisation's; the code comes back once.
let giftOpts = null, giftAmount = null, giftSold = null;
async function loadGift() {
  const f = $('giftForm'), stores = data?.stores ?? [];
  $('giftStoreWrap').hidden = stores.length < 2;
  if (stores.length > 1 && f.store.options.length !== stores.length) f.store.replaceChildren(...stores.map((x) => el('option', { value: x.id, textContent: x.name })));
  $('giftError').textContent = '';
  try {
    giftOpts = await call(`/gift-cards/options${stores.length > 1 ? `?store_id=${f.store.value}` : ''}`);
  } catch (err) {
    giftOpts = null;
    return giftNote(err.message);
  }
  giftNote(!giftOpts.on ? t('staff.gift.off') : !giftOpts.plan ? t('staff.gift.plan_off') : '');
  if (!giftOpts.amounts.includes(giftAmount)) giftAmount = giftOpts.amounts[0];
  $('giftAmounts').replaceChildren(...giftOpts.amounts.map((a) => {
    const b = el('button', { type: 'button', className: 'chip', textContent: fmt.som(a), onclick: () => { giftAmount = a; loadGiftChips(); } });
    b.dataset.amount = a;
    return b;
  }));
  loadGiftChips();
  $('giftValid').textContent = t('staff.gift.valid', { n: giftOpts.months });
}
const loadGiftChips = () => $('giftAmounts').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.amount) === giftAmount)));
function giftNote(text) {
  $('giftOff').hidden = !text;
  $('giftOff').querySelector('span').textContent = text;
  $('giftForm').hidden = Boolean(text) || Boolean(giftSold);
  $('giftSold').hidden = !giftSold;
}
$('giftForm').store.onchange = loadGift;
async function sellGift(paidWith) {
  const f = $('giftForm'), stores = data?.stores ?? [];
  $('giftError').textContent = '';
  if (!(await confirmDialog({ title: t('staff.gift.confirm', { sum: fmt.som(giftAmount) }), text: t(`staff.gift_confirm.${paidWith}`), ok: t('staff.gift.sell'), cancel: t('common.back') }))) return;
  $('giftCash').disabled = $('giftCard').disabled = true;
  try {
    giftSold = await call('/gift-cards', { method: 'POST', body: { amount: giftAmount, paid_with: paidWith, ...(stores.length > 1 && { store_id: Number(f.store.value) }) } });
    $('giftQr').replaceChildren(svgNode(giftSold.svg)); // built by our server from the balance page URL
    $('giftCode').textContent = giftSold.code;
    $('giftSoldText').textContent = t('staff.gift.sold', { sum: fmt.som(giftSold.amount), method: t(`adm.method.${paidWith}`), date: fmt.date(giftSold.expires_at) });
    giftNote('');
    $('giftPrint').focus();
  } catch (err) {
    $('giftError').textContent = err.message;
  } finally {
    $('giftCash').disabled = $('giftCard').disabled = false;
  }
}
$('giftCash').onclick = () => sellGift('cash');
$('giftCard').onclick = () => sellGift('card');
$('giftPrint').onclick = () => printGift(giftSold);
// "Keyingisi": the code leaves the screen for good (it is stored nowhere in clear).
$('giftNext').onclick = () => {
  giftSold = null;
  $('giftQr').replaceChildren();
  $('giftCode').textContent = '';
  loadGift();
};

// One action button: disabled while it runs, then a toast and a fresh poll (also after a 409, to show who won).
function act(key, label, run, done, secondary = false) {
  const b = el('button', { type: 'button', className: secondary ? '' : 'primary', textContent: label });
  b.dataset.key = key;
  b.onclick = async () => {
    b.disabled = true;
    try {
      await run();
      toast(done);
    } catch (err) { toast(err.message, { tone: 'danger' }); }
    poll();
  };
  return b;
}

function lowList(low) {
  return el('div', { className: 'card' },
    el('ul', { className: 'picks low' }, ...low.items.map((i) => el('li', {},
      el('span', { className: 'shelf', textContent: i.shelf_location || '—' }),
      el('span', { className: 'what' }, el('strong', { textContent: productName(i) }), many() && el('span', { className: 'muted', textContent: ` · ${data.stores.find((s) => s.id === i.store_id)?.name ?? ''}` })),
      el('span', { className: 'size' }, `${sizeText(i.size)} `, el('span', { className: `badge ${i.free <= 0 ? 'danger' : 'warn'}`, textContent: i.free <= 0 ? t('staff.low.out') : t('staff.low.left', { n: i.free }) }))))),
    low.total > low.items.length && el('p', { className: 'muted', textContent: t('staff.low.more', { n: low.total - low.items.length }) }));
}

function stats(s) {
  const dur = (sec) => (sec == null ? '—' : fmt.countdown(sec * 1000));
  const line = (key, vars) => el('p', { textContent: t(key, vars) });
  return [
    line('staff.stats.count', { total: s.total, done: s.done }),
    line('staff.stats.speed', { accept: dur(s.accept_s), done: dur(s.done_s) }),
    s.by.length > 0 && el('ul', { className: 'plain' }, ...s.by.map((p) => el('li', { textContent: t('staff.stats.person', { who: p.email.split('@')[0], n: p.n, done: dur(p.done_s) }) }))),
    s.recent.length > 0 && el('h4', { textContent: t('staff.stats.recent') }),
    s.recent.length > 0 && el('ul', { className: 'plain muted' }, ...s.recent.map((r) => el('li', { textContent: t('staff.stats.recent_row', {
      cabin: r.cabin, who: r.email?.split('@')[0] ?? '—', done: dur(r.done_s), at: fmt.time(r.done_at) }) }))),
  ].filter(Boolean);
}

// ---------- Task 50: "Mening sotuvlarim". Loaded when the tab opens or the period changes (not on every poll).
const PERIODS = { today: 'staff.sales.today', month: 'staff.sales.month', last_month: 'staff.sales.last_month' };
let salesPeriod = 'month', salesSeq = 0;
async function loadSales() {
  const seq = ++salesSeq;
  $('salesPeriod').replaceChildren(...Object.entries(PERIODS).map(([p, key]) => {
    const b = el('button', { type: 'button', className: 'chip', textContent: t(key), onclick: () => { salesPeriod = p; loadSales(); } });
    b.setAttribute('aria-pressed', String(p === salesPeriod));
    return b;
  }));
  $('salesError').textContent = '';
  let r;
  try { r = await call(`/me/sales?period=${salesPeriod}`); } catch (err) {
    if (seq === salesSeq) $('salesError').textContent = err.message;
    return;
  }
  if (seq !== salesSeq) return;
  const row = (label, value, sub, cls) => [el('dt', { textContent: label, className: cls || '' }), el('dd', { className: cls || '' }, value, sub && el('small', { textContent: sub }))];
  const range = r.from === r.to ? fmt.date(`${r.from}T12:00:00+05:00`) : `${fmt.date(`${r.from}T12:00:00+05:00`)} – ${fmt.date(`${r.to}T12:00:00+05:00`)}`;
  $('salesBody').replaceChildren(
    ...row(t('staff.sales.range'), range),
    ...row(t('staff.sales.orders'), String(r.orders)),
    ...row(t('staff.sales.sum'), fmt.som(r.sum)),
    ...row(t('staff.sales.returns'), t('staff.sales.units', { n: r.returns }), r.refunded ? `−${fmt.som(r.refunded)}` : null),
    ...row(t('staff.sales.commission'), fmt.som(r.commission), r.percent ? t('staff.sales.pct', { n: r.percent }) : t('staff.sales.off'), 'total'));
}

// ---------- Task 47: "Qabul qilish" (receiving) and "Inventarizatsiya" (a count), in the Ombor tab.
// Every session and scan gets an id made on this phone and goes through a queue kept in localStorage, sent in order;
// the server applies each id once, so a resend after a dropped connection is harmless. A scan the server refuses
// (unknown item, another store's label, a closed session) is shown here and dropped, never retried forever.
// The store's product list is cached per store, so codes can be looked up with no network.
const SCAN_FORMATS = ['qr_code', 'ean_13', 'ean_8', 'code_128', 'code_39', 'upc_a', 'upc_e', 'itf'];
const canScan = 'BarcodeDetector' in window && Boolean(navigator.mediaDevices?.getUserMedia); // needs HTTPS or localhost
const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
const loadJson = (k, d) => { try { return JSON.parse(store.get(k)) ?? d; } catch { return d; } };
const saveJson = (k, v) => store.set(k, JSON.stringify(v));
const qKey = () => `sfStockQueue:${me?.id}`, rKey = () => `sfStockRejected:${me?.id}`, cKey = (id) => `sfStockCatalog:${id}`;
const queue = () => (me ? loadJson(qKey(), []) : []);
let sessions = [], current = null, detail = null, catalog = null, picked = null, sending = false, cam = null, diffMode = false;
let unticked = new Set(); // diff lines the manager unticked; kept when the list re-renders after a sync

function enqueue(op) {
  saveJson(qKey(), [...queue(), op]);
  renderQueue();
  flush();
}
// Sends the queue in order. Offline, a 401, 429 or 5xx: stop and keep it (tried again on the next poll or `online`).
async function flush() {
  if (sending || !me) return;
  sending = true;
  let sent = 0;
  try {
    for (let op = queue()[0]; op; op = queue()[0]) {
      try {
        await call(op.path, { method: 'POST', body: op.body });
      } catch (err) {
        if (err.offline || !err.status || err.status === 401 || err.status === 429 || err.status >= 500) break;
        saveJson(rKey(), [...loadJson(rKey(), []), { id: op.body.key, label: op.label, error: err.message }]);
        toast(t('staff.stock.rejected_toast', { what: op.label }), { tone: 'danger' });
      }
      saveJson(qKey(), queue().filter((x) => x.body.key !== op.body.key));
      sent++;
    }
  } finally { sending = false; }
  renderQueue();
  if (sent) loadSessions();
}
window.addEventListener('online', () => flush());

function renderQueue() {
  const n = queue().length;
  $('queueNote').hidden = !n;
  $('queueNote').querySelector('span').textContent = t('staff.stock.queued', { n });
  const bad = me ? loadJson(rKey(), []) : [];
  $('rejectedList').replaceChildren(...bad.map((r) => el('div', { className: 'notice danger' }, icon('alert'),
    el('span', { className: 'grow' }, el('strong', { textContent: r.label }), el('br'), r.error),
    el('button', { type: 'button', textContent: t('staff.stock.dismiss'), onclick: () => { saveJson(rKey(), loadJson(rKey(), []).filter((x) => x.id !== r.id)); renderQueue(); } }))));
  if (current) renderSession();
}

const kindText = (k) => t(k === 'receive' ? 'staff.stock.receive' : 'staff.stock.count');
const isTransfer = () => current?.kind === 'transfer';
const scopeText = (s) => [s.category_id && catName(s.category_id), s.shelf && t('staff.stock.shelf', { shelf: s.shelf }), s.note].filter(Boolean).join(' · ');
const catName = (id) => { const c = catalog?.categories.find((x) => x.id === id); return c ? (getLang() === 'ru' ? c.name_ru : c.name) : ''; };
const nameOf = (p) => productName(p);

async function loadSessions() {
  try {
    sessions = (await call('/stock/sessions')).open;
  } catch { /* offline: the last list and the queue still show */ }
  if (current && !current.id) current.id = sessions.find((s) => s.key === current.key)?.id;
  renderStock();
  if (current?.id && !diffMode) loadDetail();
}
// Server sessions plus the ones still in the queue (made offline).
function allSessions() {
  const queued = queue().filter((o) => o.path === '/stock/sessions' && !sessions.some((s) => s.key === o.body.key)).map((o) => ({ ...o.body, queued: true, scans: 0, units: 0 }));
  return [...queued, ...sessions];
}

function renderStock() {
  if (!me) return;
  renderQueue();
  const list = allSessions();
  $('sessionList').replaceChildren(...list.map((s) => el('article', { className: 'card req' },
    el('header', {}, el('h3', { textContent: kindText(s.kind) }), el('span', { className: `badge ${s.queued ? 'warn' : 'ok'}`, textContent: s.queued ? t('staff.stock.not_sent') : t('staff.stock.open') })),
    el('p', { className: 'muted', textContent: [scopeText(s), many() && data?.stores.find((x) => x.id === s.store_id)?.name].filter(Boolean).join(' · ') || '—' }),
    !s.queued && el('p', { textContent: t('staff.stock.summary', { n: s.scans, units: s.units, who: s.created_email?.split('@')[0] ?? '—' }) }),
    el('div', { className: 'actions' }, el('button', { type: 'button', className: 'primary', textContent: t('staff.stock.continue'), onclick: () => openSession(s) })))));
  if (current) renderSession();
}

// ---- New session form
const sf = $('sessionForm');
let sfKind = 'receive';
async function openForm(kind) {
  sfKind = kind;
  sf.reset();
  $('sfError').textContent = '';
  $('sfTitle').textContent = kindText(kind);
  $('sfText').textContent = t(kind === 'receive' ? 'staff.stock.receive_text' : 'staff.stock.count_text');
  $('sfNoteHint').textContent = t(kind === 'receive' ? 'staff.stock.note_hint' : 'staff.stock.note_hint_count');
  for (const x of sf.querySelectorAll('[data-count]')) x.hidden = kind !== 'count';
  const stores = data?.stores ?? [];
  $('sfStoreWrap').hidden = stores.length < 2;
  sf.store.replaceChildren(...stores.map((s) => el('option', { value: s.id, textContent: s.name })));
  $('stockHome').hidden = true;
  sf.hidden = false;
  if (kind === 'count') await fillCats();
  (stores.length > 1 ? sf.store : kind === 'count' ? sf.category : sf.note).focus();
}
async function fillCats() {
  const c = await catalogFor(Number(sf.store.value));
  sf.category.replaceChildren(el('option', { value: '', textContent: t('staff.stock.any_cat') }),
    ...(c?.categories ?? []).map((x) => el('option', { value: x.id, textContent: getLang() === 'ru' ? x.name_ru : x.name })));
}
sf.store.onchange = () => sfKind === 'count' && fillCats();
$('newReceive').onclick = () => openForm('receive');
$('newCount').onclick = () => openForm('count');
$('sfCancel').onclick = () => { sf.hidden = true; $('stockHome').hidden = false; };
sf.onsubmit = (e) => {
  e.preventDefault();
  const category = sfKind === 'count' && sf.category.value ? Number(sf.category.value) : null;
  const shelf = sfKind === 'count' ? sf.shelf.value.trim() || null : null;
  if (sfKind === 'count' && !category && !shelf) { $('sfError').textContent = t('err.stock_scope'); return sf.category.focus(); }
  const body = { key: newId(), kind: sfKind, store_id: Number(sf.store.value) || data?.stores[0]?.id, note: sf.note.value.trim() || null, category_id: category, shelf };
  enqueue({ path: '/stock/sessions', body, label: kindText(sfKind) });
  sf.hidden = true;
  openSession(body);
};

// ---- One session: scan, the list, and (a count) the differences
async function catalogFor(storeId) {
  try {
    const c = await call(`/stock/catalog?store_id=${storeId}`);
    saveJson(cKey(storeId), c);
    return c;
  } catch { return loadJson(cKey(storeId), null); }
}
async function openSession(s) {
  current = { key: s.key, id: s.id ?? sessions.find((x) => x.key === s.key)?.id, kind: s.kind, store_id: s.store_id, note: s.note, category_id: s.category_id, shelf: s.shelf, sub: s.sub };
  detail = null;
  diffMode = false;
  catalog = loadJson(cKey(s.store_id), null);
  $('stockHome').hidden = true;
  sf.hidden = true;
  $('stockSession').hidden = false;
  resetScan();
  $('camBtn').hidden = !canScan;
  $('codeHint').textContent = t(canScan ? 'staff.stock.code_hint_cam' : 'staff.stock.code_hint');
  $('qtyHint').textContent = current.kind === 'count' ? t('staff.stock.qty_hint_count') : '';
  // Task 49: "kirim narxi" for a manager or owner receiving; staff never set or see a cost.
  $('costWrap').hidden = current.kind !== 'receive' || me?.role === 'staff';
  renderSession();
  $('scanForm').code.focus();
  catalog = (await catalogFor(s.store_id)) ?? catalog;
  if (current?.key === s.key) { renderSession(); if (current.id) loadDetail(); }
}
function closeSession() {
  stopCam();
  current = detail = null;
  $('stockSession').hidden = true;
  $('stockHome').hidden = false;
  loadSessions();
}
$('ssBack').onclick = () => (diffMode ? (diffMode = false, renderSession()) : closeSession());
async function loadDetail() {
  if (!current?.id) return;
  try {
    const d = await call(isTransfer() ? `/transfers/${current.id}` : `/stock/sessions/${current.id}`);
    if (isTransfer() ? d.id === current.id : d.key === current.key) { detail = d; renderSession(); }
    if (isTransfer() && d.status !== 'sent') closeSession(); // received or cancelled meanwhile
  } catch (err) {
    if (err.status === 404) closeSession(); // closed or confirmed meanwhile
  }
}

function resetScan() {
  const f = $('scanForm');
  f.code.value = '';
  f.qty.value = '1';
  f.cost.value = '';
  f.qty.min = current?.kind === 'count' ? -1000 : 1;
  f.qty.max = 1000;
  picked = null;
  $('scanPick').hidden = true;
  $('scanError').textContent = '';
  $('scanMatches').replaceChildren();
}
// A code is a garment's QR label link (/q/<store>/<product>), a SKU or a barcode; else a part of the name.
function lookup(code) {
  const c = code.trim();
  const m = c.match(/\/q\/(\d+)\/(\d+)(?:[/?#]|$)/);
  if (m) return Number(m[1]) !== current.store_id ? 'other' : catalog.products.filter((p) => p.id === Number(m[2]));
  const exact = catalog.products.filter((p) => p.sku?.toUpperCase() === c.toUpperCase() || p.barcode === c);
  if (exact.length || c.length < 3) return exact;
  const lc = c.toLowerCase();
  return catalog.products.filter((p) => p.name.toLowerCase().includes(lc) || p.name_ru?.toLowerCase().includes(lc)).slice(0, 6);
}
function find() {
  const code = $('scanForm').code.value;
  $('scanError').textContent = '';
  $('scanMatches').replaceChildren();
  $('scanPick').hidden = true;
  if (!code.trim()) return $('scanForm').code.focus();
  if (!catalog) { $('scanError').textContent = t('staff.stock.no_catalog'); return; }
  const found = lookup(code);
  if (found === 'other') $('scanError').textContent = t('staff.stock.other_store');
  else if (!found.length) $('scanError').textContent = t('staff.stock.not_found', { code: code.trim().slice(0, 60) });
  else if (found.length === 1) choose(found[0]);
  else $('scanMatches').replaceChildren(...found.map((p) => el('button', { type: 'button', className: 'match', textContent: [nameOf(p), p.sku].filter(Boolean).join(' · '), onclick: () => { $('scanMatches').replaceChildren(); choose(p); } })));
}
$('scanForm').onsubmit = (e) => { e.preventDefault(); find(); };
function choose(p) {
  picked = { p, size: p.sizes.length === 1 ? p.sizes[0] : null };
  $('pickName').textContent = [nameOf(p), p.sku, p.shelf_location].filter(Boolean).join(' · ');
  $('pickSizes').replaceChildren(...p.sizes.map((size) => {
    const b = el('button', { type: 'button', className: 'chip', textContent: sizeText(size) });
    b.setAttribute('aria-pressed', String(size === picked.size));
    b.onclick = () => { picked.size = size; for (const x of $('pickSizes').children) x.setAttribute('aria-pressed', String(x === b)); $('scanForm').qty.focus(); };
    return b;
  }));
  $('scanPick').hidden = false;
  ($('pickSizes').querySelector('[aria-pressed="false"]') && !picked.size ? $('pickSizes').firstElementChild : $('scanForm').qty).focus();
}
$('scanAdd').onclick = () => {
  const qty = Number($('scanForm').qty.value);
  const max = 1000, min = current.kind === 'count' ? -1000 : 1;
  if (!picked?.size) { $('scanError').textContent = t('staff.stock.pick_size'); return $('pickSizes').firstElementChild?.focus(); }
  if (!Number.isInteger(qty) || !qty || qty < min || qty > max) { $('scanError').textContent = t('staff.stock.bad_qty', { min, max }); return $('scanForm').qty.focus(); }
  const costText = $('costWrap').hidden ? '' : $('scanForm').cost.value.trim();
  const cost = costText === '' ? null : Number(costText);
  if (cost !== null && (!Number.isInteger(cost) || cost < 0 || cost > 1e9)) { $('scanError').textContent = t('staff.stock.bad_cost'); return $('scanForm').cost.focus(); }
  const label = `${nameOf(picked.p)} · ${sizeText(picked.size)} · ${qty > 0 && current.kind === 'count' ? '+' : ''}${qty}${cost === null ? '' : ` · ${fmt.som(cost)}`}`;
  if (isTransfer()) {
    // Task 52: only what this transfer carries (checked here so a wrong scan is said at once, and by the server).
    if (detail && !detail.lines.some((l) => l.to_product_id === picked.p.id && l.size === picked.size)) { $('scanError').textContent = t('staff.tr.not_in'); return; }
    enqueue({ path: '/transfers/scans', session: current.key, body: { key: newId(), transfer_id: current.id, product_id: picked.p.id, size: picked.size, quantity: qty }, label });
  } else enqueue({ path: '/stock/scans', session: current.key, body: { key: newId(), session: current.key, product_id: picked.p.id, size: picked.size, quantity: qty, ...(cost !== null && { cost }) }, label });
  toast(t('staff.stock.added', { what: label }));
  navigator.vibrate?.(40);
  resetScan();
  $('scanForm').code.focus();
};

// Camera: BarcodeDetector reads QR labels and barcodes; elsewhere the SKU is typed (the button stays hidden).
$('camBtn').onclick = () => (cam ? stopCam() : startCam());
// The camera through BarcodeDetector only. Stock scans by default; task 63's desk passes its own video, button and hit.
const STOCK_CAM = { video: 'camView', button: 'camBtn', error: 'scanError', formats: SCAN_FORMATS, hit: (v) => { $('scanForm').code.value = v; find(); } };
async function startCam(o = STOCK_CAM) {
  $(o.error).textContent = '';
  try {
    const formats = (await BarcodeDetector.getSupportedFormats()).filter((f) => o.formats.includes(f));
    const detector = new BarcodeDetector({ formats });
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    const v = $(o.video);
    cam = { stream, timer: 0, o };
    v.srcObject = stream;
    v.hidden = false;
    $(o.button).setAttribute('aria-pressed', 'true');
    await v.play();
    const tick = async () => {
      if (!cam) return;
      try {
        const [hit] = await detector.detect(v);
        if (hit?.rawValue) {
          stopCam();
          navigator.vibrate?.(60);
          return o.hit(hit.rawValue);
        }
      } catch {}
      if (cam) cam.timer = setTimeout(tick, 250);
    };
    tick();
  } catch {
    stopCam();
    $(o.error).textContent = t('staff.stock.cam_error');
  }
}
function stopCam() {
  if (!cam) return;
  const { o } = cam;
  clearTimeout(cam.timer);
  cam.stream.getTracks().forEach((x) => x.stop());
  cam = null;
  $(o.video).srcObject = null;
  $(o.video).hidden = true;
  $(o.button).setAttribute('aria-pressed', 'false');
}
document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && stopCam());

function renderSession() {
  if (!current) return;
  $('ssTitle').textContent = isTransfer() ? t('staff.tr.title', { n: current.id }) : kindText(current.kind);
  $('ssSub').textContent = (isTransfer() ? current.sub : scopeText(current)) || t('staff.stock.no_note');
  $('scanForm').hidden = diffMode;
  const pending = queue().filter((o) => o.session === current.key);
  const waiting = pending.length || queue().some((o) => o.body.key === current.key);
  const row = (what, sub, num, cls = '') => el('li', { className: cls }, el('span', { className: 'what' }, el('strong', { textContent: what }), sub && el('small', { textContent: sub })), el('span', { className: 'num', textContent: num }));
  const pendingRows = pending.map((o) => {
    const p = catalog?.products.find((x) => x.id === o.body.product_id);
    return row(p ? nameOf(p) : '…', t('staff.stock.not_sent'), `${sizeText(o.body.size)} × ${o.body.quantity}`);
  });
  const body = [];
  if (diffMode && detail) body.push(...diffView(detail));
  else if (isTransfer()) {
    const lines = (detail?.lines ?? []).map((l) => row(nameOf(l), l.received >= l.quantity ? t('staff.tr.line_done') : t('staff.tr.line_left', { n: l.quantity - l.received }),
      `${sizeText(l.size)} · ${l.received}/${l.quantity}`, l.received >= l.quantity ? 'done' : ''));
    body.push(el('section', { className: 'card stock-card' }, el('h3', { textContent: t('staff.tr.progress', { n: detail?.received ?? 0, of: detail?.units ?? 0 }) }),
      el('ul', { className: 'lines plain-rows' }, ...pendingRows, ...lines)));
  } else if (current.kind === 'receive') {
    const sent = (detail?.scans ?? []).map((x) => row(nameOf(x), `${x.admin_email?.split('@')[0] ?? ''} · ${fmt.time(x.created_at)}`, `${sizeText(x.size)} × ${x.quantity}`));
    body.push(el('section', { className: 'card stock-card' }, el('h3', { textContent: t('staff.stock.received', { n: (detail?.units ?? 0) }) }),
      pendingRows.length + sent.length ? el('ul', { className: 'lines plain-rows' }, ...pendingRows, ...sent) : el('p', { className: 'muted', textContent: t('staff.stock.empty_receive') })));
  } else {
    const counted = (detail?.lines ?? []).filter((l) => l.counted > 0).map((l) => row(nameOf(l), l.shelf_location, `${sizeText(l.size)} × ${l.counted}`));
    body.push(el('section', { className: 'card stock-card' }, el('h3', { textContent: t('staff.stock.counted_title') }),
      pendingRows.length + counted.length ? el('ul', { className: 'lines plain-rows' }, ...pendingRows, ...counted) : el('p', { className: 'muted', textContent: t('staff.stock.empty_count') })));
  }
  $('ssBody').replaceChildren(...body);
  const acts = [];
  if (waiting) acts.push(el('p', { className: 'hint', textContent: t('staff.stock.wait_send') }));
  else if (current.id && !diffMode) {
    if (current.kind === 'count') acts.push(el('button', { type: 'button', className: 'primary', textContent: t('staff.stock.show_diff'), onclick: async () => { await loadDetail(); unticked = new Set(); diffMode = true; renderSession(); } }));
    acts.push(el('button', { type: 'button', className: current.kind === 'count' ? 'danger ghost' : 'primary', textContent: t(current.kind === 'count' ? 'staff.stock.cancel_count' : 'staff.stock.finish'), onclick: isTransfer() ? finishTransfer : finish }));
  }
  $('ssActions').replaceChildren(...acts);
}
async function finish() {
  const count = current.kind === 'count';
  if (count && !(await confirmDialog({ title: t('staff.stock.cancel_title'), text: t('staff.stock.cancel_text'), ok: t('staff.stock.cancel_count'), danger: true }))) return;
  try {
    await call(`/stock/sessions/${current.id}/close`, { method: 'POST' });
    toast(t(count ? 'staff.stock.cancelled' : 'staff.stock.finished'));
    closeSession();
  } catch (err) { toast(err.message, { tone: 'danger' }); loadDetail(); }
}

// Task 52: the receiving store says it's done. What was sent and not scanned is recorded as missing (said here first).
async function finishTransfer() {
  await loadDetail();
  if (!current || !detail) return;
  const missing = detail.units - detail.received;
  if (!(await confirmDialog({ title: t('staff.tr.finish_title'), text: missing ? t('staff.tr.finish_missing', { n: missing }) : t('staff.tr.finish_all'), ok: t('staff.stock.finish'), danger: missing > 0 }))) return;
  try {
    await call(`/transfers/${current.id}/receive`, { method: 'POST' });
    toast(t('staff.tr.finished', { n: detail.received }));
    closeSession();
    poll();
  } catch (err) { toast(err.message, { tone: 'danger' }); loadDetail(); }
}

// Task 52: transfers sent to this store (from the poll), each opened like a receiving.
function renderIncoming() {
  const list = data?.incoming ?? [];
  $('incomingWrap').hidden = !list.length;
  $('incomingList').replaceChildren(...list.map((x) => el('article', { className: 'card req' },
    el('header', {}, el('h3', { textContent: t('staff.tr.title', { n: x.id }) }), el('span', { className: 'badge warn', textContent: t('staff.tr.on_way') })),
    el('p', { className: 'muted', textContent: [`${x.from_store} → ${x.to_store}`, x.note].filter(Boolean).join(' · ') }),
    el('p', { textContent: t('staff.tr.summary', { n: x.units, got: x.received }) }),
    el('div', { className: 'actions' }, el('button', { type: 'button', className: 'primary', textContent: t('staff.tr.receive'),
      onclick: () => openSession({ key: `transfer-${x.id}`, id: x.id, kind: 'transfer', store_id: x.to_store_id, sub: [`${x.from_store} → ${x.to_store}`, x.note].filter(Boolean).join(' · ') }) })))));
}

// The differences: stock now vs counted, per size. A manager ticks what to correct; a line under the reserved units
// can't be ticked (carts and unpaid orders hold them). Staff see the same list and wait for a manager.
function diffView(d) {
  const lines = d.lines.filter((l) => l.diff);
  const ticks = [];
  const items = lines.map((l) => {
    const k = `${l.product_id} ${l.size}`;
    const box = el('input', { type: 'checkbox', checked: !l.blocked && !unticked.has(k), disabled: !d.can_confirm || l.blocked });
    box.onchange = () => (box.checked ? unticked.delete(k) : unticked.add(k));
    box.setAttribute('aria-label', `${nameOf(l)} ${sizeText(l.size)}`);
    if (d.can_confirm && !l.blocked) ticks.push([box, l]);
    return el('li', {}, box,
      el('span', { className: 'what' }, el('strong', { textContent: `${nameOf(l)} · ${sizeText(l.size)}` }),
        el('small', { textContent: [l.shelf_location, t('staff.stock.diff_line', { q: l.quantity, c: l.counted })].filter(Boolean).join(' · ') }),
        l.blocked && el('span', { className: 'blocked', textContent: t('staff.stock.blocked', { n: l.reserved }) })),
      el('span', { className: `badge ${l.diff > 0 ? 'ok' : 'warn'}`, textContent: l.diff > 0 ? `+${l.diff}` : `−${-l.diff}` }));
  });
  const out = [el('section', { className: 'card stock-card' }, el('h3', { textContent: t('staff.stock.diff_title', { n: lines.length }) }),
    el('p', { className: 'muted', textContent: t('staff.stock.diff_text') }),
    lines.length ? el('ul', { className: 'lines' }, ...items) : el('p', { textContent: t('staff.stock.no_diff') }))];
  if (d.can_confirm) {
    const go = el('button', { type: 'button', className: 'primary', textContent: t('staff.stock.confirm') });
    go.onclick = async () => {
      go.disabled = true;
      try {
        const body = { lines: ticks.filter(([b]) => b.checked).map(([, l]) => ({ product_id: l.product_id, size: l.size, quantity: l.quantity })) };
        const r = await call(`/stock/sessions/${current.id}/confirm`, { method: 'POST', body });
        toast(t('staff.stock.confirmed', { n: r.applied }));
        closeSession();
      } catch (err) {
        toast(err.message, { tone: 'danger' });
        go.disabled = false;
        await loadDetail(); // the stock moved or a hold landed: show the numbers again
      }
    };
    out.push(el('div', { className: 'actions' }, go));
  } else out.push(el('p', { className: 'notice' }, icon('info'), el('span', { textContent: t('staff.stock.manager_confirms') })));
  return out;
}

initLang();
document.title = `${t('staff.title')} · Smart Fit`;
const switches = [langSwitch(() => relabel(), { short: true }), langSwitch(() => relabel())];
const relabel = () => { document.title = `${t('staff.title')} · Smart Fit`; switches.forEach((s) => s.sync()); render(); renderStock(); if (tab === 'sales') loadSales(); if (tab === 'gift') loadGift(); if (deskData) renderDesk(); }; // task 67: the gift tab's amounts and validity too
$('lang').replaceChildren(switches[0]);
$('loginLang').replaceChildren(switches[1]);
navigator.serviceWorker?.register('/staff/sw.js', { scope: '/staff/' }).catch(() => {}); // installable + offline shell; never a blocker
show();

// ---------- Task 63: the mall's pickup desk. One poll of GET /desk: group orders bound for this desk, each shop's part
// at its shop / on the way / here; a part handed over by its shop is received here; a group with every part in is
// handed over with the customer's QR (the mall order page's own link, scanned) or its 6-digit code. No money here.
let deskTimer = 0, deskData = null, handing = null;
const DESK_PART = { shop: 'staff.desk.p_shop', sent: 'staff.desk.p_sent', desk: 'staff.desk.p_desk', handed: 'staff.desk.p_handed', back: 'staff.desk.p_back', cancelled: 'staff.desk.p_cancelled' };
async function deskPoll() {
  clearTimeout(deskTimer);
  if (me?.role !== 'desk') return;
  try {
    deskData = await call('/desk');
    $('offline').hidden = true;
    renderDesk();
  } catch (err) {
    if (err.offline) $('offline').hidden = false;
    else if (me) toast(err.message, { tone: 'danger' });
  }
  if (me?.role === 'desk') deskTimer = setTimeout(deskPoll, POLL_MS);
}
const placeOf = (st) => [st.floor && t('kiosk.mall.floor', { n: st.floor }), st.unit && t('kiosk.mall.unit', { n: st.unit })].filter(Boolean).join(' · ');
const deskWhere = (d) => (d ? [d.name, d.floor && t('kiosk.mall.floor', { n: d.floor })].filter(Boolean).join(' · ') : '');
function renderDesk() {
  const d = deskData, focused = document.activeElement?.dataset?.key;
  $('deskTitle').textContent = [d.mall, deskWhere(d.desk)].filter(Boolean).join(' · ');
  $('deskOff').hidden = Boolean(d.desk);
  const ready = d.groups.filter((g) => g.ready && !g.back), waiting = d.groups.filter((g) => !g.ready && !g.back), back = d.groups.filter((g) => g.back);
  const section = (title, list) => (list.length ? [el('h3', { className: 'desk-h', textContent: `${t(title)} · ${list.length}` }), ...list.map(deskCard)] : []);
  $('deskList').replaceChildren(...section('staff.desk.ready', ready), ...section('staff.desk.waiting', waiting), ...section('staff.desk.back_list', back),
    ...(d.groups.length ? [] : [empty('staff.desk.empty', 'staff.desk.empty_text')]),
    ...(d.handed.length ? [el('h3', { className: 'desk-h', textContent: t('staff.desk.handed_today', { n: d.handed.length }) }),
      el('ul', { className: 'plain muted' }, ...d.handed.map((g) => el('li', { textContent: t('staff.desk.handed_row', { n: g.number, who: g.customer_name, time: fmt.time(g.handed_at) }) })))] : []));
  if (focused) document.querySelector(`[data-key="${focused}"]`)?.focus();
}
function deskCard(g) {
  const live = g.parts.filter((p) => p.state !== 'cancelled');
  const inDesk = live.filter((p) => p.state === 'desk').length;
  return el('article', { className: `card req${g.ready ? ' mine' : ''}` },
    el('header', {}, el('h3', { textContent: t('staff.desk.group', { n: g.number }) }),
      el('span', { className: `badge ${g.ready ? 'ok' : 'warn'}`, textContent: g.ready ? t('staff.desk.all_in') : t('staff.desk.n_of', { n: inDesk, of: live.length }) })),
    el('p', { className: 'muted', textContent: [g.customer_name, t('staff.desk.total', { sum: fmt.som(g.total) })].join(' · ') }),
    el('ul', { className: 'desk-parts' }, ...g.parts.map((p) => el('li', {},
      el('div', { className: 'desk-part-head' }, el('strong', { textContent: `${p.store.name} · № ${p.number}` }),
        el('span', { className: `badge ${p.state === 'desk' ? 'ok' : p.state === 'cancelled' ? 'danger' : 'warn'}`, textContent: t(DESK_PART[p.state]) })),
      placeOf(p.store) && el('span', { className: 'muted', textContent: placeOf(p.store) }),
      el('span', { className: 'muted', textContent: p.items.map((i) => `${productName(i)} ${sizeText(i.size)}${i.quantity > 1 ? ` × ${i.quantity}` : ''}`).join(', ') }),
      p.state === 'sent' && !g.back && deskAct(`r${p.id}`, t('staff.desk.receive'), async () => { await call(`/desk/parts/${p.id}/receive`, { method: 'POST' }); toast(t('staff.desk.received', { store: p.store.name, n: p.number })); })))),
    g.ready && !g.back && el('div', { className: 'actions' }, deskAct(`h${g.id}`, t('staff.desk.hand'), () => openHandover(g))));
}
function deskAct(key, label, run) {
  const b = el('button', { type: 'button', className: 'primary', textContent: label });
  b.dataset.key = key;
  b.onclick = async () => {
    b.disabled = true;
    try { await run(); } catch (err) { toast(err.message, { tone: 'danger' }); }
    deskPoll();
  };
  return b;
}
// The hand-over: the customer's QR (any scan that is the mall order page's link) or the code they read out.
function openHandover(g) {
  handing = g;
  const f = $('handForm');
  f.reset();
  $('handError').textContent = '';
  $('handTitle').textContent = t('staff.desk.hand_title', { n: g.number });
  $('handCam').hidden = !('BarcodeDetector' in window);
  $('handDlg').showModal();
  f.code.focus();
}
const DESK_CAM = { video: 'handVideo', button: 'handCam', error: 'handError', formats: ['qr_code'], hit: (v) => {
  const m = String(v).match(/\/mall-order\/([a-f0-9]{32})(?:[/?#]|$)/);
  if (!m) return void ($('handError').textContent = t('staff.desk.not_qr'));
  handOver({ token: m[1] });
} };
$('handCam').onclick = () => (cam ? stopCam() : startCam(DESK_CAM));
$('handCancel').onclick = () => $('handDlg').close();
$('handDlg').addEventListener('close', stopCam);
$('handForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = e.target.code.value.replace(/\D/g, '');
  if (code.length !== 6) return void ($('handError').textContent = t('staff.desk.code_hint'));
  handOver({ code });
});
async function handOver(proof) {
  $('handError').textContent = '';
  $('handGo').disabled = true;
  try {
    await call('/desk/handover', { method: 'POST', body: { group_id: handing.id, ...proof } });
    $('handDlg').close();
    toast(t('staff.desk.handed', { n: handing.number }));
    deskPoll();
  } catch (err) {
    $('handError').textContent = err.message;
  } finally {
    $('handGo').disabled = false;
  }
}
