// Real-Chrome check for movie-sound-link.js (1.5.7): the manifest injects it on the Movie Sound page and nowhere else.
// Run: node browser/movie-sound-link.mjs   (from tests/)
// Port 8791 belongs to the real Movie Sound page, so this builds a scratch copy whose link (manifest match and the
// script's own origin check) points at a free port instead, and checks a second free port gets nothing.
// Same isolation as run.mjs: temp profile, every non-local host blocked, no audio output at all (no audio is played).
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchSilentContext } from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');

const PAGE = `<!doctype html><title>stand-in</title><script>
  window.got = [];
  addEventListener('message', (e) => {
    if (e.source === window && e.data && e.data.source === 'tidal-eq-link') {
      got.push(e.data);
      if (e.data.type === 'chrome-eq-link-ready') {
        postMessage({ source: 'movie-sound', type: 'request-chrome-eq', version: 1 }, location.origin);
      }
    }
  });
  postMessage({ source: 'movie-sound', type: 'request-chrome-eq', version: 1 }, location.origin);
</script>`;
const listen = () => new Promise((r) => {
  const s = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); });
  s.listen(0, '127.0.0.1', () => r(s));
});
const linkServer = await listen();
const otherServer = await listen();
const LINK = linkServer.address().port;
const OTHER = otherServer.address().port;

const work = mkdtempSync(join(tmpdir(), 'tme-msl-'));
const extDir = join(work, 'ext');
execFileSync(process.execPath, [join(root, 'tools/build.mjs'), extDir], { stdio: 'ignore' });
const manifestPath = join(extDir, 'manifest.json');
const manifest = readFileSync(manifestPath, 'utf8');
if (!manifest.includes('"http://127.0.0.1:8791/*"')) throw new Error('manifest no longer matches the Movie Sound page');
writeFileSync(manifestPath, manifest.replace('"http://127.0.0.1:8791/*"', `"http://127.0.0.1:${LINK}/*"`));
const linkPath = join(extDir, 'movie-sound-link.js');
const link = readFileSync(linkPath, 'utf8');
if (!link.includes("'http://127.0.0.1:8791'")) throw new Error('link script no longer names the Movie Sound origin');
writeFileSync(linkPath, link.replace("'http://127.0.0.1:8791'", `'http://127.0.0.1:${LINK}'`));
const bgPath = join(extDir, 'background.js');
const bgSrc = readFileSync(bgPath, 'utf8');
if (bgSrc.includes('http://127.0.0.1:8791/')) {
  writeFileSync(bgPath, bgSrc.replaceAll('http://127.0.0.1:8791/', `http://127.0.0.1:${LINK}/`));
}

