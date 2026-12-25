// tests/browser/film-tabs.mjs - films in real Chrome (1.5.14): embedded players, music beside a trailer, jumps at speed,
// busy pages, an audio output that stops, and the keyboard in the preset picker. About a minute.
//
// Same isolation as run.mjs (do not weaken): fresh temporary profile, no output device at all (checked in the process list
// before anything plays: silent.mjs), a generated clip and tone only, and every host NOTFOUND except this machine.
// `player.test` stands for the other site an embedded player usually lives on; .test names never belong to anyone.
//
// Usage: node browser/film-tabs.mjs <builtDir> [--only name,name]
import { chromium } from 'playwright-core';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSilent } from './silent.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const extDir = realpathSync(resolve(process.argv[2] || join(here, '../../build/unpacked')));
const onlyAt = process.argv.indexOf('--only');
const only = onlyAt > 0 ? process.argv[onlyAt + 1].split(',') : null;
const FFMPEG = process.env.FFMPEG_BIN || '/opt/homebrew/bin/ffmpeg';
const CHROME = process.env.CHROME_BIN || join(process.env.HOME,
  'Library/Caches/ms-playwright/chromium-1208/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
const EXT_ID = [...createHash('sha256').update(extDir).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const work = mkdtempSync(join(tmpdir(), 'tme-films-'));
const make = (out, args) => {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args, join(work, out)], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
  return readFileSync(join(work, out));
};
const files = {
  '/film.mp4': [make('film.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=24:d=300', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=300', '-c:v', 'libx264',
    '-preset', 'ultrafast', '-g', '24', '-pix_fmt', 'yuv420p', '-c:a', 'flac', '-strict', '-2', '-movflags', '+faststart']), 'video/mp4'],
  '/stream.mp4': [make('stream.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=24', '-f', 'lavfi',
    '-i', 'aevalsrc=0.22*sin(2*PI*60*t)+0.08*sin(2*PI*1000*t):s=48000:d=24',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'baseline', '-level:v', '3.0', '-g', '24',
    '-c:a', 'aac', '-movflags', '+empty_moov+default_base_moof+frag_keyframe']), 'video/mp4'],
  '/tone.wav': [make('tone.wav', ['-f', 'lavfi', '-i', 'sine=f=220:r=48000:d=60']), 'audio/wav']
};
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (files[url.pathname]) {
    const [data, type] = files[url.pathname];
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? +m[1] : 0, end = m && m[2] ? +m[2] : data.length - 1;
    res.writeHead(m ? 206 : 200, { 'content-type': type, 'accept-ranges': 'bytes', 'content-length': end - start + 1,
      ...(m ? { 'content-range': `bytes ${start}-${end}/${data.length}` } : {}) });
    return res.end(data.subarray(start, end + 1));
  }
  const page = join(here, '../fixtures', url.pathname.slice(1));
  if (!['/embed.html', '/player.html'].includes(url.pathname) || !existsSync(page)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(readFileSync(page));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
const SITE = `http://127.0.0.1:${PORT}`, OTHER = `http://player.test:${PORT}`;
const embed = (src, more = '') => `${SITE}/embed.html?src=${encodeURIComponent(src)}${more}`;

const profile = join(work, 'profile');
const DEBUG_PORT = 9300 + Math.floor(Math.random() * 500);
const context = await chromium.launchPersistentContext(profile, {
  executablePath: CHROME, headless: true, ignoreDefaultArgs: ['--disable-extensions', '--mute-audio'],
  args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, `--allowlisted-extension-id=${EXT_ID}`,
    '--disable-audio-output', // no output device at all; --mute-audio would also silence what tab capture hears (silent.mjs)
    '--autoplay-policy=no-user-gesture-required', '--host-resolver-rules=MAP player.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--no-proxy-server', '--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,MediaRouter', `--remote-debugging-port=${DEBUG_PORT}`,
    '--no-first-run', '--no-default-browser-check'],
  viewport: { width: 1000, height: 700 }
});

