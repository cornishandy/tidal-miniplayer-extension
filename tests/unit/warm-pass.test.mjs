// tests/unit/warm-pass.test.mjs - Focused unit tests for Warm Pass hardening:
// 1. tools/build.mjs inode preservation & stale/iCloud dupe pruning
// 2. offscreen.js Bypass parking/un-bypass pre-prime safety, BassGuard 3 ms pre-prime & dynMeters.guard zeroing
// 3. offscreen.js failed setMovieMode revivedAt preservation
// 4. popup.js Movie mode error surfacing
// 5. lookup-worker.js abort-aware wait() & port.postMessage resilience
// 6. content.js cached shadow-root video discovery optimization
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(join(root, f), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));
async function drain(n = 30) { for (let i = 0; i < n; i++) await tick(); }

// ---------- 1. tools/build.mjs inode preservation & stale pruning ----------

test('build.mjs prunes stale files and iCloud dupes inside target dir without recreating its inode', () => {
  const target = mkdtempSync(join(tmpdir(), 'tme-build-inode-'));
  try {
    const beforeIno = statSync(target).ino;
    mkdirSync(join(target, 'icons'), { recursive: true });
    mkdirSync(join(target, 'stale-dir'), { recursive: true });
    writeFileSync(join(target, 'manifest 2.json'), '{}');
    writeFileSync(join(target, 'BUILD_INFO 2.json'), '{}');
    writeFileSync(join(target, 'icons', 'icon16 2.png'), 'dup');
    writeFileSync(join(target, 'stale-old.js'), '// stale');
    writeFileSync(join(target, 'stale-dir', 'dead.js'), '// dead');
    writeFileSync(join(target, '.DS_Store'), 'noise');

    execFileSync(process.execPath, [join(root, 'tools/build.mjs'), target], { cwd: root, encoding: 'utf8' });

    assert.equal(statSync(target).ino, beforeIno, 'target directory inode must stay unchanged');
    assert.equal(existsSync(join(target, 'manifest 2.json')), false, 'numbered manifest dupe pruned');
    assert.equal(existsSync(join(target, 'BUILD_INFO 2.json')), false, 'numbered BUILD_INFO dupe pruned');
    assert.equal(existsSync(join(target, 'icons', 'icon16 2.png')), false, 'nested icon dupe pruned');
    assert.equal(existsSync(join(target, 'stale-old.js')), false, 'stale file pruned');
    assert.equal(existsSync(join(target, 'stale-dir')), false, 'stale dir pruned');
    assert.equal(existsSync(join(target, '.DS_Store')), false, '.DS_Store pruned');
    assert.equal(existsSync(join(target, 'manifest.json')), true, 'manifest.json built');
    assert.equal(existsSync(join(target, 'icons', 'icon16.png')), true, 'icons/icon16.png built');
    const info = JSON.parse(readFileSync(join(target, 'BUILD_INFO.json'), 'utf8'));
    assert.ok(info.files['manifest.json'], 'BUILD_INFO fingerprints manifest.json');
    assert.equal(Object.keys(info.files).some((f) => f.includes(' 2.')), false, 'no conflict files fingerprinted');
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});

// ---------- 2 & 3. offscreen.js Bypass parking, BassGuard pre-prime, and revivedAt ----------

function loadRecordingOffscreen() {
  let seq = 1;
  const timers = [];
  const clock = { now: 1e6 };
  const contexts = [];
  const messages = [];
  let listener = null;
  let failResume = false;
  let resumeAdvanceMs = 0;

  const timerApi = {
    setTimeout(fn, ms = 0) { const id = seq++; timers.push({ id, fn, ms }); return id; },
    clearTimeout(id) { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    setInterval(fn, ms = 0) { const id = seq++; timers.push({ id, fn, ms, interval: true }); return id; },
    clearInterval(id) { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    list: () => timers.slice(),
    fireAll() {
      const due = timers.slice();
      for (const t of due) {
        if (!t.interval) {
          const i = timers.findIndex((x) => x.id === t.id);
          if (i >= 0) timers.splice(i, 1);
        }
        t.fn();
      }
    }
  };

  class RecordingParam {
    constructor(v = 0) { this.value = v; this.events = []; }
    cancelScheduledValues(t) { this.events.push({ op: 'cancel', t }); }
    setValueAtTime(v, t) { this.value = v; this.events.push({ op: 'set', v, t }); }
    setTargetAtTime(v, t, tau) { this.value = v; this.events.push({ op: 'target', v, t, tau }); }
    clearEvents() { this.events.length = 0; }
  }
  class Gain {
    constructor() { this.gain = new RecordingParam(1); this.connections = []; }
    connect(dest) { this.connections.push({ op: 'connect', dest }); return this; }
    disconnect(dest) { this.connections.push({ op: 'disconnect', dest }); }
  }
  class Biquad {
    constructor() {
      this.type = '';
      this.frequency = new RecordingParam(0);
      this.Q = new RecordingParam(0);
      this.gain = new RecordingParam(0);
    }
    connect() { return this; }
    disconnect() {}
  }
  class Comp {
    constructor() {
      this.threshold = { value: 0 }; this.knee = { value: 0 }; this.ratio = { value: 0 };
      this.attack = { value: 0 }; this.release = { value: 0 }; this.reduction = 0;
    }
    connect() { return this; }
    disconnect() {}
  }
  class Shaper { constructor() { this.curve = null; this.oversample = 'none'; } connect() { return this; } disconnect() {} }
  class Analyser { constructor() { this.fftSize = 0; this.smoothingTimeConstant = 0; } connect() { return this; } getFloatFrequencyData(b) { b.fill(-100); } getFloatTimeDomainData(b) { b.fill(0); } }
  class AudioWorkletNode {
    constructor(ctx, name, options) {
      this.context = ctx; this.name = name; this.options = options || null;
      this.port = { onmessage: null, postMessage() {} };
      const params = new Map();
      this.parameters = {
        get(paramName) {
          if (!params.has(paramName)) params.set(paramName, new RecordingParam(0));
          return params.get(paramName);
        }
      };
    }
    connect() { return this; }
    disconnect() {}
  }
  class AudioContext {
    constructor(opts) {
      this.n = contexts.length + 1;
      this.latencyHint = opts && opts.latencyHint;
      this.baseLatency = 0.02;
      this.state = 'suspended';
      this.currentTime = 10;
      this.destination = {};
      this.sampleRate = 96000;
      this.audioWorklet = { addModule: async () => {} };
      this.resume = async () => {
        if (resumeAdvanceMs > 0 && this.n > 1) clock.now += resumeAdvanceMs;
        if (failResume && this.n > 1) throw new Error('device failed');
        this.state = 'running';
      };
      this.close = () => { this.state = 'closed'; return Promise.resolve(); };
      this.createGain = () => new Gain();
      this.createBiquadFilter = () => new Biquad();
      this.createDynamicsCompressor = () => new Comp();
      this.createWaveShaper = () => new Shaper();
      this.createAnalyser = () => new Analyser();
      this.createMediaStreamSource = (stream) => ({ stream, connect() {}, disconnect() {} });
      contexts.push(this);
    }
  }
  const makeStream = () => {
    const track = { readyState: 'live', stop() { this.readyState = 'ended'; }, addEventListener() {} };
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  };
  const sandbox = {
    console, Math, Number, Object, Array, Error, String, Boolean, isFinite, Infinity, Float32Array, Promise,
    Date: { now: () => clock.now },
    setTimeout: timerApi.setTimeout, clearTimeout: timerApi.clearTimeout,
    setInterval: timerApi.setInterval, clearInterval: timerApi.clearInterval,
    AudioContext, AudioWorkletNode,
    navigator: { mediaDevices: { getUserMedia: () => Promise.resolve(makeStream()) } },
    chrome: {
      runtime: {
        getURL: (p) => 'chrome-extension://test/' + p,
        sendMessage: (m) => { messages.push(m); return Promise.resolve(); },
        onMessage: { addListener(fn) { listener = fn; } },
        lastError: null
      }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(read('filter-modes.js') + '\n' + read('offscreen.js') + `
    globalThis.__snap = () => ({
      audioCtx, isCapturing, guard, guardActive, guardReadyAt,
      bandLevelerNode, lookaheadNode, lookaheadActive, lookaheadReadyAt,
      matchNode, warmPreGain, warmShaper, warmConnected, warmReadyAt,
      ceilingWarmGain, ceilingCleanGain, lookaheadGain, limiterFastGain,
      dspPathGain, directPassThroughGain, dynMeters: { ...dynMeters },
      reviveTries, revivedAt
    });
  `, sandbox, { filename: 'offscreen.js' });

  async function call(type, message) {
    let responded;
    listener({ type, ...message }, {}, (r) => { responded = r; });
    await drain();
    return responded;
  }
  return {
    sandbox, clock, timerApi, contexts, messages, call,
    snap: () => sandbox.__snap(),
    setFailResume(v, advanceMs = 0) { failResume = v; resumeAdvanceMs = advanceMs; }
  };
}

test('offscreen: Bypass parks idle worklets via scheduleWorkletActive, disconnects warmShaper, zeros dynMeters.guard, and pre-primes on un-bypass', async () => {
  const eng = loadRecordingOffscreen();
  await eng.sandbox.startCapture('sid', { autoBalance: true, bypass: false }, { bassGuard: true, limiter: 'lookahead', ceiling: 'warm', match: true }, false);
  const s0 = eng.snap();
  assert.equal(s0.warmConnected, true);
  assert.equal(s0.guardActive, true);
  assert.equal(s0.lookaheadActive, true);
  assert.equal(s0.guard.bass.parameters.get('active').value, 1);
  assert.equal(s0.guard.voice.parameters.get('active').value, 1);
  assert.equal(s0.lookaheadNode.parameters.get('active').value, 1);

  // Guard reports live meter reduction; entering Bypass clears it and ignores late fade-tail meter posts.
  s0.guard.bass.port.onmessage({ data: { red: 8.4 } });
  assert.equal(eng.snap().dynMeters.guard, 8.4);

  for (const p of [
    s0.guard.voice.parameters.get('active'),
    s0.guard.bass.parameters.get('active'),
    s0.lookaheadNode.parameters.get('active'),
    s0.guard.wet.gain, s0.guard.dry.gain,
    s0.lookaheadGain.gain, s0.limiterFastGain.gain,
    s0.ceilingWarmGain.gain, s0.ceilingCleanGain.gain
  ]) p.clearEvents();
  s0.warmPreGain.connections.length = 0;

  s0.audioCtx.currentTime = 20.0;
  await eng.call('UPDATE_PARAMS', { params: { bypass: true } });

  const sByp = eng.snap();
  assert.equal(sByp.dynMeters.guard, 0, 'dynMeters.guard zeroed immediately on Bypass');
  assert.equal(sByp.dynMeters.lookahead, 0, 'dynMeters.lookahead zeroed immediately on Bypass');
  // A trailing meter message during the 250 ms park tail must not re-populate dynMeters.guard.
  s0.guard.bass.port.onmessage({ data: { red: 6.1 } });
  assert.equal(eng.snap().dynMeters.guard, 0, 'late fade-tail meter post stays zeroed');

  // Guard voice & bass and lookahead schedule exact 250 ms park via scheduleWorkletActive (setValueAtTime, never setTargetAtTime).
  for (const [label, node] of [['guard.voice', s0.guard.voice], ['guard.bass', s0.guard.bass], ['lookahead', s0.lookaheadNode]]) {
    const evs = node.parameters.get('active').events;
    assert.ok(evs.some((e) => e.op === 'set' && e.v === 0 && Math.abs(e.t - 20.25) < 1e-6), `${label} scheduled park at now + 0.25`);
    assert.equal(evs.some((e) => e.op === 'target'), false, `${label} active param never uses setTargetAtTime`);
  }
  // LoudnessMatch is never given an active param or parked.
  assert.equal(s0.matchNode.parameters.get('active').events.length, 0, 'LoudnessMatch stays running across Bypass');

  // After 250 ms timer fires, warmShaper disconnects even while ceiling === 'warm'.
  assert.equal(eng.timerApi.list().some((t) => t.ms === 250), true, '250 ms warm disconnect timer armed');
  eng.timerApi.fireAll();
  assert.equal(eng.snap().warmConnected, false, 'warmShaper disconnected in Bypass');
  assert.ok(s0.warmPreGain.connections.some((c) => c.op === 'disconnect' && c.dest === s0.warmShaper));

  // Un-bypass at t = 25.0: all stages wake immediately at 25.0 and pre-prime before crossfading in (3 ms Guard, 6 ms Lookahead, 15 ms Warm).
  for (const p of [
    s0.guard.voice.parameters.get('active'),
    s0.guard.bass.parameters.get('active'),
    s0.lookaheadNode.parameters.get('active'),
    s0.guard.wet.gain, s0.guard.dry.gain,
    s0.lookaheadGain.gain, s0.limiterFastGain.gain,
    s0.ceilingWarmGain.gain, s0.ceilingCleanGain.gain
  ]) p.clearEvents();
  s0.warmPreGain.connections.length = 0;

  s0.audioCtx.currentTime = 25.0;
  await eng.call('UPDATE_PARAMS', { params: { bypass: false } });

  const sLive = eng.snap();
  assert.equal(sLive.warmConnected, true, 'warmShaper reconnected on un-bypass');
  assert.ok(s0.warmPreGain.connections.some((c) => c.op === 'connect' && c.dest === s0.warmShaper));
  for (const [label, node] of [['guard.voice', s0.guard.voice], ['guard.bass', s0.guard.bass], ['lookahead', s0.lookaheadNode]]) {
    assert.ok(node.parameters.get('active').events.some((e) => e.op === 'set' && e.v === 1 && Math.abs(e.t - 25.0) < 1e-6), `${label} woke immediately at 25.0`);
  }
  assert.ok(s0.guard.wet.gain.events.some((e) => e.op === 'target' && e.v === 1 && Math.abs(e.t - 25.003) < 1e-6), 'BassGuard wet pre-primes 3 ms');
  assert.ok(s0.guard.dry.gain.events.some((e) => e.op === 'target' && e.v === 0 && Math.abs(e.t - 25.003) < 1e-6), 'BassGuard dry holds 3 ms');
  assert.ok(s0.lookaheadGain.gain.events.some((e) => e.op === 'target' && e.v === 1 && Math.abs(e.t - 25.006) < 1e-6), 'Lookahead wet pre-primes 6 ms');
  assert.ok(s0.ceilingWarmGain.gain.events.some((e) => e.op === 'target' && e.v === 1 && Math.abs(e.t - 25.015) < 1e-6), 'Warm ceiling pre-primes 15 ms');

  // Rapid Bypass toggle (false -> true -> false before 250 ms) cancels warm disconnect & pending parks.
  await eng.call('SET_DYNAMICS', { target: 'offscreen', dynamics: { bassGuard: true, limiter: 'lookahead', ceiling: 'warm' } });
  s0.audioCtx.currentTime = 28.0;
  await eng.call('UPDATE_PARAMS', { params: { bypass: true } });
  assert.equal(eng.timerApi.list().some((t) => t.ms === 250), true, 'warm disconnect timer armed on Bypass');
  s0.audioCtx.currentTime = 28.05;
  await eng.call('UPDATE_PARAMS', { params: { bypass: false } });
  assert.equal(eng.timerApi.list().some((t) => t.ms === 250), false, 'rapid un-bypass cancels warm disconnect timer');
  assert.equal(eng.snap().warmConnected, true, 'warmShaper stayed connected through rapid toggle');

  // Bass-only leveler also parks in Bypass and wakes on un-bypass.
  await eng.call('SET_DYNAMICS', { target: 'offscreen', dynamics: { leveler: 'bass', limiter: 'fast', ceiling: 'clean' } });
  s0.bandLevelerNode.parameters.get('active').clearEvents();
  s0.audioCtx.currentTime = 30.0;
  await eng.call('UPDATE_PARAMS', { params: { bypass: true } });
  assert.ok(s0.bandLevelerNode.parameters.get('active').events.some((e) => e.op === 'set' && e.v === 0 && Math.abs(e.t - 30.25) < 1e-6), 'band-leveler parks in Bypass');
  s0.bandLevelerNode.parameters.get('active').clearEvents();
  s0.audioCtx.currentTime = 31.0;
  await eng.call('UPDATE_PARAMS', { params: { bypass: false } });
  assert.ok(s0.bandLevelerNode.parameters.get('active').events.some((e) => e.op === 'set' && e.v === 1 && Math.abs(e.t - 31.0) < 1e-6), 'band-leveler wakes on un-bypass');
});

for (const fs of [48000, 96000]) {
  test(`BassGuard 3 ms cold switch-in pre-prime (${fs} Hz): live output and peak-controlled immediately after 3 ms`, () => {
    const registry = {};
    new Function('sampleRate', 'AudioWorkletProcessor', 'registerProcessor', read('dynamics.worklet.js'))(
      fs,
      class { constructor() { this.port = { postMessage() {} }; } },
      (name, cls) => { registry[name] = cls; }
    );
    const proc = new registry['bass-guard']();
    const blocks = Math.ceil(0.04 * fs / 128);
    const N = blocks * 128;
    const L = new Float32Array(N), R = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      L[i] = 1.6 * Math.sin(2 * Math.PI * 60 * i / fs) + 0.35 * Math.sin(2 * Math.PI * 1000 * i / fs);
      R[i] = 1.6 * Math.sin(2 * Math.PI * 60 * i / fs) + 0.35 * Math.cos(2 * Math.PI * 1000 * i / fs);
    }
    const oL = new Float32Array(N), oR = new Float32Array(N);
    const inBuf = [new Float32Array(128), new Float32Array(128)];
    const outBuf = [new Float32Array(128), new Float32Array(128)];
    // Park first, then wake cold.
    proc.process([[L.subarray(0, 128), R.subarray(0, 128)]], [outBuf], { active: new Float32Array([0]) });
    for (let b = 0; b < blocks; b++) {
      const off = b * 128;
      inBuf[0].set(L.subarray(off, off + 128));
      inBuf[1].set(R.subarray(off, off + 128));
      outBuf[0].fill(0); outBuf[1].fill(0);
      proc.process([inBuf], [outBuf], { active: new Float32Array([1]) });
      oL.set(outBuf[0], off); oR.set(outBuf[1], off);
    }
    const primeAt = Math.ceil(0.003 * fs);
    let energy = 0, peak = 0;
    for (let i = primeAt; i < N; i++) {
      energy += oL[i] * oL[i] + oR[i] * oR[i];
      peak = Math.max(peak, Math.abs(oL[i]), Math.abs(oR[i]));
    }
    assert.ok(energy > 1, `${fs}: BassGuard output is live immediately after 3 ms pre-prime`);
    assert.ok(peak <= 1.0, `${fs}: BassGuard peak stayed controlled after 3 ms cold wake (${peak})`);
  });
}

test('offscreen: failed setMovieMode never stamps revivedAt and stops after 3 tries even when failures exceed REVIVED_WELL_MS', async () => {
  // Case A: slow failures (> 10 s each) from cold start must NOT reset reviveTries via revivedAt=0 or stamped revivedAt.
  {
    const eng = loadRecordingOffscreen();
    await eng.sandbox.startCapture('sid', {}, null, false);
    eng.setFailResume(true, 15000); // each failed revive takes 15 s (> 10 s REVIVED_WELL_MS)
    const c = eng.snap().audioCtx;
    c.state = 'suspended';
    c.onstatechange();
    for (let i = 1; i <= 3; i++) {
      assert.equal(eng.snap().isCapturing, true, `still capturing before failed try ${i}`);
      eng.timerApi.fireAll();
      await drain();
      assert.equal(eng.snap().revivedAt, 0, `failed try ${i} must not stamp revivedAt`);
    }
    assert.equal(eng.snap().isCapturing, false, 'stopped capture after 3 slow failed tries');
    assert.deepEqual(eng.messages.map((m) => m.type), ['CAPTURE_ENDED']);
  }

  // Case B: try 1 succeeds, stalls 3 s later (< 10 s), then try 2 & 3 hang 15 s each and fail -> must NOT reset counter from stale revivedAt.
  {
    const eng = loadRecordingOffscreen();
    await eng.sandbox.startCapture('sid', {}, null, false);
    const c1 = eng.snap().audioCtx;
    c1.state = 'suspended';
    c1.onstatechange();
    eng.timerApi.fireAll();
    await drain();
    const okRevivedAt = eng.snap().revivedAt;
    assert.ok(okRevivedAt > 0, 'successful revive stamps revivedAt');
    assert.equal(eng.snap().reviveTries, 1);

    eng.clock.now += 3000; // < REVIVED_WELL_MS
    eng.setFailResume(true, 15000); // slow failures (> REVIVED_WELL_MS)
    const c2 = eng.snap().audioCtx;
    c2.state = 'suspended';
    c2.onstatechange();
    assert.equal(eng.snap().reviveTries, 2);
    assert.equal(eng.snap().revivedAt, 0, 'revivedAt cleared on new stall');

    // Try 2 fails after 15 s -> must advance to try 3 (not reset to 1).
    eng.timerApi.fireAll();
    await drain();
    assert.equal(eng.snap().reviveTries, 3);
    assert.equal(eng.snap().revivedAt, 0);

    // Try 3 fails after 15 s -> must stop capture.
    eng.timerApi.fireAll();
    await drain();
    assert.equal(eng.snap().isCapturing, false);
    assert.deepEqual(eng.messages.map((m) => m.type), ['CAPTURE_ENDED']);
  }
});

// ---------- 4. popup.js Movie mode error surfacing ----------

test('popup: btnMovieMode surfaces runtime.lastError and failed SET_MOVIE_MODE errors via showHint while syncing UI', () => {
  const src = read('popup.js');
  const start = src.indexOf('if (btnMovieMode) {\n  btnMovieMode.onclick');
  assert.ok(start >= 0, 'btnMovieMode.onclick block found');
  const end = src.indexOf('toggleEqPower.onchange', start);
  const snippet = src.slice(start, end);

  const hints = [];
  const uiUpdates = [];
  let nextReply = null;
  let nextErr = null;
  const btnMovieMode = { onclick: null };
  const ctx = vm.createContext({
    btnMovieMode,
    showHint: (msg) => hints.push(msg),
    updateMovieModeUI: (res) => uiUpdates.push(res),
    chrome: {
      runtime: {
        get lastError() { return nextErr; },
        sendMessage: (msg, cb) => cb(nextReply)
      }
    }
  });
  vm.runInContext(snippet, ctx);

  // 1. chrome.runtime.lastError shows engine-unreachable hint.
  nextErr = { message: 'The message port closed' };
  nextReply = undefined;
  btnMovieMode.onclick({ shiftKey: false });
  assert.equal(hints.at(-1), 'Could not reach the audio engine. Try again.');
  assert.equal(uiUpdates.length, 0);

  // 2. Worker failure surfaces res.error and still syncs movieMode UI.
  nextErr = null;
  nextReply = { success: false, error: 'Could not switch Movie mode', movieMode: false, movieOverride: null };
  btnMovieMode.onclick({ shiftKey: false });
  assert.equal(hints.at(-1), 'Could not switch Movie mode');
  assert.equal(uiUpdates.length, 1);

  // 3. Worker success updates UI with zero error hint.
  hints.length = 0;
  nextReply = { success: true, movieMode: true, movieOverride: true };
  btnMovieMode.onclick({ shiftKey: false });
  assert.equal(hints.length, 0);
  assert.equal(uiUpdates.length, 2);
});

// ---------- 5. lookup-worker.js abort-aware wait() & postMessage resilience ----------

test('lookup-worker: aborting during pacing wait() clears timer immediately and unblocks queue; disconnected port.postMessage never rejects', async () => {
  const source = read('lookup-worker.js');
  const track = { title: 'Evening', artist: 'The Chorus', album: 'Daylight', duration: 180 };
  const event = () => ({ addListener(fn) { this.fn = fn; } });

  const access = { musicBrainzEnabled: true };
  const timing = { mbAfter: Date.now() + 1200 };
  const onConnect = event(), onChanged = event();
  const activeTimers = new Map();
  let nextId = 1, cleared = 0, fetchCalls = 0;

  const store = (data) => ({
    get: async (key) => ({ [key]: data[key] }),
    set: async (updates) => Object.assign(data, updates),
    remove: async (key) => { delete data[key]; }
  });
  const runtime = {
    id: 'test', onConnect,
    getURL: (p) => 'chrome-extension://test/' + p,
    getManifest: () => ({ version: 'test' })
  };
  const ctx = vm.createContext({
    AbortController, AbortSignal, URL, URLSearchParams, Blob,
    setTimeout: (fn, ms) => { const id = nextId++; activeTimers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { if (activeTimers.delete(id)) cleared++; },
    chrome: { runtime, storage: { onChanged, local: store(access), session: store(timing) } },
    MusicBrainz: {
      album: async (data, req) => req('recording', { query: data.title }),
      career: async (_, req) => req('release-group', {})
    },
    fetch: async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ title: 'Daylight', artists: [{ id: 'one' }] }));
    }
  });
  vm.runInContext(source, ctx);

  function connect({ throwOnPost = false } = {}) {
    const replies = [];
    const port = {
      sender: { id: runtime.id, url: runtime.getURL('popup.html?panel=1') },
      name: 'releases', onMessage: event(), onDisconnect: event(),
      postMessage: (reply) => {
        if (throwOnPost) throw new Error('Attempting to use a disconnected port object');
        replies.push(reply);
      }
    };
    onConnect.fn(port);
    return { send: port.onMessage.fn, close: port.onDisconnect.fn, replies };
  }

  // Port 1 enters pacing wait(), then disconnects -> timer cleared immediately, job settles without waiting, zero fetch.
  const p1 = connect();
  const job1 = p1.send({ track });
  await drain(10);
  assert.equal(activeTimers.size, 1, 'request entered pacing wait()');
  assert.equal(fetchCalls, 0);
  p1.close();
  await job1;
  assert.equal(activeTimers.size, 0, 'abort cleared wait() timer');
  assert.equal(cleared, 1);
  assert.equal(fetchCalls, 0);
  assert.deepEqual(p1.replies, []);

  // Port 2 succeeds immediately after mbAfter expires, even if port.postMessage throws synchronously on late disconnect.
  timing.mbAfter = 0;
  const p2 = connect({ throwOnPost: true });
  await assert.doesNotReject(() => p2.send({ track }));
  assert.equal(fetchCalls, 1);
});

// ---------- 6. content.js cached shadow-root video discovery optimization ----------

test('content: cached shadow-root tracking avoids querySelectorAll("*") on repeated polls/mutations, catches inserted & late shadow roots', () => {
  const clock = { now: 1e6 };
  const timers = [];
  let seq = 1;
  const hints = [];
  const observers = [];
  let onMessage = null;
  let starWalks = 0;

  function makeEl(tag, props = {}) {
    const el = {
      tagName: tag.toUpperCase(), nodeType: 1, isConnected: true, parentElement: null, children: [],
      shadowRoot: null, src: '', currentSrc: '', srcObject: null, videoWidth: 0, videoHeight: 0,
      readyState: 0, muted: false, loop: false, controls: false, duration: NaN, paused: false, ended: false,
      currentTime: 5, volume: 1,
      rect: { width: 640, height: 360, top: 0, left: 0, right: 640, bottom: 360 },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) { return queryAll(this, sel, false); },
      getBoundingClientRect() { return this.rect; },
      getRootNode() { return this._root || document; },
      appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
    };
    Object.assign(el, props);
    return el;
  }
  function queryAll(root, sel, trackStar = false) {
    if (trackStar && sel === '*') starWalks++;
    const out = [];
    const walk = (node) => {
      for (const c of node.children || []) {
        const tag = (c.tagName || '').toLowerCase();
        if (sel === '*' || sel === tag) out.push(c);
        walk(c);
      }
    };
    walk(root);
    return out;
  }
  const document = {
    title: 'Player', pictureInPictureElement: null, fullscreenElement: null, children: [],
    addEventListener() {},
    querySelector(sel) { return queryAll(document.documentElement, sel, true)[0] || null; },
    querySelectorAll(sel) { return queryAll(document.documentElement, sel, true); },
    getElementsByTagName(tag) { return queryAll(document.documentElement, tag, false); }
  };
  document.documentElement = makeEl('html');
  document.body = makeEl('body');
  document.documentElement.appendChild(document.body);
  document.documentElement._root = document;
  document.body._root = document;

  const sandbox = {
    console, Math, Number, Object, Array, Error, String, Boolean, Promise, isFinite, WeakSet, Set,
    Date: { now: () => clock.now },
    setTimeout(fn) { const id = seq++; timers.push({ id, fn }); return id; },
    clearTimeout(id) { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    setInterval() { return 0; }, clearInterval() {},
    document, window: null, location: { hostname: 'video.example', href: 'https://video.example/watch' },
    MutationObserver: class {
      constructor(fn) { this.fn = fn; this.observing = []; observers.push(this); }
      observe(root, opts) { this.observing.push({ root, opts }); }
      disconnect() { this.observing = []; }
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    chrome: { runtime: { onMessage: { addListener(fn) { onMessage = fn; } }, sendMessage(m) { hints.push(m); return Promise.resolve(); }, lastError: null } }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('content.js'), sandbox, { filename: 'content.js' });

  const ask = () => { let r; onMessage({ type: 'GET_VIDEO_STATE' }, {}, (res) => { r = res; }); return r; };
  const fireTimers = () => { const due = timers.splice(0); for (const t of due) t.fn(); };

  // Populate a large DOM (500 nodes) + playing light-DOM <video>.
  for (let i = 0; i < 500; i++) document.body.appendChild(makeEl('div'));
  const vid = makeEl('video', { src: '/movie.mp4', readyState: 4, videoWidth: 1280, videoHeight: 720 });
  document.body.appendChild(vid);

  assert.equal(ask().state, 'video');
  assert.equal(starWalks, 1, 'initial watch does a single shadow discovery scan');

  // 20 mutation ticks (250 ms) + 10 polls (1.5 s) over 30 seconds -> ZERO full-DOM "*" walks!
  const obs = observers[0];
  for (let i = 0; i < 20; i++) {
    clock.now += 1500;
    obs.fn([{ type: 'attributes', attributeName: 'style', target: document.body, addedNodes: [] }]);
    fireTimers();
    if (i % 2 === 0) assert.equal(ask().state, 'video');
  }
  assert.equal(starWalks, 1, 'repeated 250 ms checks and 1.5 s polls never re-walk document.querySelectorAll("*")');

  // Remove light-DOM video -> audio state.
  document.body.children.pop();
  vid.isConnected = false;
  assert.equal(ask().state, 'audio');
  const walksAfterAudio = starWalks;

  // Dynamically inserted custom player with open shadow root is discovered incrementally via childList MutationRecord (0 full-DOM walks).
  const dynHost = makeEl('div');
  const dynShadow = makeEl('div');
  dynShadow.host = dynHost;
  dynShadow._root = dynShadow;
  const dynVid = makeEl('video', { src: '/shadow.mp4', readyState: 4, videoWidth: 1920, videoHeight: 1080 });
  dynVid._root = dynShadow;
  dynShadow.appendChild(dynVid);
  dynHost.shadowRoot = dynShadow;
  document.body.appendChild(dynHost);

  obs.fn([{ type: 'childList', target: document.body, addedNodes: [dynHost] }]);
  fireTimers();
  assert.equal(starWalks, walksAfterAudio, 'incremental childList shadow discovery avoids full-DOM walk');
  assert.ok(obs.observing.some((o) => o.root === dynShadow), 'new shadow root is observed');
  assert.equal(hints.at(-1)?.state, 'video', 'inserted shadow video pushed video hint');

  // Detach dynHost -> pruned automatically; late attachShadow() on existing host caught by throttled 10 s fallback.
  dynHost.isConnected = false;
  document.body.children.pop();
  assert.equal(ask().state, 'audio');

  const existingHost = document.body.children[0];
  const lateShadow = makeEl('div');
  lateShadow.host = existingHost;
  lateShadow._root = lateShadow;
  const lateVid = makeEl('video', { src: '/late.mp4', readyState: 4, videoWidth: 1280, videoHeight: 720 });
  lateVid._root = lateShadow;
  lateShadow.appendChild(lateVid);
  existingHost.shadowRoot = lateShadow;

  const walksBeforeLate = starWalks;
  clock.now += 2000; // < 10 s fallback throttle
  assert.equal(ask().state, 'audio');
  assert.equal(starWalks, walksBeforeLate, 'no fallback scan before SHADOW_RESCAN_MS');

  clock.now += 9000; // >= 10 s -> single throttled fallback rescan discovers late attachShadow()
  assert.equal(ask().state, 'video');
  assert.equal(starWalks, walksBeforeLate + 1, 'single throttled fallback scan found late shadow root');
});
