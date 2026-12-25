// tests/browser/av-sync-check.mjs - Sound-versus-picture offset through the real engine (diagnostic, 2026-12-25).
//
// Same isolation as run.mjs (do not weaken): fresh temporary profile, every host except the local fixture server
// resolves to NOTFOUND, --disable-audio-output (no output device at all, checked in the process list before anything
// plays: silent.mjs), synthetic media only. Nothing here is audible. It needs a SCRATCH build: the test-only tap (tests/fixtures/av-sync-tap.worklet.js) is copied
// into the build folder, which is refused for anything inside this repository (build/review-unpacked above all).
//
// What it does: plays a generated clip (a 1 kHz burst at known film times, a white flash on the frame holding each
// burst) in a tab, attaches the extension to that tab, and reads
//   picture: requestVideoFrameCallback (mediaTime, expectedDisplayTime) and currentTime against performance.now();
//   sound:   the context frame at which each burst reaches the engine's input (sourceNode) and its output (outputSum),
//            turned into the computer's clock with AudioContext.getOutputTimestamp().
// The two documents' clocks are joined through performance.timeOrigin + performance.now(); `clock` in the results is
// the error of that join, estimated from Date.now() ticks read in both documents.
//
// The output device is a fake one (it has to be, to stay silent). Reported per cell:
//   engineOut   sound at the engine's output, on the device's request clock, minus picture   (measured; device-free)
//   engineIn    the same at the engine's input: what tab capture costs before any processing (measured)
//   graphMs     output frame minus input frame: the processing chain's own delay             (measured, sample exact)
// What a listener gets on top: the Web Audio output FIFO and the one-buffer hand-over to the audio service (two device
// buffers, read in Chromium's source) and the real device's own latency (not measurable silently).
//
// Usage: node browser/av-sync-check.mjs <scratchBuildDir> [--label name] [--plan matrix|starts|stall|smoke]
//        [--modes music,movie] [--chains default,leveler-off,lookahead,guard] [--rates 1,1.25,1.5,2]
//        [--sessions 2] [--film-seconds 16] [--stall-ms 60] [--raw]
// Plans: matrix = every mode x chain x rate per capture start; starts = one short 1x cell per capture start (how much
// the delay differs from start to start); stall = the delay before and after the audio thread is held up once.
import { chromium } from 'playwright-core';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSilent } from './silent.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = realpathSync(resolve(here, '../..'));
if (!process.argv[2]) { console.error('usage: node browser/av-sync-check.mjs <scratchBuildDir> [options]'); process.exit(2); }
const extDir = realpathSync(resolve(process.argv[2]));
if (extDir === repo || extDir.startsWith(repo + sep)) {
  console.error('Refusing: this check copies a test-only file into the build. Use a scratch build outside the repository.');
  process.exit(2);
}
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const has = (k) => process.argv.includes(k);
const label = arg('--label', 'av-sync');
const PLAN = arg('--plan', 'matrix');
const MODES = arg('--modes', 'music,movie').split(',');
const CHAINS = arg('--chains', 'default,leveler-off,lookahead').split(',');
const RATES = arg('--rates', '1,1.25,1.5,2').split(',').map(Number);
const SESSIONS = +arg('--sessions', PLAN === 'starts' ? 8 : 2);
const FILM_SECONDS = +arg('--film-seconds', PLAN === 'starts' ? 7 : 16);
const SETTLE_MS = +arg('--settle-ms', 1500);
const STALL_MS = +arg('--stall-ms', 60);
const outDir = join(here, '../results', label);
mkdirSync(outDir, { recursive: true });
const FFMPEG = process.env.FFMPEG_BIN || '/opt/homebrew/bin/ffmpeg';
const CHROME = process.env.CHROME_BIN || join(process.env.HOME,
  'Library/Caches/ms-playwright/chromium-1208/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
const unpackedId = (p) => [...createHash('sha256').update(p).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
const EXT_ID = unpackedId(extDir);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A busy Mac can leave the test browser not answering (seen once: the browser process sat at 0 % CPU mid-cell).
// Every wait on it has a limit, so the run fails with a message instead of hanging.
const within = (ms, what, p) => { let t; return Promise.race([p, new Promise((_, j) => { t = setTimeout(() => j(new Error(`no answer from the test browser within ${ms / 1000} s: ${what}`)), ms); })]).finally(() => clearTimeout(t)); };
copyFileSync(join(here, '../fixtures/av-sync-tap.worklet.js'), join(extDir, 'av-sync-tap.worklet.js'));

// ---------- the clip: picture and sound cut from one list of film times ----------
const CLIP = { seconds: 60, fps: 30, w: 160, h: 90, rate: 48000, hz: 1000, amp: 0.25, burstMs: 60 };
// Bursts 0.5 to 0.7 s apart, never on a regular grid (Chrome's time-stretch works in 10 ms hops; a regular grid would
// meet it at the same phase every time), each on an exact sample.
const BURSTS = (() => {
  const t = [];
  for (let k = 0; ; k++) {
    const x = 1.5 + 0.6 * k + 0.2 * (((k * 0.6180339887) % 1) - 0.5);
    if (x > CLIP.seconds - 1) break;
    t.push(Math.round(x * CLIP.rate) / CLIP.rate);
  }
  return t;
})();
function makeClip(dir) {
  const n = CLIP.seconds * CLIP.rate, wav = Buffer.alloc(44 + n * 4);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + n * 4, 4); wav.write('WAVE', 8); wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22); wav.writeUInt32LE(CLIP.rate, 24);
  wav.writeUInt32LE(CLIP.rate * 4, 28); wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(n * 4, 40);
  const len = Math.round(CLIP.burstMs * CLIP.rate / 1000), fade = Math.round(0.005 * CLIP.rate);
  for (const t of BURSTS) {
    const i0 = Math.round(t * CLIP.rate);
    for (let i = 0; i < len; i++) {
      const g = i > len - fade ? (len - i) / fade : 1; // sharp start, 5 ms fade at the end
      const s = Math.round(CLIP.amp * g * Math.sin(2 * Math.PI * CLIP.hz * i / CLIP.rate) * 32767);
      wav.writeInt16LE(s, 44 + (i0 + i) * 4); wav.writeInt16LE(s, 46 + (i0 + i) * 4);
    }
  }
  writeFileSync(join(dir, 'sound.wav'), wav);
  const frames = CLIP.seconds * CLIP.fps, size = CLIP.w * CLIP.h, raw = Buffer.alloc(frames * size, 40);
  for (const t of BURSTS) { const f = Math.floor(t * CLIP.fps + 1e-6); raw.fill(235, f * size, (f + 1) * size); }
  const out = join(dir, 'av-sync-clip.mp4');
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${CLIP.w}x${CLIP.h}`,
    '-framerate', String(CLIP.fps), '-i', 'pipe:0', '-i', join(dir, 'sound.wav'), '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '0', '-g', '30',
    '-pix_fmt', 'yuv420p', '-c:a', 'flac', '-strict', '-2', '-movflags', '+faststart', out], { input: raw, maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error('ffmpeg failed: ' + String(r.stderr));
  return out;
}

// ---------- small statistics ----------
const sorted = (a) => [...a].sort((x, y) => x - y);
const quant = (a, p) => { if (!a.length) return null; const s = sorted(a), i = (s.length - 1) * p, lo = Math.floor(i); return s[lo] + (s[Math.min(s.length - 1, lo + 1)] - s[lo]) * (i - lo); };
const median = (a) => quant(a, 0.5);
const r2 = (v) => v == null || !isFinite(v) ? null : Math.round(v * 100) / 100;
const stats = (a) => a.length ? { n: a.length, median: r2(median(a)), p10: r2(quant(a, 0.1)), p90: r2(quant(a, 0.9)), min: r2(Math.min(...a)), max: r2(Math.max(...a)),
  mad: r2(median(a.map((v) => Math.abs(v - median(a))))) } : { n: 0 };
function fitLine(x, y) { // y = a + b x, two passes: the second drops points more than max(3 robust SD, 4 ms) off
  const fit = (idx) => {
    let sx = 0, sy = 0, sxx = 0, sxy = 0; const n = idx.length;
    for (const i of idx) { sx += x[i]; sy += y[i]; sxx += x[i] * x[i]; sxy += x[i] * y[i]; }
    const b = (n * sxy - sx * sy) / (n * sxx - sx * sx), a = (sy - b * sx) / n;
    return { a, b };
  };
  let idx = x.map((_, i) => i);
  if (idx.length < 3) return null;
  let f = fit(idx);
  const res = idx.map((i) => y[i] - f.a - f.b * x[i]);
  const lim = Math.max(4, 3 * 1.4826 * median(res.map(Math.abs)));
  idx = idx.filter((i, j) => Math.abs(res[j]) <= lim);
  if (idx.length >= 3) f = fit(idx);
  const res2 = idx.map((i) => y[i] - f.a - f.b * x[i]);
  return { a: f.a, b: f.b, n: idx.length, dropped: x.length - idx.length, sd: Math.sqrt(res2.reduce((s, v) => s + v * v, 0) / res2.length) };
}

// ---------- analysis of one cell ----------
// Where a burst starts inside a tap's envelope snippet: the first hop at or above half of the burst's settled level
// (median 3..12 ms after the trigger). At 1x this is the trigger sample; after Chrome's time-stretch the start is smeared
// and the half-level point is the steadier reading. Returns frames.
function onsetOf(ev) {
  const perMs = 48000 / ev.hop / 1000 * (ev.rate / 48000), trig = Math.round(ev.pre / ev.hop);
  const plateau = median(ev.env.slice(trig + Math.round(3 * perMs), trig + Math.round(12 * perMs)));
  let i = 0; while (i < ev.env.length && ev.env[i] < 0.5 * plateau) i++;
  return { trig: ev.f0 + ev.pre, half: ev.f0 + i * ev.hop, plateau };
}
function analyse({ page, off, rate, clock, fakeDelayBuffers = 3 }) {
  const sr = off.state.rate, cb = Math.round(off.state.base * sr), bufMs = cb / sr * 1000;
  // engine performance time + toPage = page performance time. timeOrigin joins them; the Date.now() tick readings taken
  // in both documents (`clock`) remove what is left of the two processes' origins disagreeing (up to 0.7 ms seen).
  const toPage = off.origin - page.origin - (clock ? clock.engineMs - clock.pageMs : 0);
  // picture: frames after the settle time, mediaTime (s) against expectedDisplayTime (page ms)
  const fr = page.frames.filter((f) => f[2] > 0);
  if (fr.length < 20) return { error: 'too few video frames', frames: fr.length };
  const t0 = fr[0][2] + SETTLE_MS;
  const used = fr.filter((f) => f[2] >= t0);
  const pic = fitLine(used.map((f) => f[1]), used.map((f) => f[2]));
  const pres = fitLine(used.map((f) => f[1]), used.map((f) => f[3]));
  const cl = page.clock.filter((c) => c[0] >= t0 && c[2] - c[0] < 2);
  const clk = fitLine(cl.map((c) => c[1]), cl.map((c) => (c[0] + c[2]) / 2));
  if (!pic || !clk) return { error: 'no picture fit' };
  const mLo = used[0][1], mHi = used[used.length - 1][1], mMid = (mLo + mHi) / 2;
  const P = (t) => pic.a + pic.b * t, C = (t) => clk.a + clk.b * t;
  // the device's request clock: getOutputTimestamp says context time c is at the (fake) device output at performance
  // time p. The fake device reports a delay of 2 buffers and the audio service adds the hand-over buffer, so the
  // request for the buffer that holds c was made at p - 3 buffers (checked against the tap's render stamps below).
  const ts = off.ts.filter((r) => r[3] > 0);
  const mapAt = (frame) => {
    const c = frame / sr, near = ts.filter((r) => Math.abs(r[1] - c) < 0.3).map((r) => r[3] - r[2] * 1000);
    return near.length ? c * 1000 + median(near) : null;
  };
  const maps = ts.map((r) => r[3] - r[2] * 1000);
  let slips = 0, slipMs = 0;
  for (let i = 1; i < maps.length; i++) { const d = maps[i] - maps[i - 1]; if (Math.abs(d) > 0.5 * bufMs) { slips++; slipMs += d; } }
  const fakeDelay = fakeDelayBuffers * bufMs;
  const tap = (tag) => off.events.filter((e) => e.tag === tag).map((e) => { const o = onsetOf(e); const m = mapAt(o.half); return m == null ? null : { ...o, chrome: m + toPage, wall: e.wall }; }).filter(Boolean);
  const outs = tap('out'), srcs = tap('src');
  const bursts = BURSTS.filter((t) => t > mLo + 0.05 && t < mHi - 0.05);
  // pair events with bursts: the true offset is the one difference every burst shares
  const pair = (evs) => {
    const diffs = [];
    for (const e of evs) for (const t of bursts) { const d = e.chrome - P(t); if (d > -150 && d < 900) diffs.push(d); }
    if (!diffs.length) return { mode: null, rows: [] };
    let best = 0, mode = 0;
    for (const d of diffs) { const c = diffs.filter((x) => Math.abs(x - d) < 6).length; if (c > best) { best = c; mode = d; } }
    const rows = [];
    for (const t of bursts) {
      const c = evs.map((e) => ({ e, d: e.chrome - P(t) })).filter((x) => Math.abs(x.d - mode) < 90).sort((a, b) => Math.abs(a.d - mode) - Math.abs(b.d - mode))[0];
      if (c) rows.push({ t, d: c.d, e: c.e });
    }
    return { mode, rows };
  };
  const po = pair(outs), ps = pair(srcs);
  const outD = po.rows.map((r) => r.d - fakeDelay), srcD = ps.rows.map((r) => r.d - fakeDelay);
  const outC = po.rows.map((r) => r.d - fakeDelay + P(r.t) - C(r.t)), srcC = ps.rows.map((r) => r.d - fakeDelay + P(r.t) - C(r.t));
  const graph = po.rows.map((r) => { const s = ps.rows.find((x) => x.t === r.t); return s ? (r.e.half - s.e.half) / sr * 1000 : null; }).filter((v) => v != null);
  const smear = po.rows.map((r) => (r.e.half - r.e.trig) / sr * 1000);
  // check of the 3-buffer figure: for the first quantum of each rendered batch, Chrome's "at the output" time minus the
  // time the tap saw it rendered (Date.now(), 1 ms steps, so +0.5).
  const q = off.quanta.flat(), lag = [];
  for (let i = 0; i < q.length; i += 2) if (q[i] % cb === 0) { const m = mapAt(q[i]); if (m != null) lag.push(m + off.origin - (clock ? clock.engineMs : 0) - (q[i + 1] + 0.5)); }
  const fps = used.length > 1 ? (used.length - 1) / ((used[used.length - 1][2] - used[0][2]) / 1000) : null;
  return {
    rate, sampleRate: sr, bufferFrames: cb, bufferMs: r2(bufMs),
    engineOut: stats(outD), engineIn: stats(srcD), engineOutClock: stats(outC), engineInClock: stats(srcC), graphMs: stats(graph), smearMs: stats(smear),
    engineOutFilm: r2(median(outD) * rate), engineOutClockFilm: r2(median(outC) * rate), burstsInWindow: bursts.length,
    picture: { frames: used.length, shownFps: r2(fps), msPerFilmSecond: r2(pic.b), expected: r2(1000 / rate), fitSdMs: r2(pic.sd), dropped: pic.dropped,
      displayMinusPresentationMs: pres ? r2(P(mMid) - (pres.a + pres.b * mMid)) : null,
      displayMinusCurrentTimeMs: r2(P(mMid) - (clk.a + clk.b * mMid)), clockFitSdMs: r2(clk.sd), quality: page.quality, compositorHz: r2(page.tickHz) },
    device: { fakeDelayAssumedMs: r2(fakeDelay), chromeAtOutputMinusRenderedMs: stats(lag), slips, slipMs: r2(slipMs), outputLatency: off.state.outLat, baseLatency: off.state.base,
      fallbackEvents: off.state.stats ? off.state.stats.events : null, fallbackMs: off.state.stats ? r2(off.state.stats.fallbackMs) : null },
    perBurst: po.rows.map((r) => [r2(r.t), r2(r.d - fakeDelay), r2(r.d - fakeDelay + P(r.t) - C(r.t))])
  };
}

// ---------- server ----------
const mediaDir = mkdtempSync(join(tmpdir(), 'tme-avsync-media-'));
const clipPath = makeClip(mediaDir);
const clipSize = statSync(clipPath).size;
const CLIPBUF = readFileSync(clipPath);
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/av-sync-clip.mp4') {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      const start = +m[1], end = m[2] ? +m[2] : CLIPBUF.length - 1;
      res.writeHead(206, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${CLIPBUF.length}` });
      return res.end(CLIPBUF.subarray(start, end + 1));
    }
    res.writeHead(200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': CLIPBUF.length });
    return res.end(CLIPBUF);
  }
  if (url.pathname !== '/av-sync.html') { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(readFileSync(join(here, '../fixtures', 'av-sync.html')));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PAGE_URL = `http://127.0.0.1:${server.address().port}/av-sync.html`;

// ---------- browser ----------
const profile = mkdtempSync(join(tmpdir(), 'tme-avsync-'));
const DEBUG_PORT = 9300 + Math.floor(Math.random() * 500);
const context = await chromium.launchPersistentContext(profile, {
  executablePath: CHROME, headless: true,
  ignoreDefaultArgs: ['--disable-extensions', '--mute-audio'],
  args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, `--allowlisted-extension-id=${EXT_ID}`,
    '--disable-audio-output', // no output device at all; --mute-audio would also silence what tab capture hears (silent.mjs)
    '--enable-blink-features=AudioContextPlayoutStats', '--autoplay-policy=no-user-gesture-required', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--no-proxy-server', // a system proxy would otherwise resolve names itself
    '--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,MediaRouter', `--remote-debugging-port=${DEBUG_PORT}`,
    '--no-first-run', '--no-default-browser-check'],
  viewport: { width: 800, height: 600 }
});
assertSilent(profile);

