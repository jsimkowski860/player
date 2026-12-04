// Plays an Aurral track the way the player plays Plex music: an HLS playlist of
// AAC audio in MPEG-TS segments (Plex's music profile). The playlist is written
// from the track's length before ffmpeg starts, so playback begins as soon as the
// first segment is ready; ffmpeg converts the rest in the background into a
// temporary folder, which should be a RAM disk (the compose file mounts /tmp as tmpfs).

import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';

export const MUSIC_KBPS = { ultra: 320, high: 256, medium: 192, low: 128 };
const SEGMENT_PATH = /^au\/([a-f0-9]{32})\/(\d{1,5})\.ts$/;
const MAX_STREAMS = 12;
const STREAM_MAX_AGE_MS = 3 * 3600 * 1000;
const MAX_CONVERSIONS = 3;
const SEGMENT_SECONDS = 6;
const SEGMENT_WAIT_MS = 20000;

export function createAurralStreams({ client }) {
  const streams = new Map(); // sessionId → { dir, at, count, done, failed }
  let converting = 0;

  async function forget(sessionId) {
    const stream = streams.get(sessionId);
    if (!stream) return;
    streams.delete(sessionId);
    await rm(stream.dir, { recursive: true, force: true }).catch(() => {});
  }
  async function prune() {
    const now = Date.now();
    for (const [id, stream] of streams) if (now - stream.at > STREAM_MAX_AGE_MS) await forget(id);
    while (streams.size >= MAX_STREAMS) await forget(streams.keys().next().value);
  }

  // The track's exact length, from its header (a fraction of a second, even for FLAC over HTTP).
  function probeSeconds(sourceUrl) {
    return new Promise((resolve, reject) => {
      const child = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', sourceUrl], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk; });
      child.on('error', reject);
      child.on('close', code => {
        const seconds = Number.parseFloat(out);
        if (code === 0 && seconds > 0) resolve(seconds); else reject(new Error(`ffprobe ${code}`));
      });
    });
  }

  // Runs in the background; each segment appears (renamed from .tmp) only once it is complete.
  function convert(sourceUrl, dir, kbps, padTo) {
    return new Promise(resolve => {
      const child = spawn('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-i', sourceUrl,
        '-map', '0:a:0', '-vn', '-af', `apad=whole_dur=${padTo.toFixed(3)}`,
        '-c:a', 'aac', '-b:a', `${kbps}k`, '-ar', '48000', '-ac', '2',
        '-f', 'hls', '-hls_time', String(SEGMENT_SECONDS), '-hls_playlist_type', 'vod', '-hls_segment_type', 'mpegts',
        '-hls_flags', 'temp_file', '-hls_list_size', '0',
        '-hls_segment_filename', path.join(dir, '%d.ts'), path.join(dir, 'index.m3u8'),
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
      let errors = '';
      child.stderr.on('data', chunk => { if (errors.length < 1000) errors += chunk; });
      child.on('error', err => resolve({ ok: false, error: err.message }));
      // The login is in the source URL: never repeat ffmpeg's message as it stands.
      child.on('close', code => resolve(code === 0 ? { ok: true } : { ok: false, error: `ffmpeg ${code}: ${errors.replace(/https?:\/\/\S+/g, '<url>').trim().slice(0, 200)}` }));
    });
  }

  // The playlist ffmpeg will make, written before it has: 6-second segments cut on AAC frame
  // edges (1024 samples at 48 kHz), the last one whatever is left.
  function plannedSegments(seconds) {
    const frame = 1024 / 48000;
    const count = Math.max(1, Math.ceil(seconds / SEGMENT_SECONDS));
    const edge = k => Math.min(seconds, Math.ceil((k * SEGMENT_SECONDS) / frame - 1e-9) * frame);
    return Array.from({ length: count }, (_, k) => Math.max(0.05, (k === count - 1 ? seconds : edge(k + 1)) - edge(k)));
  }

  return {
    async start(req, res, { songId, itemId, state, sourceId, quality }) {
      if (converting >= MAX_CONVERSIONS) {
        throw Object.assign(new Error('busy'), { userMessage: 'The music server is busy. Try again in a moment.', status: 503 });
      }
      await prune();
      const sourceUrl = client.url('stream', { id: songId }).href;
      let seconds;
      try { seconds = await probeSeconds(sourceUrl); } catch (err) {
        console.error(`Aurral: could not read a track: ${err.message}`);
        throw Object.assign(new Error('probe failed'), { userMessage: 'This track could not be played.', status: 502 });
      }
      const durations = plannedSegments(seconds);
      // Padding (only ever a fraction of a second of silence) guarantees the last planned segment exists.
      const padTo = (durations.length - 1) * SEGMENT_SECONDS + 0.25;
      const sessionId = crypto.randomBytes(16).toString('hex');
      const dir = await mkdtemp(path.join(os.tmpdir(), 'au-'));
      const stream = { dir, at: Date.now(), count: durations.length, done: false, failed: false };
      streams.set(sessionId, stream);
      converting++;
      convert(sourceUrl, dir, MUSIC_KBPS[quality] || MUSIC_KBPS.high, Math.max(padTo, 0.25)).then(result => {
        converting--;
        stream.done = true;
        if (!result.ok) {
          stream.failed = true;
          // A track skipped mid-conversion has its folder removed under ffmpeg: not worth a log line.
          if (streams.get(sessionId) === stream) console.error(`Aurral: could not convert a track: ${result.error}`);
        }
      });
      const target = Math.ceil(Math.max(...durations));
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${target}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
      durations.forEach((d, i) => lines.push(`#EXTINF:${d.toFixed(6)},`, `/proxy/au/${sessionId}/${i}.ts`));
      lines.push('#EXT-X-ENDLIST', '');
      state.active = { source: sourceId, aurral: true, sessionId, itemId };
      res.set({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      res.send(lines.join('\n'));
    },

    async proxy(req, res, { ownsSession }) {
      const match = SEGMENT_PATH.exec(String(req.params?.[0] || ''));
      if (!match || !ownsSession(match[1])) return res.status(403).end();
      const stream = streams.get(match[1]);
      const index = Number(match[2]);
      if (!stream || index >= stream.count) return res.status(404).end();
      const file = path.join(stream.dir, `${index}.ts`);
      // Wait for ffmpeg to finish this segment; past the wait, the player asks again after a 503.
      const until = Date.now() + SEGMENT_WAIT_MS;
      for (;;) {
        try {
          const body = await readFile(file);
          res.set({ 'Content-Type': 'video/mp2t', 'Cache-Control': 'private, max-age=3600' });
          return res.send(body);
        } catch { /* not there yet */ }
        if (stream.failed || (stream.done && !streams.has(match[1]))) return res.status(502).end();
        if (stream.done) return res.status(404).end();
        if (Date.now() > until || res.destroyed) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      res.set('Retry-After', '1');
      res.status(503).json({ code: 'MEDIA_SERVER_SLOW', error: 'The music server is slow to answer' });
    },

    stop: active => forget(active?.sessionId),
    forgetAll: async () => { for (const id of [...streams.keys()]) await forget(id); },
  };
}
