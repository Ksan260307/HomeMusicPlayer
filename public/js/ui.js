// 再利用する UI 部品: アートワーク・仮想リスト・メニュー・アクションシート・ダイアログ
import { api } from './api.js';
import { h, icon, hueFrom } from './util.js';

export const isMobileLayout = () => document.documentElement.dataset.layout === 'mobile';

// ------------------------------------------------------------ アートワーク
const failedArt = new Set();
export function artEl(album, size = 'sm', cls = '') {
  const el = h('div.art', { class: cls });
  el.style.setProperty('--art-h', String(hueFrom(`${album?.t || ''}${album?.a || ''}`)));
  el.append(icon('music', 'art-ph'));
  if (album?.id && !failedArt.has(album.id)) {
    const img = h('img', { alt: '', loading: 'lazy', decoding: 'async', draggable: false });
    img.addEventListener('load', () => el.classList.add('loaded'));
    img.addEventListener('error', () => {
      failedArt.add(album.id);
      img.remove();
    });
    img.src = api.artUrl(album.id, size);
    el.append(img);
  }
  return el;
}

// ------------------------------------------------------------ 仮想スクロールリスト（1万曲でも軽快に）
export class VirtualList {
  constructor({ scroller, rowHeight, count, render, overscan = 10, className = '' }) {
    this.scroller = scroller;
    this.rowHeight = rowHeight;
    this.count = count;
    this.render = render;
    this.overscan = overscan;
    this.rows = new Map();
    this.el = h('div.vlist', { class: className, role: 'rowgroup' });
    this.el.style.height = `${count * rowHeight}px`;
    this.raf = 0;
    this.onScroll = () => {
      if (!this.raf) {
        this.raf = requestAnimationFrame(() => {
          this.raf = 0;
          this.update();
        });
      }
    };
    scroller.addEventListener('scroll', this.onScroll, { passive: true });
    this.ro = new ResizeObserver(this.onScroll);
    this.ro.observe(scroller);
  }

  offsetTop() {
    const a = this.el.getBoundingClientRect().top;
    const b = this.scroller.getBoundingClientRect().top;
    return a - b + this.scroller.scrollTop;
  }

  update() {
    if (!this.el.isConnected) return;
    const rh = this.rowHeight;
    const viewTop = this.scroller.scrollTop - this.offsetTop();
    const viewH = this.scroller.clientHeight;
    const start = Math.max(0, Math.floor(viewTop / rh) - this.overscan);
    const end = Math.min(this.count, Math.ceil((viewTop + viewH) / rh) + this.overscan);
    for (const [i, row] of this.rows) {
      if (i < start || i >= end) {
        row.remove();
        this.rows.delete(i);
      }
    }
    const frag = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      if (this.rows.has(i)) continue;
      const row = this.render(i);
      row.style.transform = `translateY(${i * rh}px)`;
      row.style.height = `${rh}px`;
      row.classList.add('vrow');
      this.rows.set(i, row);
      frag.append(row);
    }
    this.el.append(frag);
  }

  setCount(n) {
    this.count = n;
    this.el.style.height = `${n * this.rowHeight}px`;
    this.refresh();
  }

  refresh() {
    for (const row of this.rows.values()) row.remove();
    this.rows.clear();
    this.update();
  }

  forEachVisible(fn) {
    for (const [i, row] of this.rows) fn(row, i);
  }

  scrollToIndex(i) {
    const top = this.offsetTop() + i * this.rowHeight;
    const vh = this.scroller.clientHeight;
    const cur = this.scroller.scrollTop;
    if (top < cur + 40 || top > cur + vh - this.rowHeight * 2) this.scroller.scrollTop = top - vh / 3;
  }

  destroy() {
    this.scroller.removeEventListener('scroll', this.onScroll);
    this.ro.disconnect();
    cancelAnimationFrame(this.raf);
  }
}

// ------------------------------------------------------------ ポップアップメニュー / アクションシート
let openMenuEl = null;

export function closeMenu() {
  if (openMenuEl) {
    openMenuEl.close();
    openMenuEl = null;
  }
}

function normalizeItems(items) {
  const out = [];
  for (const it of items) {
    if (!it) continue;
    if (it === '-') {
      if (out.length && out[out.length - 1] !== '-') out.push('-');
    } else out.push(it);
  }
  while (out[out.length - 1] === '-') out.pop();
  return out;
}

/**
 * items: [{label, icon, action, submenu: () => items, danger, checked, disabled, hint}, '-']
 * opts: { x, y } もしくは { anchor: Element }, title（シート用の見出し）
 */
export function showMenu(items, opts = {}) {
  closeMenu();
  items = normalizeItems(items);
  if (isMobileLayout() || opts.sheet) return showSheet(items, opts);
  return showPopup(items, opts);
}

