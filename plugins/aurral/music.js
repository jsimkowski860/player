// Aurral's library in the shapes the player's music pages read (see "Music" in
// PLUGIN_DEVELOPMENT.md): an artist is a show, an album a season, a track an
// episode. IDs are the Subsonic ones, base64url-encoded behind "au-", because
// Aurral's own IDs carry characters the core's routes don't take.

export const AU_PREFIX = 'au-';
export const LIBRARY_ID = 'au-music';
const AU_ID = /^au-[A-Za-z0-9_-]{2,800}$/;
const STARRED_ID = 'starred:songs';
const CATALOG_TTL_MS = 10 * 60 * 1000;
const PAGE = 500;
export const MUSIC_VIEWS = [{ id: 'artists', label: 'Artists' }, { id: 'albums', label: 'Albums' }, { id: 'tracks', label: 'Tracks' }, { id: 'genres', label: 'Genres' }];

export const isAurralId = id => typeof id === 'string' && AU_ID.test(id);
export const encodeId = subsonicId => AU_PREFIX + Buffer.from(String(subsonicId), 'utf8').toString('base64url');
export const decodeId = id => Buffer.from(id.slice(AU_PREFIX.length), 'base64url').toString('utf8');

// Through the core's own thumbnail route (the play bar only shows pictures from there).
const coverUrl = (coverArt, size) => (coverArt ? `/api/library/thumb?au=${encodeId(coverArt)}&size=${size}` : null);
const SIZES = { tiny: 120, square: 300, cover: 600 };
// "The Beatles" files under B, as music apps list it.
const sortName = name => String(name || '').replace(/^(the|a|an)\s+/i, '').trim() || String(name || '');
const minutes = seconds => (seconds ? Math.round(seconds / 60) : null);

export function mapTrack(song, { number } = {}) {
  return {
    ratingKey: encodeId(song.id),
    type: 'track',
    title: String(song.title || ''),
    episode: number ?? song.track ?? null,
    season: number != null ? null : song.discNumber ?? null,
    artist: song.artist || null,
    album: song.album || null,
    duration: minutes(song.duration),
    durationMs: song.duration ? song.duration * 1000 : null,
    viewOffset: 0,
    thumbnail: coverUrl(song.coverArt || song.albumId, SIZES.tiny),
    audioCodec: song.suffix || null,
  };
}
export function mapAlbum(album) {
  return {
    ratingKey: encodeId(album.id),
    type: 'album',
    title: String(album.name || album.title || ''),
    sortTitle: String(album.name || album.title || ''),
    year: album.year || null,
    showRatingKey: album.artistId ? encodeId(album.artistId) : null,
    showTitle: album.artist || null,
    thumbnail: coverUrl(album.coverArt || album.id, SIZES.square),
    leafCount: album.songCount || 0,
    viewedLeafCount: 0,
  };
}
export function mapArtist(artist) {
  return {
    ratingKey: encodeId(artist.id),
    type: 'artist',
    title: String(artist.name || ''),
    sortTitle: sortName(artist.name),
    thumbnail: coverUrl(artist.coverArt || artist.id, SIZES.square),
    childCount: artist.albumCount || 0,
  };
}
const mapPlaylist = p => ({
  ratingKey: encodeId(p.id),
  type: 'playlist',
  title: String(p.name || ''),
  thumbnail: coverUrl(p.coverArt, SIZES.square),
  leafCount: p.songCount || 0,
  duration: minutes(p.duration),
  durationMs: p.duration ? p.duration * 1000 : null,
});
const albumGenres = album => new Set([album.genre, ...(album.genres || []).map(g => g.name)].filter(Boolean));
const byArtistAlbumTrack = (a, b) => sortName(a.artist).localeCompare(sortName(b.artist)) || String(a.album || '').localeCompare(String(b.album || ''))
  || (a.discNumber || 0) - (b.discNumber || 0) || (a.track || 0) - (b.track || 0);

