// Plays an Aurral track the way the player plays Plex music: an HLS playlist of
// AAC audio in MPEG-TS segments (Plex's music profile). The playlist is written
// from the track's length before ffmpeg starts, so playback begins as soon as the
// first segment is ready; ffmpeg converts the rest in the background into a
// temporary folder, which should be a RAM disk (the compose file mounts /tmp as tmpfs).
//
// Lossless: when the browser can decode FLAC and the track is lossless (FLAC, ALAC,
// WAV…), it is sent as FLAC in fragmented-MP4 HLS instead, bit-for-bit the same audio
// (above 48 kHz it is brought down to 48 kHz, and more than two channels to stereo,
// to keep a hotspot's data in hand). Packing FLAC is quick (about half a second for a
// five-minute track), so that playlist is ffmpeg's own, served once it is complete.
// If anything goes wrong there, the track plays as AAC.
//
// Sample rate, as for Plex and Jellyfin music: a Tesla MCU2 is too slow to convert
// rates as it plays, so unless the page asks for the track's own rate (rate=source,
// which it does everywhere but an MCU2) everything is sent at 48 kHz. With the own
// rate, AAC follows the track too (44.1 or 48 kHz), so a queue mixing FLAC and MP3
// keeps one rate and the player keeps one audio output (gapless) between them.

import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';

export const MUSIC_KBPS = { ultra: 320, high: 256, medium: 192, low: 128 };
const SEGMENT_PATH = /^au\/([a-f0-9]{32})\/(\d{1,5}\.ts|\d{1,5}\.m4s|init\.mp4)$/;
const LOSSLESS_CODECS = /^(flac|alac|wavpack|ape|tta|truehd|mlp|pcm_\w+)$/;
const CONTENT_TYPES = { ts: 'video/mp2t', m4s: 'audio/mp4', mp4: 'audio/mp4' };
const LOSSLESS_TIMEOUT_MS = 30000;
const AAC_RATES = new Set([44100, 48000]);
// soxr: the better resampler, for the music that has to be converted.
const RESAMPLE = ['-af', 'aresample=resampler=soxr'];

// The rate a track is sent at: its own where the page can take it (at most 48 kHz, to keep a hotspot's data in
// hand), otherwise 48 kHz. AAC only at 44.1 or 48 kHz.
export function outputRate({ sampleRate, sourceRate, lossless }) {
  if (!sourceRate || !(sampleRate > 0)) return 48000;
  if (lossless) return Math.min(sampleRate, 48000);
  return AAC_RATES.has(sampleRate) ? sampleRate : 48000;
}
const MAX_STREAMS = 12;
const STREAM_MAX_AGE_MS = 3 * 3600 * 1000;
const MAX_CONVERSIONS = 3;
const SEGMENT_SECONDS = 6;
const SEGMENT_WAIT_MS = 20000;