function menuItemEl(it, onPick, isSheet) {
  if (it === '-') return h('div.menu-sep', { role: 'separator' });
  const btn = h(
    'button.menu-item',
    { type: 'button', role: 'menuitem', disabled: !!it.disabled, class: it.danger ? 'danger' : '' },
    h('span.menu-ic', it.checked ? icon('check') : it.icon ? icon(it.icon) : null),
    h('span.menu-label', it.label),
    it.hint ? h('span.menu-hint', it.hint) : null,
    it.submenu ? h('span.menu-sub', icon(isSheet ? 'chevron-right' : 'chevron-right')) : null,
  );
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onPick(it, btn);
  });
  return btn;
}

function showPopup(items, opts, parent = null) {
  const menu = h('div.menu', { role: 'menu' });
  let sub = null;
  const closeSub = () => {
    sub?.close(true);
    sub = null;
  };
  const api_ = {
    el: menu,
    close(fromParent) {
      closeSub();
      menu.remove();
      if (!parent && !fromParent) {
        document.removeEventListener('pointerdown', outside, true);
        window.removeEventListener('blur', onBlur);
        document.removeEventListener('keydown', onKey, true);
        window.removeEventListener('resize', onBlur);
      }
    },
  };
  const pick = (it, btn) => {
    if (it.disabled) return;
    if (it.submenu) {
      closeSub();
      const r = btn.getBoundingClientRect();
      sub = showPopup(normalizeItems(it.submenu()), { x: r.right - 4, y: r.top - 6, alignLeftOf: r.left + 4 }, api_);
      return;
    }
    closeMenu();
    it.action?.();
  };
  for (const it of items) {
    const el = menuItemEl(it, pick, false);
    if (it !== '-' && it.submenu) {
      el.addEventListener('mouseenter', () => pick(it, el));
    } else if (it !== '-') {
      el.addEventListener('mouseenter', closeSub);
    }
    menu.append(el);
  }
  document.body.append(menu);
  // 位置決め（画面からはみ出さないように）
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const mr = menu.getBoundingClientRect();
  let x = opts.x ?? 0;
  let y = opts.y ?? 0;
  if (opts.anchor) {
    const r = opts.anchor.getBoundingClientRect();
    x = opts.align === 'right' ? r.right - mr.width : r.left;
    y = r.bottom + 4;
    if (y + mr.height > vh - 8) y = r.top - mr.height - 4;
  }
  if (x + mr.width > vw - 8) x = opts.alignLeftOf != null ? opts.alignLeftOf - mr.width : vw - mr.width - 8;
  if (y + mr.height > vh - 8) y = Math.max(8, vh - mr.height - 8);
  menu.style.left = `${Math.max(8, x)}px`;
  menu.style.top = `${Math.max(8, y)}px`;
  menu.style.maxHeight = `${vh - 16}px`;

  const outside = (e) => {
    if (!e.target.closest('.menu')) closeMenu();
  };
  const onBlur = () => closeMenu();
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      closeMenu();
    }
  };
  if (!parent) {
    setTimeout(() => {
      document.addEventListener('pointerdown', outside, true);
      window.addEventListener('blur', onBlur);
      window.addEventListener('resize', onBlur);
    });
    document.addEventListener('keydown', onKey, true);
    openMenuEl = api_;
  }
  return api_;
}

function showSheet(items, opts) {
  const backdrop = h('div.sheet-backdrop');
  const sheet = h('div.sheet', { role: 'menu' });
  const render = (list, title, back) => {
    sheet.replaceChildren();
    sheet.append(h('div.sheet-handle'));
    if (title || back) {
      sheet.append(
        h('div.sheet-head',
          back ? h('button.icon-btn', { type: 'button', 'aria-label': '戻る', onclick: back }, icon('chevron-left')) : null,
          opts.titleArt && !back ? opts.titleArt : null,
          h('div.sheet-title', h('div.t1', title || ''), opts.subtitle && !back ? h('div.t2', opts.subtitle) : null)),
      );
    }
    const body = h('div.sheet-body');
    for (const it of list) {
      body.append(menuItemEl(it, (picked) => {
        if (picked.disabled) return;
        if (picked.submenu) {
          render(normalizeItems(picked.submenu()), picked.label, () => render(items, opts.title));
          return;
        }
        api_.close();
        picked.action?.();
      }, true));
    }
    sheet.append(body);
    sheet.append(h('button.sheet-cancel', { type: 'button', onclick: () => api_.close() }, 'キャンセル'));
  };
  const api_ = {
    el: sheet,
    close() {
      backdrop.classList.remove('show');
      sheet.classList.remove('show');
      setTimeout(() => {
        backdrop.remove();
        sheet.remove();
      }, 220);
      if (openMenuEl === api_) openMenuEl = null;
    },
  };
  backdrop.addEventListener('click', () => api_.close());
  render(items, opts.title);
  document.body.append(backdrop, sheet);
  requestAnimationFrame(() => {
    backdrop.classList.add('show');
    sheet.classList.add('show');
  });
  openMenuEl = api_;
  return api_;
}

