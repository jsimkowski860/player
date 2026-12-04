import test from 'node:test';
import assert from 'node:assert/strict';
import { createAurralMusic, encodeId, decodeId, isAurralId, LIBRARY_ID } from '../plugins/aurral/music.js';
import { attachAurral, wantsLossless } from '../plugins/aurral-plugin.js';
import { outputRate } from '../plugins/aurral/stream.js';

const ARTIST = { id: 'artist:mbid:1', name: 'The Band', coverArt: 'artist:mbid:1', albumCount: 1 };
const ALBUM = { id: 'album:rg:1', name: 'First Record', artist: 'The Band', artistId: 'artist:mbid:1', coverArt: 'album:rg:1', songCount: 2, year: 1999, genre: 'Rock', genres: [{ name: 'Rock' }, { name: 'Indie' }] };
const SONGS = [
  { id: 'song:rec:2', title: 'Second', album: 'First Record', albumId: 'album:rg:1', artist: 'The Band', artistId: 'artist:mbid:1', track: 2, discNumber: 1, duration: 200, suffix: 'flac', genre: 'Rock' },
  { id: 'song:rec:1', title: 'Opening', album: 'First Record', albumId: 'album:rg:1', artist: 'The Band', artistId: 'artist:mbid:1', track: 1, discNumber: 1, duration: 215, suffix: 'flac', genre: 'Rock' },
];
const answers = {
  getArtists: { artists: { index: [{ artist: [ARTIST, { id: 'artist:mbid:2', name: 'Abba', albumCount: 3 }] }] } },
  getAlbumList2: { albumList2: { album: [ALBUM] } },
  search3: { searchResult3: { song: SONGS } },
  getGenres: { genres: { genre: [{ value: 'Rock', albumCount: 1 }, { value: 'Indie', albumCount: 1 }, { value: 'Empty', albumCount: 0 }] } },
  getAlbum: { album: { ...ALBUM, song: SONGS } },
  getSong: { song: SONGS[1] },
  getPlaylists: { playlists: { playlist: [{ id: 'flow:abc', name: 'Discover', songCount: 2, duration: 415, coverArt: 'art-playlist:x' }] } },
  getPlaylist: { playlist: { id: 'flow:abc', name: 'Discover', entry: SONGS } },
  getStarred2: { starred2: { song: [SONGS[0]] } },
  getLyricsBySongId: { lyricsList: { structuredLyrics: [{ synced: true, offset: 0, line: [{ start: 0, value: '' }, { start: 90, value: 'I, I, I' }, { start: 2000, value: 'Next' }] }] } },
};
const asked = [];
const client = {
  async call(method, params = {}) {
    asked.push([method, params]);
    if (method === 'search3' && Number(params.songOffset) > 0) return { searchResult3: { song: [] } };
    if (method === 'getAlbumList2' && Number(params.offset) > 0) return { albumList2: { album: [] } };
    return answers[method] || {};
  },
  url: (method, params) => new URL(`http://aurral.test/rest/${method}?id=${encodeURIComponent(params.id)}`),
};
const music = createAurralMusic({ client });

test('Aurral IDs round-trip behind "au-", whatever characters Aurral uses', () => {
  const id = 'song:name:track:name%20album:1:2:flower in a hurricane';
  assert.ok(isAurralId(encodeId(id)));
  assert.equal(decodeId(encodeId(id)), id);
  assert.ok(!isAurralId('au-../etc'));
  assert.ok(!isAurralId('12345'));
});

