// 汎用ユーティリティ

/** 要素生成ヘルパー: h('div.cls#id', {attrs}, ...children) */
export function h(tag, attrs, ...children) {
  const m = /^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i.exec(tag);
  const el = document.createElement(m?.[1] || 'div');
  if (m?.[2]) {
    for (const part of m[2].match(/[.#][\w-]+/g)) {
      if (part[0] === '.') el.classList.add(part.slice(1));
      else el.id = part.slice(1);
    }
  }
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className += ` ${v}`;
      else if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) {
          if (sk.startsWith('--')) el.style.setProperty(sk, sv);
          else el.style[sk] = sv;
        }
      }
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'html') el.innerHTML = v;
      else if (k in el && typeof v !== 'string') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  append(el, children);
  return el;
}

/** 子要素を入れ替える（null・false・配列も扱える。DOM の replaceChildren は null を文字にしてしまう） */
export function fill(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

/** SVG アイコン（index.html のスプライトを参照） */
export function icon(name, cls = '') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', `ic ${cls}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

export function iconButton(name, label, onClick, cls = '') {
  return h('button.icon-btn', { type: 'button', class: cls, title: label, 'aria-label': label, onclick: onClick }, icon(name));
}

export function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  sec = Math.floor(sec);
  const hh = Math.floor(sec / 3600);
  const mm = Math.floor((sec % 3600) / 60);
  const ss = String(sec % 60).padStart(2, '0');
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

export function fmtDuration(sec) {
  sec = Math.round(sec || 0);
  const hh = Math.floor(sec / 3600);
  const mm = Math.round((sec % 3600) / 60);
  if (hh) return `${hh}時間${mm ? `${mm}分` : ''}`;
  return `${Math.max(1, mm)}分`;
}

export function fmtDate(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function fmtSize(bytes) {
  if (!bytes) return '';
  if (bytes > 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

export const collator = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });

/** 並べ替え用キー（先頭の The を無視） */
export function sortKey(s) {
  return (s || '').replace(/^the\s+/i, '');
}

/** 検索用の正規化: 全角半角・大文字小文字・ひらがなカタカナを同一視 */
export function normalize(s) {
  return (s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
    .replace(/[\s　・･\-_.,'’"!?()（）［］\[\]{}]/g, '');
}

export function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

export function throttle(fn, ms) {
  let last = 0;
  let t;
  return (...a) => {
    const now = Date.now();
    clearTimeout(t);
    if (now - last >= ms) {
      last = now;
      fn(...a);
    } else {
      t = setTimeout(() => {
        last = Date.now();
        fn(...a);
      }, ms - (now - last));
    }
  };
}

export class Emitter {
  constructor() {
    this._h = new Map();
  }
  on(ev, fn) {
    if (!this._h.has(ev)) this._h.set(ev, new Set());
    this._h.get(ev).add(fn);
    return () => this._h.get(ev)?.delete(fn);
  }
  emit(ev, ...args) {
    for (const fn of [...(this._h.get(ev) || [])]) {
      try {
        fn(...args);
      } catch (e) {
        console.error(e);
      }
    }
  }
}

export function shuffleArray(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 文字列からパステル調の色を決める（アートワーク無しのプレースホルダー用） */
export function hueFrom(str) {
  let hsh = 0;
  for (let i = 0; i < (str || '').length; i++) hsh = (hsh * 31 + str.charCodeAt(i)) | 0;
  return Math.abs(hsh) % 360;
}

export function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

let toastTimer;
export function toast(message, { action, onAction, duration = 3200 } = {}) {
  let el = document.getElementById('toast');
  if (!el) {
    el = h('div#toast', { role: 'status', 'aria-live': 'polite' });
    document.body.append(el);
  }
  el.replaceChildren(h('span', message));
  if (action) {
    el.append(
      h('button', {
        type: 'button',
        onclick: () => {
          el.classList.remove('show');
          onAction?.();
        },
      }, action),
    );
  }
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

export const isTouch = () => matchMedia('(pointer: coarse)').matches;

export function detectDevice() {
  const ua = navigator.userAgent;
  const isIPad = /iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isIPhone = /iPhone|iPod/.test(ua);
  const isAndroid = /Android/.test(ua);
  const isAndroidTablet = isAndroid && !/Mobile/.test(ua);
  let os = 'PC';
  if (isIPhone) os = 'iPhone';
  else if (isIPad) os = 'iPad';
  else if (isAndroidTablet) os = 'Android タブレット';
  else if (isAndroid) os = 'Android';
  else if (/Windows/.test(ua)) os = 'Windows PC';
  else if (/Mac OS X/.test(ua)) os = 'Mac';
  else if (/Linux/.test(ua)) os = 'Linux';
  let browser = '';
  if (/Edg\//.test(ua)) browser = 'Edge';
  else if (/Firefox\//.test(ua)) browser = 'Firefox';
  else if (/Chrome\//.test(ua) || /CriOS/.test(ua)) browser = 'Chrome';
  else if (/Safari\//.test(ua)) browser = 'Safari';
  const kind = isIPhone || (isAndroid && !isAndroidTablet) ? 'mobile' : isIPad || isAndroidTablet ? 'tablet' : 'desktop';
  return { os, browser, kind, isIOS: isIPhone || isIPad };
}
