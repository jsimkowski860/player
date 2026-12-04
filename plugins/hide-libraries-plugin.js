// Hides media-server libraries from the browse page by name, for libraries
// that exist on the server for other apps (placeholder "Upcoming" libraries
// and the like) and have nothing to watch.
//
//   HIDE_LIBRARIES   comma-separated library names, case-insensitive,
//                    e.g. "Upcoming Movies, Upcoming TV Shows"

const hiddenNames = () => new Set(String(process.env.HIDE_LIBRARIES || '')
  .split(',').map(name => name.trim().toLowerCase()).filter(Boolean));

export function hideLibraries(sources, hidden) {
  if (!hidden.size) return;
  for (const source of sources.values()) {
    if (source.__librariesHidden) continue;
    const library = source.library.bind(source);
    source.library = req => {
      const lib = library(req);
      if (!lib || typeof lib.libraries !== 'function') return lib;
      return Object.assign(Object.create(lib), {
        libraries: async () => (await lib.libraries()).filter(entry => !hidden.has(String(entry?.title || '').trim().toLowerCase())),
      });
    };
    source.__librariesHidden = true;
  }
}

export default {
  registerRoutes(_app, context) {
    const hidden = hiddenNames();
    if (!hidden.size) return;
    hideLibraries(context.sources, hidden);
    console.log(`Hidden libraries: ${[...hidden].join(', ')}.`);
  },
};
