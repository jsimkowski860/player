// YouTube (through Invidious) in the player: a "YouTube" tab beside the media
// server's libraries, and playback through the same canvas player, so a
// passenger can watch while the car is moving. No ads: videos come from your
// own Invidious instance and its companion.
//
// Settings (.env):
//   INVIDIOUS_URL   the Invidious server, e.g. http://invidious:3000 (required to turn this on)
//   INVIDIOUS_SID   a session ID of the Invidious account whose subscriptions and
//                   playlists to show (optional: without it, search, channels and
//                   trending still work)
//   YOUTUBE_REGION  two-letter region for trending and search (default US)
//
// See plugins/youtube/attach.js for how YouTube items reach the core's
// playback routes, and plugins/youtube/stream.js for how they are streamed.

import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createInvidiousClient, ids } from './youtube/invidious.js';
import { YouTubeStream } from './youtube/stream.js';
import { attachYouTube, isYouTubeId, YT_PREFIX } from './youtube/attach.js';
import { describeTrack, orderTracks } from '../subtitles.js';
import { normalizeQuality } from '../public/engine/quality-tiers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_FILES = {
  '/youtube/youtube-tab.js': { file: path.join(here, 'youtube', 'public', 'youtube-tab.js'), type: 'text/javascript; charset=utf-8' },
  '/youtube/youtube-tab.css': { file: path.join(here, 'youtube', 'public', 'youtube-tab.css'), type: 'text/css; charset=utf-8' },
};
const THUMB_NAMES = new Set(['default', 'mqdefault', 'hqdefault', 'sddefault', 'maxresdefault', 'hq720']);
const GGPHT_PATH = /^[A-Za-z0-9_\-/=.]{1,400}$/;
const SESSION = /^[a-f0-9]{32}$/;
const SEGMENT_PATH = /^yt\/([a-f0-9]{32})\/(\d{1,5})\.ts$/;
const STREAM_MAX_AGE_MS = 8 * 3600 * 1000;
const SEGMENT_WAIT_MS = 25000;
const INFO_TTL_MS = 10 * 60 * 1000;
const WATCHED_AT = 0.9;

const enabled = () => !!process.env.INVIDIOUS_URL;

// ---- Shaping Invidious answers into what the pages read ----------------

const thumb = videoId => `/api/youtube/img/vi/${videoId}/mqdefault.jpg`;
function avatar(thumbnails, size = 176) {
  const list = Array.isArray(thumbnails) ? thumbnails : [];
  const best = list.find(t => t.width >= size) || list.at(-1);
  if (!best?.url) return null;
  try {
    const url = new URL(best.url, 'https://yt3.ggpht.com');
    if (!/^yt3\.(ggpht|googleusercontent)\.com$/.test(url.hostname)) {
      // Invidious already rewrote it to its own /ggpht/ path.
      return url.pathname.startsWith('/ggpht/') ? `/api/youtube/img${url.pathname}` : null;
    }
    const p = url.pathname.replace(/=s\d+[^/]*$/, `=s${size}-c-k-c0x00ffffff-no-rj`);
    return GGPHT_PATH.test(p.slice(1)) ? `/api/youtube/img/ggpht${p}` : null;
  } catch { return null; }
}

// "3 days ago", worked out here from the upload time: YouTube's own wording comes
// in whatever language it picks for the server (Arabic, for one), which garbles the line.
const UNITS = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
export function ago(published, fallback, now = Date.now()) {
  const seconds = Math.floor(now / 1000) - Number(published);
  if (Number(published) > 0 && seconds >= 0) {
    for (const [unit, size] of UNITS) {
      const n = Math.floor(seconds / size);
      if (n >= 1) return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
    }
    // Under a minute means no real date: Invidious stamps trending videos "now".
    return '';
  }
  return /^[\x20-\x7e]*$/.test(fallback || '') ? fallback || '' : '';
}

