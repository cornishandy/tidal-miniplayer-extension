// Exercise the real side panel and MV3 port. No network or audio output.
// Replace only the worker's HTTP boundary with synthetic MusicBrainz records.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultResultsDir, launchSilentContext } from './lib.mjs';

const temp = mkdtempSync(join(tmpdir(), 'release-panel-'));
const results = defaultResultsDir('releases');
mkdirSync(results, { recursive: true });
const extDir = realpathSync(process.argv[2]);
let context;
try {
  context = await launchSilentContext(temp, { extDir });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const version = await worker.evaluate(() => chrome.runtime.getManifest().version);
  console.log('Installed in isolated Chrome', version);
  // The synthetic page is fulfilled inside Playwright before network resolution.
  const fixtureURL = 'https://tidal.com/fixture';
  await context.route(fixtureURL, route => route.fulfill({ contentType: 'text/html', body: `
    <title>Do not search for this document title</title>
    <footer id="footerPlayer">
      <span data-test="footer-track-title">Last Light</span>
      <span data-test="track-album">The Distance Between</span>
      <a href="/artist/1">Night Orchard</a><a href="/artist/2">The Field Quartet</a>
      <time>1:32</time><time>4:23</time>
    </footer>` }));
  const fixturePage = await context.newPage();
  await fixturePage.goto(fixtureURL);
  const http = [];
  context.on('request', request => { if (/^https?:/.test(request.url())) http.push(request.url()); });
  await worker.evaluate(() => {
    globalThis.attempts = [];
    const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
    const credit = (n, name) => ({ name, artist: { id: id(n), name }, joinphrase: n === 1 ? ' & ' : '' });
    const credits = [credit(1, 'Night Orchard'), credit(2, 'The Field Quartet')];
    const group = { id: id(4), title: 'The Distance Between', 'primary-type': 'Album', 'first-release-date': '2016-03-20' };
    const release = { id: id(3), title: group.title, status: 'Official', 'artist-credit': credits,
      date: '2016-03-20', 'release-group': group };
    const titles = ['Antenna', 'Aerial Paths', 'Last Light', 'High Tide', 'The Crossing', 'Signal Fire'];
    const tracks = titles.map((title, i) => {
      const length = [242, 188, 263, 305, 183, 229][i] * 1000;
      const recording = { id: id(800 + i), title, length, 'artist-credit': credits };
      return { id: id(900 + i), recording, title, length, 'artist-credit': credits, position: i + 1, number: String(i + 1) };
    });
    const groups = Array.from({ length: 124 }, (_, i) => ({
      id: id(20 + i), title: 'Release ' + (i + 1), 'primary-type': ['Album', 'Album', 'Album', 'Single'][i % 4],
      'secondary-types': [[], ['Soundtrack'], ['Live'], []][i % 4],
      'first-release-date': i < 3 ? '' : (1980 + (i * 17 % 46)) + '-' + String(1 + i % 12).padStart(2, '0')
    }));
    groups[44] = group;
    globalThis.fetch = async (input, opts) => {
      const url = new URL(input);
      attempts.push({ time: Date.now(), safe: url.origin === 'https://musicbrainz.org' &&
        opts.credentials === 'omit' && opts.redirect === 'error' && opts.referrerPolicy === 'no-referrer' });
      const ok = obj => new Response(JSON.stringify(obj), { headers: { 'Content-Type': 'application/json' } });
      if (url.pathname === '/ws/2/recording') {
        if (url.searchParams.get('query').includes('Busy')) return new Response(null, { status: 503 });
        if (url.searchParams.get('query').includes('Unknown')) return ok({ count: 0, recordings: [] });
        return ok({ count: 1, recordings: [{ ...tracks[2].recording, releases: [release] }] });
      }
      if (url.pathname === '/ws/2/release/' + id(3)) return ok({ ...release, media: [{ tracks, position: 1 }] });
      if (url.pathname.startsWith('/ws/2/artist/')) return ok({ id: url.pathname.split('/').at(-1),
        type: url.pathname.endsWith(id(1)) ? 'Person' : 'Group',
        'life-span': { begin: '1960-11-12', end: '2019-01', ended: true } });
      if (url.pathname === '/ws/2/release-group') {
        const start = Number(url.searchParams.get('offset'));
        return ok({ 'release-group-count': groups.length, 'release-groups': groups.slice(start, start + 100) });
      }
      throw Error('Unexpected route');
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 360, height: 1250 });
  await page.goto(new URL('popup.html?panel=1', worker.url()).href);
  await page.waitForFunction(() => !document.querySelector('#lookup-enabled').disabled);
  await page.waitForFunction(() => currentTrackInfo?.lookupTrack?.title === 'Last Light');
  const received = await page.evaluate(() => {
    pauseTrackPolling();
    globalThis.fixture = currentTrackInfo;
    return fixture.lookupTrack;
  });
  assert.deepEqual(received, { title: 'Last Light', artist: 'Night Orchard, The Field Quartet', album: 'The Distance Between', duration: 263 });
  // No player footer: decoy page text and URLs must never enter a lookup.
  await fixturePage.evaluate(() => {
    const footer = document.querySelector('footer');
    footer.replaceWith(...footer.children);
    document.querySelector('[data-test="track-album"]').textContent = 'Unrelated album';
    navigator.mediaSession.metadata = new MediaMetadata({ title: 'Last Light', artist: 'Session Artist', album: 'Session Album' });
  });
  const read = () => page.evaluate(async () => (await chrome.runtime.sendMessage({
    type: 'FORWARD_PLAYER_COMMAND', command: { type: 'GET_TRACK_INFO' }
  })).lookupTrack);
  assert.deepEqual(await read(), { title: 'Last Light', artist: 'Session Artist', album: 'Session Album', duration: 263 });
  await fixturePage.evaluate(() => { navigator.mediaSession.metadata = null; });
  assert.equal(await read(), null);
  const card = page.locator('#local-signal-card');
  const shot = async name => {
    await card.screenshot({ path: join(results, name + '.png') });
    await page.screenshot({ path: join(results, name + '-full.png') });
  };
  const calls = () => worker.evaluate(() => attempts);
  const noOverflow = async () => assert(await page.evaluate(() =>
    document.documentElement.scrollWidth <= innerWidth &&
    document.querySelector('#local-signal-card').getBoundingClientRect().bottom <= document.querySelector('.foot').getBoundingClientRect().top + 1));
  const eqTop = () => page.locator('[data-band="pitch"].eq-row').evaluate(e => e.getBoundingClientRect().top);
  const top = await eqTop();
  assert.equal(await page.locator('#release-tabs').isVisible(), false);
  await noOverflow();
  await shot('signal');
  await page.locator('.lookup-opt').click();
  await page.waitForSelector('#tab-artist');
  assert.deepEqual(await calls(), []);
  await page.locator('#tab-album').click();
  await page.waitForSelector('.release-tracks [aria-current]', { timeout: 8000 }).catch(async err => {
    console.error('Lookup failed', await page.locator('#lookup-status').textContent(), (await calls()).length, errors);
    throw err;
  });
  assert.match(await page.locator('.release-tracks [aria-current]').innerText(), /Last Light/);
  await noOverflow();
  await shot('album');
  await page.keyboard.press('ArrowRight');
  await page.waitForSelector('.career-graph', { timeout: 10000 });
  assert.equal(await page.locator('.career-line i').count(), 121);
  assert.equal(await page.locator('.career-line .is-current').count(), 1);
  assert.match(await page.locator('.release-readout').innerText(), /The Distance Between/);
  await noOverflow();
  assert.equal(await eqTop(), top);
  await page.locator('#tab-artist').click();
  await page.waitForSelector('.career-graph');
  await shot('artist');
  const graph = page.locator('.career-graph');
  assert.match(await page.locator('.release-readout').innerText(), /age ~56/);
  assert.doesNotMatch(await page.locator('.career-ends span').last().innerText(), /age /);
  assert.doesNotMatch(await page.locator('.career-axis').innerText(), /age ~60/);
  await graph.press('End');
  assert.match(await page.locator('.release-readout').innerText(), /Undated/);
  for (let i = 0; i < 3; i++) await graph.press('ArrowLeft');
  assert.match(await graph.getAttribute('aria-valuetext'), /2025/);
  assert.doesNotMatch(await graph.getAttribute('aria-valuetext'), /age /);
  await graph.click({ position: { x: 95, y: 45 } });
  assert.doesNotMatch(await page.locator('.release-readout').innerText(), /Undated/);
  await shot('inspect');
  for (const width of [300, 360, 400, 440, 480]) {
    await page.setViewportSize({ width, height: 1250 });
    await noOverflow();
  }
  await page.setViewportSize({ width: 360, height: 1250 });
  const history = await calls();
  assert(history.length >= 5 && history.every((hit, i) => hit.safe && (!i || hit.time - history[i - 1].time >= 1000)));
  await page.locator('.release-credits button').last().click();
  await page.waitForSelector('.career-graph', { timeout: 10000 });
  assert.doesNotMatch(await graph.innerText(), /age /);
  await page.locator('#tab-signal').click();
  await page.evaluate(() => releasePanel.update(null));
  await page.locator('#tab-artist').click();
  await page.getByText(/Play a TIDAL track/).waitFor();
  const before = await calls();
  await page.evaluate(() => releasePanel.update(fixture));
  await graph.waitFor();
  assert.deepEqual(await calls(), before, 'cache hit across track changes');
  await page.evaluate(() => releasePanel.update({ lookupTrack: { ...fixture.lookupTrack, title: 'Unknown' } }));
  await page.getByText(/No sure match/).waitFor({ timeout: 6000 });
  assert.equal(await graph.count(), 0);
  await page.evaluate(() => releasePanel.update({ lookupTrack: { ...fixture.lookupTrack, title: 'Busy' } }));
  const busy = page.getByText(/MusicBrainz is busy/);
  await busy.waitFor({ timeout: 6000 });
  const delayed = await calls();
  await page.getByRole('button', { name: 'Retry' }).click();
  await busy.waitFor({ timeout: 3000 });
  assert.deepEqual(await calls(), delayed, 'Retry must obey the service cooldown');
  await page.locator('#tab-signal').click();
  await page.locator('.lookup-opt').click();
  await page.waitForFunction(async () => !(await chrome.storage.local.get('releaseCache')).releaseCache);
  assert.equal(await page.locator('#release-tabs').isVisible(), false);
  assert.deepEqual(errors, []);
  assert.deepEqual(http, []);
  console.log('PASS · off by default, album, career, keyboard, touch target, lifespan, widths, timing, cache, clear, ambiguous, missing and busy');
} finally {
  await context?.close();
  rmSync(temp, { recursive: true, force: true });
}