const evalOffscreen = (expression) => within(40000, 'engine document', evalOffscreenRaw(expression));
async function evalOffscreenRaw(expression) {
  const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  const t = list.find((x) => x.url === `chrome-extension://${EXT_ID}/offscreen.html`);
  if (!t) return { missing: true };
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const reply = new Promise((r) => { ws.onmessage = (m) => r(JSON.parse(m.data)); });
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  const msg = await reply; ws.close();
  if (msg.result?.exceptionDetails) return { error: msg.result.exceptionDetails.exception?.description || msg.result.exceptionDetails.text };
  return { value: msg.result?.result?.value };
}

// Test-only additions to the running engine document (nothing is changed in the extension's files): two taps that
// only listen, a silent sink so Chrome keeps them running, and a 20 ms reading of getOutputTimestamp.
const INSTALL = `(async () => {
  const ctx = audioCtx;
  if (!ctx) return { error: 'no context' };
  const old = window.__avs;
  if (old && old.ctx === ctx) return { reused: true };
  if (old) clearInterval(old.timer);
  await ctx.audioWorklet.addModule(chrome.runtime.getURL('av-sync-tap.worklet.js'));
  const S = window.__avs = { ctx, events: [], quanta: [], ts: [], hello: [], timer: 0 };
  const sink = ctx.createGain(); sink.gain.value = 0; sink.connect(ctx.destination);
  const mk = (src, tag, stamp) => {
    const n = new AudioWorkletNode(ctx, 'av-sync-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], processorOptions: { tag, stamp } });
    n.port.onmessage = (e) => { const d = e.data; if (d.hello) S.hello.push(d); else if (d.quanta) S.quanta.push(Array.from(d.quanta));
      else S.events.push({ tag: d.tag, f0: d.f0, hop: d.hop, pre: d.pre, rate: d.rate, peak: d.peak, wall: d.wall, env: Array.from(d.env, (v) => Math.round(v * 1e4) / 1e4) }); };
    src.connect(n); n.connect(sink); return n;
  };
  S.taps = [mk(sourceNode, 'src', false), mk(outputSum, 'out', true)];
  S.timer = setInterval(() => { const o = ctx.getOutputTimestamp(); S.ts.push([performance.now(), ctx.currentTime, o.contextTime, o.performanceTime]); }, 20);
  return { installed: true };
})()`;
const RESET = `(() => { const S = window.__avs; if (!S) return false; S.events = []; S.quanta = []; S.ts = []; return true; })()`;
const STATE = `(() => { const s = audioCtx && audioCtx.playoutStats, tr = currentStream && currentStream.getAudioTracks()[0], o = audioCtx ? audioCtx.getOutputTimestamp() : null;
  return { rate: audioCtx && audioCtx.sampleRate, base: audioCtx && audioCtx.baseLatency, outLat: audioCtx && audioCtx.outputLatency, movie: currentMovieMode, capturing: isCapturing,
    ctxState: audioCtx && audioCtx.state, now: performance.now(), currentTime: audioCtx && audioCtx.currentTime, outputTimestamp: o && { contextTime: o.contextTime, performanceTime: o.performanceTime },
    track: tr ? tr.getSettings() : null, dynamics: currentDynamics, levelerOff: bypassState().comp, semitones: currentParams.semitones, bypass: currentParams.bypass,
    gains: autoBalanceWetGain ? { guardWet: typeof guard !== 'undefined' ? guard?.wet.gain.value : 0, levelerWet: autoBalanceWetGain.gain.value, levelerDry: autoBalanceBypassGain.gain.value, limiterFast: limiterFastGain.gain.value, lookahead: lookaheadGain.gain.value, pitchWet: pitchWetGain.gain.value, dsp: dspPathGain.gain.value } : null,
    stats: s ? { events: s.fallbackFramesEvents, fallbackMs: s.fallbackFramesDuration, totalMs: s.totalFramesDuration, avgLatMs: s.averageLatency, minLatMs: s.minimumLatency, maxLatMs: s.maximumLatency } : null,
    hello: window.__avs ? window.__avs.hello : null }; })()`;
