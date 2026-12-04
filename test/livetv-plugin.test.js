import test from 'node:test';
import assert from 'node:assert/strict';
import { parseM3u, parseXmltv, xmltvTime, decodeEntities } from '../plugins/livetv/dispatcharr.js';
import { hideLibraries } from '../plugins/hide-libraries-plugin.js';

const BASE = 'http://dispatcharr:9191/';

test('the M3U gives channels in number order, keeping only streams on Dispatcharr itself', () => {
  const m3u = [
    '#EXTM3U x-tvg-url="http://dispatcharr:9191/output/epg"',
    '#EXTINF:-1 tvg-id="2" tvg-name="CBS" tvg-logo="http://dispatcharr:9191/api/channels/logos/216/cache/" tvg-chno="2" group-title="Locals",IL | Chicago | CBS WBBM',
    'http://dispatcharr:9191/proxy/ts/stream/bbbb',
    '#EXTINF:-1 tvg-id="1" tvg-chno="1" group-title="Locals",ABC &amp; Friends',
    '',
    'http://dispatcharr:9191/proxy/ts/stream/aaaa',
    '#EXTINF:-1 tvg-id="9" tvg-chno="9" group-title="Elsewhere",Somewhere else',
    'http://evil.example/stream',
  ].join('\n');
  const channels = parseM3u(m3u, BASE);
  assert.deepEqual(channels.map(c => [c.number, c.name, c.group, c.logo]), [
    ['1', 'ABC & Friends', 'Locals', null],
    ['2', 'IL | Chicago | CBS WBBM', 'Locals', '216'],
  ]);
  assert.equal(channels[0].streamUrl, 'http://dispatcharr:9191/proxy/ts/stream/aaaa');
});

test('XMLTV times honour their offset', () => {
  assert.equal(xmltvTime('20261204160000 +0000'), Date.UTC(2026, 11, 4, 16));
  assert.equal(xmltvTime('20261204100000 -0600'), Date.UTC(2026, 11, 4, 16));
  assert.equal(xmltvTime('nonsense'), null);
  assert.equal(decodeEntities('week&#x27;s &lt;top&gt; &#8211; A&amp;E'), 'week\'s <top> – A&E');
});

test('the guide keeps programmes in the window, by channel, in time order', () => {
  const xml = `<tv>
  <programme start="20261204190000 +0000" stop="20261204210000 +0000" channel="5">
    <title>Yankees Classics</title><sub-title>Perfect game</sub-title>
    <desc>Don Larsen&#x27;s perfect game.</desc><category>Sports</category>
    <episode-num system="onscreen">S1E2</episode-num>
  </programme>
  <programme start="20261204160000 +0000" stop="20261204190000 +0000" channel="5"><title>Magazine</title></programme>
  <programme start="20261201160000 +0000" stop="20261201170000 +0000" channel="5"><title>Too old</title></programme>
  <programme start="20261204160000 +0000" stop="20261204170000 +0000" channel="6"><title>News</title></programme>
</tv>`;
  const guide = parseXmltv(xml, { from: Date.UTC(2026, 11, 4, 12), to: Date.UTC(2026, 11, 5) });
  assert.deepEqual(guide.get('5').map(p => p.title), ['Magazine', 'Yankees Classics']);
  assert.deepEqual(guide.get('5')[1], {
    start: Date.UTC(2026, 11, 4, 19), stop: Date.UTC(2026, 11, 4, 21),
    title: 'Yankees Classics', subtitle: 'Perfect game', desc: 'Don Larsen\'s perfect game.', category: 'Sports', episode: 'S1E2',
  });
  assert.equal(guide.get('6').length, 1);
});

test('hidden libraries disappear from the list and nothing else changes', async () => {
  const source = {
    library: () => ({
      libraries: async () => [{ id: '5', title: 'Movies' }, { id: '8', title: 'Upcoming Movies' }, { id: '7', title: ' upcoming tv shows ' }],
      libraryItems: async id => [`items of ${id}`],
    }),
  };
  const sources = new Map([['plex', source]]);
  hideLibraries(sources, new Set(['upcoming movies', 'upcoming tv shows']));
  hideLibraries(sources, new Set(['upcoming movies', 'upcoming tv shows'])); // twice changes nothing
  const lib = source.library({});
  assert.deepEqual((await lib.libraries()).map(l => l.title), ['Movies']);
  assert.deepEqual(await lib.libraryItems('5'), ['items of 5']);
});