test('the library lists artists, albums, tracks and genres in music-page shapes', async () => {
  const artists = await music.libraryItems({});
  assert.deepEqual(artists.items.map(a => [a.title, a.sortTitle, a.type]), [['Abba', 'Abba', 'artist'], ['The Band', 'Band', 'artist']]);
  const albums = await music.libraryItems({ view: 'albums' });
  assert.equal(albums.items[0].showRatingKey, encodeId('artist:mbid:1'), 'an album opens under its artist');
  assert.equal(albums.items[0].thumbnail, `/api/library/thumb?au=${encodeId('album:rg:1')}&size=300`);
  const tracks = await music.libraryItems({ view: 'tracks' });
  assert.deepEqual(tracks.items.map(t => [t.title, t.episode, t.durationMs]), [['Opening', 1, 215000], ['Second', 2, 200000]]);
  const genres = await music.libraryItems({ view: 'genres' });
  assert.deepEqual(genres.items.map(g => [g.ratingKey, g.title]), [['0', 'Indie'], ['1', 'Rock']], 'genres with no albums are left out');
  assert.equal((await music.libraryItems({ view: 'albums', genre: '0' })).items.length, 1, 'albums of a genre, by any of their genres');
  assert.equal((await music.libraryItems({ view: 'albums', size: 0, start: 0 })).total, 1);
});

test('a track knows its album, so the next track of the album can follow', async () => {
  const details = await music.itemDetails(encodeId('song:rec:1'));
  assert.equal(details.type, 'track');
  assert.equal(details.parentKey, encodeId('album:rg:1'));
  assert.equal(details.artist, 'The Band');
  assert.deepEqual((await music.seasonEpisodes(details.parentKey)).map(t => t.title), ['Second', 'Opening']);
});

test('playlists put starred songs first, and number tracks by their place', async () => {
  const lists = await music.playlists();
  assert.deepEqual(lists.map(p => [p.title, p.leafCount]), [['★ Starred', 1], ['Discover', 2]]);
  assert.deepEqual((await music.playlistItems(lists[1].ratingKey)).map(t => [t.episode, t.season, t.title]), [[1, null, 'Second'], [2, null, 'Opening']]);
  assert.deepEqual((await music.playlistItems(lists[0].ratingKey)).map(t => t.title), ['Second']);
});

test('synced lyrics come as timed lines without blank ends', async () => {
  const id = encodeId('song:rec:1');
  assert.deepEqual(await music.lyricTracks(id), [{ id: '0', label: 'Synced lyrics', timed: true }]);
  assert.deepEqual(await music.lyricText(id, '0'), { timed: true, lines: [{ startMs: 90, text: 'I, I, I' }, { startMs: 2000, text: 'Next' }] });
});