const READ = `(() => { const S = window.__avs; return { origin: performance.timeOrigin, events: S.events, quanta: S.quanta, ts: S.ts }; })()`;
const CALIB = `(() => { const out = []; for (let i = 0; i < 40; i++) { const d0 = Date.now(); let d1; do { d1 = Date.now(); } while (d1 === d0); out.push(performance.timeOrigin + performance.now() - d1); }
  return { origin: performance.timeOrigin, edges: out, isolated: self.crossOriginIsolated }; })()`;

const result = { label, plan: PLAN, startedAt: new Date().toISOString(), build: null, chrome: null, clip: { ...CLIP, bursts: BURSTS.length, bytes: clipSize }, cells: [], notes: [] };
const loadNow = () => loadavg().map((v) => Math.round(v));
try {
  result.build = JSON.parse(readFileSync(join(extDir, 'BUILD_INFO.json'), 'utf8'));
  delete result.build.files;
} catch { result.build = null; }

try {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 20000 });
  result.chrome = context.browser()?.version?.() || null;
  // A bare extension document to send messages from. Not popup.html: in this display-less browser every tab counts as
  // visible, and the open screen (it animates, and polls the engine for its live strip) left the clip's page with a
  // compositor ticking at 1 to 3 Hz.
  const ctl = await context.newPage();
  await ctl.goto(`chrome-extension://${EXT_ID}/manifest.json`);
  await sleep(500);
  // On a starved Mac (load above 150 here on 10 cores) single Chrome calls took over a second each and a reply could miss
  // 40 s, so a request that changes nothing the second time is asked again before the run gives up.
  const AGAIN = new Set(['STOP_CAPTURE', 'SET_MOVIE_MODE']);
  const send = async (m) => { try { return await ask(m, 15000); } catch (e) { if (!AGAIN.has(m.type)) throw e; result.notes.push(`${m.type} asked twice: ${e.message}`); return ask(m, 40000); } };
  const ask = (m, ms) => within(m.type === 'START_CAPTURE_FOR_TAB' ? 40000 : ms, m.type, ctl.evaluate((x) => new Promise((r) => chrome.runtime.sendMessage(x, (res) => r(res ?? { lastError: chrome.runtime.lastError?.message }))), m));
  const write = (m) => ctl.evaluate((x) => new Promise((r) => chrome.runtime.sendMessage({ type: 'READ_PRESET_STATE' }, (view) => {
    const viewRev = view && Number.isInteger(view.stateRev) ? view.stateRev : 0;
    chrome.runtime.sendMessage({ ...x, surfaceId: 'harness-direct', viewRev }, (res) => r(res ?? { lastError: chrome.runtime.lastError?.message }));
  })), m);

  const page = await context.newPage();
  const requests = [];
  page.on('request', (r) => requests.push(r.url()));
  await page.goto(PAGE_URL);
  await page.bringToFront();
  await page.waitForFunction(() => document.getElementById('v').readyState >= 3, null, { timeout: 30000 });
  const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u + '*' }))[0]?.id, PAGE_URL);
  result.compositorHzAtStart = r2(await page.evaluate(() => avs.ticks(1500)));
  console.log(`compositor: ${result.compositorHzAtStart} Hz`);

  // The clip as Chrome decodes it: every burst must start on its sample.
  const audio = await page.evaluate(() => avs.checkAudio());
  const want = BURSTS.map((t) => Math.round(t * audio.rate));
  const audioErr = audio.onsets.length === want.length ? Math.max(...audio.onsets.map((v, i) => Math.abs(v - want[i]))) : null;
  result.clip.decoded = { rate: audio.rate, onsets: audio.onsets.length, maxErrorSamples: audioErr };
  console.log(`clip: ${BURSTS.length} bursts, decoded onsets ${audio.onsets.length}, worst error ${audioErr} samples`);
  if (audioErr === null || audioErr > 1) throw new Error('the clip does not decode with its bursts on their samples');
  // ... and as Chrome shows it: bright on the frame that holds a burst (2 ms after that frame starts), dark 2 ms before it.
  const probe = BURSTS.filter((_, i) => i % 12 === 3).map((t) => Math.floor(t * CLIP.fps + 1e-6) / CLIP.fps);
  const bright = await page.evaluate((ts) => avs.flashAt(ts), probe.map((t) => t + 0.002));
  const dark = await page.evaluate((ts) => avs.flashAt(ts), probe.map((t) => t - 0.002));
  result.clip.shown = { probes: probe.length, bright, dark };
  console.log(`clip picture: flash frames ${bright.join(',')}; the frames before them ${dark.join(',')}`);
  if (!bright.every((v) => v > 128) || !dark.every((v) => v < 128)) throw new Error('the clip does not show its flashes on the frames that hold the bursts');

  const startSession = async (mode) => {
    await send({ type: 'STOP_CAPTURE' }); await sleep(500);
    const staged = await send({ type: 'SET_MOVIE_MODE', movieMode: mode === 'movie' });
    let start = null;
    for (let i = 0; i < 3 && start?.success !== true; i++) { // a busy Mac can let the one-use stream id expire before the engine takes it
      if (i) { result.notes.push(`capture start retried: ${start?.error}`); await sleep(1500); }
      start = await send({ type: 'START_CAPTURE_FOR_TAB', tabId });
    }
    if (start?.success !== true) throw new Error('capture did not start: ' + JSON.stringify(start));
    await sleep(800);
    let st = (await evalOffscreen(STATE)).value;
    if (!!st.movie !== (mode === 'movie')) { await send({ type: 'SET_MOVIE_MODE', movieMode: mode === 'movie' }); await sleep(1200); st = (await evalOffscreen(STATE)).value; }
    if (!!st.movie !== (mode === 'movie')) throw new Error(`engine is not in ${mode} mode: ` + JSON.stringify({ staged, st }));
    return st;
  };
  const NONE = { hpf: false, bass: false, mid: false, high: false, gain: false, pitch: false };
  const setChain = async (chain) => {
    await write({ type: 'EDIT_PARAMS', params: { autoBalance: chain !== 'leveler-off', semitones: 0, bypass: false, stageBypass: NONE } });
    await write({ type: 'EDIT_DYNAMICS', dynamics: { bassGuard: chain === 'guard', leveler: 'full', match: false, limiter: chain === 'lookahead' ? 'lookahead' : 'fast', ceiling: 'clean' } });
    await sleep(400);
    const st = (await evalOffscreen(STATE)).value;
    const ok = (chain !== 'guard' || st.gains.guardWet > 0.99) && st.levelerOff === (chain === 'leveler-off') && st.dynamics.limiter === (chain === 'lookahead' ? 'lookahead' : 'fast') && st.gains.dsp === 1;
    if (!ok) throw new Error(`chain ${chain} not applied: ` + JSON.stringify(st));
    return st;
  };
  const clocks = async () => {
    const p = await page.evaluate(() => avs.calib()), o = (await evalOffscreen(CALIB)).value;
    // (timeOrigin + now) - Date.now() at a tick, smallest of 40: the same number in both documents if the clocks join exactly
    return { pageMs: r2(Math.min(...p.edges)), engineMs: r2(Math.min(...o.edges)), joinErrorMs: r2(Math.min(...o.edges) - Math.min(...p.edges)), pageMedian: r2(median(p.edges)), engineMedian: r2(median(o.edges)) };
  };
  let cellNo = 0;
  const runCell = async (meta, rate, luma = false) => {
    const film = FILM_SECONDS, from = 0.5 + ((cellNo++ * 7.3) % Math.max(1, CLIP.seconds - film - 2));
    const inst = await evalOffscreen(INSTALL);
    if (inst.error || inst.value?.error) throw new Error('tap install: ' + JSON.stringify(inst));
    await sleep(inst.value?.installed ? 400 : 50);
    await evalOffscreen(RESET);
    const before = (await evalOffscreen(STATE)).value;
    const load0 = loadNow();
    const begun = await within(30000, 'start of play', page.evaluate((o) => avs.begin(o), { rate, from, luma }));
    await sleep(film / rate * 1000);
    const pg = await within(30000, 'end of play', page.evaluate(() => avs.end()));
    await sleep(250);
    const off = (await evalOffscreen(READ)).value;
    off.state = (await evalOffscreen(STATE)).value;
    const a = analyse({ page: pg, off, rate, clock: meta.clock });
    delete meta.clock;
    const row = { ...meta, rate, from: r2(from), filmSeconds: film, visibility: begun.visibility, preservesPitch: begun.preservesPitch, load: [load0[0], loadNow()[0]],
      fallbackDuring: off.state.stats && before.stats ? { events: off.state.stats.events - before.stats.events, ms: r2(off.state.stats.fallbackMs - before.stats.fallbackMs) } : null, ...a };
    if (luma) {
      const flashes = pg.luma.filter((l) => l[1] > 128).map((l) => l[0]);
      const wantF = BURSTS.map((t) => Math.floor(t * CLIP.fps + 1e-6) / CLIP.fps).filter((t) => t > pg.luma[0]?.[0] && t < pg.luma[pg.luma.length - 1]?.[0]);
      row.flash = { seen: flashes.length, expected: wantF.length, maxErrorMs: flashes.length ? r2(Math.max(...flashes.map((f) => Math.min(...wantF.map((w) => Math.abs(w - f))))) * 1000) : null };
    }
    if (has('--raw')) writeFileSync(join(outDir, `raw-${String(cellNo).padStart(3, '0')}.json`), JSON.stringify({ meta, rate, page: pg, off }));
    result.cells.push(row);
    const d = row.device || {};
    console.log(`${String(meta.mode).padEnd(5)} s${meta.session} ${String(meta.chain).padEnd(11)}${meta.step ? ' [' + meta.step + ']' : ''} x${String(rate).padEnd(4)} out-vs-clock ${String(row.engineOutClock?.median).padStart(7)} ms (mad ${row.engineOutClock?.mad}, n ${row.engineOutClock?.n}/${row.burstsInWindow})  out-vs-picture ${String(row.engineOut?.median).padStart(7)} (mad ${row.engineOut?.mad})  in ${String(row.engineInClock?.median).padStart(7)}  graph ${row.graphMs?.median}  pic-clock ${row.picture?.displayMinusCurrentTimeMs} sd ${row.picture?.fitSdMs} fps ${row.picture?.shownFps} comp ${row.picture?.compositorHz}Hz  slips ${d.slips} (${d.slipMs} ms) fallback ${JSON.stringify(row.fallbackDuring)} lag ${d.chromeAtOutputMinusRenderedMs?.median}/${d.chromeAtOutputMinusRenderedMs?.max} load ${row.load}${row.error ? '  ERROR ' + row.error : ''}`);
    return row;
  };

  result.clock = [];
  for (let s = 1; s <= SESSIONS; s++) {
    for (const mode of MODES) {
      const st = await startSession(mode);
      const clock = await clocks();
      result.clock.push({ mode, session: s, ...clock });
      const sessionInfo = { mode, session: s, sampleRate: st.rate, baseLatency: st.base, outputLatency: st.outLat, track: st.track, clockJoinErrorMs: clock.joinErrorMs };
      if (PLAN === 'smoke') { await setChain('default'); const row = await runCell({ mode, session: s, chain: 'default', clock }, RATES[0], has('--luma')); row.sessionInfo = sessionInfo; row.state = (await evalOffscreen(STATE)).value; continue; }
      if (PLAN === 'stall') {
        // What one hold-up of the audio thread does to the delay, and whether rebuilding the engine (a Movie switch
        // there and back) puts it right. Cells: before, after one stall, after a second, after the rebuild.
        await setChain('default');
        const stall = async () => { await evalOffscreen(`(() => { window.__avs.taps[1].port.postMessage({ stallMs: ${STALL_MS} }); return true; })()`); await sleep(STALL_MS + 800); };
        const cell = async (step) => { const row = await runCell({ mode, session: s, chain: 'default', step, clock }, RATES[0]); row.sessionInfo = sessionInfo; return row; };
        await cell('before');
        await stall(); await cell(`after one ${STALL_MS} ms stall`);
        await stall(); await cell(`after a second ${STALL_MS} ms stall`);
        await send({ type: 'SET_MOVIE_MODE', movieMode: mode !== 'movie' }); await sleep(1500);
        await send({ type: 'SET_MOVIE_MODE', movieMode: mode === 'movie' }); await sleep(1500);
        const back = (await evalOffscreen(STATE)).value;
        if (!!back.movie !== (mode === 'movie')) throw new Error('engine did not come back to ' + mode);
        await cell('after rebuilding the engine (Movie switched there and back)');
        continue;
      }
      if (PLAN === 'starts') { await setChain('default'); const row = await runCell({ mode, session: s, chain: 'default', clock }, RATES[0]); row.sessionInfo = sessionInfo; continue; }
      for (const chain of CHAINS) {
        await setChain(chain);
        for (const rate of RATES) { const row = await runCell({ mode, session: s, chain, clock }, rate); row.sessionInfo = sessionInfo; }
      }
      writeFileSync(join(outDir, 'av-sync.json'), JSON.stringify(result, null, 1)); // checkpoint after every session
    }
  }
  await send({ type: 'STOP_CAPTURE' });
  result.remoteRequests = requests.filter((u) => !u.startsWith(`http://127.0.0.1:${server.address().port}/`) && !/^(data:|blob:|about:)/.test(u));
} catch (e) {
  console.error('av-sync-check failed:', e?.stack || e);
  result.error = String(e?.message || e);
} finally {
  result.finishedAt = new Date().toISOString();
  writeFileSync(join(outDir, 'av-sync.json'), JSON.stringify(result, null, 1));
  console.log(`results: tests/results/${label}/av-sync.json`);
  // Close, and if the browser does not answer, end it by its own temporary profile path (no other process has that path).
  const closed = await Promise.race([context.close().then(() => true, () => true), sleep(20000).then(() => false)]);
  if (!closed) spawnSync('pkill', ['-9', '-f', profile]);
  server.close();
  rmSync(profile, { recursive: true, force: true }); rmSync(mediaDir, { recursive: true, force: true });
  if (!closed) process.exit(1);
}
