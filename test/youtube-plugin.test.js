import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSidx, audioWindow, pickVideoFormat, pickAudioFormat, mediaPlaylist } from '../plugins/youtube/stream.js';
import { attachYouTube, isYouTubeId } from '../plugins/youtube/attach.js';

// A version-0 sidx box: timescale 1000, earliest 0, first offset 0, three references.
function sidx(durations, sizes, { timescale = 1000 } = {}) {
  const body = Buffer.alloc(4 + 4 + 4 + 4 + 4 + 2 + 2 + 12 * durations.length);
  let p = 0;
  body.writeUInt32BE(0, p); p += 4; // version 0, flags
  body.writeUInt32BE(1, p); p += 4; // reference id
  body.writeUInt32BE(timescale, p); p += 4;
  body.writeUInt32BE(0, p); p += 4; // earliest presentation time
  body.writeUInt32BE(0, p); p += 4; // first offset
  body.writeUInt16BE(0, p); p += 2;
  body.writeUInt16BE(durations.length, p); p += 2;
  durations.forEach((d, i) => { body.writeUInt32BE(sizes[i], p); body.writeUInt32BE(d, p + 4); body.writeUInt32BE(0x90000000, p + 8); p += 12; });
  const head = Buffer.alloc(8); head.writeUInt32BE(8 + body.length, 0); head.write('sidx', 4);
  return Buffer.concat([head, body]);
}

test('sidx references become absolute byte ranges and seconds', () => {
  const box = sidx([4000, 5000, 2500], [100, 200, 50]);
  const { timescale, refs } = parseSidx(box, 1000);
  assert.equal(timescale, 1000);
  const after = 1000 + box.length;
  assert.deepEqual(refs, [
    { start: after, end: after + 99, t0: 0, t1: 4 },
    { start: after + 100, end: after + 299, t0: 4, t1: 9 },
    { start: after + 300, end: after + 349, t0: 9, t1: 11.5 },
  ]);
});

