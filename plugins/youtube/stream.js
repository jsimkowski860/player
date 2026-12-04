// YouTube → HLS for the player, without re-encoding.
//
// YouTube serves video and audio as separate fragmented MP4 files, each with a
// `sidx` index that lists its fragments (a few seconds each, every one starting
// on a keyframe). The player wants one HLS media playlist of MPEG-TS segments
// holding both. So:
//
//   - each video fragment becomes one HLS segment, with its exact duration;
//   - a segment is built on request: the video fragment and the audio fragments
//     that overlap it are fetched by byte range, and ffmpeg copies (no
//     transcoding) them into MPEG-TS, keeping the original timestamps, with the
//     audio cut on AAC frame boundaries so neighbouring segments never overlap.
//
// Segments are independent, so a seek is just a request for another segment:
// no transcoder to restart, and almost no CPU.

import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const QUALITY_HEIGHT = { ultra: 1080, high: 720, medium: 480, low: 360 };
const AAC_FRAME_SAMPLES = 1024;
const SEGMENT_CACHE = 6;
const AUDIO_CACHE = 6;
const BUILD_CONCURRENCY = 3;
// Every segment's timestamps are moved later by this much. H.264 with B-frames starts with a
// negative decode time, which ffmpeg would otherwise fix by shifting the first segment alone,
// making it overlap the second; one constant offset keeps the whole timeline continuous.
export const TIMESTAMP_OFFSET = 0.2;

const heightOf = format => Number.parseInt(String(format.qualityLabel || format.resolution || format.size?.split('x')[1] || '0'), 10) || 0;
const fpsOf = format => Number(format.fps) || 30;
const isAvc = format => /^video\/mp4/.test(format.type || '') && /avc1/.test(format.type || '') && format.init && format.index;
const isAac = format => /^audio\/mp4/.test(format.type || '') && /mp4a/.test(format.type || '') && format.init && format.index;

// The H.264 format for a quality: the tallest at or below the tier's height and
// frame rate (Ultra allows 60 fps), else the smallest there is.
export function pickVideoFormat(formats, quality = 'high') {
  const candidates = (formats || []).filter(isAvc);
  if (!candidates.length) return null;
  const maxHeight = QUALITY_HEIGHT[quality] || QUALITY_HEIGHT.high;
  const maxFps = quality === 'ultra' ? 60 : 30;
  const fits = candidates.filter(f => heightOf(f) <= maxHeight && fpsOf(f) <= maxFps + 1);
  const pool = fits.length ? fits : candidates.filter(f => fpsOf(f) <= maxFps + 1);
  const pick = (pool.length ? pool : candidates).sort((a, b) => (heightOf(b) - heightOf(a)) || (fpsOf(a) - fpsOf(b)) || (Number(b.bitrate) - Number(a.bitrate)));
  return fits.length || pool.length ? pick[0] : pick[pick.length - 1];
}

// AAC-LC (itag 140, 128 kbit/s) when there is one: every car decodes it.
export function pickAudioFormat(formats) {
  const candidates = (formats || []).filter(isAac);
  return candidates.find(f => String(f.itag) === '140') || candidates.sort((a, b) => Number(b.bitrate) - Number(a.bitrate))[0] || null;
}

// The fragments a `sidx` box lists, as absolute byte ranges and seconds.
// `buf` holds the bytes of the index range, which starts at file offset `indexStart`.
export function parseSidx(buf, indexStart) {
  const at = buf.indexOf('sidx');
  if (at < 4) throw new Error('No sidx box');
  const box = at - 4;
  const boxSize = buf.readUInt32BE(box);
  let p = at + 4;
  const version = buf[p]; p += 4; // version + flags
  p += 4; // reference_ID
  const timescale = buf.readUInt32BE(p); p += 4;
  let earliest; let firstOffset;
  if (version === 0) { earliest = buf.readUInt32BE(p); firstOffset = buf.readUInt32BE(p + 4); p += 8; }
  else { earliest = Number(buf.readBigUInt64BE(p)); firstOffset = Number(buf.readBigUInt64BE(p + 8)); p += 16; }
  p += 2; // reserved
  const count = buf.readUInt16BE(p); p += 2;
  if (!timescale || !count) throw new Error('Empty sidx');
  let offset = indexStart + box + boxSize + firstOffset;
  let t = earliest;
  const refs = [];
  for (let i = 0; i < count; i++) {
    const size = buf.readUInt32BE(p) & 0x7fffffff;
    const duration = buf.readUInt32BE(p + 4);
    p += 12;
    refs.push({ start: offset, end: offset + size - 1, t0: t / timescale, t1: (t + duration) / timescale });
    offset += size; t += duration;
  }
  return { timescale, refs };
}

