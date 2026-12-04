// Live TV: a "Live TV" tab with a channel guide, and live channels played in
// the regular canvas player (its live mode), so a passenger can watch in the
// car. Channels and guide come from Dispatcharr, the same lineup Plex's DVR uses.
//
//   LIVETV_DISPATCHARR_URL   Dispatcharr, e.g. http://192.168.10.35:9191 (required to turn this on)
//
// Who can watch: on Plex, only profiles Plex itself allows Live TV (Plex answers
// /livetv/dvrs with 403 for the others); on Jellyfin or Emby, everyone signed in.
//
// Quality: Ultra and High pass the channel through untouched (H.264 + AAC);
// Medium and Low re-encode it smaller with ffmpeg, for weak mobile signal.

import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createDispatcharr } from './livetv/dispatcharr.js';
import { normalizeQuality } from '../public/engine/quality-tiers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_FILES = {
  '/livetv/livetv-tab.js': { file: path.join(here, 'livetv', 'public', 'livetv-tab.js'), type: 'text/javascript; charset=utf-8' },
  '/livetv/livetv-tab.css': { file: path.join(here, 'livetv', 'public', 'livetv-tab.css'), type: 'text/css; charset=utf-8' },
};
const NUMBER = /^\d{1,5}(\.\d{1,3})?$/;
const ACCESS_TTL_MS = 10 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 60000; // Dispatcharr can take most of a minute to find a working source
const MAX_TRANSCODES = 2; // each re-encode takes about one CPU core
const TRANSCODE = {
  medium: { height: 540, video: '1500k', max: '1800k', buf: '3000k', audio: '128k' },
  low: { height: 360, video: '700k', max: '850k', buf: '1400k', audio: '96k' },
};

const enabled = () => !!process.env.LIVETV_DISPATCHARR_URL;
let allowedFor = null; // set once the routes are up

