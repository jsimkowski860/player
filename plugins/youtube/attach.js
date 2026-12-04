// Puts YouTube beside whatever media server a viewer signed in to.
//
// The core keeps one source per sign-in (Plex, Jellyfin or Emby), and every
// library, playback and watch-state route asks that source. Rather than making
// people sign out of Plex to watch YouTube, each configured source learns to
// recognise YouTube item IDs (`yt-<11-character video ID>`) and hands those to
// the YouTube plugin; everything else goes to the source as before. Playback
// therefore runs through the core's own /api/start and /proxy/ routes and the
// same canvas player, so a passenger can watch while the car is moving.
//
// The source objects are patched in place because the core holds them by
// reference (in its source list and its Map), so nothing in the core changes.

export const YT_PREFIX = 'yt-';
const YT_ITEM = /^yt-[A-Za-z0-9_-]{11}$/;
export const isYouTubeId = id => typeof id === 'string' && YT_ITEM.test(id);
export const videoIdOf = id => id.slice(YT_PREFIX.length);

// Library calls that take an item or container ID: for a YouTube ID, only the
// ones that make sense for a single video answer; the rest are empty.
const EMPTY_LIST_METHODS = ['showSeasons', 'showEpisodes', 'seasonEpisodes', 'playlistItems', 'similarTracks', 'popularTracks', 'similarArtists', 'lyricTracks'];

export function attachYouTube(sources, youtube) {
  for (const source of new Set(sources.values())) {
    if (source.__youtubeAttached) continue;
    const original = {
      isValidId: source.isValidId,
      library: source.library,
      start: source.playback.start,
      proxy: source.playback.proxy,
      stop: source.playback.stop,
      reportProgress: source.watchState.reportProgress,
      markWatched: source.watchState.markWatched,
      markUnwatched: source.watchState.markUnwatched,
      watchedFraction: source.watchState.watchedFraction,
    };

    source.isValidId = id => isYouTubeId(id) || original.isValidId.call(source, id);

    source.library = req => {
      const lib = original.library.call(source, req);
      const wrapped = Object.create(lib);
      wrapped.itemDetails = id => (isYouTubeId(id) ? youtube.itemDetails(req, videoIdOf(id)) : lib.itemDetails(id));
      wrapped.subtitleTracks = id => (isYouTubeId(id) ? youtube.subtitleTracks(videoIdOf(id)) : (lib.subtitleTracks ? lib.subtitleTracks(id) : []));
      wrapped.subtitleText = (id, track) => (isYouTubeId(id) ? youtube.subtitleText(videoIdOf(id), track) : (lib.subtitleText ? lib.subtitleText(id, track) : null));
      for (const name of EMPTY_LIST_METHODS) {
        if (typeof lib[name] !== 'function') continue;
        wrapped[name] = (id, ...rest) => (isYouTubeId(id) ? [] : lib[name](id, ...rest));
      }
      return wrapped;
    };

    source.playback.start = (req, res, options) => (isYouTubeId(options?.itemId)
      ? youtube.start(req, res, { ...options, sourceId: source.id })
      : original.start.call(source.playback, req, res, options));
    source.playback.proxy = (req, res, options) => (String(req.params?.[0] || '').startsWith('yt/')
      ? youtube.proxy(req, res, options)
      : original.proxy.call(source.playback, req, res, options));
    source.playback.stop = active => (active?.youtube ? youtube.stop(active) : original.stop.call(source.playback, active));

    source.watchState.reportProgress = (req, progress) => (isYouTubeId(progress?.itemId)
      ? youtube.reportProgress(req, source, { ...progress, videoId: videoIdOf(progress.itemId) })
      : original.reportProgress.call(source.watchState, req, progress));
    source.watchState.markWatched = (req, itemId) => (isYouTubeId(itemId)
      ? youtube.markWatched(req, source, videoIdOf(itemId))
      : original.markWatched.call(source.watchState, req, itemId));
    source.watchState.markUnwatched = (req, itemId) => (isYouTubeId(itemId)
      ? youtube.markUnwatched(req, source, videoIdOf(itemId))
      : original.markUnwatched.call(source.watchState, req, itemId));

    Object.defineProperty(source, '__youtubeAttached', { value: true });
  }
}