test('Aurral items go to the plugin and the signed-in server keeps everything else', async () => {
  const calls = [];
  const source = {
    id: 'plex',
    isValidId: id => /^\d+$/.test(id),
    library: () => ({
      libraries: async () => [{ id: '5', title: 'Movies', type: 'movie' }],
      libraryItems: async id => ({ total: 1, items: [`plex ${id}`] }),
      recentlyAdded: async id => [`plex recent ${id}`],
      itemDetails: async id => ({ from: 'plex', id }),
      playlists: async () => [{ ratingKey: '9', title: 'Plex list' }],
      search: async () => [{ title: 'plex hit' }],
    }),
    playback: { start: async () => calls.push('plex-start'), proxy: async () => calls.push('plex-proxy'), stop: async () => calls.push('plex-stop') },
    watchState: { reportProgress: async () => calls.push('plex-progress'), markWatched: async () => calls.push('plex-watched'), markUnwatched: async () => {} },
    sendThumbnail: async () => calls.push('plex-thumb'),
  };
  const streams = { start: async (_q, _r, o) => calls.push(`au-start:${o.songId}:${o.sourceId}:${o.lossless}`), proxy: async () => calls.push('au-proxy'), stop: async () => calls.push('au-stop') };
  const sources = new Map([['plex', source]]);
  attachAurral(sources, music, streams, async (_q, _s, p) => calls.push(`scrobble:${p.timeMs}`), async id => calls.push(`au-cover:${id}`));
  attachAurral(sources, music, streams, async () => {}); // twice changes nothing

  assert.ok(source.isValidId(LIBRARY_ID) && source.isValidId(encodeId('song:rec:1')) && source.isValidId('42'));
  const lib = source.library({});
  assert.deepEqual((await lib.libraries()).map(l => l.title), ['Movies', 'Music']);
  assert.deepEqual(await lib.libraryItems('5'), { total: 1, items: ['plex 5'] });
  assert.equal((await lib.libraryItems(LIBRARY_ID, {})).items.length, 2);
  assert.deepEqual(await lib.itemDetails('42'), { from: 'plex', id: '42' });
  assert.deepEqual((await lib.playlists()).map(p => p.title), ['Plex list', '★ Starred', 'Discover']);

  await source.playback.start({ query: { quality: 'high' }, headers: { cookie: 'a=b; au_lossless=1' } }, {}, { itemId: encodeId('song:rec:1') });
  await source.playback.start({ query: {} }, {}, { itemId: '42' });
  await source.playback.proxy({ params: ['au/0123456789abcdef0123456789abcdef/0.ts'] }, {}, {});
  await source.playback.proxy({ params: ['video/:/transcode/x.ts'] }, {}, {});
  await source.playback.stop({ aurral: true, sessionId: 'x' });
  await source.playback.stop({ sessionId: 'y' });
  await source.watchState.reportProgress({}, { itemId: encodeId('song:rec:1'), timeMs: 5 });
  await source.watchState.reportProgress({}, { itemId: '42', timeMs: 5 });
  await source.watchState.markWatched({}, encodeId('song:rec:1'));
  await source.sendThumbnail({ query: { au: 'au-x1' } }, {});
  await source.sendThumbnail({ query: { url: '/library/metadata/1/thumb' } }, {});
  assert.deepEqual(calls, ['au-start:song:rec:1:plex:true', 'plex-start', 'au-proxy', 'plex-proxy', 'au-stop', 'plex-stop', 'scrobble:5', 'plex-progress', 'au-cover:au-x1', 'plex-thumb']);
});

test('lossless only at High and Ultra, and only for a browser that decodes FLAC', () => {
  const yes = { headers: { cookie: 'session=x; au_lossless=1' } };
  assert.ok(wantsLossless(yes, 'high') && wantsLossless(yes, 'ultra'));
  assert.ok(!wantsLossless(yes, 'medium') && !wantsLossless(yes, 'low'));
  assert.ok(!wantsLossless({ headers: { cookie: 'au_lossless=0' } }, 'ultra'));
  assert.ok(!wantsLossless({ headers: {} }, 'ultra'));
  assert.ok(!wantsLossless({ headers: { cookie: 'xau_lossless=1' } }, 'ultra'));
});

test('music is sent at 48 kHz unless the page takes the track\'s own rate (everything but a Tesla MCU2)', () => {
  // MCU2: always 48 kHz.
  assert.equal(outputRate({ sampleRate: 44100, sourceRate: false, lossless: true }), 48000);
  assert.equal(outputRate({ sampleRate: 44100, sourceRate: false, lossless: false }), 48000);
  // Elsewhere: the track's own, so FLAC and MP3 of a queue share one rate.
  assert.equal(outputRate({ sampleRate: 44100, sourceRate: true, lossless: true }), 44100);
  assert.equal(outputRate({ sampleRate: 44100, sourceRate: true, lossless: false }), 44100);
  // Never above 48 kHz; AAC only at 44.1 or 48.
  assert.equal(outputRate({ sampleRate: 96000, sourceRate: true, lossless: true }), 48000);
  assert.equal(outputRate({ sampleRate: 32000, sourceRate: true, lossless: false }), 48000);
  assert.equal(outputRate({ sampleRate: 32000, sourceRate: true, lossless: true }), 32000);
  assert.equal(outputRate({ sampleRate: 0, sourceRate: true, lossless: false }), 48000);
});
