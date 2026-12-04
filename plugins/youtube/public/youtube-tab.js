// The YouTube tab on the browse page: Home (continue watching, your
// subscriptions, trending), channels, playlists and search. Videos play in the
// regular player (/canvas2), so they work in the car like any film.

import { registerTab } from '/tab-registry.js';
import { createQueue, saveQueue } from '/music-queue.js';

const TAB_ID = 'youtube';
const VIEW_KEY = 'simkoplex.youtube.view';
let root = null;
let token = 0; // bumps on every navigation, so a slow answer never draws over a newer screen
let stack = [];
let current = { view: 'home' };

const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) if (child != null) node.append(child);
  return node;
};

async function api(path, init) {
  const res = await fetch(path, { credentials: 'same-origin', ...init });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || 'YouTube is not available right now.');
  return body;
}

const clock = ms => {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};
const views = n => (n == null ? '' : n >= 1e9 ? `${(n / 1e9).toFixed(1)}B views` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M views` : n >= 1e3 ? `${Math.round(n / 1e3)}K views` : `${n} views`);
const subscribers = n => (n == null ? '' : `${views(n).replace(' views', '')} subscribers`);
const initials = name => (name || '?').trim().split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase();

function avatar(url, name) {
  if (!url) return el('div', { class: 'yt-avatar', 'aria-hidden': 'true', text: initials(name) });
  const img = el('img', { class: 'yt-avatar', alt: '', loading: 'lazy', src: url });
  img.addEventListener('error', () => img.replaceWith(el('div', { class: 'yt-avatar', 'aria-hidden': 'true', text: initials(name) })), { once: true });
  return img;
}

// ---- Playing ----------------------------------------------------------

function browseParams(params) {
  params.set('tab', TAB_ID);
  return params;
}
function play(item) {
  const params = new URLSearchParams({ key: item.ratingKey });
  if (item.viewOffset > 30000 && (!item.durationMs || item.viewOffset < item.durationMs * 0.9)) params.set('resume', String(Math.max(0, Math.floor(item.viewOffset / 1000) - 3)));
  remember();
  location.href = `/canvas2?${browseParams(params)}`;
}
function playAll(label, items, { shuffle = false, start = 0 } = {}) {
  const playable = items.filter(item => !item.live);
  if (!playable.length) return;
  const queue = createQueue({ label, items: playable, start, shuffle });
  const params = new URLSearchParams({ key: queue.items[queue.index].ratingKey });
  if (saveQueue(sessionStorage, queue)) params.set('videoQueue', queue.id);
  remember();
  location.href = `/canvas2?${browseParams(params)}`;
}

// ---- Cards ------------------------------------------------------------

function videoCard(item, { list, label } = {}) {
  const thumb = el('div', { class: 'yt-thumb' }, el('img', { alt: '', loading: 'lazy', src: item.thumbnail }));
  if (item.live) thumb.append(el('span', { class: 'yt-dur live', text: 'LIVE' }));
  else if (item.durationMs) thumb.append(el('span', { class: 'yt-dur', text: clock(item.durationMs) }));
  if (item.watched) thumb.append(el('span', { class: 'yt-watched', text: 'Watched' }));
  else if (item.viewOffset && item.durationMs) {
    thumb.append(el('div', { class: 'yt-prog' }, el('i', { style: `width:${Math.min(100, (item.viewOffset / item.durationMs) * 100).toFixed(1)}%` })));
  }
  const meta = [item.published, views(item.views)].filter(Boolean).join(' · ');
  const card = el('article', { class: 'yt-card', tabindex: '0', role: 'link', 'aria-label': `Play ${item.title}` },
    thumb,
    el('div', { class: 'yt-title', text: item.title }),
    item.authorId && current.view !== 'channel'
      ? el('div', { class: 'yt-meta' }, el('button', { type: 'button', class: 'yt-author', text: item.author, onclick: e => { e.stopPropagation(); go({ view: 'channel', id: item.authorId, title: item.author }); } }))
      : el('div', { class: 'yt-meta', text: item.author || '' }),
    meta ? el('div', { class: 'yt-meta', text: meta }) : null);
  const open = () => {
    if (item.live) { alert('Live streams can\'t be played here yet.'); return; }
    if (list && list.length > 1) playAll(label || 'YouTube', list, { start: list.indexOf(item) });
    else play(item);
  };
  card.addEventListener('click', open);
  card.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
  return card;
}
function channelTile(c) {
  return el('button', { type: 'button', class: 'yt-chan', onclick: () => go({ view: 'channel', id: c.id, title: c.title }) },
    avatar(c.thumbnail, c.title), el('span', { class: 'name', text: c.title }),
    c.subscribers != null ? el('span', { class: 'yt-meta', text: subscribers(c.subscribers) }) : null);
}
function playlistCard(p) {
  const thumb = el('div', { class: 'yt-thumb' }, p.thumbnail ? el('img', { alt: '', loading: 'lazy', src: p.thumbnail }) : null,
    el('span', { class: 'yt-dur', text: `${p.count} videos` }));
  const card = el('article', { class: 'yt-card', tabindex: '0', role: 'link', 'aria-label': `Open playlist ${p.title}` },
    thumb, el('div', { class: 'yt-title', text: p.title }), el('div', { class: 'yt-meta', text: p.author || '' }));
  const open = () => go({ view: 'playlist', id: p.id, title: p.title });
  card.addEventListener('click', open);
  card.addEventListener('keydown', e => { if (e.key === 'Enter') open(); });
  return card;
}

const section = (title, body) => el('section', { class: 'yt-section' }, title ? el('h2', { text: title }) : null, body);
const videoGrid = (items, opts) => el('div', { class: 'yt-grid' }, items.map(item => videoCard(item, opts)));
const videoRow = (items, opts) => el('div', { class: 'yt-row' }, items.map(item => videoCard(item, opts)));
const empty = (title, text) => el('div', { class: 'yt-empty' }, el('strong', { text: title }), text);

// ---- Screens ----------------------------------------------------------

// No Trending tab: YouTube's trending list is now nearly all live streams, which can't play here.
const NAV = [['home', 'Home'], ['subscriptions', 'Channels'], ['playlists', 'Playlists']];

function frame() {
  const nav = el('nav', { class: 'yt-nav', 'aria-label': 'YouTube' });
  if (stack.length) nav.append(el('button', { type: 'button', class: 'yt-back', onclick: back, 'aria-label': 'Back' }, '← Back'));
  for (const [id, label] of NAV) {
    nav.append(el('button', { type: 'button', 'aria-pressed': String(current.view === id), onclick: () => go({ view: id }, { reset: true }) }, label));
  }
  const body = el('div', { class: 'yt-body' }, el('div', { class: 'yt-loading', role: 'status', 'aria-label': 'Loading' }));
  root.replaceChildren(el('div', { class: 'yt' }, nav, body));
  return body;
}

const screens = {
  async home() {
    const data = await api('/api/youtube/home');
    const parts = [];
    if (data.continue.length) parts.push(section('Continue watching', videoRow(data.continue)));
    if (data.popular?.length) parts.push(section('Popular on your channels', videoRow(data.popular)));
    if (data.subscriptions.length) parts.push(section('Latest from your channels', videoGrid(data.subscriptions)));
    else parts.push(section(null, empty(data.account ? 'No subscriptions yet' : 'No YouTube account linked',
      data.account ? 'Search for a channel and tap Subscribe, or import your YouTube subscriptions into Invidious.' : 'Search works without one.')));
    if (data.trending.length) parts.push(section('Trending', videoRow(data.trending)));
    return parts;
  },
  async subscriptions() {
    const { items } = await api('/api/youtube/subscriptions');
    return items.length ? [section('Your channels', el('div', { class: 'yt-chans' }, items.map(channelTile)))]
      : [empty('No channels yet', 'Search for a channel and tap Subscribe.')];
  },
  async playlists() {
    const { items } = await api('/api/youtube/playlists');
    return items.length ? [section('Your playlists', el('div', { class: 'yt-grid' }, items.map(playlistCard)))]
      : [empty('No playlists yet', 'Playlists you make in Invidious show up here.')];
  },
  async trending() {
    const { items } = await api('/api/youtube/trending');
    return items.length ? [section('Trending', videoGrid(items))] : [empty('Nothing trending', 'YouTube did not send a trending list.')];
  },
  async channel({ id }) {
    const data = await api(`/api/youtube/channel/${encodeURIComponent(id)}`);
    const c = data.channel;
    let subscribed = c.subscribed;
    const subscribe = el('button', { type: 'button', class: `yt-btn ${subscribed ? 'subscribed' : 'primary'}`, text: subscribed ? 'Subscribed' : 'Subscribe' });
    subscribe.addEventListener('click', async () => {
      subscribe.disabled = true;
      try {
        await api(`/api/youtube/subscription/${encodeURIComponent(id)}`, { method: subscribed ? 'DELETE' : 'POST' });
        subscribed = !subscribed;
        subscribe.textContent = subscribed ? 'Subscribed' : 'Subscribe';
        subscribe.className = `yt-btn ${subscribed ? 'subscribed' : 'primary'}`;
      } catch (err) { alert(err.message); } finally { subscribe.disabled = false; }
    });
    const items = [...data.items];
    const grid = videoGrid(items);
    const head = el('header', { class: 'yt-head' }, avatar(c.thumbnail, c.title),
      el('div', { class: 'grow' }, el('h1', { text: c.title }), el('p', { text: subscribers(c.subscribers) })),
      el('div', { class: 'actions' },
        el('button', { type: 'button', class: 'yt-btn', text: 'Play latest', onclick: () => playAll(c.title, items) }),
        subscribe));
    const parts = [head, section('Videos', grid)];
    let continuation = data.continuation;
    if (continuation) {
      const more = el('button', { type: 'button', class: 'yt-btn', text: 'Load more' });
      more.addEventListener('click', async () => {
        more.disabled = true;
        try {
          const next = await api(`/api/youtube/channel/${encodeURIComponent(id)}/videos?continuation=${encodeURIComponent(continuation)}`);
          items.push(...next.items);
          grid.append(...next.items.map(item => videoCard(item)));
          continuation = next.continuation;
          if (!continuation) more.remove();
        } catch (err) { alert(err.message); } finally { more.disabled = false; }
      });
      parts.push(el('div', { class: 'yt-more' }, more));
    }
    return parts;
  },
  async playlist({ id }) {
    const data = await api(`/api/youtube/playlist/${encodeURIComponent(id)}`);
    const p = data.playlist || { title: current.title || 'Playlist', count: data.items.length };
    const head = el('header', { class: 'yt-head' },
      el('div', { class: 'grow' }, el('h1', { text: p.title }), el('p', { text: [p.author, `${p.count} videos`].filter(Boolean).join(' · ') })),
      el('div', { class: 'actions' },
        el('button', { type: 'button', class: 'yt-btn primary', text: 'Play all', onclick: () => playAll(p.title, data.items) }),
        el('button', { type: 'button', class: 'yt-btn', text: 'Shuffle', onclick: () => playAll(p.title, data.items, { shuffle: true }) })));
    return [head, data.items.length ? videoGrid(data.items, { list: data.items, label: p.title }) : empty('Empty playlist', '')];
  },
  async search({ q }) {
    const data = await api(`/api/youtube/search?q=${encodeURIComponent(q)}`);
    const parts = [];
    if (data.channels.length) parts.push(section('Channels', el('div', { class: 'yt-row' }, data.channels.map(channelTile))));
    if (data.playlists.length) parts.push(section('Playlists', el('div', { class: 'yt-row' }, data.playlists.map(playlistCard))));
    if (!data.videos.length) return parts.length ? parts : [empty(`No results for “${q}”`, 'Try other words.')];
    const seen = new Set(data.videos.map(v => v.videoId));
    const grid = videoGrid(data.videos);
    parts.push(section(`Videos for “${q}”`, grid));
    let next = 2;
    if (data.more) {
      const more = el('button', { type: 'button', class: 'yt-btn', text: 'Load more' });
      more.addEventListener('click', async () => {
        more.disabled = true;
        more.textContent = 'Loading…';
        try {
          const page = await api(`/api/youtube/search?q=${encodeURIComponent(q)}&page=${next++}`);
          const fresh = page.videos.filter(v => !seen.has(v.videoId));
          fresh.forEach(v => seen.add(v.videoId));
          grid.append(...fresh.map(item => videoCard(item)));
          if (!page.more) more.remove();
        } catch (err) { alert(err.message); } finally { more.disabled = false; more.textContent = 'Load more'; }
      });
      parts.push(el('div', { class: 'yt-more' }, more));
    }
    return parts;
  },
};

async function render() {
  const mine = ++token;
  const body = frame();
  try {
    const parts = await screens[current.view](current);
    if (mine !== token) return;
    body.replaceChildren(...parts);
  } catch (err) {
    if (mine !== token) return;
    body.replaceChildren(el('div', { class: 'yt-error', role: 'alert' }, err.message, ' ',
      el('button', { type: 'button', class: 'yt-btn', text: 'Try again', onclick: render })));
  }
}

function go(next, { reset = false } = {}) {
  if (reset) stack = [];
  else stack.push(current);
  current = next;
  window.scrollTo({ top: 0 });
  render();
}
function back() {
  current = stack.pop() || { view: 'home' };
  render();
}
function remember() {
  try { sessionStorage.setItem(VIEW_KEY, JSON.stringify({ current, stack: stack.slice(-10), scroll: window.scrollY })); } catch { /* fine */ }
}
function restore() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(VIEW_KEY) || 'null');
    if (saved?.current?.view && screens[saved.current.view]) { current = saved.current; stack = Array.isArray(saved.stack) ? saved.stack : []; return saved.scroll || 0; }
  } catch { /* start at home */ }
  return 0;
}

function ensureStyles() {
  if (document.getElementById('yt-tab-css')) return;
  document.head.append(el('link', { id: 'yt-tab-css', rel: 'stylesheet', href: '/youtube/youtube-tab.css' }));
}

registerTab({
  id: TAB_ID,
  label: 'YouTube',
  async onOpen() {
    ensureStyles();
    root = document.getElementById('pluginTabRoot');
    root.hidden = false;
    const scroll = restore();
    await render();
    if (scroll) requestAnimationFrame(() => window.scrollTo({ top: scroll }));
  },
  onClose() {
    remember();
    token++;
    if (root) root.replaceChildren();
  },
  onSearch(query) {
    const q = String(query || '').trim();
    if (!q) { go({ view: 'home' }, { reset: true }); return; }
    go({ view: 'search', q }, { reset: current.view === 'search' });
  },
});