export function createAurralStreams({ client }) {
  const streams = new Map(); // sessionId → { dir, at, count | files, done, failed }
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

  // The track's exact length and format, from its header (a fraction of a second, even over HTTP).
  function probe(sourceUrl) {
    return new Promise((resolve, reject) => {
      const child = spawn('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,sample_rate,channels,bits_per_raw_sample,sample_fmt:format=duration', '-of', 'json', sourceUrl], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk; });
      child.on('error', reject);
      child.on('close', code => {
        let info = null;
        try { info = JSON.parse(out); } catch { /* below */ }
        const seconds = Number.parseFloat(info?.format?.duration);
        const audio = info?.streams?.[0] || {};
        if (code === 0 && seconds > 0) resolve({
          seconds, codec: String(audio.codec_name || ''), sampleRate: Number(audio.sample_rate) || 0, channels: Number(audio.channels) || 2,
          bits: Number(audio.bits_per_raw_sample) || (/16/.test(String(audio.sample_fmt || '')) ? 16 : 24),
        });
        else reject(new Error(`ffprobe ${code}`));
      });
    });
  }

  // The whole track as FLAC in fMP4 HLS, finished before the playlist is served.
  function packLossless(sourceUrl, dir, { sampleRate, channels, bits, rate }) {
    // Converted to another rate, the samples keep the track's depth (16-bit stays 16-bit, deeper is 24-bit).
    const resample = rate !== sampleRate
      ? [...RESAMPLE, '-ar', String(rate), '-sample_fmt', bits <= 16 ? 's16' : 's32', ...(bits > 16 ? ['-bits_per_raw_sample', '24'] : [])]
      : [];
    return new Promise(resolve => {
      const child = spawn('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-i', sourceUrl,
        '-map', '0:a:0', '-vn', '-c:a', 'flac', '-strict', '-2',
        ...resample,
        ...(channels > 2 ? ['-ac', '2'] : []),
        '-f', 'hls', '-hls_time', String(SEGMENT_SECONDS), '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4',
        '-hls_fmp4_init_filename', 'init.mp4', '-hls_list_size', '0',
        '-hls_segment_filename', path.join(dir, '%d.m4s'), path.join(dir, 'index.m3u8'),
      ], { stdio: ['pipe', 'ignore', 'pipe'] });
      let errors = '';
      // No signals (the container may not send them): closing stdin and waiting is the timeout.
      const timer = setTimeout(() => { child.stdin.destroy(); resolve({ ok: false, error: 'timed out' }); }, LOSSLESS_TIMEOUT_MS);
      child.stdin.on('error', () => {});
      child.stderr.on('data', chunk => { if (errors.length < 1000) errors += chunk; });
      child.on('error', err => { clearTimeout(timer); resolve({ ok: false, error: err.message }); });
      child.on('close', code => {
        clearTimeout(timer);
        resolve(code === 0 ? { ok: true } : { ok: false, error: `ffmpeg ${code}: ${errors.replace(/https?:\/\/\S+/g, '<url>').trim().slice(0, 200)}` });
      });
    });
  }

  async function startLossless(sourceUrl, info) { // info.rate: the rate to send
    const dir = await mkdtemp(path.join(os.tmpdir(), 'au-'));
    const result = await packLossless(sourceUrl, dir, info);
    let playlist = '';
    if (result.ok) playlist = await readFile(path.join(dir, 'index.m3u8'), 'utf8').catch(() => '');
    if (!playlist.includes('#EXT-X-ENDLIST')) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      console.error(`Aurral: lossless packing failed, playing AAC (${result.error || 'no playlist'}).`);
      return null;
    }
    const sessionId = crypto.randomBytes(16).toString('hex');
    const files = new Set();
    const rewritten = playlist.split('\n').map(line => {
      const map = /^#EXT-X-MAP:URI="(init\.mp4)"/.exec(line);
      if (map) { files.add(map[1]); return `#EXT-X-MAP:URI="/proxy/au/${sessionId}/${map[1]}"`; }
      const segment = /^(\d{1,5}\.m4s)$/.exec(line.trim());
      if (segment) { files.add(segment[1]); return `/proxy/au/${sessionId}/${segment[1]}`; }
      return line;
    }).join('\n');
    streams.set(sessionId, { dir, at: Date.now(), files, done: true, failed: false });
    return { sessionId, playlist: rewritten };
  }

  // Runs in the background; each segment appears (renamed from .tmp) only once it is complete.
  function convert(sourceUrl, dir, kbps, padTo, rate, sampleRate) {
    return new Promise(resolve => {
      const child = spawn('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-i', sourceUrl,
        '-map', '0:a:0', '-vn', '-af', `${rate !== sampleRate ? 'aresample=resampler=soxr,' : ''}apad=whole_dur=${padTo.toFixed(3)}`,
        '-c:a', 'aac', '-b:a', `${kbps}k`, '-ar', String(rate), '-ac', '2',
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
  function plannedSegments(seconds, rate) {
    const frame = 1024 / rate;
    const count = Math.max(1, Math.ceil(seconds / SEGMENT_SECONDS));
    const edge = k => Math.min(seconds, Math.ceil((k * SEGMENT_SECONDS) / frame - 1e-9) * frame);
    return Array.from({ length: count }, (_, k) => Math.max(0.05, (k === count - 1 ? seconds : edge(k + 1)) - edge(k)));
  }

  return {
    async start(req, res, { songId, itemId, state, sourceId, quality, lossless = false, sourceRate = false }) {
      if (converting >= MAX_CONVERSIONS) {
        throw Object.assign(new Error('busy'), { userMessage: 'The music server is busy. Try again in a moment.', status: 503 });
      }
      await prune();
      const sourceUrl = client.url('stream', { id: songId }).href;
      let info;
      try { info = await probe(sourceUrl); } catch (err) {
        console.error(`Aurral: could not read a track: ${err.message}`);
        throw Object.assign(new Error('probe failed'), { userMessage: 'This track could not be played.', status: 502 });
      }
      if (lossless && LOSSLESS_CODECS.test(info.codec)) {
        converting++;
        let made;
        try { made = await startLossless(sourceUrl, { ...info, rate: outputRate({ ...info, sourceRate, lossless: true }) }); } finally { converting--; }
        if (made) {
          state.active = { source: sourceId, aurral: true, sessionId: made.sessionId, itemId };
          res.set({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
          return res.send(made.playlist);
        }
      }
      const rate = outputRate({ ...info, sourceRate, lossless: false });
      const durations = plannedSegments(info.seconds, rate);
      // Padding (only ever a fraction of a second of silence) guarantees the last planned segment exists.
      const padTo = (durations.length - 1) * SEGMENT_SECONDS + 0.25;
      const sessionId = crypto.randomBytes(16).toString('hex');
      const dir = await mkdtemp(path.join(os.tmpdir(), 'au-'));
      const stream = { dir, at: Date.now(), count: durations.length, done: false, failed: false };
      streams.set(sessionId, stream);
      converting++;
      convert(sourceUrl, dir, MUSIC_KBPS[quality] || MUSIC_KBPS.high, Math.max(padTo, 0.25), rate, info.sampleRate).then(result => {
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
      const name = match[2];
      const known = stream && (stream.files ? stream.files.has(name) : name.endsWith('.ts') && Number.parseInt(name, 10) < stream.count);
      if (!known) return res.status(404).end();
      const file = path.join(stream.dir, name);
      const type = CONTENT_TYPES[name.split('.').pop()];
      // Wait for ffmpeg to finish this segment; past the wait, the player asks again after a 503.
      const until = Date.now() + SEGMENT_WAIT_MS;
      for (;;) {
        try {
          const body = await readFile(file);
          res.set({ 'Content-Type': type, 'Cache-Control': 'private, max-age=3600' });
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