const results = [];
try {
  assertSilent(profile);
  const sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 20000 });
  const engine = async (expression) => {
    const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
    const t = list.find((x) => x.url === `chrome-extension://${EXT_ID}/offscreen.html`);
    if (!t) return null;
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    const reply = new Promise((r) => { ws.onmessage = (m) => r(JSON.parse(m.data)); });
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    const msg = await reply;
    ws.close();
    if (msg.result?.exceptionDetails) throw new Error(msg.result.exceptionDetails.exception?.description || msg.result.exceptionDetails.text);
    return msg.result?.result?.value;
  };
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${EXT_ID}/popup.html`);
  await panel.waitForTimeout(800);
  const send = (m) => panel.evaluate((msg) => new Promise((r) => chrome.runtime.sendMessage(msg, r)), m);
  const tabIdOf = (page) => sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, page.url());
  const open = async (url) => {
    const page = await context.newPage();
    await page.goto(url);
    return { page, id: await tabIdOf(page) };
  };
  const start = async (id) => {
    const res = await send({ type: 'START_CAPTURE_FOR_TAB', tabId: id });
    if (!res?.success) throw new Error(`capture: ${res?.error}`);
    return res;
  };
  const movie = () => sw.evaluate(() => ({ on: movieState.effective, detected: movieState.detected, frame: frameWatch.filmFrame }));
  // How long until Movie mode is `want`; null if it is not within `limit`.
  const until = async (want, limit) => {
    const t0 = Date.now();
    while (Date.now() - t0 < limit) { if ((await movie()).on === want) return Date.now() - t0; await sleep(60); }
    return null;
  };
  const inFrame = (page, fn) => page.frames().at(-1).evaluate(fn);
  const check = async (name, title, run) => {
    if (only && !only.includes(name)) return;
    const pages = [], t0 = Date.now();
    let ok = false, seen;
    try {
      seen = await run(async (url) => { const o = await open(url); pages.push(o.page); return o; });
      ok = seen.ok === true;
    } catch (e) { seen = { error: String(e.stack || e).slice(0, 700) }; }
    await send({ type: 'STOP_CAPTURE' }).catch(() => {});
    for (const p of pages) if (!p.isClosed()) await p.close();
    results.push(ok);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name.padEnd(9)} ${title}  (${((Date.now() - t0) / 1000).toFixed(1)} s)\n     ${JSON.stringify(seen)}`);
  };

  await check('embedded', 'a film in a player from another site, two frames deep: Movie mode from the start, off when it goes, on when it is back', async (openTab) => {
    const { page, id } = await openTab(embed(`${OTHER}/embed.html?src=${encodeURIComponent('/player.html?play=1&rate=1.5')}`, '&ad=1'));
    await page.waitForFunction(() => document.readyState === 'complete');
    await inFrame(page, () => new Promise((r) => { const t = setInterval(() => { if (film.videoWidth && film.currentTime > 0) { clearInterval(t); r(); } }, 50); }));
    const started = await start(id);
    const hint = await engine('audioCtx.latencyHint');
    const from = await movie();
    await page.evaluate(() => { document.getElementById('player').style.display = 'none'; });
    const off = await until(false, 6000);
    await page.evaluate(() => { document.getElementById('player').style.display = ''; });
    const on = await until(true, 4000);
    return { ok: started.movieMode === true && hint === 'interactive' && from.frame > 0 && off !== null && off > 1300 && on !== null, startedInMovieMode: started.movieMode, hint, from, offAfterMs: off, onAfterMs: on };
  });

  await check('late', 'an embedded film that is started later, and one that is muted for a while', async (openTab) => {
    const { page, id } = await openTab(embed(`${OTHER}/player.html`, '&music=1'));
    await inFrame(page, () => new Promise((r) => { const t = setInterval(() => { if (film.videoWidth) { clearInterval(t); r(); } }, 50); }));
    const started = await start(id);
    await sleep(2500);
    const before = await movie(); // music plays, the film only waits: the music buffer
    await page.evaluate(() => document.getElementById('music').pause());
    await inFrame(page, () => film.play());
    const on = await until(true, 4000);
    await inFrame(page, () => { film.muted = true; });
    await sleep(4000);
    const muted = await movie();
    return { ok: started.movieMode === false && before.on === false && on !== null && muted.on === true, startedInMovieMode: started.movieMode, waiting: before.on, onAfterMs: on, whileMuted: muted.on };
  });

  await check('music', 'music stays on the music buffer beside a muted advertisement or an unplayed trailer', async (openTab) => {
    const ad = await openTab(embed(`${OTHER}/player.html?play=1&muted=1`, '&music=1'));
    await start(ad.id);
    await sleep(3500);
    const besideAd = await movie();
    await send({ type: 'STOP_CAPTURE' });
    const trailer = await openTab(`${SITE}/player.html?music=1`);
    await trailer.page.waitForFunction(() => film.videoWidth > 0 && !music.paused);
    const started = await start(trailer.id);
    await sleep(2000);
    const besideTrailer = await movie();
    await trailer.page.evaluate(() => { music.pause(); film.play(); });
    const on = await until(true, 3000);
    return { ok: !besideAd.on && !started.movieMode && !besideTrailer.on && on !== null, besideAd: besideAd.on, besideTrailer: besideTrailer.on, filmStartedOnAfterMs: on };
  });

  await check('jumps', 'at 2x and 1.5x the buttons move the film by 30 and 15 s, whenever they are pressed; two quick taps move 60 s', async (openTab) => {
    const out = {};
    let ok = true;
    for (const [rate, shadow] of [[2, ''], [1.5, '&shadow=1']]) {
      const { page, id } = await openTab(`${SITE}/player.html?play=1&rate=${rate}${shadow}`);
      await page.waitForFunction(() => film.currentTime > 1);
      await start(id);
      await panel.bringToFront();
      await panel.waitForFunction((r) => currentTrackInfo && currentTrackInfo.playbackRate === r && currentTrackInfo.duration > 0, rate, { timeout: 5000 });
      const press = async (selector) => { await panel.evaluate((s) => document.querySelector(s).click(), selector); };
      for (const [selector, wait] of [['#player-btn-fwd30', 50], ['#player-btn-fwd30', 350], ['#player-btn-back15', 650], ['#player-btn-fwd30', 900]]) {
        await sleep(1000 + wait); // at different moments between two of the screen's looks
        await press(selector);
      }
      await sleep(900);
      const single = await page.evaluate(() => jumps.splice(0));
      await panel.evaluate(() => { const b = document.querySelector('#player-btn-fwd30'); b.click(); setTimeout(() => b.click(), 120); });
      await sleep(900);
      const quick = await page.evaluate(() => jumps.splice(0));
      out[`${rate}x${shadow ? ' in a web component' : ''}`] = { single, quick };
      const near = (a, b) => Math.abs(a - b) < 0.12;
      ok = ok && single.length === 4 && [30, 30, -15, 30].every((d, i) => near(single[i], d)) && quick.length === 2 && quick.every((d) => near(d, 30));
      await send({ type: 'STOP_CAPTURE' });
    }
    return { ok, ...out };
  });

  await check('busy', 'a page that never rests: no work while the EQ is elsewhere, and a hint at once when it is on', async (openTab) => {
    const { page, id } = await openTab(`${SITE}/player.html?play=1&busy=1`);
    await page.waitForFunction(() => film.currentTime > 0.3);
    // Counts the walks through the whole document that this extension's own page script makes.
    await sw.evaluate((tabId) => chrome.scripting.executeScript({ target: { tabId }, func: () => {
      const real = Document.prototype.querySelectorAll;
      window.walks = 0;
      Document.prototype.querySelectorAll = function (s) { if (s === '*') window.walks++; return real.call(this, s); };
    } }), id);
    const walks = () => sw.evaluate(async (tabId) => (await chrome.scripting.executeScript({ target: { tabId }, func: () => window.walks }))[0].result, id);
    await sleep(2000);
    const idle = await walks();
    await sw.evaluate(() => { globalThis.hints = []; chrome.runtime.onMessage.addListener((m) => { if (m.type === 'VIDEO_STATE_HINT') hints.push([m.state, Date.now()]); }); });
    await start(id);
    await sleep(2000);
    const w0 = await walks();
    await sleep(2000);
    const perSecond = (await walks() - w0) / 2;
    const at = await page.evaluate(() => { film.style.display = 'none'; return Date.now(); });
    await sleep(900);
    const hint = (await sw.evaluate(() => hints)).find(([state, t]) => state === 'audio' && t >= at);
    const hintMs = hint ? hint[1] - at : null;
    await send({ type: 'STOP_CAPTURE' });
    await sleep(6000);
    const w1 = await walks();
    await sleep(1500);
    const after = await walks() - w1;
    return { ok: idle === 0 && perSecond <= 6 && hintMs !== null && hintMs < 700 && after === 0, walksWithEqOff: idle, walksPerSecondWithEqOn: perSecond, hintMs, walksAfterEqOff: after };
  });

  await check('output', 'an audio output that stops by itself comes back within two seconds, on the same capture', async (openTab) => {
    const { page, id } = await openTab(`${SITE}/player.html?play=1`);
    await page.waitForFunction(() => film.currentTime > 0.3);
    await start(id);
    await sleep(700);
    const level = `(() => { const b = new Float32Array(outputAnalyser.fftSize); outputAnalyser.getFloatTimeDomainData(b); return Math.max(...b); })()`;
    const before = await engine(level);
    // suspend() stands in for a failed device: Chrome leaves the context in the same state.
    await engine('(async () => { window.dead = audioCtx; window.stream0 = currentStream; await audioCtx.suspend(); })()');
    const t0 = Date.now();
    let back = null;
    while (Date.now() - t0 < 5000 && back === null) { await sleep(50); if (await engine(`audioCtx !== dead && audioCtx.state === 'running'`)) back = Date.now() - t0; }
    await sleep(600);
    const after = await engine(level);
    const kept = await engine('currentStream === stream0 && isCapturing && currentMovieMode && dead.state === "closed"');
    const state = await send({ type: 'GET_STATE' });
    return { ok: before > 0.01 && back !== null && back < 2500 && after > 0.01 && kept === true && state.isCapturing === true, levelBefore: before, backAfterMs: back, levelAfter: after, kept };
  });

  // Streaming services often feed a blob URL through Media Source Extensions.
  // Exercise that playback path without accessing any service or protected stream.
  await check('stream', 'segmented video at 1.25x, 1.5x and 2x with all three options', async (openTab) => {
    const { page, id } = await openTab(`${SITE}/player.html`);
    await page.evaluate(async () => {
      const ms = new MediaSource();
      const opened = new Promise(resolve => ms.addEventListener('sourceopen', resolve, { once: true }));
      film.src = URL.createObjectURL(ms);
      await opened;
      const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.42c01e,mp4a.40.2"');
      const bytes = await (await fetch('/stream.mp4')).arrayBuffer();
      for (let i = 0; i < bytes.byteLength; i += 65536) {
        await new Promise((resolve, reject) => {
          sb.onupdateend = resolve;
          sb.onerror = () => reject(Error('segment at ' + i + ': ' + (film.error?.message || 'rejected')));
          sb.appendBuffer(bytes.slice(i, i + 65536));
        });
      }
      ms.endOfStream();
      film.playbackRate = 1.25;
      film.loop = true;
      await film.play();
    });
    await page.waitForFunction(() => film.currentTime > 0.2);
    await start(id);
    const detected = await until(true, 4000);
    await panel.reload();
    await panel.waitForFunction(() => document.querySelector('#preset-select').options.length > 0);
    for (const [key, value] of [['bass', 'tight'], ['hpf', '24'], ['leveler', 'guard']]) {
      await panel.selectOption('#mode-' + key, value);
    }
    const readings = [];
    for (const speed of [1.25, 1.5, 2]) {
      const t = await page.evaluate(v => { film.playbackRate = v; return film.currentTime; }, speed);
      await sleep(800);
      const advanced = await page.evaluate(before => film.currentTime !== before && !film.paused, t);
      const e = await engine(`(() => {
        const samples = new Float32Array(outputAnalyser.fftSize);
        outputAnalyser.getFloatTimeDomainData(samples);
        return { short: currentMovieMode && audioCtx.latencyHint === 'interactive', peak: Math.max(...samples),
          active: guard.wet.gain.value > 0.99 && filters.steep.gain.value > 0.99 &&
            Math.abs(bassNode.frequency.value - 100) < 0.01 && filters.second.gain.value > 0 && pitchWetGain.gain.value === 0 };
      })()`);
      readings.push({ speed, advanced, ...e });
    }
    return { ok: detected !== null && readings.every(r => r.advanced && r.active && r.short && r.peak > 0.01 && r.peak < 0.967), readings };
  });

  await check('keyboard', 'Enter on "Next preset" steps again and again, and the Movie button says whether it is automatic', async () => {
    await panel.bringToFront();
    await panel.focus('#btn-next-preset');
    const names = [];
    for (let i = 0; i < 3; i++) {
      await panel.keyboard.press('Enter');
      await sleep(450);
      names.push(await panel.evaluate(() => [presetSelect.value, document.activeElement.id]));
    }
    const spoken = [await panel.getAttribute('#btn-movie-mode', 'aria-label')];
    await send({ type: 'SET_MOVIE_MODE', movieMode: true });
    await sleep(200);
    spoken.push(await panel.getAttribute('#btn-movie-mode', 'aria-label'));
    await send({ type: 'SET_MOVIE_MODE', resetAuto: true });
    return { ok: new Set(names.map((n) => n[0])).size === 3 && names.every((n) => n[1] === 'btn-next-preset') && spoken.join() === 'Movie mode, automatic,Movie mode, manual', names, spoken };
  });
} finally {
  await context.close().catch(() => {});
  server.close();
  rmSync(work, { recursive: true, force: true });
}
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
if (!results.length || results.some((ok) => !ok)) process.exitCode = 1;
