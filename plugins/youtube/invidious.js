// A small client for one Invidious instance (https://invidious.io), used by the
// YouTube plugin. Everything goes to INVIDIOUS_URL, which is normally the
// Invidious container on a private Docker network; nothing here ever reaches
// the browser except data we pick out of the answers.
//
// The account (subscriptions, playlists, watch history) is the one whose
// session ID is INVIDIOUS_SID: a row in Invidious's session_ids table, sent as
// the SID cookie, exactly as Invidious's own web pages do.

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const PLAYLIST_ID = /^(?:PL|UU|OL|RD|LL|FL|IV|IVPL)[A-Za-z0-9_-]{2,64}$|^IV[A-Za-z0-9_-]{2,64}$/;
const CONTINUATION = /^[A-Za-z0-9_%=-]{1,20000}$/;

export const ids = { VIDEO_ID, CHANNEL_ID, PLAYLIST_ID, CONTINUATION };

export class InvidiousError extends Error {
  constructor(message, { status = 502, userMessage } = {}) {
    super(message);
    this.status = status;
    if (userMessage) this.userMessage = userMessage;
  }
}

export function createInvidiousClient({ baseUrl, sid, region = 'US', fetchImpl = fetch }) {
  const base = new URL(baseUrl.replace(/\/+$/, '') + '/');

  async function request(path, { method = 'GET', auth = false, timeoutMs = 15000, query } = {}) {
    const url = new URL(path.replace(/^\/+/, ''), base);
    // Without hl, Invidious words dates and counts in whatever language it guesses (Arabic, here).
    url.searchParams.set('hl', 'en-US');
    for (const [key, value] of Object.entries(query || {})) if (value != null && value !== '') url.searchParams.set(key, String(value));
    const headers = { Accept: 'application/json' };
    if (auth) {
      if (!sid) throw new InvidiousError('No Invidious account', { status: 503, userMessage: 'The YouTube account is not set up on this server.' });
      headers.Cookie = `SID=${sid}`;
    }
    let response;
    try {
      response = await fetchImpl(url, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      throw new InvidiousError(`Invidious unreachable: ${err.name}`, { status: 503, userMessage: 'YouTube is not responding right now. Try again in a moment.' });
    }
    if (response.status === 204) return null;
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!response.ok) {
      const reason = (body && typeof body.error === 'string') ? body.error.slice(0, 200) : `HTTP ${response.status}`;
      throw new InvidiousError(`Invidious ${path}: ${reason}`, {
        status: response.status >= 500 ? 502 : response.status,
        userMessage: response.status === 403 && auth ? 'The YouTube account session has expired.' : `YouTube said: ${reason}`,
      });
    }
    return body;
  }

  return {
    base,
    videoId: VIDEO_ID,
    async video(videoId) {
      if (!VIDEO_ID.test(videoId)) throw new InvidiousError('Bad video id', { status: 400 });
      // local=true: stream URLs point back at Invidious (which hands them to the companion),
      // never at googlevideo.com, whose URLs are tied to the server's IP anyway.
      return request(`api/v1/videos/${videoId}`, { query: { local: 'true', region }, timeoutMs: 25000 });
    },
    feed({ page = 1, maxResults = 60 } = {}) { return request('api/v1/auth/feed', { auth: true, query: { page, max_results: maxResults } }); },
    subscriptions() { return request('api/v1/auth/subscriptions', { auth: true }); },
    subscribe(channelId) {
      if (!CHANNEL_ID.test(channelId)) throw new InvidiousError('Bad channel id', { status: 400 });
      return request(`api/v1/auth/subscriptions/${channelId}`, { method: 'POST', auth: true });
    },
    unsubscribe(channelId) {
      if (!CHANNEL_ID.test(channelId)) throw new InvidiousError('Bad channel id', { status: 400 });
      return request(`api/v1/auth/subscriptions/${channelId}`, { method: 'DELETE', auth: true });
    },
    myPlaylists() { return request('api/v1/auth/playlists', { auth: true }); },
    markWatched(videoId) {
      if (!VIDEO_ID.test(videoId)) return null;
      return request(`api/v1/auth/history/${videoId}`, { method: 'POST', auth: true });
    },
    popular() { return request('api/v1/popular'); },
    trending(type) { return request('api/v1/trending', { query: { region, type } }); },
    search(q, { page = 1, type = 'all' } = {}) { return request('api/v1/search', { query: { q, page, type, region } }); },
    channel(channelId) {
      if (!CHANNEL_ID.test(channelId)) throw new InvidiousError('Bad channel id', { status: 400 });
      return request(`api/v1/channels/${channelId}`);
    },
    channelVideos(channelId, continuation) {
      if (!CHANNEL_ID.test(channelId)) throw new InvidiousError('Bad channel id', { status: 400 });
      if (continuation && !CONTINUATION.test(continuation)) throw new InvidiousError('Bad continuation', { status: 400 });
      return request(`api/v1/channels/${channelId}/videos`, { query: { continuation } });
    },
    playlist(playlistId, page = 1) {
      if (!PLAYLIST_ID.test(playlistId)) throw new InvidiousError('Bad playlist id', { status: 400 });
      // Playlists the account made itself (IV…) are private; they need the session.
      return request(`api/v1/playlists/${playlistId}`, { query: { page }, auth: /^IV/.test(playlistId) && !!sid });
    },
    captions(videoId) {
      if (!VIDEO_ID.test(videoId)) throw new InvidiousError('Bad video id', { status: 400 });
      return request(`api/v1/captions/${videoId}`, { query: { region } });
    },
    // A caption track as WebVTT text. `url` is the path Invidious gave in captions().
    async captionText(url) {
      const target = new URL(url, base);
      if (target.origin !== base.origin || !target.pathname.startsWith('/api/v1/captions/')) throw new InvidiousError('Bad caption URL', { status: 400 });
      const response = await fetchImpl(target, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
      if (!response.ok) { await response.body?.cancel(); throw new InvidiousError(`Captions ${response.status}`); }
      return response.text();
    },
    // Media and images: a path on the Invidious server, fetched as-is (with a Range when given).
    fetchPath(pathAndQuery, { range, timeoutMs = 20000 } = {}) {
      const target = new URL(pathAndQuery.replace(/^\/+/, ''), base);
      if (target.origin !== base.origin) throw new InvidiousError('Off-instance URL refused', { status: 400 });
      return fetchImpl(target, { headers: range ? { Range: `bytes=${range}` } : {}, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    },
  };
}
