// Channels and guide from Dispatcharr (https://github.com/Dispatcharr/Dispatcharr):
// its M3U playlist (/output/m3u) for the channel list and its XMLTV guide
// (/output/epg), the same lineup it gives Plex's DVR. Both are cached.

const LINEUP_TTL_MS = 10 * 60 * 1000;
const GUIDE_TTL_MS = 15 * 60 * 1000;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function decodeEntities(text) {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

const attr = (text, name) => {
  const match = new RegExp(`${name}="([^"]*)"`).exec(text);
  return match ? decodeEntities(match[1]) : '';
};

// One entry per channel: number, name, group, logo and stream URL.
export function parseM3u(text, base) {
  const channels = [];
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('#EXTINF')) continue;
    let url = '';
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].trim();
      if (!next || next.startsWith('#')) continue;
      url = next;
      i = j;
      break;
    }
    let stream;
    try { stream = new URL(url, base); } catch { continue; }
    // Only streams on the Dispatcharr server itself, never a URL the playlist points elsewhere.
    if (stream.origin !== new URL(base).origin) continue;
    const number = attr(line, 'tvg-chno') || attr(line, 'tvg-id');
    if (!/^\d+(\.\d+)?$/.test(number)) continue;
    const logo = /\/api\/channels\/logos\/(\d+)\//.exec(attr(line, 'tvg-logo'))?.[1] || null;
    channels.push({
      number,
      guideId: attr(line, 'tvg-id') || number,
      name: decodeEntities(line.slice(line.lastIndexOf(',') + 1).trim()) || attr(line, 'tvg-name'),
      group: attr(line, 'group-title'),
      logo,
      streamUrl: stream.href,
    });
  }
  return channels.sort((a, b) => Number(a.number) - Number(b.number));
}

// XMLTV time: "20261204160000 +0000".
export function xmltvTime(value) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-])?(\d{2})?(\d{2})?/.exec(String(value || '').trim());
  if (!m) return null;
  const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  const offset = m[7] ? (m[7] === '-' ? -1 : 1) * ((+m[8] || 0) * 60 + (+m[9] || 0)) * 60000 : 0;
  return utc - offset;
}

const element = (body, name) => {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(body);
  return match ? decodeEntities(match[1].trim()) : '';
};

// Programmes between `from` and `to` (milliseconds), by guide channel ID, in time order.
export function parseXmltv(text, { from = -Infinity, to = Infinity } = {}) {
  const byChannel = new Map();
  const pattern = /<programme\s([^>]*)>([\s\S]*?)<\/programme>/g;
  let match;
  while ((match = pattern.exec(text))) {
    const start = xmltvTime(attr(match[1], 'start'));
    const stop = xmltvTime(attr(match[1], 'stop'));
    if (!start || !stop || stop <= from || start >= to || stop <= start) continue;
    const channel = attr(match[1], 'channel');
    const body = match[2];
    const programme = {
      start, stop,
      title: element(body, 'title') || 'Untitled',
      subtitle: element(body, 'sub-title'),
      desc: element(body, 'desc').slice(0, 600),
      category: element(body, 'category'),
      episode: /<episode-num[^>]*system="onscreen"[^>]*>([^<]*)</.exec(body)?.[1]?.trim() || '',
    };
    if (!byChannel.has(channel)) byChannel.set(channel, []);
    byChannel.get(channel).push(programme);
  }
  for (const list of byChannel.values()) list.sort((a, b) => a.start - b.start);
  return byChannel;
}

export function createDispatcharr({ baseUrl, fetchImpl = fetch }) {
  const base = new URL(baseUrl.replace(/\/+$/, '') + '/');
  const cache = { lineup: null, guide: null };

  async function text(path, timeoutMs = 30000) {
    const response = await fetchImpl(new URL(path, base), { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw Object.assign(new Error(`Dispatcharr ${path}: HTTP ${response.status}`), { status: 502 });
    return response.text();
  }
  // A stale copy beats an error: keep the last good one if a refresh fails.
  async function cached(key, ttl, load) {
    const hit = cache[key];
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    if (hit?.pending) return hit.pending;
    const pending = load().then(value => { cache[key] = { at: Date.now(), value }; return value; })
      .catch(err => { if (hit) { cache[key] = { ...hit, pending: null }; return hit.value; } cache[key] = null; throw err; });
    cache[key] = { ...(hit || { at: 0 }), pending };
    return pending;
  }

  return {
    base,
    lineup: () => cached('lineup', LINEUP_TTL_MS, async () => parseM3u(await text('output/m3u'), base)),
    // The guide from 3 hours ago to 2 days ahead.
    guide: () => cached('guide', GUIDE_TTL_MS, async () => {
      const now = Date.now();
      return parseXmltv(await text('output/epg', 60000), { from: now - 3 * 3600000, to: now + 48 * 3600000 });
    }),
    logoUrl: id => new URL(`api/channels/logos/${id}/cache/`, base),
  };
}