function videoItem(v, progress) {
  if (!v || !ids.VIDEO_ID.test(v.videoId || '')) return null;
  const durationMs = Number(v.lengthSeconds) > 0 ? Number(v.lengthSeconds) * 1000 : null;
  const saved = progress?.get(v.videoId);
  return {
    ratingKey: `${YT_PREFIX}${v.videoId}`,
    videoId: v.videoId,
    type: 'movie',
    title: String(v.title || ''),
    author: String(v.author || ''),
    authorId: ids.CHANNEL_ID.test(v.authorId || '') ? v.authorId : null,
    durationMs,
    published: ago(v.published, v.publishedText),
    views: Number.isFinite(v.viewCount) ? v.viewCount : null,
    live: !!(v.liveNow || v.isUpcoming),
    thumbnail: thumb(v.videoId),
    viewOffset: saved && !saved.watched ? saved.timeMs : 0,
    watched: !!saved?.watched,
  };
}
const channelItem = c => (ids.CHANNEL_ID.test(c?.authorId || '') ? {
  type: 'channel', id: c.authorId, title: String(c.author || ''), thumbnail: avatar(c.authorThumbnails),
  subscribers: Number.isFinite(c.subCount) ? c.subCount : null, description: String(c.description || '').slice(0, 300),
} : null);
function playlistItem(p) {
  if (!ids.PLAYLIST_ID.test(p?.playlistId || '')) return null;
  let first = p.videos?.[0]?.videoId;
  if (!first && p.playlistThumbnail) first = /\/vi\/([A-Za-z0-9_-]{11})\//.exec(p.playlistThumbnail)?.[1];
  return { type: 'playlist', id: p.playlistId, title: String(p.title || ''), author: String(p.author || ''), count: Number(p.videoCount) || 0, thumbnail: first ? thumb(first) : null };
}
const subscriptionItem = s => (ids.CHANNEL_ID.test(s?.authorId || '') ? { type: 'channel', id: s.authorId, title: String(s.author || '') } : null);
const compact = list => list.filter(Boolean);

// Invidious's subscription list has each channel's name and ID only, no picture. The picture
// comes from the channel's own page, looked up a few at a time and kept for a day; a list is
// never held up more than `waitMs` (channels still being looked up show their initials and
// have their picture next time).
export function createAvatarCache(lookup, { ttlMs = 24 * 3600 * 1000, parallel = 6, waitMs = 6000 } = {}) {
  const known = new Map(); // channel ID → { url, at }
  const pending = new Map();
  const fresh = id => { const hit = known.get(id); return hit && Date.now() - hit.at < ttlMs ? hit : null; };
  function fetchOne(id) {
    if (!pending.has(id)) {
      pending.set(id, lookup(id).then(url => { known.set(id, { url: url || null, at: Date.now() }); })
        .catch(() => { /* tried again next time */ }).finally(() => pending.delete(id)));
    }
    return pending.get(id);
  }
  return {
    remember(id, url) { if (url) known.set(id, { url, at: Date.now() }); },
    async fill(items) {
      const missing = items.filter(item => !item.thumbnail && !fresh(item.id)).map(item => item.id);
      const queue = [...missing];
      const workers = Array.from({ length: Math.min(parallel, queue.length) }, async () => {
        while (queue.length) await fetchOne(queue.shift());
      });
      await Promise.race([Promise.all(workers), new Promise(resolve => { setTimeout(resolve, waitMs).unref?.(); })]);
      return items.map(item => (item.thumbnail ? item : { ...item, thumbnail: fresh(item.id)?.url || null }));
    },
  };
}

