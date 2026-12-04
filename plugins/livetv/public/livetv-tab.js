// The Live TV tab: a channel guide. Tap a channel, or a show on now, to watch
// it in the regular player's live mode (works in the car like everything else).

import { registerTab } from '/tab-registry.js';

const TAB_ID = 'livetv';
const PX_PER_MIN = 6;              // 30 minutes = 180 px
const HOURS = 6;
const FAV_KEY = 'simkoplex.livetv.favorites';
const GROUP_KEY = 'simkoplex.livetv.group';
let root = null;
let data = null;
let loadedAt = 0;
let group = null;
let query = '';
let ticker = null;
let token = 0;

const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'style') node.style.cssText = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) if (child != null) node.append(child);
  return node;
};

const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode */ } },
};
let favorites = new Set(store.get(FAV_KEY, []));

const clock = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const span = p => `${clock(p.start)} – ${clock(p.stop)}`;
const onNow = (channel, now = Date.now()) => channel.programmes.find(p => p.start <= now && p.stop > now) || null;

async function load(force = false) {
  if (!force && data && Date.now() - loadedAt < 10 * 60000) return data;
  const res = await fetch(`/api/livetv/guide?hours=${HOURS}`, { credentials: 'same-origin' });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || 'Live TV is not available right now.');
  data = body;
  loadedAt = Date.now();
  return data;
}

function watch(channel) {
  const now = onNow(channel);
  const params = new URLSearchParams({
    live: '1',
    src: `/api/livetv/stream/${channel.number}`,
    name: now ? `${channel.name} · ${now.title}` : channel.name,
    tab: TAB_ID,
  });
  location.href = `/canvas2?${params}`;
}

function details(channel, programme) {
  const now = Date.now();
  const airing = programme && programme.start <= now && programme.stop > now;
  const close = () => sheet.remove();
  const watchBtn = el('button', { type: 'button', class: 'ltv-btn primary', text: airing || !programme ? `Watch ${channel.name}` : `Watch ${channel.name} now`, onclick: () => watch(channel) });
  const sheet = el('div', { class: 'ltv-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': programme?.title || channel.name, onclick: e => { if (e.target === sheet) close(); } },
    el('div', { class: 'ltv-card' },
      el('h2', { text: programme?.title || channel.name }),
      el('div', { class: 'meta', text: [channel.number + ' ' + channel.name, programme ? span(programme) : null, programme?.episode, programme?.category].filter(Boolean).join(' · ') }),
      programme?.subtitle ? el('p', { text: programme.subtitle }) : null,
      programme?.desc ? el('p', { text: programme.desc }) : null,
      el('div', { class: 'actions' }, watchBtn, el('button', { type: 'button', class: 'ltv-btn', text: 'Close', onclick: close }))));
  sheet.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
  document.body.append(sheet);
  watchBtn.focus();
}

function visibleChannels() {
  let list = data.channels;
  if (group === '★') list = list.filter(c => favorites.has(c.number));
  else if (group) list = list.filter(c => c.group === group);
  if (query) {
    const q = query.toLowerCase();
    list = list.filter(c => c.name.toLowerCase().includes(q) || c.number === q || c.programmes.some(p => p.title.toLowerCase().includes(q)));
  }
  return list;
}

function logo(channel) {
  if (!channel.logo) return el('div', { class: 'ltv-logo blank', 'aria-hidden': 'true', text: channel.number });
  const img = el('img', { class: 'ltv-logo', alt: '', loading: 'lazy', src: channel.logo });
  img.addEventListener('error', () => img.replaceWith(el('div', { class: 'ltv-logo blank', 'aria-hidden': 'true', text: channel.number })), { once: true });
  return img;
}