export function mediaPlaylist(refs, segmentUrl) {
  const target = Math.ceil(Math.max(...refs.map(r => r.t1 - r.t0)));
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${target}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
  refs.forEach((ref, index) => { lines.push(`#EXTINF:${(ref.t1 - ref.t0).toFixed(6)},`, segmentUrl(index)); });
  lines.push('#EXT-X-ENDLIST', '');
  return lines.join('\n');
}

// Which AAC frames belong to the segment [t0, t1): those that start in it. Returns
// the first frame's time and how long the run of frames lasts.
export function audioWindow({ t0, t1 }, audioStart, sampleRate) {
  const frame = AAC_FRAME_SAMPLES / sampleRate;
  const first = Math.max(0, Math.ceil((t0 - audioStart) / frame - 1e-6));
  const end = Math.max(first, Math.ceil((t1 - audioStart) / frame - 1e-6));
  return { start: audioStart + first * frame, duration: (end - first) * frame, frame };
}

class Lru {
  constructor(limit) { this.limit = limit; this.map = new Map(); }
  get(key) { const value = this.map.get(key); if (value !== undefined) { this.map.delete(key); this.map.set(key, value); } return value; }
  set(key, value) { this.map.delete(key); this.map.set(key, value); while (this.map.size > this.limit) this.map.delete(this.map.keys().next().value); }
}

function runFfmpeg(args, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = []; let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => { if (err.length < 4000) err += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`ffmpeg exited ${code}: ${err.split('\n').filter(Boolean).slice(-2).join(' | ')}`));
    });
  });
}

// One playback of one video: the formats chosen, their indexes, and small caches.
export class YouTubeStream {
  constructor({ client, videoId, quality }) {
    this.client = client;
    this.videoId = videoId;
    this.quality = quality;
    this.segments = new Lru(SEGMENT_CACHE);
    this.audioFragments = new Lru(AUDIO_CACHE);
    this.building = new Map();
    this.active = 0;
    this.waiting = [];
  }

  async open() {
    await this.loadInfo();
    const [videoIndex, audioIndex] = await Promise.all([this.index(this.video), this.index(this.audio)]);
    this.videoRefs = videoIndex.refs;
    this.audioRefs = audioIndex.refs;
    this.sampleRate = Number(this.audio.audioSampleRate) || audioIndex.timescale;
    this.audioStart = this.audioRefs[0].t0;
    return this;
  }

  async loadInfo() {
    const info = await this.client.video(this.videoId);
    if (info.liveNow || info.isUpcoming) {
      const err = new Error('Live video'); err.userMessage = 'Live streams can\'t be played here yet.'; throw err;
    }
    const video = pickVideoFormat(info.adaptiveFormats, this.quality);
    const audio = pickAudioFormat(info.adaptiveFormats);
    if (!video || !audio) {
      const err = new Error('No H.264/AAC formats'); err.userMessage = 'This video isn\'t available in a format the car can play.'; throw err;
    }
    // Keep the same itags across a refresh: the indexes we already parsed belong to them.
    if (this.video && String(video.itag) !== String(this.video.itag)) throw new Error('Format changed');
    this.info = info;
    this.video = video;
    this.audio = audio;
    this.infoAt = Date.now();
  }

  // The path of a stream URL on the Invidious server (Invidious gives absolute URLs
  // on its public domain; we always talk to it directly).
  pathOf(format) {
    const url = new URL(format.url);
    return `${url.pathname}${url.search}`;
  }

