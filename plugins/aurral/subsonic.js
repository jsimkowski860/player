// A small Subsonic / OpenSubsonic client (https://opensubsonic.netlify.app/), used
// for Aurral. Signs in with the token method (md5 of password + salt), as Subsonic
// apps do; the password never leaves this server.

import crypto from 'node:crypto';

export class SubsonicError extends Error {
  constructor(message, { status = 502, code, userMessage } = {}) {
    super(message);
    this.status = status;
    if (code != null) this.code = code;
    if (userMessage) this.userMessage = userMessage;
  }
}

export function createSubsonicClient({ baseUrl, user, password, client = 'simkoplex-player', fetchImpl = fetch }) {
  const base = new URL(baseUrl.replace(/\/+$/, '') + '/rest/');

  function authParams() {
    const salt = crypto.randomBytes(8).toString('hex');
    const token = crypto.createHash('md5').update(password + salt).digest('hex');
    return { u: user, t: token, s: salt, v: '1.16.1', c: client, f: 'json' };
  }
  // A URL on the Subsonic server (for this server's own use only: it carries the login).
  function url(method, params = {}) {
    const target = new URL(method, base);
    for (const [key, value] of Object.entries({ ...authParams(), ...params })) {
      if (value != null && value !== '') target.searchParams.set(key, String(value));
    }
    return target;
  }

  async function call(method, params = {}, { timeoutMs = 20000 } = {}) {
    let response;
    try {
      response = await fetchImpl(url(method, params), { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      throw new SubsonicError(`Aurral unreachable: ${err.name}`, { status: 503, userMessage: 'Music is not responding right now. Try again in a moment.' });
    }
    const body = await response.json().catch(() => null);
    const answer = body?.['subsonic-response'];
    if (!response.ok || !answer) throw new SubsonicError(`Aurral ${method}: HTTP ${response.status}`);
    if (answer.status !== 'ok') {
      const code = answer.error?.code;
      // 40/41: wrong login; 70: not found.
      throw new SubsonicError(`Aurral ${method}: ${code} ${answer.error?.message || ''}`.trim(), {
        status: code === 70 ? 404 : 502,
        code,
        userMessage: code === 40 || code === 41 ? 'The music server turned down the player\'s login.' : undefined,
      });
    }
    return answer;
  }

  return { base, url, call };
}
