// Static checks that need no browser: manifest integrity, command wiring, JS syntax.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
const background = readFileSync(join(root, 'background.js'), 'utf8');

test('every file the manifest references exists', () => {
  const files = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    ...Object.values(manifest.icons),
    ...manifest.content_scripts.flatMap((c) => c.js),
    ...(manifest.web_accessible_resources || []).flatMap((w) => w.resources).filter((r) => !r.includes('*'))
  ];
  for (const f of files) assert.ok(existsSync(join(root, f)), `missing ${f}`);
});

test('every manifest command has a handler in background.js', () => {
  for (const name of Object.keys(manifest.commands)) {
    assert.match(background, new RegExp(`command === '${name}'`), `no handler for command "${name}"`);
  }
});

test('permissions have not been broadened', () => {
  // sidePanel was added on 2026-10-01 (decision R-20): a UI-only permission, no access to pages or devices.
  assert.deepEqual([...manifest.permissions].sort(), ['activeTab', 'offscreen', 'scripting', 'sidePanel', 'storage', 'tabCapture', 'tabs']);
  assert.deepEqual(manifest.host_permissions, ['<all_urls>']);
  assert.equal(manifest.content_security_policy, undefined, 'CSP must stay at the MV3 default unless explicitly approved');
});

test('all extension scripts parse', () => {
  for (const f of readdirSync(root).filter((n) => n.endsWith('.js') && !n.includes(' 2.'))) {
    new vm.Script(readFileSync(join(root, f), 'utf8'), { filename: f });
  }
});

test('fallback window is the working undocked popup, not the broken miniplayer page', () => {
  assert.match(background, /FALLBACK_WINDOW_URL = 'popup\.html\?undocked=true'/);
  assert.doesNotMatch(background, /getURL\('miniplayer\.html'\)/);
});