export default {
  async registerRoutes(app, context) {
    if (!enabled()) { console.log('YouTube: INVIDIOUS_URL is not set, so the YouTube tab is off.'); return; }
    const client = createInvidiousClient({ baseUrl: process.env.INVIDIOUS_URL, sid: process.env.INVIDIOUS_SID || '', region: /^[A-Z]{2}$/.test(process.env.YOUTUBE_REGION || '') ? process.env.YOUTUBE_REGION : 'US' });
    const progressStore = context.store.collection('youtube-progress');
    // Resume points older than half a year are forgotten.
    const cutoff = Date.now() - 180 * 24 * 3600 * 1000;
    for (const [key, entry] of await progressStore.entries()) if (!(entry?.updatedAt > cutoff)) await progressStore.delete(key);
    const streams = new Map();
    const infoCache = new Map();

    // Each person's own resume points: the sign-in's account and, for Plex Home, its profile.
    async function viewerKey(req, source = context.sourceFor(req)) {
      const account = await source.auth.getSessionAccountKey(req);
      const profile = await source.auth.getSessionProfileId?.(req);
      if (!account) throw Object.assign(new Error('Not signed in'), { status: 401 });
      return crypto.createHash('sha256').update(`${account}|${profile || ''}`).digest('hex').slice(0, 24);
    }
    async function progressFor(req) {
      const viewer = await viewerKey(req);
      const map = new Map();
      for (const [, entry] of await progressStore.entries()) if (entry?.viewer === viewer) map.set(entry.videoId, entry);
      return map;
    }
    async function videoInfo(videoId) {
      const hit = infoCache.get(videoId);
      if (hit && Date.now() - hit.at < INFO_TTL_MS) return hit.info;
      const info = await client.video(videoId);
      infoCache.set(videoId, { at: Date.now(), info });
      if (infoCache.size > 200) infoCache.delete(infoCache.keys().next().value);
      return info;
    }

    const youtube = {
      async itemDetails(req, videoId) {
        const [info, progress] = await Promise.all([videoInfo(videoId), progressFor(req)]);
        const item = videoItem(info, progress);
        const published = Number(info.published) ? new Date(Number(info.published) * 1000) : null;
        return {
          ...item,
          key: item.ratingKey,
          summary: String(info.description || '').slice(0, 2000),
          year: published ? published.getUTCFullYear() : null,
          genres: info.genre ? [info.genre] : [],
          studio: item.author,
          art: `/api/youtube/img/vi/${videoId}/hqdefault.jpg`,
        };
      },
      async subtitleTracks(videoId) {
        const { captions = [] } = await client.captions(videoId) || {};
        return orderTracks(captions.slice(0, 100).map((c, i) => describeTrack({ id: i, label: c.label, language: c.language_code || c.languageCode, kind: 'text' })));
      },
      async subtitleText(videoId, track) {
        const { captions = [] } = await client.captions(videoId) || {};
        const entry = captions[Number(track)];
        if (!entry?.url) return null;
        const text = await client.captionText(entry.url);
        // YouTube sometimes hands Invidious an empty file (or an error page): no captions rather than a blank track.
        return /^WEBVTT/.test(text) && text.includes('-->') ? text : null;
      },

      async start(req, res, { itemId, state, sourceId }) {
        const videoId = itemId.slice(YT_PREFIX.length);
        const quality = normalizeQuality(req.query.quality);
        const stream = await new YouTubeStream({ client, videoId, quality }).open();
        const sessionId = crypto.randomBytes(16).toString('hex');
        stream.createdAt = Date.now();
        streams.set(sessionId, stream);
        for (const [id, s] of streams) if (Date.now() - s.createdAt > STREAM_MAX_AGE_MS) streams.delete(id);
        state.active = { source: sourceId, youtube: true, sessionId, itemId };
        res.set({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
        res.send(stream.playlist(index => `/proxy/yt/${sessionId}/${index}.ts`));
      },
      async proxy(req, res, { ownsSession }) {
        const match = SEGMENT_PATH.exec(String(req.params[0] || ''));
        if (!match || !SESSION.test(match[1]) || !ownsSession(match[1])) return res.status(403).end();
        const stream = streams.get(match[1]);
        if (!stream) return res.status(410).end();
        let timer;
        try {
          const segment = await Promise.race([
            stream.segment(Number(match[2])),
            new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('slow'), { slow: true })), SEGMENT_WAIT_MS); }),
          ]);
          res.set({ 'Content-Type': 'video/mp2t', 'Cache-Control': 'private, max-age=600' });
          res.send(segment);
        } catch (err) {
          if (res.headersSent) return;
          if (err.slow || err.status >= 500 || err.name === 'TimeoutError') {
            // The player asks again for about a minute after a 503 with Retry-After.
            res.set('Retry-After', '1');
            return res.status(503).json({ code: 'MEDIA_SERVER_SLOW', error: 'YouTube is slow to answer' });
          }
          console.error(`YouTube segment failed: ${err.message}`);
          res.status(err.status === 404 ? 404 : 502).end();
        } finally { clearTimeout(timer); }
      },
      async stop(active) { streams.delete(active.sessionId); },

      async reportProgress(req, source, { videoId, timeMs, state, durationMs }) {
        const viewer = await viewerKey(req, source);
        const key = `${viewer}:${videoId}`;
        let crossed = false;
        await progressStore.update(key, (stored) => {
          const entry = stored || {};
          const duration = Number(durationMs) > 0 ? Number(durationMs) : entry.durationMs;
          const watched = entry.watched || (duration > 0 && timeMs / duration >= WATCHED_AT);
          crossed = watched && !entry.watched;
          return { ...entry, viewer, videoId, timeMs: Math.round(timeMs), durationMs: duration || null, watched, state, updatedAt: Date.now() };
        });
        if (crossed) client.markWatched(videoId)?.catch?.(() => {});
      },
      async markWatched(req, source, videoId) {
        const viewer = await viewerKey(req, source);
        await progressStore.update(`${viewer}:${videoId}`, stored => ({ ...(stored || {}), viewer, videoId, watched: true, timeMs: 0, updatedAt: Date.now() }));
        client.markWatched(videoId)?.catch?.(() => {});
      },
      async markUnwatched(req, source, videoId) {
        const viewer = await viewerKey(req, source);
        await progressStore.update(`${viewer}:${videoId}`, stored => ({ ...(stored || {}), viewer, videoId, watched: false, timeMs: 0, updatedAt: Date.now() }));
      },
    };

    attachYouTube(context.sources, youtube);

    // ---- The tab's own API --------------------------------------------
    const route = handler => async (req, res) => {
      try {
        res.set('Cache-Control', 'private, no-store');
        res.json(await handler(req, res));
      } catch (err) {
        const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 502;
        if (status >= 500) console.error(`YouTube: ${err.message}`);
        res.status(status).json({ error: err.userMessage || 'YouTube is not available right now.' });
      }
    };
    const page = req => Math.min(50, Math.max(1, Number.parseInt(req.query.page, 10) || 1));
    const videos = (list, progress) => compact((Array.isArray(list) ? list : []).filter(v => !v.type || v.type === 'video' || v.type === 'shortVideo').map(v => videoItem(v, progress)));
    const settle = async promise => { try { return await promise; } catch { return null; } };

    // YouTube's trending list is now mostly live streams, which the player can't play.
    const playable = list => list.filter(item => !item.live && item.durationMs);
    // "Popular on your channels": your subscriptions' uploads from the last two weeks
    // (a month if that is thin), unwatched, most viewed first, two per channel at most.
    function popularFrom(list, feed) {
      const published = new Map([...(feed?.notifications || []), ...(feed?.videos || [])].map(v => [v.videoId, Number(v.published) || 0]));
      const now = Date.now() / 1000;
      const within = days => playable(list).filter(item => !item.watched && now - (published.get(item.videoId) || 0) < days * 86400);
      let pool = within(14);
      if (pool.length < 12) pool = within(30);
      const perChannel = new Map();
      return pool.sort((a, b) => (b.views || 0) - (a.views || 0)).filter(item => {
        const n = perChannel.get(item.authorId) || 0;
        perChannel.set(item.authorId, n + 1);
        return n < 2;
      }).slice(0, 20);
    }

    app.get('/api/youtube/status', route(async () => ({ account: !!process.env.INVIDIOUS_SID })));

    app.get('/api/youtube/home', route(async req => {
      const progress = await progressFor(req);
      const [feed, trending] = await Promise.all([
        process.env.INVIDIOUS_SID ? settle(client.feed({ maxResults: 200 })) : null,
        settle(client.trending()),
      ]);
      const recent = videos([...(feed?.notifications || []), ...(feed?.videos || [])], progress);
      const resume = [...progress.values()]
        .filter(e => !e.watched && e.timeMs > 30000 && (!e.durationMs || e.timeMs < e.durationMs * WATCHED_AT))
        .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 20);
      const resumeInfo = await Promise.all(resume.map(e => settle(videoInfo(e.videoId))));
      return {
        account: !!process.env.INVIDIOUS_SID,
        continue: compact(resumeInfo.map(info => (info ? videoItem(info, progress) : null))),
        subscriptions: recent.slice(0, 40),
        popular: popularFrom(recent, feed),
        trending: playable(videos(trending, progress)).slice(0, 30),
      };
    }));
    app.get('/api/youtube/feed', route(async req => {
      const [feed, progress] = await Promise.all([client.feed({ page: page(req) }), progressFor(req)]);
      return { items: videos([...(page(req) === 1 ? feed?.notifications || [] : []), ...(feed?.videos || [])], progress) };
    }));
    app.get('/api/youtube/trending', route(async req => {
      const [list, progress] = await Promise.all([client.trending(), progressFor(req)]);
      return { items: playable(videos(list, progress)) };
    }));
    app.get('/api/youtube/popular', route(async req => {
      const [list, progress] = await Promise.all([client.popular(), progressFor(req)]);
      return { items: videos(list, progress) };
    }));
    const avatars = createAvatarCache(async id => avatar((await client.channel(id))?.authorThumbnails));
    // Fetched once at start, so the Channels list never waits for its pictures.
    if (process.env.INVIDIOUS_SID) {
      settle(client.subscriptions()).then(list => avatars.fill(compact((list || []).map(subscriptionItem)))).catch(() => {});
    }
    app.get('/api/youtube/subscriptions', route(async () => ({
      items: await avatars.fill(compact((await client.subscriptions() || []).map(subscriptionItem)).sort((a, b) => a.title.localeCompare(b.title))),
    })));
    app.get('/api/youtube/playlists', route(async () => ({ items: compact((await client.myPlaylists() || []).map(playlistItem)) })));
    app.get('/api/youtube/playlist/:id', route(async req => {
      if (!ids.PLAYLIST_ID.test(req.params.id)) throw Object.assign(new Error('bad id'), { status: 400 });
      const [list, progress] = await Promise.all([client.playlist(req.params.id, page(req)), progressFor(req)]);
      return { playlist: playlistItem(list), items: videos(list?.videos, progress), more: (list?.videos?.length || 0) >= 100 };
    }));
    app.get('/api/youtube/channel/:id', route(async req => {
      const id = req.params.id;
      if (!ids.CHANNEL_ID.test(id)) throw Object.assign(new Error('bad id'), { status: 400 });
      const [info, list, subs, progress] = await Promise.all([
        client.channel(id), client.channelVideos(id), process.env.INVIDIOUS_SID ? settle(client.subscriptions()) : null, progressFor(req),
      ]);
      const channel = channelItem(info);
      avatars.remember(id, channel?.thumbnail); // a channel opened has its picture in the list straight away
      return {
        channel: { ...channel, banner: null, subscribed: !!subs?.some?.(s => s.authorId === id) },
        items: videos(list?.videos, progress),
        continuation: list?.continuation || null,
      };
    }));
    app.get('/api/youtube/channel/:id/videos', route(async req => {
      const id = req.params.id;
      const continuation = typeof req.query.continuation === 'string' ? req.query.continuation : '';
      if (!ids.CHANNEL_ID.test(id) || !ids.CONTINUATION.test(continuation)) throw Object.assign(new Error('bad id'), { status: 400 });
      const [list, progress] = await Promise.all([client.channelVideos(id, continuation), progressFor(req)]);
      return { items: videos(list?.videos, progress), continuation: list?.continuation || null };
    }));
    app.get('/api/youtube/search', route(async req => {
      const q = String(req.query.q || '').trim().slice(0, 200);
      if (!q) throw Object.assign(new Error('q required'), { status: 400 });
      const [results, progress] = await Promise.all([client.search(q, { page: page(req) }), progressFor(req)]);
      const list = Array.isArray(results) ? results : [];
      return {
        videos: videos(list.filter(r => r.type === 'video'), progress),
        channels: compact(list.filter(r => r.type === 'channel').map(channelItem)),
        playlists: compact(list.filter(r => r.type === 'playlist').map(playlistItem)),
        // YouTube sends about 20 per page; an empty page means the end.
        more: list.length > 0 && page(req) < 50,
      };
    }));
    for (const method of ['post', 'delete']) {
      app[method]('/api/youtube/subscription/:id', route(async req => {
        if (!ids.CHANNEL_ID.test(req.params.id)) throw Object.assign(new Error('bad id'), { status: 400 });
        await (method === 'post' ? client.subscribe(req.params.id) : client.unsubscribe(req.params.id));
        return { subscribed: method === 'post' };
      }));
    }

    // Thumbnails and channel pictures, through Invidious (never from Google directly).
    async function sendImage(res, upstreamPath) {
      try {
        const upstream = await client.fetchPath(upstreamPath, { timeoutMs: 10000 });
        const type = upstream.headers.get('content-type') || '';
        if (!upstream.ok || !/^image\//.test(type)) { await upstream.body?.cancel(); return res.status(upstream.status === 404 ? 404 : 502).end(); }
        res.set({ 'Content-Type': type, 'Cache-Control': 'private, max-age=86400', 'Cross-Origin-Resource-Policy': 'same-origin' });
        res.send(Buffer.from(await upstream.arrayBuffer()));
      } catch { if (!res.headersSent) res.status(502).end(); }
    }
    app.get('/api/youtube/img/vi/:id/:name.jpg', (req, res) => {
      if (!ids.VIDEO_ID.test(req.params.id) || !THUMB_NAMES.has(req.params.name)) return res.status(400).end();
      sendImage(res, `/vi/${req.params.id}/${req.params.name}.jpg`);
    });
    app.get('/api/youtube/img/ggpht/*', (req, res) => {
      const p = String(req.params[0] || '');
      if (!GGPHT_PATH.test(p) || p.includes('..')) return res.status(400).end();
      sendImage(res, `/ggpht/${p}`);
    });

    // The tab's script and styles (signed-in pages only, like the rest of the site).
    for (const [route, { file, type }] of Object.entries(PUBLIC_FILES)) {
      const body = readFileSync(file);
      app.get(route, (_req, res) => res.set({ 'Content-Type': type, 'Cache-Control': 'no-cache' }).send(body));
    }
    console.log(`YouTube: on, through ${client.base.origin}${process.env.INVIDIOUS_SID ? ' with an account' : ' without an account'}.`);
  },

  getFrontendAssets() {
    return enabled() ? { scripts: ['/youtube/youtube-tab.js'] } : null;
  },
};

export { isYouTubeId };