// ------------------------------------------------------------ ダイアログ
const modalStack = [];

export function modal({ title, body, actions = [], wide = false, cls = '', onClose, dismissible = true }) {
  const backdrop = h('div.modal-backdrop');
  const box = h('div.modal', { role: 'dialog', 'aria-modal': 'true', 'aria-label': title || '', class: `${wide ? 'wide' : ''} ${cls}` });
  const close = (result) => {
    const i = modalStack.indexOf(api_);
    if (i >= 0) modalStack.splice(i, 1);
    backdrop.classList.remove('show');
    setTimeout(() => backdrop.remove(), 180);
    document.removeEventListener('keydown', onKey, true);
    onClose?.(result);
  };
  const onKey = (e) => {
    if (modalStack[modalStack.length - 1] !== api_) return;
    if (e.key === 'Escape' && dismissible) {
      e.stopPropagation();
      close(null);
    }
  };
  const head = h('div.modal-head', h('h2', title || ''), dismissible ? h('button.icon-btn', { type: 'button', 'aria-label': '閉じる', onclick: () => close(null) }, icon('x')) : null);
  const content = h('div.modal-body', body);
  box.append(head, content);
  if (actions.length) {
    const foot = h('div.modal-foot');
    for (const a of actions) {
      foot.append(
        h('button.btn', {
          type: 'button',
          class: `${a.primary ? 'primary' : ''} ${a.danger ? 'danger' : ''}`,
          onclick: async () => {
            const r = await a.onClick?.();
            if (r !== false) close(a.value ?? r);
          },
        }, a.label),
      );
    }
    box.append(foot);
  }
  backdrop.append(box);
  backdrop.addEventListener('pointerdown', (e) => {
    if (e.target === backdrop && dismissible) close(null);
  });
  document.body.append(backdrop);
  document.addEventListener('keydown', onKey, true);
  requestAnimationFrame(() => backdrop.classList.add('show'));
  const api_ = { el: box, body: content, close };
  modalStack.push(api_);
  setTimeout(() => box.querySelector('input, select, textarea, .btn.primary')?.focus(), 50);
  return api_;
}

export function promptDialog(title, value = '', { placeholder = '', okLabel = 'OK' } = {}) {
  return new Promise((resolve) => {
    const input = h('input.input', { type: 'text', value, placeholder, 'aria-label': title });
    let m;
    const ok = () => {
      const v = input.value.trim();
      if (!v) {
        input.focus();
        return false;
      }
      resolve(v);
      return true;
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && ok()) m.close(true);
    });
    m = modal({
      title,
      body: input,
      actions: [
        { label: 'キャンセル', onClick: () => resolve(null) },
        { label: okLabel, primary: true, onClick: () => ok() },
      ],
      onClose: (r) => {
        if (r == null) resolve(null);
      },
    });
    setTimeout(() => input.select(), 60);
  });
}

export function confirmDialog(title, message, { okLabel = 'OK', danger = false } = {}) {
  return new Promise((resolve) => {
    modal({
      title,
      body: h('p.modal-text', message),
      actions: [
        { label: 'キャンセル', value: false },
        { label: okLabel, primary: !danger, danger, value: true },
      ],
      onClose: (r) => resolve(!!r),
    });
  });
}

// ------------------------------------------------------------ 長押し（スマホでのメニュー表示用）
export function onLongPress(el, fn, ms = 500) {
  let timer = null;
  let sx = 0;
  let sy = 0;
  el.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    sx = t.clientX;
    sy = t.clientY;
    timer = setTimeout(() => {
      timer = null;
      el.dataset.longpressed = '1';
      fn(e);
    }, ms);
  }, { passive: true });
  const cancel = () => {
    clearTimeout(timer);
    timer = null;
  };
  el.addEventListener('touchmove', (e) => {
    const t = e.touches[0];
    if (Math.abs(t.clientX - sx) > 10 || Math.abs(t.clientY - sy) > 10) cancel();
  }, { passive: true });
  el.addEventListener('touchend', cancel);
  el.addEventListener('touchcancel', cancel);
  el.addEventListener('click', (e) => {
    if (el.dataset.longpressed) {
      delete el.dataset.longpressed;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
}