export default {
  async registerRoutes(app, context) {
    if (!enabled()) { console.log('Live TV: LIVETV_DISPATCHARR_URL is not set, so the Live TV tab is off.'); return; }
    const dispatcharr = createDispatcharr({ baseUrl: process.env.LIVETV_DISPATCHARR_URL });
    const access = new Map();
    const watching = new Map(); // viewer → the stream they are on (one at a time each)
    let transcodes = 0;

    async function viewerKey(req) {
      const source = context.sourceFor(req);
      const account = await source.auth.getSessionAccountKey(req);
      if (!account) return null;
      const profile = await source.auth.getSessionProfileId?.(req);
      return crypto.createHash('sha256').update(`${source.id}|${account}|${profile || ''}`).digest('hex').slice(0, 24);
    }

    // Plex decides which profiles get Live TV; ask it with the viewer's own token.
    async function allowed(req) {
      const source = context.sourceFor(req);
      if (source.type !== 'plex') return !!(await viewerKey(req));
      const plex = source.legacyPluginContext;
      const token = plex?.tokenForRequest?.(req);
      if (!token) return false;
      const key = crypto.createHash('sha256').update(token).digest('hex');
      const hit = access.get(key);
      if (hit && Date.now() - hit.at < ACCESS_TTL_MS) return hit.ok;
      let ok = false;
      try {
        const response = await fetch(new URL('/livetv/dvrs', plex.urlForRequest(req)), {
          headers: { 'X-Plex-Token': token, Accept: 'application/json' }, signal: AbortSignal.timeout(8000),
        });
        await response.body?.cancel();
        ok = response.ok;
      } catch { ok = false; }
      access.set(key, { at: Date.now(), ok });
      if (access.size > 500) access.delete(access.keys().next().value);
      return ok;
    }
    const guard = handler => async (req, res) => {
      try {
        if (!(await allowed(req))) return res.status(403).json({ error: 'Live TV is not available on this profile.' });
        await handler(req, res);
      } catch (err) {
        console.error(`Live TV: ${err.message}`);
        if (!res.headersSent) res.status(502).json({ error: 'Live TV is not responding right now. Try again in a moment.' });
        else res.destroy();
      }
    };

    app.get('/api/livetv/guide', guard(async (req, res) => {
      const hours = Math.min(24, Math.max(1, Number(req.query.hours) || 6));
      const now = Date.now();
      const from = now - 30 * 60000;
      const to = now + hours * 3600000;
      const [lineup, guide] = await Promise.all([dispatcharr.lineup(), dispatcharr.guide().catch(() => new Map())]);
      const groups = [...new Set(lineup.map(c => c.group).filter(Boolean))];
      res.set('Cache-Control', 'private, no-store');
      res.json({
        now,
        groups,
        channels: lineup.map(c => ({
          number: c.number,
          name: c.name,
          group: c.group,
          logo: c.logo ? `/api/livetv/logo/${c.logo}` : null,
          programmes: (guide.get(c.guideId) || []).filter(p => p.stop > from && p.start < to),
        })),
      });
    }));

    app.get('/api/livetv/logo/:id', guard(async (req, res) => {
      if (!/^\d{1,9}$/.test(req.params.id)) return res.status(400).end();
      const upstream = await fetch(dispatcharr.logoUrl(req.params.id), { signal: AbortSignal.timeout(10000) });
      const type = upstream.headers.get('content-type') || '';
      if (!upstream.ok || !/^image\//.test(type) || /svg/.test(type)) { await upstream.body?.cancel(); return res.status(404).end(); }
      res.set({ 'Content-Type': type, 'Cache-Control': 'private, max-age=86400', 'Cross-Origin-Resource-Policy': 'same-origin' });
      res.send(Buffer.from(await upstream.arrayBuffer()));
    }));

    // The live stream: one continuous MPEG-TS response, read by the canvas player's live mode.
    app.get('/api/livetv/stream/:number', guard(async (req, res) => {
      if (!NUMBER.test(req.params.number)) return res.status(400).json({ error: 'Unknown channel' });
      const channel = (await dispatcharr.lineup()).find(c => c.number === req.params.number);
      if (!channel) return res.status(404).json({ error: 'That channel is no longer in the lineup.' });
      const viewer = await viewerKey(req);
      const quality = normalizeQuality(req.query.quality);
      const settings = TRANSCODE[quality];

      // A viewer watches one channel at a time: a new one ends the last (and frees its Dispatcharr connection).
      watching.get(viewer)?.end();
      const abort = new AbortController();
      let child = null;
      let body = null;
      // Ending closes ffmpeg's input and output, and it stops by itself. No signals: this container
      // is not allowed to send them (cap_drop ALL), and a failed kill would crash the server.
      const end = () => {
        abort.abort();
        body?.destroy();
        if (child && child.exitCode === null) { child.stdin.destroy(); child.stdout.destroy(); }
      };
      const entry = { end };
      watching.set(viewer, entry);
      res.on('close', () => { end(); if (watching.get(viewer) === entry) watching.delete(viewer); });

      // Dispatcharr turns a channel away for a few seconds after someone leaves it (a quality
      // change reconnects at once), so keep asking until it answers or the minute is up.
      const connecting = setTimeout(end, CONNECT_TIMEOUT_MS);
      let upstream = null;
      try {
        for (let attempt = 1; !abort.signal.aborted; attempt++) {
          const answer = await fetch(channel.streamUrl, { signal: abort.signal });
          if (answer.ok && answer.body) { upstream = answer; break; }
          await answer.body?.cancel();
          if (attempt >= 6) break;
          await new Promise(resolve => setTimeout(resolve, Math.min(2000 * attempt, 8000)));
        }
      } catch (err) {
        if (!abort.signal.aborted) throw err;
      } finally { clearTimeout(connecting); }
      if (!upstream) {
        if (!res.headersSent && !res.destroyed) res.status(502).json({ error: `${channel.name} isn't available right now.` });
        return;
      }
      body = Readable.fromWeb(upstream.body);
      body.on('error', () => res.destroy());
      const sendHeaders = () => {
        res.set({ 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
      };

      if (!settings) {
        sendHeaders();
        body.pipe(res);
        return;
      }

      if (transcodes >= MAX_TRANSCODES) {
        body.destroy();
        return res.status(503).json({ error: 'Too many people are watching at lower quality. Try High quality.' });
      }
      transcodes++;
      child = spawn('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-fflags', '+genpts+discardcorrupt',
        '-i', 'pipe:0',
        '-map', '0:v:0', '-map', '0:a:0?',
        '-vf', `scale=-2:${settings.height}`, '-r', '30',
        '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'main', '-pix_fmt', 'yuv420p',
        '-g', '60', '-b:v', settings.video, '-maxrate', settings.max, '-bufsize', settings.buf,
        '-c:a', 'aac', '-b:a', settings.audio, '-ac', '2',
        '-f', 'mpegts', 'pipe:1',
      ], { stdio: ['pipe', 'pipe', 'pipe'] });
      child.on('error', err => console.error(`Live TV: ffmpeg: ${err.message}`));
      child.stdin.on('error', () => {}); // ffmpeg gone: the close handler below deals with it
      child.stdout.on('error', () => {});
      body.pipe(child.stdin);
      let errors = '';
      child.stderr.on('data', chunk => { if (errors.length < 2000) errors += chunk; });
      child.on('close', code => {
        transcodes--;
        body.destroy();
        if (code && !abort.signal.aborted) console.error(`Live TV: ffmpeg for channel ${channel.number} stopped (${code}): ${errors.trim().slice(0, 300)}`);
        if (!res.headersSent) { if (!res.destroyed) res.status(502).json({ error: `${channel.name} isn't available right now.` }); }
        else res.end();
      });
      child.stdout.once('data', sendHeaders);
      child.stdout.on('data', chunk => {
        if (res.headersSent && !res.write(chunk)) { child.stdout.pause(); res.once('drain', () => child.stdout.resume()); }
      });
    }));

    for (const [route, { file, type }] of Object.entries(PUBLIC_FILES)) {
      const body = readFileSync(file);
      app.get(route, (_req, res) => res.set({ 'Content-Type': type, 'Cache-Control': 'no-cache' }).send(body));
    }
    // Warm the caches so the first guide opens quickly.
    dispatcharr.lineup().then(list => console.log(`Live TV: on, ${list.length} channels from ${dispatcharr.base.origin}.`))
      .catch(err => console.error(`Live TV: Dispatcharr not reachable yet (${err.message}).`));
    dispatcharr.guide().catch(() => {});
    allowedFor = allowed;
  },

  // Only profiles allowed Live TV get the tab at all.
  async getFrontendAssets(req) {
    if (!enabled() || !allowedFor) return null;
    try { return (await allowedFor(req)) ? { scripts: ['/livetv/livetv-tab.js'] } : null; } catch { return null; }
  },
};
