// Task 62: the gift card balance page (/g). The printed card's QR carries the code in the #fragment, which no server
// or log sees; the page sends it in a POST body and then drops it from the address bar. Tries are rate-limited per IP.
import { icon } from '/shared/ui.js';
import { t, fmt, initLang, getLang, langSwitch } from '/shared/i18n.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const f = $('form');
let card = null;

initLang();
$('langBox').replaceChildren(langSwitch(() => render(), { short: true }));

function render() {
  if (!card) return $('body').replaceChildren();
  const row = (label, value, className = '') => el('div', { className }, el('span', { textContent: label }), el('span', { textContent: value }));
  $('body').replaceChildren(el('section', { className: 'card' },
    el('p', { className: 'meta', textContent: `${card.shop} · ${t('kiosk.gift.title')} …\u2060${card.last4}` }),
    card.expired
      ? el('p', { className: 'notice warn' }, icon('alert'), el('span', { textContent: t('kiosk.gift.expired_on', { date: fmt.date(card.expires_at) }) }))
      : el('div', { className: 'sum' },
        row(t('kiosk.gift.amount'), fmt.som(card.amount)),
        row(t('kiosk.gift.left'), fmt.som(card.balance), 'grand'),
        el('p', { className: 'meta', textContent: t('kiosk.gift.valid', { date: fmt.date(card.expires_at) }) }))));
}

async function check(code) {
  $('error').textContent = '';
  $('go').disabled = true;
  try {
    const res = await fetch('/api/gift/balance', { method: 'POST', headers: { 'content-type': 'application/json', 'accept-language': getLang() }, body: JSON.stringify({ code }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('common.error'));
    card = data;
  } catch (err) {
    card = null;
    $('error').textContent = err.message;
  } finally {
    $('go').disabled = false;
  }
  render();
}

f.addEventListener('submit', (e) => {
  e.preventDefault();
  const code = f.code.value.trim();
  if (!code) {
    $('error').textContent = t('kiosk.gift.empty');
    return f.code.focus();
  }
  check(code);
});

const fromQr = decodeURIComponent(location.hash.slice(1));
if (fromQr) {
  history.replaceState(null, '', location.pathname); // the code leaves the address bar (and the history entry)
  f.code.value = fromQr.replace(/(.{4})(?=.)/g, '$1-');
  check(fromQr);
}
