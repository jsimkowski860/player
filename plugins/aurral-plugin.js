// Aurral music (a Subsonic server) as a music library in the player, beside
// whatever media server a viewer signed in to: artists, albums, tracks and
// genres, your playlists and starred songs, lyrics, and playback through the
// same music player (now-playing bar, queue, works in the car).
//
//   AURRAL_URL        e.g. http://192.168.10.35:3011 (required to turn this on)
//   AURRAL_USER       the Subsonic login whose playlists and favorites are shown
//   AURRAL_PASSWORD
//   AURRAL_LIBRARY_NAME  the tab's name (default "Music")
//
// Like the YouTube plugin, it patches each source in place so `au-…` IDs reach
// this plugin through the core's own routes; nothing in the core changes.

import { createSubsonicClient } from './aurral/subsonic.js';
import { createAurralMusic, isAurralId, decodeId, LIBRARY_ID } from './aurral/music.js';
import { createAurralStreams } from './aurral/stream.js';
import { normalizeQuality } from '../public/engine/quality-tiers.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const LOSSLESS_CHECK = '/aurral/lossless-check.js';
// Lossless at High (the default) and Ultra, when the browser said it decodes FLAC
// (lossless-check.js). Medium and Low, which Auto picks on a weak connection, stay AAC.
const LOSSLESS_TIERS = new Set(['ultra', 'high']);
export const wantsLossless = (req, quality) => LOSSLESS_TIERS.has(quality) && /(?:^|;\s*)au_lossless=1(?:;|$)/.test(String(req.headers?.cookie || ''));

const enabled = () => !!(process.env.AURRAL_URL && process.env.AURRAL_USER && process.env.AURRAL_PASSWORD);
const COVER_SIZE = /^\d{2,4}$/;
const SCROBBLE_AFTER_MS = 240000;

// Library calls that take an item ID, and what each does for an Aurral one.
const BY_ID = ['showSeasons', 'showEpisodes', 'seasonEpisodes', 'itemDetails', 'playlistItems', 'popularTracks', 'similarTracks', 'similarArtists', 'lyricTracks'];

export function attachAurral(sources, music, streams, scrobble, sendCover = null) {
  for (const source of new Set(sources.values())) {
    if (source.__aurralAttached) continue;
    const original = {
      isValidId: source.isValidId,
      library: source.library,
      start: source.playback.start,
      proxy: source.playback.proxy,
      stop: source.playback.stop,
      reportProgress: source.watchState.reportProgress,
      markWatched: source.watchState.markWatched,
      markUnwatched: source.watchState.markUnwatched,
      sendThumbnail: source.sendThumbnail,
    };
    // Covers: /api/library/thumb?au=<id> (the server's own pictures carry on as before).
    source.sendThumbnail = (req, res, ...rest) => (req.query?.au != null && sendCover
      ? sendCover(req.query.au, req.query.size, res)
      : original.sendThumbnail.call(source, req, res, ...rest));
    source.isValidId = id => isAurralId(id) || original.isValidId.call(source, id);

    source.library = req => {
      const lib = original.library.call(source, req);
      const wrapped = Object.create(lib);
      const settle = async (promise, fallback) => { try { return await promise; } catch (err) { console.error(`Aurral: ${err.message}`); return fallback; } };
      wrapped.libraries = async () => [...await lib.libraries(), music.library];
      wrapped.libraryItems = (id, options) => (id === LIBRARY_ID ? music.libraryItems(options) : lib.libraryItems(id, options));
      wrapped.recentlyAdded = (id, ...rest) => (id === LIBRARY_ID ? music.recentlyAdded() : lib.recentlyAdded(id, ...rest));
      wrapped.recommendedHubs = (id, ...rest) => (id === LIBRARY_ID ? music.recommendedHubs()
        : (typeof lib.recommendedHubs === 'function' ? lib.recommendedHubs(id, ...rest) : []));
      for (const name of BY_ID) {
        wrapped[name] = (id, ...rest) => (isAurralId(id) ? music[name](id, ...rest)
          : (typeof lib[name] === 'function' ? lib[name](id, ...rest) : []));
      }
      wrapped.lyricText = (id, track) => (isAurralId(id) ? music.lyricText(id, track) : (typeof lib.lyricText === 'function' ? lib.lyricText(id, track) : null));
      wrapped.subtitleTracks = id => (isAurralId(id) ? [] : (typeof lib.subtitleTracks === 'function' ? lib.subtitleTracks(id) : []));
      wrapped.subtitleText = (id, track) => (isAurralId(id) ? null : (typeof lib.subtitleText === 'function' ? lib.subtitleText(id, track) : null));
      // The server's own playlists first, then Aurral's.
      wrapped.playlists = async () => [...await settle(typeof lib.playlists === 'function' ? lib.playlists() : [], []), ...await settle(music.playlists(), [])];
      wrapped.search = async query => [...await settle(lib.search(query), []), ...await settle(music.search(query), [])];
      return wrapped;
    };

    source.playback.start = (req, res, options) => (isAurralId(options?.itemId)
      ? (() => {
        const quality = normalizeQuality(req.query.quality);
        return streams.start(req, res, {
          ...options, songId: decodeId(options.itemId), sourceId: source.id, quality,
          lossless: wantsLossless(req, quality), sourceRate: req.query.rate === 'source',
        });
      })()
      : original.start.call(source.playback, req, res, options));
    source.playback.proxy = (req, res, options) => (String(req.params?.[0] || '').startsWith('au/')
      ? streams.proxy(req, res, options)
      : original.proxy.call(source.playback, req, res, options));
    source.playback.stop = active => (active?.aurral ? streams.stop(active) : original.stop.call(source.playback, active));

    source.watchState.reportProgress = (req, progress) => (isAurralId(progress?.itemId)
      ? scrobble(req, source, progress)
      : original.reportProgress.call(source.watchState, req, progress));
    // Aurral keeps play counts, not a watched mark: nothing to change.
    source.watchState.markWatched = (req, itemId) => (isAurralId(itemId) ? undefined : original.markWatched.call(source.watchState, req, itemId));
    source.watchState.markUnwatched = (req, itemId) => (isAurralId(itemId) ? undefined : original.markUnwatched.call(source.watchState, req, itemId));

    Object.defineProperty(source, '__aurralAttached', { value: true });
  }
}

