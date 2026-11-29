// Smart Fit UI helpers shared by the customer app and admin. Styles live in ui.css.
import { t, fmt } from './i18n.js';

const SVG = 'http://www.w3.org/2000/svg';

// <svg class="icon"><use href="/shared/icons.svg#name"></svg>. Decorative unless a label is given.
export function icon(name, label) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', 'icon');
  if (label) { svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', label); } else svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG, 'use');
  use.setAttribute('href', `/shared/icons.svg#${name}`);
  svg.append(use);
  return svg;
}

// A short status message at the bottom of the screen, read out politely by screen readers.
let region;
export function toast(text, { tone = 'ok', ms = 4000 } = {}) {
  if (!region?.isConnected) {
    region = Object.assign(document.createElement('div'), { className: 'toast-region' });
    region.setAttribute('role', 'status');
    document.body.append(region);
  }
  const node = Object.assign(document.createElement('div'), { className: `toast ${tone}` });
  node.append(icon(tone === 'danger' ? 'alert' : 'check'), text);
  region.append(node);
  setTimeout(() => {
    node.classList.add('leaving');
    setTimeout(() => node.remove(), 250);
  }, ms);
  return node;
}

// A styled replacement for window.confirm(). Resolves true only when the action button is pressed; Esc and the cancel button resolve false.
export function confirmDialog({ title, text = '', ok, cancel = t('common.cancel'), danger = false }) {
  const dlg = Object.assign(document.createElement('dialog'), { className: 'narrow' });
  const h = Object.assign(document.createElement('h2'), { textContent: title });
  const p = Object.assign(document.createElement('p'), { className: 'muted', textContent: text });
  const no = Object.assign(document.createElement('button'), { type: 'button', textContent: cancel, value: '' });
  const yes = Object.assign(document.createElement('button'), { type: 'button', className: danger ? 'danger solid' : 'primary', textContent: ok, value: 'yes' });
  const actions = Object.assign(document.createElement('div'), { className: 'dialog-actions' });
  actions.append(no, yes);
  dlg.append(h, ...(text ? [p] : []), actions);
  dlg.setAttribute('aria-labelledby', (h.id = `dlg-${Math.random().toString(36).slice(2)}`));
  document.body.append(dlg);
  return new Promise((resolve) => {
    // Buttons settle directly; the async 'close' event only covers Esc.
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (dlg.open) dlg.close();
      dlg.remove();
      resolve(ok);
    };
    no.onclick = () => finish(false);
    yes.onclick = () => finish(true);
    dlg.addEventListener('close', () => finish(false));
    dlg.showModal();
    (danger ? no : yes).focus(); // a destructive action is never the default
  });
}

// Runs show() only if the work takes longer than ms, so fast loads don't flash a skeleton. Call the returned function when done.
export function showAfter(ms, show) {
  const timer = setTimeout(show, ms);
  return () => clearTimeout(timer);
}

// Skeleton placeholder: n lines of grey shimmer inside a card.
export function skeletonCard(lines = 3) {
  const card = Object.assign(document.createElement('div'), { className: 'card skeleton-card' });
  card.setAttribute('aria-hidden', 'true');
  card.append(...Array.from({ length: lines }, (_, i) => Object.assign(document.createElement('span'), { className: `skeleton ${i === 0 ? 'line short' : 'block'}` })));
  return card;
}

// Task 46: a 1–5 rating as stars, read out as "4 / 5".
export function stars(n) {
  const s = document.createElement('span');
  s.className = 'stars';
  s.textContent = '★'.repeat(n) + '☆'.repeat(5 - n);
  s.setAttribute('role', 'img');
  s.setAttribute('aria-label', t('kiosk.review.stars', { n }));
  return s;
}
// The visible average and count ("★ 4,3 · 12 ta baho"); null when the server sends no average (below its minimum).
export function ratingLine(r) {
  if (r?.avg == null) return null;
  const s = document.createElement('span');
  s.className = 'rating';
  s.textContent = t('kiosk.review.avg', { avg: String(r.avg).replace('.', ','), n: r.count });
  return s;
}

// Prints from an off-screen iframe (no popup to block). Content goes in as text nodes; a QR SVG comes from our server.
// (Moved here from admin for task 62: the staff app prints gift cards too.)
export function printFrame(title, css, fill) {
  document.getElementById('printFrame')?.remove();
  const frame = Object.assign(document.createElement('iframe'), { id: 'printFrame', title, className: 'print-frame' });
  document.body.append(frame);
  const d = frame.contentDocument;
  d.title = title;
  // A constructed sheet, not a <style> element: the frame inherits the page's CSP (no inline styles).
  const sheet = new frame.contentWindow.CSSStyleSheet();
  sheet.replaceSync(css);
  d.adoptedStyleSheets = [sheet];
  const mk = (tag, props = {}, ...kids) => {
    const e = Object.assign(d.createElement(tag), props);
    e.append(...kids.filter((k) => k != null));
    return e;
  };
  fill(d.body, mk);
  frame.contentWindow.focus();
  frame.contentWindow.print();
}

// Task 62: an SVG our server built (a QR) as a node, parsed as XML (not as HTML: nothing in it can run as markup).
export function svgNode(text, doc = document) {
  const svg = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement;
  return svg.nodeName === 'svg' ? doc.importNode(svg, true) : doc.createTextNode('');
}

// Task 62: a gift card as one printed card (about A6), like the garment labels of task 32: the shop, the amount, the QR
// (it opens the balance page with the code) and the code itself. g = the sale's answer from POST /gift-cards.
const GIFT_CSS = '@page{size:A6 landscape;margin:6mm}*{box-sizing:border-box}body{margin:0;font:10pt/1.3 system-ui,sans-serif;color:black}'
  + '.gc{display:flex;gap:5mm;align-items:center;padding:5mm;border:0.4mm solid black;border-radius:3mm;break-inside:avoid}'
  + '.qr{flex:none;width:36mm;height:36mm}.qr svg{display:block;width:100%;height:100%}.txt{min-width:0}'
  + '.txt small{display:block;color:#333}.txt strong{display:block;font-size:20pt;margin:1mm 0}.code{font:600 12pt/1.2 ui-monospace,monospace;letter-spacing:.05em;margin:2mm 0}';
export function printGift(g) {
  printFrame(t('kiosk.gift.doc'), GIFT_CSS, (body, mk) => {
    const qr = mk('div', { className: 'qr' }, svgNode(g.svg, body.ownerDocument));
    body.append(mk('div', { className: 'gc' }, qr, mk('div', { className: 'txt' },
      mk('small', { textContent: `${g.shop} · ${t('kiosk.gift.title')}` }),
      mk('strong', { textContent: fmt.som(g.amount) }),
      mk('div', { className: 'code', textContent: g.code }),
      mk('small', { textContent: t('kiosk.gift.valid', { date: fmt.date(g.expires_at) }) }),
      mk('small', { textContent: t('kiosk.gift.scan') }))));
  });
}