test('only the optional MusicBrainz worker has network code', () => {
  for (const f of readdirSync(root).filter(f => f.endsWith('.js') && f !== 'lookup-worker.js' && !f.includes(' 2.'))) {
    const src = readFileSync(join(root, f), 'utf8');
    assert.doesNotMatch(src, /\bfetch\s*\(|XMLHttpRequest|tidal\.com\/v1|api\.tidal\.com/, `${f} contains network code`);
  }
});

test('the release worker only fetches MusicBrainz without credentials or redirects', () => {
  const source = readFileSync(join(root, 'lookup-worker.js'), 'utf8');
  assert.match(source, /new URL\('https:\/\/musicbrainz\.org\/ws\/2\/' \+ path\)/);
  assert.equal(source.match(/\bfetch\(/g).length, 1);
  assert.match(source, /credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer'/);
  assert.doesNotMatch(source, /XMLHttpRequest|api\.tidal\.com/);
});

test('retired surfaces stay out: no Playlists, Lab, header icons, floating button or dead files (decisions 2026-10-01)', () => {
  const popup = readFileSync(join(root, 'popup.html'), 'utf8');
  const content = readFileSync(join(root, 'content.js'), 'utf8');
  assert.doesNotMatch(popup, /tab-btn-playlists|tab-btn-lab|lab-btn-create|btn-size-toggle|btn-micro-toggle|btn-always-on-top|btn-undock|toggle-floating-btn|btn-open-router/);
  assert.doesNotMatch(content, /FETCH_USER_PLAYLISTS|CREATE_PLAYLIST_WITH_TRACKS|getTidalSession|injectFloatingButton|documentPictureInPicture/);
  for (const f of ['tidal-bridge.js', 'miniplayer.html', 'miniplayer.js', 'router-visualizer.js']) assert.ok(!existsSync(join(root, f)), `${f} should be gone`);
  assert.deepEqual(manifest.content_scripts.map((c) => c.js).flat(), ['content.js', 'page-bridge.js', 'movie-sound-link.js']);
  assert.equal(manifest.web_accessible_resources, undefined, 'nothing needs to be web-accessible any more');
});

test('the page-world helper (1.5.3) acts on Tidal only, reads no login, storage or cookies, and runs before the page', () => {
  const src = readFileSync(join(root, 'page-bridge.js'), 'utf8');
  const entry = manifest.content_scripts.find((c) => c.js.includes('page-bridge.js'));
  assert.equal(entry.world, 'MAIN');
  assert.equal(entry.run_at, 'document_start');
  assert.deepEqual(entry.matches, ['https://tidal.com/*', 'https://*.tidal.com/*'], 'Tidal pages only');
  assert.equal(entry.all_frames, undefined, 'top frame only');
  assert.match(background, /if \(isTidalUrl\(targetTab\.url\)\)/, 'the worker re-injects it into Tidal tabs only');
  assert.match(src, /if \(!\(host === 'tidal\.com' \|\| host\.endsWith\('\.tidal\.com'\)\)/, 'the helper must leave every other site alone (exact host)');
  assert.doesNotMatch(src, /localStorage|sessionStorage|indexedDB|document\.cookie|[Tt]oken|[Aa]uthori[sz]ation|WebSocket|postMessage/);
});

test('no emoji in the popup markup (icons are drawn)', () => {
  const popup = readFileSync(join(root, 'popup.html'), 'utf8');
  assert.doesNotMatch(popup, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2728}\u{2B50}]/u, 'emoji found in popup.html');
});

test('every file the worker injects with scripting.executeScript exists (a deleted file broke re-injection after a reload)', () => {
  const lists = [...background.matchAll(/files:\s*(\[[^\]]*\]|[A-Z_]+)/g)].map((m) => m[1]);
  assert.ok(lists.length > 0, 'no executeScript file list found');
  for (const l of lists) {
    const files = l.startsWith('[')
      ? [...l.matchAll(/'([^']+)'/g)].map((m) => m[1])
      : [...(background.match(new RegExp(`const ${l} = \\[([^\\]]*)\\]`))?.[1] || '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    assert.ok(files.length > 0, `empty file list ${l}`);
    for (const f of files) assert.ok(existsSync(join(root, f)), `executeScript references a missing file: ${f}`);
  }
});

test('keyboard and screen-reader access: sliders and icon-only controls have names, band buttons expose their state', () => {
  const popup = readFileSync(join(root, 'popup.html'), 'utf8');
  for (const m of popup.matchAll(/<input[^>]*type="range"[^>]*>/g)) assert.match(m[0], /aria-label="[^"]+"/, `slider without a name: ${m[0]}`);
  for (const m of popup.matchAll(/<button[^>]*>/g)) assert.match(m[0], /title="[^"]+"|aria-label="[^"]+"/, `button without a name: ${m[0]}`);
  assert.match(popup, /id="toggle-eq-power" aria-label="Audio EQ"/);
  assert.equal((popup.match(/class="band-tag" aria-pressed="true"/g) || []).length, 7, 'every band button starts as pressed (on)');
  assert.match(popup, /class="band-tag" aria-pressed="false" data-band="match"/, 'the loudness match starts off (1.5.0 default = the 1.4.0 chain)');
  assert.equal((popup.match(/<span class="band-tag static" title="[^"]+"/g) || []).length, 2, 'LIM and CEIL are labelled, always-on tags');
  for (const m of popup.matchAll(/<select[^>]*class="(?:mode|filter)-select"[^>]*>/g)) assert.match(m[0], /aria-label="[^"]+"/, `mode menu without a name: ${m[0]}`);
  for (const m of popup.matchAll(/<div class="gr-meter"[^>]*>/g)) assert.match(m[0], /role="meter" aria-label="[^"]+" aria-valuemin="0" aria-valuemax="12" aria-valuenow="0"/, `meter without a name or range: ${m[0]}`);
  assert.match(popup, /id="hint" role="status" aria-live="polite"/);
});

test('keyboard focus is never hidden: focus-visible rings exist and no control removes its outline without one', () => {
  const css = readFileSync(join(root, 'popup.css'), 'utf8');
  assert.ok((css.match(/:focus-visible/g) || []).length >= 4, 'focus-visible rules missing');
  const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter((m) => /outline:\s*none/.test(m[2])).map((m) => m[1].trim());
  for (const sel of rules) assert.match(sel, /:focus-visible/, `"${sel}" hides the outline without a focus-visible replacement`);
});

test('pitch (1.4.0, P-01): the worklet the DSP graph loads exists and ships; nothing changes the page\'s playback speed any more', () => {
  const offscreen = readFileSync(join(root, 'offscreen.js'), 'utf8');
  const m = offscreen.match(/PITCH_WORKLET = '([^']+)'/);
  assert.ok(m, 'offscreen.js names its worklet module');
  assert.ok(existsSync(join(root, m[1])), `missing ${m[1]}`);
  assert.match(readFileSync(join(root, m[1]), 'utf8'), /registerProcessor\('pitch-shifter'/);
  assert.match(readFileSync(join(root, 'tools/build.mjs'), 'utf8'), new RegExp(`'${m[1].replace(/\./g, '\\.')}'`), 'the worklet is not in the build list');
  const content = readFileSync(join(root, 'content.js'), 'utf8');
  assert.doesNotMatch(content, /SET_SPEED|setPlaybackSpeed/, 'the speed control was removed');
  const popup = readFileSync(join(root, 'popup.html'), 'utf8');
  assert.match(popup, /id="slider-pitch"[^>]*aria-label="Pitch, semitones"[^>]*min="-12" max="12"/);
  assert.doesNotMatch(popup, /Pitch \/ Speed|data-band="speed"/);
});

test('dynamics (1.5.0, D-01): the alternatives ship as switchable stages, the 1.4.0 stages and defaults are untouched, rows follow the chain', () => {
  const offscreen = readFileSync(join(root, 'offscreen.js'), 'utf8');
  const m = offscreen.match(/DYN_WORKLET = '([^']+)'/);
  assert.ok(m, 'offscreen.js names its dynamics worklet module');
  assert.ok(existsSync(join(root, m[1])), `missing ${m[1]}`);
  const worklet = readFileSync(join(root, m[1]), 'utf8');
  for (const name of ['band-leveler', 'loudness-match', 'lookahead-limiter']) assert.match(worklet, new RegExp(`registerProcessor\\('${name}'`), `${name} not registered`);
  assert.match(readFileSync(join(root, 'tools/build.mjs'), 'utf8'), new RegExp(`'${m[1].replace(/\./g, '\\.')}'`), 'the worklet is not in the build list');
  // The frozen 1.4.0 stages (the user's rule of 2026-10-04): these numbers may not move without the user's OK.
  assert.match(offscreen, /DEFAULT_DYNAMICS = \{ leveler: 'full', match: false, limiter: 'fast', ceiling: 'clean' \}/, 'the defaults are the 1.4.0 chain');
  assert.match(offscreen, /autoBalanceComp\.threshold\.value = -18;\s*autoBalanceComp\.knee\.value = 20;\s*autoBalanceComp\.ratio\.value = 3\.5;\s*autoBalanceComp\.attack\.value = 0\.01;\s*autoBalanceComp\.release\.value = 0\.2;/);
  assert.match(offscreen, /masterLimiter\.threshold\.value = -0\.3;[^]*?masterLimiter\.knee\.value = 0\.0;\s*masterLimiter\.ratio\.value = 20\.0;\s*masterLimiter\.attack\.value = 0\.001;\s*masterLimiter\.release\.value = 0\.05;/);
  assert.match(offscreen, /CEILING_KNEE = 0\.93;/);
  assert.match(offscreen, /CEILING_MAX = 0\.966;/);
  assert.match(offscreen, /hpfNode\.Q\.value = 0\.707;[^]*?bassNode\.frequency\.value = 120;[^]*?midNode\.frequency\.value = 1000;\s*midNode\.Q\.value = 0\.8;[^]*?highNode\.frequency\.value = 5000;/);
  const background = readFileSync(join(root, 'background.js'), 'utf8');
  assert.match(background, /DEFAULT_DYNAMICS = \{ leveler: 'full', match: false, limiter: 'fast', ceiling: 'clean' \}/);
  // Rows top to bottom in signal order (the user's request of 2026-10-04); the modes are engine settings, not preset fields.
  const popup = readFileSync(join(root, 'popup.html'), 'utf8');
  const order = [...popup.matchAll(/<div class="eq-row[^"]*" data-band="([a-z]+)">/g)].map((x) => x[1]);
  assert.deepEqual(order, ['pitch', 'hpf', 'bass', 'mid', 'high', 'comp', 'match', 'gain', 'limiter', 'ceiling']);
  for (const id of ['mode-leveler', 'mode-limiter', 'mode-ceiling']) assert.match(popup, new RegExp(`id="${id}"`));
  assert.doesNotMatch(background, /leveler: 'full'[^}]*\}[^]*?FACTORY_PRESETS = \{/, 'dynamics must not be baked into the factory presets');
  for (const preset of Object.values(FACTORY_PRESET_VALUES(background))) assert.ok(!('leveler' in preset) && !('limiter' in preset) && !('ceiling' in preset) && !('match' in preset), 'a factory preset carries a dynamics mode');
});

// The factory presets as the worker defines them (evaluated from the source, no browser needed).
function FACTORY_PRESET_VALUES(background) {
  const m = background.match(/const FACTORY_PRESETS = (\{[^]*?\n\});/);
  assert.ok(m, 'FACTORY_PRESETS not found');
  return new Function(`return ${m[1]}`)();
}

test('every test browser stays isolated and silent: host blocking, no proxy and no audio output outside comments', async () => {
  const code = (f) => readFileSync(join(root, f), 'utf8').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  // Shared helper enforces the flags and verifies the running browser before returning.
  const lib = code('tests/browser/lib.mjs');
  for (const flag of ['--host-resolver-rules=MAP', '--no-proxy-server', '--disable-audio-output', '--mute-audio']) {
    assert.ok(lib.includes(flag), `tests/browser/lib.mjs lacks ${flag}`);
  }
  assert.ok(lib.indexOf('assertSilent(') > lib.indexOf('launchPersistentContext('), 'tests/browser/lib.mjs does not verify assertSilent() after launchPersistentContext()');

  const playwrightLaunchers = ['run', 'glitch-check', 'movie-sound-link', 'film-tabs', 'av-sync-check', 'bass-modes', 'releases']
    .map((n) => `tests/browser/${n}.mjs`);
  const spawnLaunchers = ['tests/browser/progress-layout.mjs'];
  const allBrowserScripts = readdirSync(join(root, 'tests/browser'))
    .filter((n) => n.endsWith('.mjs') && !n.includes(' 2.') && !['lib.mjs', 'silent.mjs'].includes(n))
    .map((n) => `tests/browser/${n}`)
    .sort();
  assert.deepEqual(allBrowserScripts, [...playwrightLaunchers, ...spawnLaunchers].sort(), 'every browser script in tests/browser/ must be covered by the silence guard');

  for (const f of [...playwrightLaunchers, 'tools/panelshot.mjs']) {
    const src = code(f);
    assert.ok(src.includes('launchSilentContext('), `${f} must launch via launchSilentContext()`);
    assert.ok(!src.includes('launchPersistentContext('), `${f} must not bypass launchSilentContext()`);
  }
  for (const f of spawnLaunchers) {
    const src = code(f);
    assert.ok(src.includes('silentLaunchArgs('), `${f} must build Chrome args via silentLaunchArgs()`);
    assert.ok(src.indexOf('assertSilent(') > src.indexOf('spawn('), `${f} must check assertSilent() after spawn()`);
  }
  assert.ok(code('tools/diagramshot.mjs').includes('--no-proxy-server'));

  // Behavioral check of silentLaunchArgs(): required flags enforced, unsafe host overrides rejected.
  const { silentLaunchArgs } = await import('../browser/lib.mjs');
  const defArgs = silentLaunchArgs('/tmp/tme-fake-ext');
  for (const flag of ['--disable-extensions-except=/tmp/tme-fake-ext', '--load-extension=/tmp/tme-fake-ext', '--disable-audio-output', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND']) {
    assert.ok(defArgs.includes(flag), `silentLaunchArgs missing ${flag}`);
  }
  assert.ok(!defArgs.includes('--mute-audio'), 'silentLaunchArgs must not pass --mute-audio');
  const localArgs = silentLaunchArgs('/tmp/tme-fake-ext', ['--host-resolver-rules=MAP tidal.com 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']);
  assert.ok(localArgs.includes('--host-resolver-rules=MAP tidal.com 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'));
  assert.throws(() => silentLaunchArgs('/tmp/tme-fake-ext', ['--host-resolver-rules=MAP example.com 1.2.3.4, MAP * ~NOTFOUND']), /unsafe/);
  assert.throws(() => silentLaunchArgs('/tmp/tme-fake-ext', ['--host-resolver-rules=MAP tidal.com 127.0.0.1']), /MAP \* ~NOTFOUND/);
});

test('the Movie Sound link (1.5.7) runs only on the Movie Sound page, in the isolated world, and only reads storage', () => {
  const entry = manifest.content_scripts.find((c) => c.js.includes('movie-sound-link.js'));
  assert.deepEqual(entry.matches, ['http://127.0.0.1:8791/*'], 'the Movie Sound page only');
  assert.deepEqual(entry.js, ['movie-sound-link.js'], 'nothing else rides along');
  assert.equal(entry.world, undefined, 'isolated world: the page never sees chrome.*');
  assert.equal(entry.all_frames, undefined, 'top frame only');
  assert.equal(entry.run_at, 'document_start', 'listening before the page asks');
  const src = readFileSync(join(root, 'movie-sound-link.js'), 'utf8');
  assert.match(src, /location\.origin !== ORIGIN \|\| window\.top !== window/, 'checks its own origin and frame too');
  assert.doesNotMatch(src, /storage\.\w+\.(set|remove|clear)\s*\(/, 'never writes storage');
  assert.doesNotMatch(src, /tabCapture|getUserMedia|AudioContext|runtime\.sendMessage|isAudioCapturing'/, 'never touches capture, audio or the background');
  assert.doesNotMatch(src, /postMessage\([^)]*['"]\*['"]/, 'never posts to any origin');
});

test('EQ ranges (1.5.9, E-03): Bass 0..56 and Mid/High -24..24 in 0.5 dB steps, the same as Movie Sound accepts', () => {
  const popup = readFileSync(join(root, 'popup.html'), 'utf8');
  const range = (id) => {
    const tag = popup.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))[0];
    return ['min', 'max', 'step'].map((a) => Number(tag.match(new RegExp(` ${a}="([^"]+)"`))[1]));
  };
  assert.deepEqual(range('slider-bass'), [0, 56, 0.5]);
  assert.deepEqual(range('slider-mid'), [-24, 24, 0.5]);
  assert.deepEqual(range('slider-high'), [-24, 24, 0.5]);
  assert.deepEqual(range('slider-hpf'), [20, 200, 5], 'HPF unchanged');
  assert.deepEqual(range('slider-gain').slice(0, 2), [0.5, 2.5], 'Master unchanged');
  assert.doesNotMatch(popup, /never touched/, 'no promise that the leveler leaves voices untouched');
  // Movie Sound refuses values outside its own copy of these ranges, so both must move together.
  const bridge = join(root, '..', 'movie-sound', 'bridge', 'bridge.js');
  if (existsSync(bridge)) {
    const m = readFileSync(bridge, 'utf8').match(/CHROME_PARAM_RANGES = \{ bass: \[0, (\d+)\], hpf: \[20, 200\], mid: \[(-?\d+), (\d+)\], high: \[(-?\d+), (\d+)\]/);
    assert.ok(m, 'CHROME_PARAM_RANGES not found in movie-sound/bridge/bridge.js');
    assert.deepEqual(m.slice(1).map(Number), [56, -24, 24, -24, 24], 'Movie Sound accepts a different range');
  }
});

test('silence proof (1.5.14): only a browser that really carries --disable-audio-output counts as silent', async () => {
  const { audioProcesses, silenceProblem } = await import('../browser/silent.mjs');
  const main = (flags) => `  101 /x/Google Chrome for Testing --user-data-dir=/tmp/tme-1 ${flags}`;
  const audio = (flags) => `  102 /x/Helper --type=utility --utility-sub-type=audio.mojom.AudioService --user-data-dir=/tmp/tme-1 ${flags}`;
  const problem = (...lines) => silenceProblem(audioProcesses('/tmp/tme-1', lines.join('\n')));
  assert.equal(problem(main('--disable-audio-output --headless')), null);
  assert.equal(problem(main('--headless --disable-audio-output'), audio('--disable-audio-output')), null);
  assert.match(problem(main('--mute-audio')), /missing/, '--mute-audio alone is not enough');
  assert.match(problem(main('--disable-audio-output'), audio('--mute-audio')), /missing/, 'the audio process counts too');
  assert.match(problem('  9 /x/Google Chrome --user-data-dir=/tmp/other-profile --disable-audio-output'), /not found/, 'another browser proves nothing');
});

test('1A: popup.js uses zero native blocking alert/prompt/confirm dialogs and no F-09 delay readout', () => {
  const popupJs = readFileSync(join(root, 'popup.js'), 'utf8');
  const physicsJs = readFileSync(join(root, 'physics-view.js'), 'utf8');
  assert.doesNotMatch(popupJs, /\b(?:window\.)?(?:alert|prompt|confirm)\s*\(/, 'popup.js must use inline zero-shift bars, never native dialogs');
  assert.doesNotMatch(physicsJs, /\b\d+\s*ms\b|baseLatency/, 'physics-view.js must not display an estimated delay readout (F-09)');
});