export default {
  async registerRoutes(app, context) {
    if (!enabled()) { console.log('Aurral: AURRAL_URL, AURRAL_USER and AURRAL_PASSWORD are not all set, so Aurral music is off.'); return; }
    const client = createSubsonicClient({ baseUrl: process.env.AURRAL_URL, user: process.env.AURRAL_USER, password: process.env.AURRAL_PASSWORD });
    const music = createAurralMusic({ client, name: process.env.AURRAL_LIBRARY_NAME || 'Music' });
    const streams = createAurralStreams({ client });

    // Plays counted in Aurral as Subsonic apps count them: "now playing" when a track starts,
    // a play once it has run half its length or four minutes.
    const plays = new Map();
    async function scrobble(_req, _source, { itemId, timeMs, durationMs, state }) {
      const id = decodeId(itemId);
      const key = itemId;
      let entry = plays.get(key);
      if (!entry || Date.now() - entry.at > 30 * 60000 || timeMs < (entry.lastMs || 0) - 5000) {
        entry = { at: Date.now(), counted: false, lastMs: 0 };
        plays.set(key, entry);
        if (state === 'playing') client.call('scrobble', { id, submission: 'false' }).catch(() => {});
      }
      entry.at = Date.now();
      entry.lastMs = timeMs;
      const enough = Math.min(SCROBBLE_AFTER_MS, (Number(durationMs) || Infinity) / 2);
      if (!entry.counted && timeMs >= enough) {
        entry.counted = true;
        client.call('scrobble', { id, submission: 'true', time: Date.now() }).catch(() => {});
      }
      if (plays.size > 500) plays.delete(plays.keys().next().value);
    }

    // Cover art and artist pictures, through this server (the Subsonic login stays here).
    async function sendCover(id, sizeParam, res) {
      if (!isAurralId(String(id))) return res.status(400).end();
      const size = COVER_SIZE.test(String(sizeParam || '')) ? Math.min(1200, Number(sizeParam)) : 300;
      try {
        const upstream = await fetch(client.url('getCoverArt', { id: decodeId(id), size }), { redirect: 'manual', signal: AbortSignal.timeout(15000) });
        const type = upstream.headers.get('content-type') || '';
        if (!upstream.ok || !/^image\//.test(type) || /svg/i.test(type)) { await upstream.body?.cancel(); return res.status(404).end(); }
        res.set({ 'Content-Type': type, 'Cache-Control': 'private, max-age=604800', 'Cross-Origin-Resource-Policy': 'same-origin' });
        res.send(Buffer.from(await upstream.arrayBuffer()));
      } catch { if (!res.headersSent) res.status(502).end(); }
    }
    attachAurral(context.sources, music, streams, scrobble, sendCover);
    // The older address, for pages still open from before.
    app.get('/api/aurral/cover/:id', (req, res) => sendCover(req.params.id, req.query.size, res));

    const check = readFileSync(path.join(here, 'aurral', 'public', 'lossless-check.js'));
    app.get(LOSSLESS_CHECK, (_req, res) => res.set({ 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' }).send(check));

    music.warm().then(cat => console.log(`Aurral: on, ${cat.artists.length} artists, ${cat.albums.length} albums, ${cat.songs.length} tracks from ${client.base.origin}.`))
      .catch(err => console.error(`Aurral: could not read the library yet (${err.message}).`));
  },

  // The FLAC check, on the browse page and in the player.
  getFrontendAssets() {
    return enabled() ? { scripts: [LOSSLESS_CHECK], playerScripts: [LOSSLESS_CHECK] } : null;
  },
};