export function createAurralMusic({ client, name = 'Music' }) {
  let catalog = null;
  let loading = null;

  // Every artist, album and song, kept for ten minutes: the pages list and search whole views.
  async function load() {
    const [artists, albums, songs, genres] = await Promise.all([
      client.call('getArtists').then(r => (r.artists?.index || []).flatMap(i => i.artist || [])),
      pageAll(async offset => (await client.call('getAlbumList2', { type: 'alphabeticalByArtist', size: PAGE, offset })).albumList2?.album || []),
      pageAll(async offset => (await client.call('search3', { query: '', songCount: PAGE, songOffset: offset, artistCount: 0, albumCount: 0 })).searchResult3?.song || []),
      client.call('getGenres').then(r => (r.genres?.genre || []).filter(g => g.value && g.albumCount)),
    ]);
    artists.sort((a, b) => sortName(a.name).localeCompare(sortName(b.name)));
    songs.sort(byArtistAlbumTrack);
    genres.sort((a, b) => String(a.value).localeCompare(String(b.value)));
    return { at: Date.now(), artists, albums, songs, genres };
  }
  async function pageAll(fetchPage) {
    const all = [];
    for (let offset = 0; offset < 200000; offset += PAGE) {
      const page = await fetchPage(offset);
      all.push(...page);
      if (page.length < PAGE) break;
    }
    return all;
  }
  async function getCatalog() {
    if (catalog && Date.now() - catalog.at < CATALOG_TTL_MS) return catalog;
    if (!loading) {
      loading = load().then(fresh => { catalog = fresh; return fresh; })
        .catch(err => { if (catalog) return catalog; throw err; })
        .finally(() => { loading = null; });
    }
    return catalog && Date.now() - catalog.at < 4 * CATALOG_TTL_MS ? catalog : loading;
  }

  const slice = (list, start = 0, size) => ({ total: list.length, items: size ? list.slice(start, start + size) : list });
  const genreAt = (cat, key) => (/^\d{1,6}$/.test(String(key)) ? cat.genres[Number(key)]?.value : null);

  async function starredSongs() {
    return (await client.call('getStarred2')).starred2?.song || [];
  }
  const albumList = async (type, size = 20) => ((await client.call('getAlbumList2', { type, size })).albumList2?.album || []).map(mapAlbum);

  const music = {
    library: { id: LIBRARY_ID, title: name, type: 'music', views: MUSIC_VIEWS },

    async libraryItems({ start = 0, size, view, genre } = {}) {
      const cat = await getCatalog();
      if (view === 'genres') {
        return slice(cat.genres.map((g, index) => ({ ratingKey: String(index), type: 'genre', title: g.value, sortTitle: g.value })), start, size);
      }
      const genreName = genre != null ? genreAt(cat, genre) : null;
      if (view === 'albums') {
        const albums = genreName ? cat.albums.filter(a => albumGenres(a).has(genreName)) : cat.albums;
        return slice(albums.map(mapAlbum), start, size);
      }
      if (view === 'tracks') {
        const songs = genreName ? cat.songs.filter(s => s.genre === genreName || (s.genres || []).some(g => g.name === genreName)) : cat.songs;
        return slice(songs.map(song => mapTrack(song)), start, size);
      }
      return slice(cat.artists.map(mapArtist), start, size);
    },

    recentlyAdded: () => albumList('newest'),

    // Rows like a Subsonic app's home screen; empty ones are left out.
    async recommendedHubs() {
      const rows = await Promise.all([
        ['newest', 'Recently Added'], ['recent', 'Recently Played'], ['frequent', 'Most Played'], ['starred', 'Starred Albums'], ['random', 'Random Albums'],
      ].map(async ([type, title]) => ({ id: `aurral.${type}`, title, items: await albumList(type).catch(() => []) })));
      return rows.filter(row => row.items.length);
    },

    async showSeasons(id) {
      const artist = (await client.call('getArtist', { id: decodeId(id) })).artist || {};
      return (artist.album || []).map(mapAlbum).sort((a, b) => (b.year || 0) - (a.year || 0));
    },
    async seasonEpisodes(id) {
      const album = (await client.call('getAlbum', { id: decodeId(id) })).album || {};
      return (album.song || []).map(song => mapTrack(song));
    },
    // Every track of an artist, album by album.
    async showEpisodes(id) {
      const albums = await music.showSeasons(id);
      const lists = await Promise.all(albums.map(album => music.seasonEpisodes(album.ratingKey).catch(() => [])));
      return lists.flat();
    },

    async itemDetails(id) {
      const subsonicId = decodeId(id);
      const kind = /^(song|album|artist):/.exec(subsonicId)?.[1];
      if (kind === 'song' || !kind) {
        const song = await client.call('getSong', { id: subsonicId }).then(r => r.song).catch(err => { if (kind) throw err; return null; });
        if (song) {
          return {
            ...mapTrack(song),
            showTitle: song.artist || null,
            parentKey: song.albumId ? encodeId(song.albumId) : null,
            grandparentKey: song.artistId ? encodeId(song.artistId) : null,
            year: song.year || null,
            summary: '',
            genres: [...new Set([song.genre, ...(song.genres || []).map(g => g.name)].filter(Boolean))],
            thumbnail: coverUrl(song.coverArt || song.albumId, SIZES.cover),
            backdrop: coverUrl(song.coverArt || song.albumId, SIZES.cover),
          };
        }
      }
      if (kind === 'album' || !kind) {
        const album = await client.call('getAlbum', { id: subsonicId }).then(r => r.album).catch(err => { if (kind) throw err; return null; });
        if (album) {
          return { ...mapAlbum(album), showTitle: album.artist || null, grandparentKey: album.artistId ? encodeId(album.artistId) : null, summary: '',
            genres: [...albumGenres(album)], thumbnail: coverUrl(album.coverArt || album.id, SIZES.cover), backdrop: coverUrl(album.coverArt || album.id, SIZES.cover) };
        }
      }
      if (kind === 'artist' || !kind) {
        const artist = await client.call('getArtist', { id: subsonicId }).then(r => r.artist).catch(err => { if (kind) throw err; return null; });
        if (artist) {
          const info = await client.call('getArtistInfo2', { id: subsonicId }).then(r => r.artistInfo2).catch(() => null);
          return { ...mapArtist(artist), summary: String(info?.biography || '').replace(/<[^>]+>/g, '').trim(), genres: [],
            thumbnail: coverUrl(artist.coverArt || artist.id, SIZES.cover), backdrop: coverUrl(artist.coverArt || artist.id, SIZES.cover) };
        }
      }
      const playlist = await music.playlistInfo(id);
      if (playlist) return { ...playlist, summary: '', genres: [] };
      throw Object.assign(new Error('Item not found'), { status: 404 });
    },

    async playlistInfo(id) {
      const subsonicId = decodeId(id);
      if (subsonicId === STARRED_ID) {
        const songs = await starredSongs();
        return { ratingKey: id, type: 'playlist', title: '★ Starred', thumbnail: coverUrl(songs[0]?.coverArt, SIZES.square), leafCount: songs.length };
      }
      const playlist = await client.call('getPlaylist', { id: subsonicId }).then(r => r.playlist).catch(() => null);
      return playlist ? mapPlaylist(playlist) : null;
    },
    // Your playlists as Subsonic apps show them, with starred songs first as a playlist of their own.
    async playlists() {
      const [list, starred] = await Promise.all([
        client.call('getPlaylists').then(r => r.playlists?.playlist || []),
        starredSongs().catch(() => []),
      ]);
      const own = list.map(mapPlaylist);
      return starred.length
        ? [{ ratingKey: encodeId(STARRED_ID), type: 'playlist', title: '★ Starred', thumbnail: coverUrl(starred[0].coverArt, SIZES.square), leafCount: starred.length }, ...own]
        : own;
    },
    async playlistItems(id) {
      const subsonicId = decodeId(id);
      const songs = subsonicId === STARRED_ID ? await starredSongs()
        : ((await client.call('getPlaylist', { id: subsonicId }, { timeoutMs: 60000 })).playlist?.entry || []);
      return songs.map((song, index) => mapTrack(song, { number: index + 1 }));
    },

    async popularTracks(id) {
      const artist = (await client.call('getArtist', { id: decodeId(id) })).artist;
      if (!artist?.name) return [];
      const songs = (await client.call('getTopSongs', { artist: artist.name, count: 20 })).topSongs?.song || [];
      return songs.map((song, index) => mapTrack(song, { number: index + 1 }));
    },
    async similarTracks(id) {
      const songs = (await client.call('getSimilarSongs2', { id: decodeId(id), count: 40 }).catch(() => null))?.similarSongs2?.song || [];
      return songs.filter(song => song.id !== decodeId(id)).map(song => ({ ...mapTrack(song), season: null }));
    },
    async similarArtists(id) {
      const info = (await client.call('getArtistInfo2', { id: decodeId(id) }).catch(() => null))?.artistInfo2;
      const items = (info?.similarArtist || []).filter(a => a.id).map(mapArtist);
      return items.length ? [{ title: 'Similar Artists', items }] : [];
    },

    async lyricSets(id) {
      return (await client.call('getLyricsBySongId', { id: decodeId(id) }).catch(() => null))?.lyricsList?.structuredLyrics || [];
    },
    async lyricTracks(id) {
      return (await music.lyricSets(id)).map((set, index) => ({ id: String(index), label: set.synced ? 'Synced lyrics' : 'Lyrics', timed: !!set.synced }));
    },
    async lyricText(id, track) {
      const set = (await music.lyricSets(id))[Number(track)];
      if (!set) return null;
      const lines = (set.line || []).slice(0, 2000).map(line => ({
        startMs: set.synced && Number.isFinite(Number(line.start)) ? Number(line.start) + (Number(set.offset) || 0) : null,
        text: String(line.value ?? '').trim(),
      }));
      while (lines.length && !lines[0].text) lines.shift();
      while (lines.length && !lines.at(-1).text) lines.pop();
      return { timed: lines.some(line => line.startMs !== null), lines };
    },

    async search(query) {
      const result = (await client.call('search3', { query, artistCount: 10, albumCount: 20, songCount: 30 })).searchResult3 || {};
      return [...(result.artist || []).map(mapArtist), ...(result.album || []).map(mapAlbum), ...(result.song || []).map(song => mapTrack(song))];
    },

    warm: () => getCatalog(),
  };
  return music;
}