function renderGrid(container) {
  const now = Date.now();
  const start = Math.floor((now - 30 * 60000) / (30 * 60000)) * 30 * 60000; // the half hour before now
  const end = start + HOURS * 3600000;
  const width = ((end - start) / 60000) * PX_PER_MIN;
  const x = ms => ((Math.max(start, Math.min(end, ms)) - start) / 60000) * PX_PER_MIN;

  const times = el('div', { class: 'ltv-times' }, el('div', { class: 'ltv-corner', text: 'Channel' }));
  for (let t = start; t < end; t += 30 * 60000) times.append(el('div', { class: 'ltv-slot', style: `width:${30 * PX_PER_MIN}px`, text: clock(t) }));

  const channels = visibleChannels();
  const rows = channels.map(channel => {
    const star = el('button', { type: 'button', class: 'ltv-star', 'aria-pressed': String(favorites.has(channel.number)), 'aria-label': `Favorite ${channel.name}`, text: favorites.has(channel.number) ? '★' : '☆' });
    star.addEventListener('click', e => {
      e.stopPropagation();
      if (favorites.has(channel.number)) favorites.delete(channel.number); else favorites.add(channel.number);
      store.set(FAV_KEY, [...favorites]);
      star.setAttribute('aria-pressed', String(favorites.has(channel.number)));
      star.textContent = favorites.has(channel.number) ? '★' : '☆';
    });
    const chan = el('div', { class: 'ltv-chan', role: 'button', tabindex: '0', 'aria-label': `Watch ${channel.number} ${channel.name}` },
      logo(channel), el('div', { class: 'txt' }, el('div', { class: 'num', text: channel.number }), el('div', { class: 'name', text: channel.name })), star);
    chan.addEventListener('click', () => watch(channel));
    chan.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); watch(channel); } });

    const track = el('div', { class: 'ltv-track', style: `width:${width}px` });
    const shown = channel.programmes.filter(p => p.stop > start && p.start < end);
    if (!shown.length) {
      track.append(el('button', { type: 'button', class: 'ltv-prog empty', style: `left:0;width:${width - 2}px`, onclick: () => watch(channel) },
        el('div', { class: 't', text: channel.name }), el('div', { class: 's', text: 'No guide information' })));
    }
    for (const p of shown) {
      const left = x(p.start);
      const w = Math.max(x(p.stop) - left - 2, 4);
      const airing = p.start <= now && p.stop > now;
      const block = el('button', { type: 'button', class: `ltv-prog${airing ? ' now' : p.stop <= now ? ' past' : ''}`, style: `left:${left}px;width:${w}px`,
        'aria-label': `${p.title}, ${span(p)}${airing ? ', on now' : ''}` },
        el('div', { class: 't', text: p.title }), w > 70 ? el('div', { class: 's', text: p.subtitle || span(p) }) : null);
      // On now: straight to the channel. Later: what it is, with a way to watch the channel.
      block.addEventListener('click', () => (airing ? watch(channel) : details(channel, p)));
      block.addEventListener('contextmenu', e => { e.preventDefault(); details(channel, p); });
      track.append(block);
    }
    return el('div', { class: 'ltv-row' }, chan, track);
  });

  const nowLine = el('div', { class: 'ltv-nowline', style: `left:calc(var(--ltv-chan) + ${x(now)}px)` });
  const grid = el('div', { class: 'ltv-grid', style: `width:calc(var(--ltv-chan) + ${width}px)` }, times, ...rows, nowLine);
  const scroll = el('div', { class: 'ltv-scroll' }, grid);
  container.replaceChildren(channels.length ? scroll : el('div', { class: 'ltv-empty' },
    el('strong', { text: group === '★' ? 'No favorites yet' : query ? `Nothing matches “${query}”` : 'No channels' }),
    group === '★' ? 'Tap the ☆ next to a channel to add it here.' : ''));
  // Start at the present: the now line a little in from the channel column.
  requestAnimationFrame(() => { scroll.scrollLeft = Math.max(0, x(now) - 60); });

  clearInterval(ticker);
  ticker = setInterval(() => {
    if (!nowLine.isConnected) return clearInterval(ticker);
    if (Date.now() >= end - 30 * 60000 || Date.now() - loadedAt > 15 * 60000) { render(true); return; }
    nowLine.style.left = `calc(var(--ltv-chan) + ${x(Date.now())}px)`;
  }, 60000);
}

function chips() {
  const options = [[null, 'All'], ['★', '★ Favorites'], ...data.groups.map(g => [g, g])];
  return el('div', { class: 'ltv-chips', role: 'toolbar', 'aria-label': 'Channel groups' }, options.map(([value, label]) =>
    el('button', { type: 'button', class: 'ltv-chip', 'aria-pressed': String(group === value), text: label,
      onclick: () => { group = value; store.set(GROUP_KEY, value); render(); } })));
}

async function render(force = false) {
  const mine = ++token;
  if (!data || force) root.replaceChildren(el('div', { class: 'ltv' }, el('div', { class: 'ltv-loading', role: 'status', 'aria-label': 'Loading guide' })));
  try {
    await load(force);
    if (mine !== token) return;
    if (group && group !== '★' && !data.groups.includes(group)) group = null;
    const body = el('div');
    root.replaceChildren(el('div', { class: 'ltv' }, el('div', { class: 'ltv-bar' }, chips()), body));
    renderGrid(body);
  } catch (err) {
    if (mine !== token) return;
    root.replaceChildren(el('div', { class: 'ltv' }, el('div', { class: 'ltv-error', role: 'alert' }, err.message, ' ',
      el('button', { type: 'button', class: 'ltv-btn', text: 'Try again', onclick: () => render(true) }))));
  }
}

function ensureStyles() {
  if (document.getElementById('ltv-tab-css')) return;
  document.head.append(el('link', { id: 'ltv-tab-css', rel: 'stylesheet', href: '/livetv/livetv-tab.css' }));
}

registerTab({
  id: TAB_ID,
  label: 'Live TV',
  async onOpen() {
    ensureStyles();
    root = document.getElementById('pluginTabRoot');
    root.hidden = false;
    group = store.get(GROUP_KEY, null);
    favorites = new Set(store.get(FAV_KEY, []));
    await render();
  },
  onClose() {
    token++;
    clearInterval(ticker);
    document.querySelector('.ltv-sheet')?.remove();
    if (root) root.replaceChildren();
  },
  onSearch(text) {
    query = String(text || '').trim();
    if (root && data) render();
  },
});