test('a media playlist lists every fragment with its exact length and ends', () => {
  const text = mediaPlaylist([{ t0: 0, t1: 4.033333 }, { t0: 4.033333, t1: 10.9 }], i => `/proxy/yt/s/${i}.ts`);
  assert.match(text, /#EXT-X-TARGETDURATION:7/);
  assert.match(text, /#EXTINF:4\.033333,\n\/proxy\/yt\/s\/0\.ts/);
  assert.match(text, /#EXT-X-PLAYLIST-TYPE:VOD/);
  assert.ok(text.trimEnd().endsWith('#EXT-X-ENDLIST'));
});

test('audio is cut on AAC frame edges, so neighbouring segments neither overlap nor leave a gap', () => {
  const rate = 44100;
  const a = audioWindow({ t0: 0, t1: 4.033333 }, 0, rate);
  const b = audioWindow({ t0: 4.033333, t1: 8.366667 }, 0, rate);
  assert.ok(Math.abs((a.start + a.duration) - b.start) < 1e-9);
  assert.ok(b.start >= 4.033333 && b.start - 4.033333 < a.frame);
});

const formats = [
  { itag: '160', type: 'video/mp4; codecs="avc1.4D400C"', qualityLabel: '144p', fps: 30, init: '0-1', index: '2-3' },
  { itag: '134', type: 'video/mp4; codecs="avc1.4D401E"', qualityLabel: '360p', fps: 30, init: '0-1', index: '2-3' },
  { itag: '135', type: 'video/mp4; codecs="avc1.4D401F"', qualityLabel: '480p', fps: 30, init: '0-1', index: '2-3' },
  { itag: '136', type: 'video/mp4; codecs="avc1.4D401F"', qualityLabel: '720p', fps: 30, init: '0-1', index: '2-3' },
  { itag: '298', type: 'video/mp4; codecs="avc1.4D4020"', qualityLabel: '720p60', fps: 60, init: '0-1', index: '2-3' },
  { itag: '299', type: 'video/mp4; codecs="avc1.64002A"', qualityLabel: '1080p60', fps: 60, init: '0-1', index: '2-3' },
  { itag: '248', type: 'video/webm; codecs="vp9"', qualityLabel: '1080p', fps: 30, init: '0-1', index: '2-3' },
  { itag: '251', type: 'audio/webm; codecs="opus"', init: '0-1', index: '2-3', bitrate: 160000 },
  { itag: '140', type: 'audio/mp4; codecs="mp4a.40.2"', init: '0-1', index: '2-3', bitrate: 130000 },
];

test('each quality gets the tallest H.264 at its height and frame rate', () => {
  assert.equal(pickVideoFormat(formats, 'ultra').itag, '299');
  assert.equal(pickVideoFormat(formats, 'high').itag, '136');
  assert.equal(pickVideoFormat(formats, 'medium').itag, '135');
  assert.equal(pickVideoFormat(formats, 'low').itag, '134');
  assert.equal(pickAudioFormat(formats).itag, '140');
  assert.equal(pickVideoFormat(formats.filter(f => /webm/.test(f.type)), 'high'), null);
});

function fakeSource(id) {
  const calls = [];
  const source = {
    id,
    isValidId: value => /^\d+$/.test(value),
    library: () => ({ itemDetails: key => ({ from: 'plex', key }), showEpisodes: () => ['plex'] }),
    playback: { start: async () => calls.push('plex-start'), proxy: async () => calls.push('plex-proxy'), stop: async () => calls.push('plex-stop') },
    watchState: { reportProgress: async () => calls.push('plex-progress'), markWatched: async () => calls.push('plex-watched'), markUnwatched: async () => calls.push('plex-unwatched') },
  };
  return { source, calls };
}

test('YouTube IDs go to the plugin and everything else stays with the signed-in server', async () => {
  const { source, calls } = fakeSource('plex');
  const youtube = {
    itemDetails: async (_req, videoId) => ({ from: 'youtube', videoId }),
    subtitleTracks: async () => [], subtitleText: async () => null,
    start: async (_req, _res, options) => calls.push(`yt-start:${options.sourceId}`),
    proxy: async () => calls.push('yt-proxy'),
    stop: async () => calls.push('yt-stop'),
    reportProgress: async (_req, _source, progress) => calls.push(`yt-progress:${progress.videoId}`),
    markWatched: async () => calls.push('yt-watched'), markUnwatched: async () => calls.push('yt-unwatched'),
  };
  attachYouTube(new Map([['plex', source]]), youtube);
  attachYouTube(new Map([['plex', source]]), youtube); // twice changes nothing

  assert.ok(isYouTubeId('yt-aqz-KE-bpKQ'));
  assert.ok(!isYouTubeId('yt-short'));
  assert.ok(source.isValidId('yt-aqz-KE-bpKQ'));
  assert.ok(source.isValidId('123'));
  assert.ok(!source.isValidId('yt-../../etc'));

  const lib = source.library({});
  assert.deepEqual(await lib.itemDetails('yt-aqz-KE-bpKQ'), { from: 'youtube', videoId: 'aqz-KE-bpKQ' });
  assert.deepEqual(await lib.itemDetails('42'), { from: 'plex', key: '42' });
  assert.deepEqual(await lib.showEpisodes('yt-aqz-KE-bpKQ'), []);
  assert.deepEqual(await lib.showEpisodes('42'), ['plex']);

  await source.playback.start({ query: {} }, {}, { itemId: 'yt-aqz-KE-bpKQ' });
  await source.playback.start({ query: {} }, {}, { itemId: '42' });
  await source.playback.proxy({ params: ['yt/0123456789abcdef0123456789abcdef/0.ts'] }, {}, {});
  await source.playback.proxy({ params: ['video/:/transcode/x.ts'] }, {}, {});
  await source.playback.stop({ youtube: true, sessionId: 'x' });
  await source.playback.stop({ sessionId: 'y' });
  await source.watchState.reportProgress({}, { itemId: 'yt-aqz-KE-bpKQ', timeMs: 1 });
  await source.watchState.reportProgress({}, { itemId: '42', timeMs: 1 });
  await source.watchState.markWatched({}, 'yt-aqz-KE-bpKQ');
  await source.watchState.markUnwatched({}, '42');
  assert.deepEqual(calls, ['yt-start:plex', 'plex-start', 'yt-proxy', 'plex-proxy', 'yt-stop', 'plex-stop',
    'yt-progress:aqz-KE-bpKQ', 'plex-progress', 'yt-watched', 'plex-unwatched']);
});

test('upload dates are written in English from the timestamp, never in YouTube\'s chosen language', async () => {
  process.env.INVIDIOUS_URL ||= '';
  const { ago } = await import('../plugins/youtube-plugin.js');
  const now = Date.UTC(2026, 11, 4) ;
  assert.equal(ago(now / 1000 - 2 * 86400, 'منذ يومين', now), '2 days ago');
  assert.equal(ago(now / 1000 - 3600, null, now), '1 hour ago');
  assert.equal(ago(now / 1000, '0 seconds ago', now), '');
  assert.equal(ago(now / 1000 - 400 * 86400, null, now), '1 year ago');
  assert.equal(ago(0, 'منذ يومين', now), '');
  assert.equal(ago(0, '5 hours ago', now), '5 hours ago');
});

test('channel pictures for the subscription list are looked up once, a few at a time, and never hold the list up', async () => {
  const { createAvatarCache } = await import('../plugins/youtube-plugin.js');
  let asked = 0, running = 0, most = 0;
  const cache = createAvatarCache(async id => {
    asked++; running++; most = Math.max(most, running);
    await new Promise(r => setTimeout(r, id === 'slow' ? 500 : 5));
    running--;
    if (id === 'broken') throw new Error('no');
    return `/pic/${id}`;
  }, { parallel: 2, waitMs: 100 });
  const list = ['a', 'b', 'c', 'broken', 'slow'].map(id => ({ id, title: id }));
  cache.remember('c', '/pic/c-known');
  const first = await cache.fill(list);
  assert.deepEqual(first.map(i => i.thumbnail), ['/pic/a', '/pic/b', '/pic/c-known', null, null], 'the slow one is not waited for; the broken one shows initials');
  assert.ok(most <= 2);
  await new Promise(r => setTimeout(r, 600));
  const second = await cache.fill(list);
  assert.equal(second.at(-1).thumbnail, '/pic/slow', 'it has its picture next time');
  assert.equal(asked, 5, 'pictures found are not looked up again; only the broken one is retried');
});