  async fetchRange(format, range, attempt = 0) {
    const response = await this.client.fetchPath(this.pathOf(format), { range });
    if (response.status === 206 || response.status === 200) return Buffer.from(await response.arrayBuffer());
    await response.body?.cancel();
    // Stream URLs expire after some hours, and the companion sometimes refuses one: get fresh ones once.
    if (attempt === 0 && (response.status === 403 || response.status === 410 || response.status >= 500)) {
      await this.loadInfo();
      const fresh = format === this.video || String(format.itag) === String(this.video.itag) ? this.video : this.audio;
      return this.fetchRange(fresh, range, 1);
    }
    const err = new Error(`Range ${response.status}`); err.status = response.status; throw err;
  }

  async index(format) {
    const [start] = format.index.split('-').map(Number);
    return parseSidx(await this.fetchRange(format, format.index), start);
  }

  async init(format) {
    if (!format.initBytes) format.initBytes = await this.fetchRange(format, format.init);
    return format.initBytes;
  }

  get durationMs() { return Math.round(this.videoRefs.at(-1).t1 * 1000); }

  playlist(segmentUrl) { return mediaPlaylist(this.videoRefs, segmentUrl); }

  async audioFragment(index) {
    let buf = this.audioFragments.get(index);
    if (!buf) {
      const ref = this.audioRefs[index];
      buf = await this.fetchRange(this.audio, `${ref.start}-${ref.end}`);
      this.audioFragments.set(index, buf);
    }
    return buf;
  }

  async segment(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.videoRefs.length) { const err = new Error('No such segment'); err.status = 404; throw err; }
    const cached = this.segments.get(index);
    if (cached) return cached;
    if (this.building.has(index)) return this.building.get(index);
    const job = this.limit(() => this.build(index)).then(buf => { this.segments.set(index, buf); return buf; }).finally(() => this.building.delete(index));
    this.building.set(index, job);
    return job;
  }

  async limit(task) {
    if (this.active >= BUILD_CONCURRENCY) await new Promise(resolve => this.waiting.push(resolve));
    this.active++;
    try { return await task(); } finally { this.active--; this.waiting.shift()?.(); }
  }

  async build(index) {
    const ref = this.videoRefs[index];
    const last = index === this.videoRefs.length - 1;
    // The last segment takes the rest of the sound, which can run a little past the picture.
    const window = audioWindow({ t0: ref.t0, t1: last ? Math.max(ref.t1, this.audioRefs.at(-1).t1) : ref.t1 }, this.audioStart, this.sampleRate);
    const wanted = this.audioRefs.map((r, i) => [r, i]).filter(([r]) => r.t1 > window.start && r.t0 < window.start + window.duration);
    const [videoInit, videoBytes, audioInit, ...audioBytes] = await Promise.all([
      this.init(this.video), this.fetchRange(this.video, `${ref.start}-${ref.end}`), this.init(this.audio),
      ...wanted.map(([, i]) => this.audioFragment(i)),
    ]);
    const dir = await mkdtemp(path.join(tmpdir(), 'yt-'));
    try {
      const videoFile = path.join(dir, 'v.mp4');
      const audioFile = path.join(dir, 'a.mp4');
      await Promise.all([
        writeFile(videoFile, Buffer.concat([videoInit, videoBytes])),
        writeFile(audioFile, Buffer.concat([audioInit, ...audioBytes])),
      ]);
      // -ss on an input is measured from that file's first timestamp; -copyts keeps the
      // originals, so every segment carries its true place in the video.
      const audioFrom = window.start - wanted[0][0].t0 + window.frame / 4;
      const audioFor = Math.max(window.frame / 2, window.duration - window.frame / 2);
      return await runFfmpeg([
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-copyts',
        '-i', videoFile,
        '-ss', audioFrom.toFixed(6), '-t', audioFor.toFixed(6), '-i', audioFile,
        '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy',
        '-output_ts_offset', String(TIMESTAMP_OFFSET), '-muxdelay', '0', '-muxpreload', '0', '-f', 'mpegts', 'pipe:1',
      ]);
    } finally {
      rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