const context = await launchSilentContext(join(work, 'profile'), {
  extDir,
  extraArgs: [
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--no-first-run'
  ]
});
const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(detail)}`); };
try {
  // Write known settings through the extension's own worker (onInstalled seeding isn't reliable headless).
  const sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
  const FIXTURE = {
    presets: { 'test-a': { bass: 9, hpf: 20, mid: 1, high: 0, gain: 1, semitones: 0, autoBalance: true } },
    currentPreset: 'test-a',
    currentParams: { bass: 9, hpf: 20, mid: 1, high: 0, gain: 1, semitones: 0, autoBalance: true },
    dynamics: { leveler: 'full', match: false, limiter: 'lookahead', ceiling: 'clean' }
  };
  await sw.evaluate((f) => chrome.storage.local.set({ ...f, isAudioCapturing: true }), FIXTURE);
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${LINK}/`);
  const latest = () => page.evaluate(() => window.got.filter((m) => m.type === 'chrome-eq-settings').pop() || null);
  let settings = null;
  for (let i = 0; i < 20 && !(settings && settings.currentParams); i++) { await page.waitForTimeout(250); settings = await latest(); }
  // The install step may write its defaults around the same time, so compare with what storage holds once it settles.
  await page.waitForTimeout(1000);
  settings = await latest();
  const stored = await sw.evaluate(() => chrome.storage.local.get(['presets', 'currentPreset', 'currentParams', 'dynamics']));
  const same = (k) => JSON.stringify(settings && settings[k]) === JSON.stringify(stored[k] ?? null);
  check('the Movie Sound page gets the saved EQ, exactly as stored', !!settings && !!settings.currentParams && ['presets', 'currentPreset', 'currentParams', 'dynamics'].every(same), { settings, stored });
  check('only the four EQ keys are sent', !!settings && Object.keys(settings).sort().join() === 'currentParams,currentPreset,dynamics,presets,source,type,version', settings && Object.keys(settings));
  await sw.evaluate(() => chrome.storage.local.set({ currentParams: { bass: 4, hpf: 20, mid: 1, high: 0, gain: 1, semitones: 0, autoBalance: true } }));
  let updated = null;
  for (let i = 0; i < 20 && !(updated && updated.currentParams && updated.currentParams.bass === 4); i++) { await page.waitForTimeout(250); updated = await latest(); }
  check('a slider change in the extension reaches the page', !!updated && updated.currentParams.bass === 4, updated);
  const other = await context.newPage();
  await other.goto(`http://127.0.0.1:${OTHER}/`);
  await other.waitForTimeout(2000);
  const otherGot = await other.evaluate(() => window.got);
  check('any other page gets nothing', otherGot.length === 0, otherGot);

  // Real-Chrome re-injection check (as triggered by onInstalled on update/reload; chrome.runtime.reload() does not
  // restart --load-extension in headless Chrome, per run.mjs W-REINJECT-ORPHAN).
  // Re-injecting movie-sound-link.js onto the already-open Movie Sound tab must silently retire the previous copy
  // (0 chrome-eq-link-lost) and deliver a subsequent storage edit exactly once (no duplicate listeners).
  const linkTabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u + '*' }))[0]?.id, `http://127.0.0.1:${LINK}/`);
  const beforeReady = await page.evaluate(() => window.got.filter((m) => m.type === 'chrome-eq-settings').length);
  await sw.evaluate((tabId) => chrome.scripting.executeScript({ target: { tabId }, files: ['movie-sound-link.js'], injectImmediately: true }), linkTabId);
  // Wait for the re-injected copy's ready -> request-chrome-eq -> settings handshake to finish before editing storage.
  for (let i = 0; i < 20; i++) {
    const n = await page.evaluate(() => window.got.filter((m) => m.type === 'chrome-eq-settings').length);
    if (n > beforeReady) break;
    await page.waitForTimeout(100);
  }
  await page.waitForTimeout(250);
  const countBeforeEdit = await page.evaluate(() => window.got.filter((m) => m.type === 'chrome-eq-settings').length);
  await sw.evaluate(() => chrome.storage.local.set({ currentParams: { bass: 11, hpf: 20, mid: 1, high: 0, gain: 1, semitones: 0, autoBalance: true } }));
  let afterReinject = null;
  for (let i = 0; i < 20 && !(afterReinject && afterReinject.currentParams && afterReinject.currentParams.bass === 11); i++) {
    await page.waitForTimeout(200);
    afterReinject = await latest();
  }
  await page.waitForTimeout(300);
  const reinjectStats = await page.evaluate((n) => {
    const added = window.got.filter((m) => m.type === 'chrome-eq-settings').slice(n);
    return {
      addedSettings: added.length,
      addedBass: added.map((m) => m.currentParams?.bass),
      lostCount: window.got.filter((m) => m.type === 'chrome-eq-link-lost').length
    };
  }, countBeforeEdit);
  check('re-injecting into an open Movie Sound tab retires the prior copy silently with no duplicate updates',
    !!afterReinject && afterReinject.currentParams.bass === 11 && reinjectStats.addedSettings === 1 && reinjectStats.lostCount === 0,
    { afterReinject, reinjectStats });

  // Simulate a legacy pre-Release-A orphan posting chrome-eq-link-lost after reconnect: live copy re-asserts settings.
  const beforeLegacyCount = await page.evaluate(() => window.got.filter((m) => m.type === 'chrome-eq-settings').length);
  await page.evaluate(() => window.postMessage({ source: 'tidal-eq-link', version: 1, type: 'chrome-eq-link-lost' }, location.origin));
  let recovered = false;
  for (let i = 0; i < 15 && !recovered; i++) {
    await page.waitForTimeout(100);
    recovered = await page.evaluate((n) => {
      const msgs = window.got.filter((m) => m.type === 'chrome-eq-settings' || m.type === 'chrome-eq-link-lost');
      return window.got.filter((m) => m.type === 'chrome-eq-settings').length > n && msgs.at(-1)?.type === 'chrome-eq-settings';
    }, beforeLegacyCount);
  }
  check('live copy immediately re-asserts settings in real Chrome if a legacy orphan posts link-lost', recovered, await page.evaluate(() => window.got.slice(-4)));
} finally {
  await context.close();
  linkServer.close();
  otherServer.close();
  rmSync(work, { recursive: true, force: true });
}
console.log(`${results.filter(Boolean).length}/${results.length} passed; scratch build on port ${LINK}; no audio played`);
if (results.some((ok) => !ok)) process.exitCode = 1;
