// tests/unit/movie-mode.test.mjs — Movie mode (1.5.5, L-01). No browser, no audio device.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(join(root, f), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));
async function drain(n = 40) { for (let i = 0; i < n; i++) await tick(); }
async function until(fn, label, n = 60) {
  for (let i = 0; i < n; i++) { if (fn()) return; await tick(); }
  throw new Error('timed out waiting for ' + label);
}

function fakeTimers() {
  let seq = 1;
  const items = [];
  return {
    setTimeout(fn) { const id = seq++; items.push({ id, fn, kind: 'timeout' }); return id; },
    clearTimeout(id) { const i = items.findIndex((t) => t.id === id); if (i >= 0) items.splice(i, 1); },
    setInterval(fn) { const id = seq++; items.push({ id, fn, kind: 'interval' }); return id; },
    clearInterval(id) { const i = items.findIndex((t) => t.id === id); if (i >= 0) items.splice(i, 1); },
    pending: () => items.length,
    started: () => seq - 1,
    fire() { const due = items.slice(); for (const t of due) { if (t.kind === 'timeout') { const i = items.findIndex((x) => x.id === t.id); if (i >= 0) items.splice(i, 1); } t.fn(); } }
  };
}

// ---------- offscreen.js ----------

function loadOffscreen() {
  const timers = fakeTimers();
  const clock = { now: 1e6 };
  const contexts = [];
  const worklets = [];
  let gumCalls = 0;
  let trackStops = 0;
  let holdGum = false;
  let releaseGum = null;
  let holdModule = false;
  let holdOnContext = 0;
  let holdModuleUrl = null;
  const moduleWaiters = [];
  let failResume = false;
  let hangResume = false;
  const messages = [];
  let listener = null;

  class Gain {
    constructor() { this.gain = { value: 1, setTargetAtTime(v) { this.value = v; }, setValueAtTime(v) { this.value = v; }, cancelScheduledValues() {} }; }
    connect() { return this; }
    disconnect() {}
  }
  class Biquad {
    constructor() {
      this.type = '';
      this.frequency = { value: 0, setTargetAtTime(v) { this.value = v; } };
      this.Q = { value: 0 };
      this.gain = { value: 0, setTargetAtTime(v) { this.value = v; } };
    }
    connect() { return this; }
    disconnect() {}
  }
  class Comp {
    constructor() {
      this.threshold = { value: 0 }; this.knee = { value: 0 }; this.ratio = { value: 0 };
      this.attack = { value: 0 }; this.release = { value: 0 };
    }
    connect() { return this; }
    disconnect() {}
  }
  class Shaper { constructor() { this.curve = null; this.oversample = 'none'; } connect() { return this; } disconnect() {} }
  class Analyser { constructor() { this.fftSize = 0; this.smoothingTimeConstant = 0; } connect() { return this; } getFloatFrequencyData(b) { b.fill(-100); } }
  class Param { constructor(v) { this.value = v; } setValueAtTime(v) { this.value = v; } setTargetAtTime(v) { this.value = v; } cancelScheduledValues() {} }
  class AudioWorkletNode {
    constructor(ctx, name, options) {
      this.context = ctx; this.name = name; this.options = options || null;
      this.port = { onmessage: null };
      const params = new Map();
      this.parameters = {
        get(paramName) {
          if (!params.has(paramName)) params.set(paramName, new Param(0));
          return params.get(paramName);
        }
      };
      worklets.push(this);
    }
    connect() { return this; }
    disconnect() {}
  }
  class AudioContext {
    constructor(opts) {
      this.n = contexts.length + 1;
      this.latencyHint = opts && opts.latencyHint;
      this.baseLatency = this.latencyHint === 'interactive' ? 0.005 : 0.02;
      this.state = 'suspended';
      this.currentTime = 10;
      this.destination = {};
      this.sampleRate = 48000;
      this.audioWorklet = { addModule: async (url) => {
        const wanted = !holdModuleUrl || String(url).includes(holdModuleUrl);
        if (holdModule && this.n === holdOnContext && wanted) await new Promise((r) => moduleWaiters.push(r));
      } };
      this.resume = async () => {
        if (hangResume && this.n > 1) await new Promise(() => {}); // a dead output device never answers
        if (failResume && this.n > 1) throw new Error('resume failed');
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
  function makeStream() {
    const track = { id: 'track-' + gumCalls, readyState: 'live', stop() { this.readyState = 'ended'; trackStops++; }, addEventListener() {} };
    return { id: 'stream-' + gumCalls, track, getTracks: () => [track], getAudioTracks: () => [track] };
  }
  const sandbox = {
    console, Math, Number, Object, Array, Error, String, Boolean, isFinite, Infinity, Float32Array, Promise, Date: { now: () => clock.now },
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    AudioContext, AudioWorkletNode,
    navigator: { mediaDevices: { getUserMedia: () => {
      gumCalls++;
      if (holdGum) return new Promise((r) => { releaseGum = () => r(makeStream()); });
      return Promise.resolve(makeStream());
    } } },
    chrome: { runtime: {
      getURL: (p) => 'chrome-extension://test/' + p,
      sendMessage: (m) => { messages.push(m); return Promise.resolve(); },
      onMessage: { addListener(fn) { listener = fn; } },
      lastError: null
    } }
  };
  vm.createContext(sandbox);
  vm.runInContext(read('filter-modes.js') + '\n' + read('offscreen.js') + `
    globalThis.__movieTest = () => ({
      currentStream, audioCtx, isCapturing, pitchNode, bandLevelerNode, matchNode, lookaheadNode,
      bassNode, hpfNode, filters, guard, autoBalanceWetGain, autoBalanceComp, currentMovieMode, captureGen, pitchHoldTimer, pitchPrimed, pitchWetGain, pitchDryGain, currentParams
    });
    globalThis.__armHold = () => { pitchHoldTimer = setTimeout(() => { globalThis.__holdFired = true; }, 5000); };
    globalThis.__setDynamics = (d) => { currentDynamics = d; };
    globalThis.__setParam = (k, v) => { currentParams[k] = v; };
  `, sandbox, { filename: 'offscreen.js' });
  const realApply = sandbox.applyRoutingState;
  let inBuild = false;
  let premature = 0;
  const realBuild = sandbox.buildAudioGraph;
  sandbox.buildAudioGraph = async function (...args) {
    inBuild = true;
    try { return await realBuild.apply(this, args); }
    finally { inBuild = false; }
  };
  sandbox.applyRoutingState = function (...args) {
    if (inBuild) premature++;
    return realApply.apply(this, args);
  };
  async function releaseModules() {
    holdModule = false;
    holdModuleUrl = null;
    const pending = moduleWaiters.splice(0);
    for (const r of pending) r();
    await drain();
  }
  return {
    sandbox, timers, contexts, worklets, messages, listener, clock,
    premature: () => premature,
    gumCalls: () => gumCalls,
    trackStops: () => trackStops,
    setHoldGum(v) { holdGum = v; },
    releaseGum: () => releaseGum,
    setHoldModule(n) { holdModule = true; holdOnContext = n; holdModuleUrl = null; },
    setHoldDyn(n) { holdModule = true; holdOnContext = n; holdModuleUrl = 'dynamics.worklet'; },
    releaseModules,
    moduleWaiters,
    setFailResume(v) { failResume = v; },
    setHangResume(v) { hangResume = v; },
    state: () => sandbox.__movieTest(),
    async call(type, message) {
      const msg = Object.assign({ type }, message);
      let responded;
      const ret = listener(msg, {}, (res) => { responded = res; });
      await drain();
      return { ret, responded };
    }
  };
}

test('offscreen: playback vs interactive constructors, and the playback literal stays', () => {
  assert.match(read('offscreen.js'), /new AudioContext\(\{ latencyHint: 'playback' \}\)/);
  assert.match(read('offscreen.js'), /new AudioContext\(\{ latencyHint: 'interactive' \}\)/);
  const eng = loadOffscreen();
  const playback = eng.sandbox.makeAudioContext(false);
  const interactive = eng.sandbox.makeAudioContext(true);
  assert.equal(playback.latencyHint, 'playback');
  assert.equal(playback.baseLatency, 0.02);
  assert.equal(interactive.latencyHint, 'interactive');
  assert.equal(interactive.baseLatency, 0.005);
});

test('offscreen: rebuild keeps the stream, closes the old context, and uses params from after the worklet load', async () => {
  const eng = loadOffscreen();
  const started = eng.sandbox.startCapture('sid', { bass: 5, hpf: 30 }, null, false);
  await drain();
  const first = await started;
  assert.equal(first.success, true);
  assert.equal(first.movieMode, false);
  assert.equal(first.latencyHint, 'playback');
  assert.equal(first.baseLatency, 0.02);
  assert.equal(eng.premature(), 0, 'applyRoutingState ran before the graph was installed');
  const stream = eng.state().currentStream;
  const oldCtx = eng.state().audioCtx;
  const oldPitch = eng.state().pitchNode;
  const oldBand = eng.state().bandLevelerNode;
  const oldMatch = eng.state().matchNode;
  const oldLa = eng.state().lookaheadNode;
  const oldHandler = oldPitch.port.onmessage;
  const oldBass = eng.state().bassNode;
  eng.sandbox.__armHold();
  eng.setHoldModule(2);
  const switching = eng.sandbox.setMovieMode(true);
  await until(() => eng.moduleWaiters.length > 0, 'rebuild worklet');
  assert.equal(eng.state().audioCtx, oldCtx, 'the live context was replaced before the new graph was ready');
  eng.sandbox.__setParam('bass', 8);
  eng.sandbox.__setParam('hpf', 40);
  eng.sandbox.__setDynamics({ leveler: 'slow', match: false, limiter: 'fast', ceiling: 'clean' });
  await eng.releaseModules();
  const switched = await switching;
  assert.equal(switched.success, true, switched.error);
  assert.equal(switched.movieMode, true);
  assert.equal(switched.latencyHint, 'interactive');
  assert.equal(eng.state().currentStream, stream);
  assert.equal(eng.gumCalls(), 1);
  assert.equal(eng.trackStops(), 0);
  assert.equal(oldCtx.state, 'closed');
  assert.equal(eng.state().audioCtx.latencyHint, 'interactive');
  assert.equal(eng.state().audioCtx.state, 'running');
  assert.equal(oldPitch.port.onmessage, null);
  assert.equal(oldBand.port.onmessage, null);
  assert.equal(oldMatch.port.onmessage, null);
  assert.equal(oldLa.port.onmessage, null);
  assert.equal(eng.state().pitchHoldTimer, null);
  eng.timers.fire();
  assert.equal(eng.sandbox.__holdFired, undefined);
  assert.equal(eng.premature(), 0);
  assert.equal(eng.state().bassNode.gain.value, 8);
  assert.equal(oldBass.gain.value, 5);
  assert.equal(eng.state().hpfNode.frequency.value, 40);
  assert.equal(eng.state().autoBalanceComp.release.value, 0.6);
  eng.state().pitchNode.port.onmessage({ data: { primed: true } });
  assert.equal(eng.state().pitchPrimed, true);
  oldHandler({ data: { primed: false } });
  assert.equal(eng.state().pitchPrimed, true, 'the retired worklet still changed pitch state');
  const status = await eng.call('GET_AUDIO_STATUS');
  assert.equal(status.responded.movieMode, true);
  assert.equal(status.responded.latencyHint, 'interactive');
  assert.equal(typeof status.responded.baseLatency, 'number');
});

test('offscreen: stop during getUserMedia drops the new stream and never keeps it', async () => {
  const eng = loadOffscreen();
  eng.setHoldGum(true);
  const pending = eng.sandbox.startCapture('sid', {}, null, false);
  await until(() => eng.releaseGum(), 'getUserMedia');
  eng.sandbox.stopCapture();
  eng.releaseGum()();
  const res = await pending;
  assert.equal(res.success, false);
  assert.equal(res.stale, true);
  assert.equal(eng.state().currentStream, null);
  assert.equal(eng.trackStops(), 1);
  assert.equal(eng.state().isCapturing, false);
});

test('offscreen: stop during a rebuild closes the new context and leaves capture stopped', async () => {
  const eng = loadOffscreen();
  const started = await eng.sandbox.startCapture('sid', {}, null, false);
  assert.equal(started.success, true);
  eng.setHoldModule(2);
  const switching = eng.sandbox.setMovieMode(true);
  await until(() => eng.moduleWaiters.length > 0, 'rebuild');
  eng.sandbox.stopCapture();
  await eng.releaseModules();
  const res = await switching;
  assert.equal(res.success, false);
  assert.equal(res.stale, true);
  assert.equal(eng.state().isCapturing, false);
  assert.equal(eng.state().currentStream, null);
  assert.equal(eng.contexts[0].state, 'closed');
  assert.equal(eng.contexts[1].state, 'closed');
});

test('offscreen: a start queued behind a rebuild does not run after stop', async () => {
  const eng = loadOffscreen();
  const started = await eng.sandbox.startCapture('sid', {}, null, false);
  assert.equal(started.success, true);
  eng.setHoldModule(2);
  const switching = eng.sandbox.setMovieMode(true);
  await until(() => eng.moduleWaiters.length > 0, 'rebuild');
  const queued = eng.sandbox.startCapture('sid-2', {}, null, true);
  eng.sandbox.stopCapture();
  await eng.releaseModules();
  const switchRes = await switching;
  const startRes = await queued;
  assert.equal(switchRes.success, false);
  assert.equal(switchRes.stale, true);
  assert.equal(startRes.success, false);
  assert.equal(startRes.stale, true);
  assert.equal(eng.state().isCapturing, false);
  assert.equal(eng.state().currentStream, null);
});

test('offscreen: a pitch change during the dynamics worklet load is on the installed node', async () => {
  const eng = loadOffscreen();
  eng.setHoldDyn(1);
  const started = eng.sandbox.startCapture('sid', { semitones: 0 }, null, false);
  await until(() => eng.moduleWaiters.length > 0, 'dynamics worklet');
  eng.sandbox.__setParam('semitones', 7);
  await eng.releaseModules();
  const res = await started;
  assert.equal(res.success, true, res.error);
  const pitch = eng.state().pitchNode;
  assert.ok(pitch);
  assert.equal(pitch.parameters.get('semitones').value, 7);
  assert.equal(pitch.parameters.get('semitones'), pitch.parameters.get('semitones'));
});

test('offscreen: a failed rebuild keeps the old context running', async () => {
  const eng = loadOffscreen();
  const started = await eng.sandbox.startCapture('sid', {}, null, true);
  assert.equal(started.movieMode, true);
  assert.equal(started.latencyHint, 'interactive');
  const oldCtx = eng.state().audioCtx;
  const stream = eng.state().currentStream;
  eng.setFailResume(true);
  const res = await eng.sandbox.setMovieMode(false);
  assert.equal(res.success, false);
  assert.match(res.error, /resume failed/);
  assert.equal(eng.state().audioCtx, oldCtx);
  assert.equal(oldCtx.state, 'running');
  assert.equal(eng.state().isCapturing, true);
  assert.equal(eng.state().currentStream, stream);
  assert.equal(eng.trackStops(), 0);
  assert.equal(eng.state().currentMovieMode, true);
  assert.equal(eng.contexts[1].state, 'closed');
});

test('offscreen: SET_ENGINE_MOVIE_MODE is ignored unless it targets the offscreen document', async () => {
  const eng = loadOffscreen();
  const ignored = await eng.call('SET_ENGINE_MOVIE_MODE', { movieMode: true });
  assert.equal(ignored.ret, false);
  assert.equal(eng.state().currentMovieMode, false);
  const accepted = eng.listener({ type: 'SET_ENGINE_MOVIE_MODE', target: 'offscreen', movieMode: true }, {}, () => {});
  assert.equal(accepted, true);
});

// ---------- background.js ----------

function pick(bag, keys) {
  if (keys == null) return { ...bag };
  const names = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
  const out = {};
  for (const k of names) if (k in bag) out[k] = bag[k];
  return out;
}

function loadBackground() {
  const timers = fakeTimers();
  const clock = { now: 1e6 };
  const local = {};
  const session = {};
  const log = [];            // what happened in which order: page questions, frame looks, the engine's page
  let sessionWrites = 0;
  let localWrites = 0;
  let frames = {};           // frameId -> what filmInFrame returns there; a missing id refuses, as Chrome does
  let onUpdated = null;
  let onRemoved = null;
  let onWindowRemoved = null;
  // owner: the capture session the engine runs for (1.5.13); a STOP naming another session leaves it alone, as offscreen.js does.
  const engine = { starts: [], sets: [], stops: 0, stopMsgs: [], broadcasts: [], capturing: false, movieMode: false, nextStart: null, nextSet: null, holdStart: false, holdStop: false, holdStatusAfter: 0,
    owner: null, refuseStop: false, silentStop: false, closeFails: false, closes: 0 };
  const badge = { text: '', color: null, title: '', history: [], colorHistory: [], titleHistory: [] };
  const sidePanelOpens = [];
  const windowCreates = [];
  const windowRemoves = [];
  let sidePanelFail = false;
  let windowRemoveFail = false;
  let onCommand = null;
  let streamError = null;
  const startHolds = [];
  const stopHolds = [];
  const statusHolds = [];
  let statusCalls = 0;
  let sessionSetHoldsLeft = 0;
  const sessionSetHolds = [];
  let localGetHoldsLeft = 0;
  const localGetHolds = [];
  let holdStream = false;
  const streamHolds = [];
  let holdProbe = false;
  const probeHolds = [];
  let offscreenOpen = false;
  let streamSerial = 0;
  const tabs = [{ id: 7, url: 'https://example.com/audio', title: 'Audio tab', active: true, audible: true, windowId: 1 }];
  const videoByTab = new Map();
  let onMessage = null;
  let ops = 0;
  const area = (bag) => ({
    get: (keys) => {
      const reply = () => Promise.resolve(pick(bag, keys));
      if (bag === local && localGetHoldsLeft > 0) {
        localGetHoldsLeft--;
        return new Promise((resolve) => localGetHolds.push(() => resolve(reply())));
      }
      return reply();
    },
    set: (obj) => {
      if (bag === session) sessionWrites++;
      if (bag === local) localWrites++;
      const apply = () => { Object.assign(bag, obj); return Promise.resolve(); };
      if (bag === session && sessionSetHoldsLeft > 0) {
        sessionSetHoldsLeft--;
        return new Promise((resolve) => sessionSetHolds.push(() => resolve(apply())));
      }
      return apply();
    },
    remove: (keys) => { for (const k of [].concat(keys)) delete bag[k]; return Promise.resolve(); }
  });
  function ackStart(msg) {
    engine.capturing = engine.owner === (msg.sessionId ?? null); // a start that a later Stop made stale does not capture
    engine.movieMode = !!msg.movieMode;
    return { success: true, movieMode: engine.movieMode, latencyHint: engine.movieMode ? 'interactive' : 'playback', baseLatency: engine.movieMode ? 0.005 : 0.02 };
  }
  const chrome = {
    runtime: {
      lastError: null,
      getURL: (p) => 'chrome-extension://id/' + p,
      getContexts: async () => (offscreenOpen ? [{ documentUrl: 'chrome-extension://id/offscreen.html' }] : []),
      onMessage: { addListener(fn) { onMessage = fn; } },
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
      sendMessage(msg, cb) {
        const finish = (res) => { if (typeof cb === 'function') cb(res); return res; };
        if (msg && msg.target === 'offscreen') {
          if (msg.type === 'GET_AUDIO_STATUS') {
            statusCalls++;
            const snap = { isCapturing: engine.capturing, movieMode: engine.movieMode, sessionId: engine.owner ?? null, latencyHint: engine.movieMode ? 'interactive' : 'playback', baseLatency: engine.capturing ? (engine.movieMode ? 0.005 : 0.02) : null };
            if (engine.holdStatusAfter && statusCalls >= engine.holdStatusAfter) {
              return new Promise((resolve) => { statusHolds.push(() => { finish(snap); resolve(snap); }); });
            }
            return Promise.resolve(finish(snap));
          }
          if (msg.type === 'START_AUDIO_CAPTURE') {
            engine.starts.push(msg);
            engine.owner = msg.sessionId ?? null;
            if (engine.holdStart) return new Promise((resolve) => { startHolds.push((res) => { const out = res === undefined ? ackStart(msg) : res; finish(out); resolve(out); }); });
            const out = engine.nextStart ? engine.nextStart(msg) : ackStart(msg);
            return Promise.resolve(finish(out));
          }
          if (msg.type === 'SET_ENGINE_MOVIE_MODE') {
            engine.sets.push(msg);
            const out = engine.nextSet ? engine.nextSet(msg) : { success: true, movieMode: !!msg.movieMode, latencyHint: msg.movieMode ? 'interactive' : 'playback', baseLatency: 0.005 };
            if (out && out.success === true && typeof out.movieMode === 'boolean') engine.movieMode = out.movieMode;
            return Promise.resolve(finish(out));
          }
          if (msg.type === 'STOP_AUDIO_CAPTURE') {
            engine.stopMsgs.push(msg);
            if (msg.sessionId != null && msg.sessionId !== engine.owner) return Promise.resolve(finish({ success: true, stopped: false, isCapturing: engine.capturing }));
            if (engine.refuseStop) return Promise.resolve(finish({ success: false, error: 'synthetic refusal' }));
            engine.stops++;
            engine.owner = null;
            if (engine.silentStop) { engine.capturing = false; return Promise.resolve(finish(null)); }
            if (engine.holdStop) return new Promise((resolve) => { stopHolds.push(() => { engine.capturing = false; finish({ success: true }); resolve({ success: true }); }); });
            engine.capturing = false;
            return Promise.resolve(finish({ success: true }));
          }
          return Promise.resolve(finish(null));
        }
        engine.broadcasts.push(msg);
        return Promise.resolve();
      }
    },
    storage: { local: area(local), session: area(session) },
    action: { onClicked: { addListener() {} }, setPopup: async () => {}, getPopup: async () => 'popup.html',
      setBadgeText: async ({ text }) => { badge.text = text; badge.history.push(text); },
      setBadgeBackgroundColor: async ({ color }) => { badge.color = color; badge.colorHistory.push(color); },
      setTitle: async ({ title }) => { badge.title = title; badge.titleHistory.push(title); } },
    sidePanel: { setPanelBehavior: async () => {}, open: (arg) => {
      sidePanelOpens.push(arg);
      return sidePanelFail ? Promise.reject(new Error('sidePanel unavailable')) : Promise.resolve();
    } },
    tabs: {
      onRemoved: { addListener(fn) { onRemoved = fn; } },
      onUpdated: { addListener(fn) { onUpdated = fn; } },
      query: async () => tabs.map((t) => ({ ...t })),
      get: async (id) => tabs.find((t) => t.id === id) || null,
      sendMessage(tabId, msg, cb) {
        if (msg && msg.type === 'GET_VIDEO_STATE') {
          log.push('page');
          const reply = () => { if (typeof cb === 'function') cb(videoByTab.get(tabId) || { state: 'audio', videoWidth: 0, videoHeight: 0 }); };
          if (holdProbe) { probeHolds.push(reply); return Promise.resolve(); }
          reply();
          return Promise.resolve();
        }
        if (typeof cb === 'function') cb(null);
        return Promise.resolve();
      }
    },
    commands: { onCommand: { addListener(fn) { onCommand = fn; } } },
    tabCapture: { getMediaStreamId: () => {
      streamSerial++;
      if (streamError) { const e = streamError; streamError = null; return Promise.reject(new Error(e)); }
      if (holdStream) return new Promise((r) => streamHolds.push(() => r('stream-' + streamSerial)));
      return Promise.resolve('stream-' + streamSerial);
    } },
    offscreen: {
      createDocument: async () => { log.push('engine page'); offscreenOpen = true; },
      closeDocument: async () => { if (engine.closeFails) throw new Error('synthetic close failure'); engine.closes++; offscreenOpen = false; engine.capturing = false; engine.owner = null; }
    },
    scripting: { executeScript: async ({ target, func, args }) => {
      if (!func) return [];
      const ids = target.allFrames ? Object.keys(frames).map(Number) : target.frameIds;
      log.push(target.allFrames ? 'all frames' : `frame ${ids.join()}`);
      for (const id of ids) if (!(id in frames)) throw new Error(`No frame with id ${id} in tab with id ${target.tabId}.`);
      return ids.map((frameId) => ({ frameId, result: typeof frames[frameId] === 'function' ? frames[frameId](args[0]) : frames[frameId] }));
    } },
    windows: {
      onRemoved: { addListener(fn) { onWindowRemoved = fn; } },
      get: async (id) => ({ id, type: id === 1 ? 'normal' : 'popup' }),
      getLastFocused: async () => ({ id: 1 }),
      create: async (opts) => { const w = { id: 2 + windowCreates.length, opts }; windowCreates.push(w); return w; },
      update: async () => {},
      remove: async (id) => { windowRemoves.push(id); if (windowRemoveFail) throw new Error('window already closed'); }
    }
  };
  const sandbox = {
    console, Math, Number, Object, Array, Error, String, Boolean, Date: { now: () => clock.now }, Promise, isFinite, Infinity, Map, Set,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    chrome
  };
  vm.createContext(sandbox);
  vm.runInContext(read('background.js') + `
    globalThis.__movieTest = () => ({
      capturedTabId, capturedTabTitle, bgCaptureGen, movieWatchTimer, movieStateHydrated, fallbackWindowId,
      reinjectedTabs: [...reinjectedTabs.entries()],
      frameWatch: { ...frameWatch },
      movieState: {
        captureSessionId: movieState.captureSessionId, tabId: movieState.tabId,
        effective: movieState.effective, override: movieState.override,
        detected: movieState.detected, audioSince: movieState.audioSince
      }
    });
    globalThis.__markReinjected = (tabId, count = 1) => { reinjectedTabs.set(tabId, count); };
    globalThis.__resetHydration = (next) => {
      movieStateHydrated = false;
      movieStateHydrating = null;
      capturedTabId = null;
      capturedTabTitle = null;
      if (next && typeof next === 'object') {
        movieState = {
          captureSessionId: next.captureSessionId || 0,
          tabId: next.tabId ?? null,
          effective: !!next.effective,
          override: next.override === true ? true : next.override === false ? false : null,
          detected: !!next.detected,
          audioSince: next.audioSince || 0
        };
      }
    };
  `, sandbox, { filename: 'background.js' });
  const origEnq = sandbox.enqueueMovieOp;
  sandbox.enqueueMovieOp = (fn) => { ops++; return origEnq(fn); };
  function send(message, sender = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no response for ' + message.type)), 3000);
      const ret = onMessage(message, sender, (res) => { clearTimeout(timer); resolve(res); });
      if (ret !== true) { clearTimeout(timer); resolve({ returned: ret }); }
    });
  }
  return {
    sandbox, timers, engine, local, session, tabs, videoByTab, send, onMessage, badge, clock, log,
    sidePanelOpens, windowCreates, windowRemoves,
    setSidePanelFail(v) { sidePanelFail = v; },
    setWindowRemoveFail(v) { windowRemoveFail = v; },
    tabUpdated: (tabId, change) => onUpdated(tabId, change),
    tabRemoved: (tabId) => onRemoved(tabId),
    windowRemoved: (winId) => onWindowRemoved(winId),
    setFrames(v) { frames = v; },
    sessionWrites: () => sessionWrites,
    localWrites: () => localWrites,
    statusCalls: () => statusCalls,
    command: (name, tab) => onCommand(name, tab),
    failNextStream(message) { streamError = message; },
    ops: () => ops,
    startHolds, stopHolds, streamHolds, probeHolds, statusHolds, sessionSetHolds, localGetHolds,
    holdNextSessionSet() { sessionSetHoldsLeft++; },
    holdNextLocalGet() { localGetHoldsLeft++; },
    setOffscreen(v) { offscreenOpen = v; },
    setHoldStream(v) { holdStream = v; },
    setHoldProbe(v) { holdProbe = v; },
    state: () => JSON.parse(JSON.stringify(sandbox.__movieTest())),
    async ready() { await drain(); }
  };
}

async function capture(bg, tabId = 7) {
  const res = await bg.send({ type: 'START_CAPTURE_FOR_TAB', tabId });
  assert.equal(res.success, true, res.error);
  bg.sandbox.stopMovieWatchTimer();
  return res;
}
const snap = (bg) => bg.state().movieState;

test('background: a missing engine acknowledgement does not commit capture or the manual choice', async () => {
  for (const bad of [null, {}, { success: true }]) {
    const bg = loadBackground();
    await bg.ready();
    const armed = await bg.send({ type: 'SET_MOVIE_MODE', movieMode: true });
    assert.equal(armed.success, true);
    assert.equal(armed.movieOverride, true);
    assert.equal(snap(bg).captureSessionId, 0);
    bg.engine.nextStart = () => bad;
    const res = await bg.send({ type: 'START_CAPTURE_FOR_TAB', tabId: 7 });
    assert.equal(res.success, false);
    assert.equal(bg.state().capturedTabId, null);
    assert.equal(snap(bg).override, true);
    assert.equal(snap(bg).effective, true);
    assert.equal(snap(bg).captureSessionId, 0);
    assert.equal(bg.local.capturedTabId, undefined);
  }
});

test('background: Stop during stream acquisition, the queue, prior-tab cleanup, the probe, or engine startup never commits', async () => {
  // getMediaStreamId
  {
    const bg = loadBackground();
    await bg.ready();
    await bg.send({ type: 'SET_MOVIE_MODE', movieMode: true });
    bg.setHoldStream(true);
    const pending = bg.send({ type: 'START_CAPTURE_FOR_TAB', tabId: 7 });
    await until(() => bg.streamHolds.length === 1, 'stream id');
    const stopped = await bg.send({ type: 'STOP_CAPTURE' });
    assert.equal(stopped.movieOverride, null);
    bg.streamHolds.shift()();
    const res = await pending;
    assert.equal(res.success, false);
    assert.equal(bg.engine.starts.length, 0);
    assert.equal(bg.state().capturedTabId, null);
    assert.equal(snap(bg).override, null);
  }
  // waiting in movieOpQueue
  {
    const bg = loadBackground();
    await bg.ready();
    let release;
    bg.sandbox.enqueueMovieOp(() => new Promise((r) => { release = r; }));
    const pending = bg.send({ type: 'START_CAPTURE_FOR_TAB', tabId: 7 });
    await until(() => bg.ops() >= 2, 'start queued');
    await bg.send({ type: 'STOP_CAPTURE' });
    release();
    const res = await pending;
    assert.equal(res.success, false);
    assert.equal(bg.engine.starts.length, 0);
    assert.equal(bg.state().capturedTabId, null);
  }
  // prior-capture cleanup
  {
    const bg = loadBackground();
    await bg.ready();
    await capture(bg, 7);
    assert.equal(bg.engine.starts.length, 1);
    bg.tabs.push({ id: 8, url: 'https://example.com/other', title: 'Other', active: false, audible: false, windowId: 1 });
    bg.engine.holdStop = true;
    const pending = bg.send({ type: 'START_CAPTURE_FOR_TAB', tabId: 8 });
    await until(() => bg.stopHolds.length === 1, 'prior stop');
    const stopping = bg.send({ type: 'STOP_CAPTURE' });
    await until(() => bg.stopHolds.length === 2, 'external stop');
    bg.stopHolds.splice(0).forEach((fn) => fn());
    const stopped = await stopping;
    const res = await pending;
    assert.equal(stopped.success, true);
    assert.equal(res.success, false);
    assert.equal(bg.engine.starts.length, 1);
    assert.equal(bg.state().capturedTabId, null);
    assert.equal(snap(bg).override, null);
  }
  // probe
  {
    const bg = loadBackground();
    await bg.ready();
    await bg.send({ type: 'SET_MOVIE_MODE', movieMode: false });
    bg.setHoldProbe(true);
    const pending = bg.send({ type: 'START_CAPTURE_FOR_TAB', tabId: 7 });
    await until(() => bg.probeHolds.length === 1, 'probe');
    await bg.send({ type: 'STOP_CAPTURE' });
    bg.probeHolds.shift()();
    const res = await pending;
    assert.equal(res.success, false);
    assert.equal(bg.engine.starts.length, 0);
    assert.equal(bg.state().capturedTabId, null);
    assert.equal(snap(bg).override, null);
  }
  // engine already starting when Stop lands
  {
    const bg = loadBackground();
    await bg.ready();
    await bg.send({ type: 'SET_MOVIE_MODE', movieMode: true });
    bg.engine.holdStart = true;
    const pending = bg.send({ type: 'START_CAPTURE_FOR_TAB', tabId: 7 });
    await until(() => bg.startHolds.length === 1, 'engine start');
    await bg.send({ type: 'STOP_CAPTURE' });
    bg.startHolds.shift()();
    const res = await pending;
    assert.equal(res.success, false);
    assert.match(res.error, /stopped during startup|cancelled/);
    assert.equal(bg.state().capturedTabId, null);
    assert.equal(snap(bg).override, null);
    assert.ok(bg.engine.stops >= 1);
  }
});

test('background: an automatic switch queued behind a manual choice does not override it', async () => {
  const bg = loadBackground();
  await bg.ready();
  await capture(bg, 7);
  assert.equal(snap(bg).override, null);
  assert.equal(snap(bg).effective, false);
  let release;
  const before = bg.ops();
  bg.sandbox.enqueueMovieOp(() => new Promise((r) => { release = r; }));
  const manual = bg.send({ type: 'SET_MOVIE_MODE', movieMode: false });
  await until(() => bg.ops() >= before + 2, 'manual queued');
  bg.videoByTab.set(7, { state: 'video', videoWidth: 640, videoHeight: 360 });
  const polled = bg.sandbox.pollCapturedTabVideo();
  await until(() => bg.ops() >= before + 3, 'poll queued');
  release();
  const manualRes = await manual;
  await polled;
  assert.equal(manualRes.success, true);
  assert.equal(manualRes.movieOverride, false);
  assert.equal(snap(bg).override, false);
  assert.equal(snap(bg).effective, false);
  assert.equal(snap(bg).detected, true);
  assert.deepEqual(bg.engine.sets.map((m) => m.movieMode), [false]);
});

test('background: a failed engine switch does not commit the manual choice or an automatic change', async () => {
  const bg = loadBackground();
  await bg.ready();
  await capture(bg, 7);
  bg.engine.nextSet = () => ({ success: true });
  const manual = await bg.send({ type: 'SET_MOVIE_MODE', movieMode: true });
  assert.equal(manual.success, false);
  assert.equal(snap(bg).override, null);
  assert.equal(snap(bg).effective, false);
  bg.engine.nextSet = () => null;
  bg.videoByTab.set(7, { state: 'video', videoWidth: 320, videoHeight: 180 });
  await bg.sandbox.pollCapturedTabVideo();
  assert.equal(snap(bg).detected, true);
  assert.equal(snap(bg).effective, false);
  assert.equal(snap(bg).override, null);
  bg.engine.nextSet = () => ({});
  await bg.sandbox.pollCapturedTabVideo();
  assert.equal(snap(bg).effective, false);
});

test('background: wake recovery with no UI restores the tab, reconciles the engine, and restarts the watcher', async () => {
  const bg = loadBackground();
  await bg.ready();
  assert.equal(bg.state().capturedTabId, null);
  bg.local.capturedTabId = 5;
  bg.local.isAudioCapturing = true;
  bg.session.movieState = { captureSessionId: 12345, tabId: 5, effective: false, override: true, detected: false, audioSince: 0 };
  bg.tabs.push({ id: 5, url: 'https://example.com/video', title: 'Video', active: true, audible: true, windowId: 1 });
  bg.videoByTab.set(5, { state: 'unknown' });
  bg.setOffscreen(true);
  bg.engine.capturing = true;
  bg.engine.movieMode = false;
  bg.sandbox.__resetHydration();
  await bg.sandbox.recoverCaptureSessionOnWake();
  assert.equal(bg.state().capturedTabId, 5);
  assert.equal(snap(bg).override, true);
  assert.equal(snap(bg).tabId, 5);
  assert.equal(snap(bg).effective, true);
  assert.notEqual(bg.state().movieWatchTimer, null);
  assert.deepEqual(bg.engine.sets.map((m) => m.movieMode), [true]);
  const state = await bg.send({ type: 'GET_STATE' });
  assert.equal(state.isCapturing, true);
  assert.equal(state.movieMode, true);
  assert.equal(state.movieOverride, true);
  assert.equal(state.movieModeSource, 'manual');
});

test('background: Stop during the startup storage writes does not leave capture on', async () => {
  const bg = loadBackground();
  await bg.ready();
  bg.holdNextSessionSet();
  const pending = bg.send({ type: 'START_CAPTURE_FOR_TAB', tabId: 7 });
  await until(() => bg.sessionSetHolds.length === 1, 'session save');
  const stopped = await bg.send({ type: 'STOP_CAPTURE' });
  assert.equal(stopped.success, true);
  bg.sessionSetHolds.shift()();
  const res = await pending;
  assert.equal(res.success, false);
  assert.match(res.error, /Capture stopped during startup/);
  assert.equal(bg.local.isAudioCapturing, false);
  assert.equal(bg.local.capturedTabId, null);
  assert.equal(bg.state().capturedTabId, null);
  assert.equal(bg.state().movieWatchTimer, null);
  assert.equal(snap(bg).captureSessionId, 0);
  assert.equal(bg.engine.broadcasts.some((m) => m && m.type === 'AUDIO_STATE_CHANGED' && m.isCapturing === true), false);
});

test('background: Stop during wake recovery does not resurrect the session', async () => {
  const bg = loadBackground();
  await bg.ready();
  bg.local.capturedTabId = 5;
  bg.local.isAudioCapturing = true;
  bg.session.movieState = { captureSessionId: 12345, tabId: 5, effective: true, override: null, detected: true, audioSince: 0 };
  bg.tabs.push({ id: 5, url: 'https://example.com/video', title: 'Video', active: true, audible: true, windowId: 1 });
  bg.setOffscreen(true);
  bg.engine.capturing = true;
  bg.engine.movieMode = true;
  bg.engine.holdStatusAfter = 1;
  bg.sandbox.__resetHydration();
  const pending = bg.sandbox.recoverCaptureSessionOnWake();
  await until(() => bg.statusHolds.length === 1, 'wake status');
  const stopped = await bg.send({ type: 'STOP_CAPTURE' });
  assert.equal(stopped.success, true);
  assert.equal(snap(bg).captureSessionId, 0);
  bg.statusHolds.shift()();
  await pending;
  assert.equal(snap(bg).captureSessionId, 0);
  assert.equal(bg.state().movieWatchTimer, null);
  assert.equal(bg.state().capturedTabId, null);
});

test('background: Stop during a wake save cannot leave the recovered session for the next wake', async () => {
  const bg = loadBackground();
  await bg.ready();
  bg.local.capturedTabId = 5;
  bg.local.isAudioCapturing = true;
  bg.session.movieState = { captureSessionId: 12345, tabId: 5, effective: true, override: true, detected: false, audioSince: 0 };
  bg.tabs.push({ id: 5, url: 'https://example.com/video', title: 'Video', active: true, audible: true, windowId: 1 });
  bg.setOffscreen(true);
  bg.engine.capturing = true;
  bg.engine.movieMode = true;
  bg.sandbox.__resetHydration();
  bg.holdNextSessionSet();
  const pending = bg.sandbox.recoverCaptureSessionOnWake();
  await until(() => bg.sessionSetHolds.length === 1, 'wake save');
  const stopped = await bg.send({ type: 'STOP_CAPTURE' });
  assert.equal(stopped.success, true);
  assert.equal(stopped.movieMode, false);
  assert.equal(stopped.movieOverride, null);
  assert.equal(bg.session.movieState.captureSessionId, 0);
  bg.sessionSetHolds.shift()();
  await pending;
  assert.equal(bg.session.movieState.captureSessionId, 0);
  assert.equal(bg.session.movieState.override, null);
  assert.equal(bg.session.movieState.effective, false);
  bg.sandbox.__resetHydration({ captureSessionId: 999, tabId: 5, effective: true, override: true, detected: true, audioSince: 4 });
  const state = await bg.send({ type: 'GET_STATE' });
  assert.equal(state.isCapturing, false);
  assert.equal(state.movieMode, false);
  assert.equal(state.movieOverride, null);
  assert.equal(state.movieModeSource, 'auto');
  assert.equal(bg.session.movieState.captureSessionId, 0);
});

// ---------- capture lifecycle (1.5.13) ----------

test('background (1.5.13): a second Start that fails while the first commits never leaves the engine on with storage off', async () => {
  const bg = loadBackground();
  await bg.ready();
  bg.holdNextSessionSet();
  const first = bg.send({ type: 'START_CAPTURE_FOR_TAB', tabId: 7 });
  await until(() => bg.sessionSetHolds.length === 1, 'first start committing');
  assert.equal(bg.engine.capturing, true, 'the engine is already running for the first start');
  // A second click on the same tab: Chrome refuses a second stream while the first one is live.
  bg.failNextStream('Cannot capture a tab with an active stream.');
  const second = await bg.send({ type: 'START_CAPTURE_FOR_TAB', tabId: 7 });
  assert.equal(second.success, false);
  bg.sessionSetHolds.shift()();
  const res = await first;
  bg.sandbox.stopMovieWatchTimer();
  assert.equal(res.success, true, res.error);
  // Engine and storage agree: on, for tab 7, with one session.
  assert.equal(bg.engine.capturing, true);
  assert.equal(bg.local.isAudioCapturing, true);
  assert.equal(bg.local.capturedTabId, 7);
  assert.equal(bg.state().capturedTabId, 7);
  assert.equal(snap(bg).captureSessionId, bg.engine.owner);
  assert.equal(bg.badge.text, 'ON');
});

test('background (1.5.13): a newer Start that gets its stream supersedes the committing one, which stops only its own session', async () => {
  const bg = loadBackground();
  await bg.ready();
  bg.tabs.push({ id: 8, url: 'https://example.com/other', title: 'Other', active: false, audible: true, windowId: 1 });
  bg.holdNextSessionSet();
  const first = bg.send({ type: 'START_CAPTURE_FOR_TAB', tabId: 7 });
  await until(() => bg.sessionSetHolds.length === 1, 'first start committing');
  const firstSession = bg.engine.owner;
  const second = bg.send({ type: 'START_CAPTURE_FOR_TAB', tabId: 8 });
  await until(() => bg.ops() >= 2, 'second start queued');
  bg.sessionSetHolds.shift()();
  const [a, b] = [await first, await second];
  bg.sandbox.stopMovieWatchTimer();
  assert.equal(a.success, false);
  assert.match(a.error, /stopped during startup/);
  assert.equal(b.success, true, b.error);
  // The abandoned start stopped its engine by its own session; nothing stopped the newer one.
  const scoped = bg.engine.stopMsgs.filter((m) => m.sessionId != null);
  assert.deepEqual(scoped.map((m) => m.sessionId), [firstSession]);
  assert.equal(bg.engine.stopMsgs.filter((m) => m.sessionId == null).length, 0);
  assert.equal(bg.engine.starts.length, 2);
  assert.notEqual(bg.engine.owner, firstSession);
  assert.equal(bg.engine.capturing, true);
  assert.equal(bg.local.isAudioCapturing, true);
  assert.equal(bg.local.capturedTabId, 8);
  assert.equal(bg.state().capturedTabId, 8);
  // A late stop for the abandoned session leaves the newer capture alone.
  await bg.sandbox.sendOffscreen({ type: 'STOP_AUDIO_CAPTURE', sessionId: firstSession });
  assert.equal(bg.engine.capturing, true);
});

test('background (1.5.13): Stop reports success only when the engine confirms; otherwise capture stays on everywhere', async () => {
  const bg = loadBackground();
  await bg.ready();
  await capture(bg, 7);
  assert.equal(bg.badge.text, 'ON');
  // The engine refuses (or never acknowledges) and keeps playing, and the document cannot be closed either.
  bg.engine.refuseStop = true;
  bg.engine.closeFails = true;
  const refused = await bg.send({ type: 'STOP_CAPTURE' });
  assert.equal(refused.success, false);
  assert.equal(refused.isCapturing, true);
  assert.match(refused.error, /did not confirm/);
  assert.equal(bg.engine.capturing, true);
  assert.equal(bg.local.isAudioCapturing, true, 'storage must not say off while the engine plays');
  assert.equal(bg.local.capturedTabId, 7);
  assert.equal(bg.state().capturedTabId, 7);
  assert.equal(bg.badge.text, 'ON');
  // Still refused, but closing the offscreen document ends the capture: that is a confirmed stop.
  bg.engine.closeFails = false;
  const closed = await bg.send({ type: 'STOP_CAPTURE' });
  assert.equal(closed.success, true);
  assert.equal(bg.engine.closes, 1);
  assert.equal(bg.engine.capturing, false);
  assert.equal(bg.local.isAudioCapturing, false);
  assert.equal(bg.badge.text, '');
  // No acknowledgement at all, but the engine's own status shows it stopped: also confirmed.
  bg.engine.refuseStop = false;
  await capture(bg, 7);
  bg.engine.silentStop = true;
  const silent = await bg.send({ type: 'STOP_CAPTURE' });
  assert.equal(silent.success, true);
  assert.equal(bg.engine.capturing, false);
  assert.equal(bg.local.isAudioCapturing, false);
  assert.equal(bg.engine.closes, 1, 'no close needed when the status confirms');
});

test('background (1.5.13): toolbar badge shows ON while capturing, clears on stop, and flashes ! when Alt+E fails', async () => {
  const bg = loadBackground();
  await bg.ready();
  assert.equal(bg.badge.text, '');
  bg.failNextStream('Extension has not been invoked for the current page.');
  await bg.command('toggle-eq');
  assert.equal(bg.badge.text, '!');
  assert.equal(bg.state().capturedTabId, null);
  bg.timers.fire(); // the alert's time runs out
  assert.equal(bg.badge.text, '');
  await bg.command('toggle-eq'); // now it works
  bg.sandbox.stopMovieWatchTimer();
  assert.equal(bg.state().capturedTabId, 7);
  assert.equal(bg.badge.text, 'ON');
  await bg.command('toggle-eq');
  assert.equal(bg.state().capturedTabId, null);
  assert.equal(bg.badge.text, '');
});

test('offscreen (1.5.13): a stop naming an old session leaves a newer capture running; Look-ahead asks for true peak', async () => {
  const eng = loadOffscreen();
  const a = await eng.call('START_AUDIO_CAPTURE', { target: 'offscreen', streamId: 's1', params: {}, movieMode: false, sessionId: 101 });
  await drain();
  assert.equal(a.responded.success, true);
  const b = await eng.call('START_AUDIO_CAPTURE', { target: 'offscreen', streamId: 's2', params: {}, movieMode: false, sessionId: 202 });
  await drain();
  assert.equal(b.responded.success, true);
  const stale = await eng.call('STOP_AUDIO_CAPTURE', { target: 'offscreen', sessionId: 101 });
  assert.equal(stale.responded.stopped, false);
  assert.equal(eng.state().isCapturing, true);
  const status = await eng.call('GET_AUDIO_STATUS', { target: 'offscreen' });
  assert.equal(status.responded.sessionId, 202);
  const own = await eng.call('STOP_AUDIO_CAPTURE', { target: 'offscreen', sessionId: 202 });
  assert.equal(own.responded.stopped, true);
  assert.equal(own.responded.isCapturing, false);
  assert.equal(eng.state().isCapturing, false);
  // The user's Stop names no session and stops whatever runs.
  await eng.call('START_AUDIO_CAPTURE', { target: 'offscreen', streamId: 's3', params: {}, movieMode: false, sessionId: 303 });
  await drain();
  const user = await eng.call('STOP_AUDIO_CAPTURE', { target: 'offscreen' });
  assert.equal(user.responded.stopped, true);
  assert.equal(eng.state().isCapturing, false);
  const la = eng.worklets.filter((w) => w.name === 'lookahead-limiter');
  assert.ok(la.length >= 1 && la.every((w) => w.options?.processorOptions?.truePeak === true));
  assert.ok(eng.worklets.filter((w) => w.name === 'band-leveler').every((w) => !w.options?.processorOptions));
});

// ---------- content.js ----------

function loadContent({ host = 'example.test' } = {}) {
  const timers = fakeTimers();
  const clock = { now: 1e6 };
  const hints = [];
  const styles = new Map();
  const listeners = [];
  const observers = [];
  let onMessage = null;
  function nodeInRoot(root, node) {
    let cur = node;
    while (cur) {
      if (cur === root) return true;
      cur = cur.parentElement || null;
    }
    return false;
  }
  function notifyStyle(el) {
    const rec = { type: 'attributes', attributeName: 'style', target: el, addedNodes: [], removedNodes: [] };
    for (const obs of observers) {
      if (obs.observing.some((o) => nodeInRoot(o.root, el))) obs.fn([rec]);
    }
  }
  function makeEl(tag, props = {}) {
    const el = {
      tagName: tag.toUpperCase(), nodeType: 1, isConnected: true, parentElement: null, children: [],
      shadowRoot: null, src: '', currentSrc: '', srcObject: null, videoWidth: 0, videoHeight: 0,
      readyState: 0, muted: false, loop: false, controls: false, duration: NaN, paused: true, ended: false,
      volume: 1, playbackRate: 1, rect: { width: 200, height: 120, top: 0, left: 0, right: 200, bottom: 120 },
      querySelector(sel) { const found = this.querySelectorAll(sel); return found[0] || null; },
      querySelectorAll(sel) { return queryAll(this, sel); },
      getBoundingClientRect() { return this.rect; },
      getRootNode() { return this._root || document; },
      appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
    };
    const styleBag = {};
    Object.defineProperty(el, 'style', {
      configurable: true,
      enumerable: true,
      value: new Proxy(styleBag, {
        get: (target, prop) => target[prop],
        set(target, prop, value) {
          target[prop] = value;
          if (prop === 'display' || prop === 'visibility' || prop === 'opacity') {
            const prev = styles.get(el) || { display: 'block', visibility: 'visible', opacity: '1' };
            styles.set(el, Object.assign({}, prev, { [prop]: String(value) }));
          }
          notifyStyle(el);
          return true;
        }
      })
    });
    Object.assign(el, props);
    return el;
  }
  function queryAll(root, sel, shadow = true) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children || []) {
        const tag = (c.tagName || '').toLowerCase();
        if (sel === '*' || sel === tag) out.push(c);
        if (sel === 'source[src]' && tag === 'source' && c.src) out.push(c);
        walk(c);
        if (shadow && c.shadowRoot) walk(c.shadowRoot);
      }
    };
    walk(root);
    return out;
  }
  const document = {
    title: 'Fixture', pictureInPictureElement: null, fullscreenElement: null, children: [],
    addEventListener(type, fn, opts) { listeners.push({ type, fn, opts }); },
    querySelector(sel) { return queryAll(document.documentElement, sel)[0] || null; },
    querySelectorAll(sel) { return queryAll(document.documentElement, sel); },
    getElementsByTagName(tag) { return queryAll(document.documentElement, tag, false); }
  };
  document.documentElement = makeEl('html');
  document.body = makeEl('body');
  document.documentElement.appendChild(document.body);
  document.documentElement._root = document;
  document.body._root = document;
  const sandbox = {
    console, Math, Number, Object, Array, Error, String, Boolean, Promise, isFinite, WeakSet, Date: { now: () => clock.now },
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    document, window: null, location: { hostname: host, href: `http://${host}/page` },
    MutationObserver: class {
      constructor(fn) { this.fn = fn; this.observing = []; observers.push(this); }
      observe(root, options) { this.observing.push({ root, options }); }
      disconnect() { this.observing = []; }
    },
    getComputedStyle: (el) => styles.get(el) || { display: 'block', visibility: 'visible', opacity: '1' },
    chrome: { runtime: { onMessage: { addListener(fn) { onMessage = fn; } }, sendMessage(msg) { hints.push(msg); return Promise.resolve(); }, lastError: null } }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('content.js'), sandbox, { filename: 'content.js' });
  function ask() {
    let res;
    const ret = onMessage({ type: 'GET_VIDEO_STATE' }, {}, (r) => { res = r; });
    assert.equal(ret, true);
    return res;
  }
  function reset() {
    document.body.children = [];
    document.pictureInPictureElement = null;
    document.fullscreenElement = null;
    styles.clear();
  }
  function add(parent, tag, props) {
    const el = makeEl(tag, props);
    el._root = parent && parent._root && parent._root !== document ? parent._root : (parent && parent.host ? parent : document);
    parent.appendChild(el);
    return el;
  }
  // A change somewhere in the page that says nothing about a <video>.
  const change = () => notifyStyle(document.body);
  return { sandbox, document, styles, listeners, hints, timers, observers, ask, reset, add, makeEl, change, clock };
}

test('content: audio-only pages, a silent video file, and hidden video are audio', () => {
  const page = loadContent();
  page.add(page.document.body, 'audio', { paused: false, src: '/tone.wav' });
  assert.equal(page.ask().state, 'audio');
  page.reset();
  page.add(page.document.body, 'video', { src: '/tone.wav', readyState: 1, videoWidth: 0, videoHeight: 0, rect: { width: 640, height: 360, top: 0, left: 0, right: 640, bottom: 360 } });
  assert.deepEqual(JSON.parse(JSON.stringify(page.ask())), { state: 'audio', videoWidth: 0, videoHeight: 0 });
  page.reset();
  const fs = page.add(page.document.body, 'video', { src: '/clip.mp4', readyState: 2, videoWidth: 0, videoHeight: 0, rect: { width: 640, height: 360, top: 0, left: 0, right: 640, bottom: 360 } });
  page.document.fullscreenElement = fs;
  assert.equal(page.ask().state, 'audio');
  page.document.fullscreenElement = null;
  const wrap = page.add(page.document.body, 'div');
  page.styles.set(wrap, { display: 'block', visibility: 'visible', opacity: '0' });
  page.add(wrap, 'video', { src: '/clip.mp4', readyState: 4, videoWidth: 1280, videoHeight: 720, rect: { width: 640, height: 360, top: 0, left: 0, right: 640, bottom: 360 } });
  assert.equal(page.ask().state, 'audio');
  page.reset();
  const hidden = page.add(page.document.body, 'div');
  page.styles.set(hidden, { display: 'none', visibility: 'visible', opacity: '1' });
  page.add(hidden, 'video', { src: '/clip.mp4', readyState: 4, videoWidth: 320, videoHeight: 180, rect: { width: 320, height: 180, top: 0, left: 0, right: 320, bottom: 180 } });
  assert.equal(page.ask().state, 'audio');
  page.reset();
  const vis = page.add(page.document.body, 'div');
  page.styles.set(vis, { display: 'block', visibility: 'hidden', opacity: '1' });
  page.add(vis, 'video', { src: '/clip.mp4', readyState: 4, videoWidth: 320, videoHeight: 180, rect: { width: 320, height: 180, top: 0, left: 0, right: 320, bottom: 180 } });
  assert.equal(page.ask().state, 'audio');
});

test('content: a visible, paused, or picture-in-picture video counts, and an unloaded one is unknown', () => {
  const page = loadContent();
  page.add(page.document.body, 'video', { src: '/clip.mp4', readyState: 4, paused: true, videoWidth: 640, videoHeight: 360, rect: { width: 640, height: 360, top: 0, left: 0, right: 640, bottom: 360 } });
  assert.deepEqual(JSON.parse(JSON.stringify(page.ask())), { state: 'video', videoWidth: 640, videoHeight: 360 });
  page.reset();
  const pip = page.makeEl('video', { src: '/clip.mp4', readyState: 4, videoWidth: 320, videoHeight: 180, rect: { width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10 } });
  page.document.pictureInPictureElement = pip;
  assert.deepEqual(JSON.parse(JSON.stringify(page.ask())), { state: 'video', videoWidth: 320, videoHeight: 180 });
  page.reset();
  page.add(page.document.body, 'video', { src: '/clip.mp4', readyState: 0, videoWidth: 0, videoHeight: 0, rect: { width: 640, height: 360, top: 0, left: 0, right: 640, bottom: 360 } });
  assert.deepEqual(JSON.parse(JSON.stringify(page.ask())), { state: 'unknown', videoWidth: 0, videoHeight: 0 });
  page.reset();
  const loading = page.add(page.document.body, 'video', { src: '/clip.mp4', readyState: 0, videoWidth: 0, videoHeight: 0 });
  page.document.fullscreenElement = loading;
  assert.equal(page.ask().state, 'unknown');
  const hintListeners = page.listeners.filter((l) => l.type === 'loadedmetadata' && l.opts && l.opts.capture === true && l.opts.passive === true);
  assert.equal(hintListeners.length, 1);
});

test('content: hiding an ancestor and a change inside an open shadow root both push an audio hint', () => {
  const visible = { src: '/clip.mp4', readyState: 4, videoWidth: 640, videoHeight: 360, rect: { width: 640, height: 360, top: 0, left: 0, right: 640, bottom: 360 } };
  {
    const page = loadContent();
    assert.equal(page.observers.length, 0, 'the page is watched before the worker has asked (1.5.14)');
    page.ask();
    const obs = page.observers[0];
    assert.ok(obs, 'no video observer');
    const doc = obs.observing.find((o) => o.root === page.document.documentElement);
    assert.ok(doc);
    assert.equal(doc.options.subtree, true);
    assert.equal(doc.options.childList, true);
    assert.equal(doc.options.attributes, true);
    assert.equal([].map.call(doc.options.attributeFilter, String).join(','), 'style,class,hidden,src');
    const wrap = page.add(page.document.body, 'div');
    page.add(wrap, 'video', visible);
    assert.equal(page.ask().state, 'video');
    wrap.style.display = 'none';
    page.timers.fire();
    const hint = page.hints.at(-1);
    assert.equal(hint && hint.type, 'VIDEO_STATE_HINT');
    assert.equal(hint.state, 'audio');
  }
  {
    const page = loadContent();
    const host = page.add(page.document.body, 'div');
    const shadow = page.makeEl('div');
    shadow.host = host;
    shadow._root = shadow;
    shadow.parentElement = null;
    host.shadowRoot = shadow;
    page.add(shadow, 'video', visible);
    assert.equal(page.ask().state, 'video');
    const obs = page.observers[0];
    assert.ok(obs.observing.some((o) => o.root === shadow), 'open shadow root was not observed');
    shadow.children[0].style.display = 'none';
    page.timers.fire();
    const hint = page.hints.at(-1);
    assert.equal(hint && hint.type, 'VIDEO_STATE_HINT');
    assert.equal(hint.state, 'audio');
  }
});

test("offscreen (1.5.6, L-02): pitchTarget, applyRoutingToGraph, and applyRoutingState lock Pitch off in Movie mode while keeping saved semitones", async () => {
  const eng = loadOffscreen();
  const started = await eng.sandbox.startCapture("sid-pitch", { semitones: 6, stageBypass: { pitch: false } }, null, true);
  assert.equal(started.success, true);
  assert.equal(started.movieMode, true);
  assert.equal(started.pitchLockedByMovie, true);
  assert.equal(started.effectivePitch, 0);
  assert.equal(started.effectivePitchBypassed, true);
  assert.equal(started.effectiveSemitones, 0);
  assert.equal(eng.state().currentParams.semitones, 6);
  assert.equal(eng.state().currentParams.stageBypass.pitch, false);
  assert.equal(eng.sandbox.pitchTarget(true), 0);
  assert.equal(eng.sandbox.pitchTarget(false), 6);
  assert.equal(eng.state().pitchNode.parameters.get("semitones").value, 0);
  assert.equal(eng.state().pitchWetGain.gain.value, 0);
  assert.equal(eng.state().pitchDryGain.gain.value, 1);

  // Even if the pitch worklet posts { primed: true } while Movie mode is active, applyRoutingState passes movieMode: currentMovieMode so wet stays 0.
  eng.state().pitchNode.port.onmessage({ data: { primed: true } });
  assert.equal(eng.state().pitchWetGain.gain.value, 0);
  assert.equal(eng.state().pitchDryGain.gain.value, 1);

  // Live UPDATE_AUDIO_PARAMS while Movie mode is true updates saved semitones (-4) but keeps worklet target at 0 and wetGain at 0.
  const upd = await eng.call("UPDATE_AUDIO_PARAMS", { params: { semitones: -4, stageBypass: { pitch: false } } });
  assert.equal(upd.responded.success, true);
  assert.equal(upd.responded.effectivePitchBypassed, true);
  assert.equal(upd.responded.effectiveSemitones, 0);
  assert.equal(eng.state().currentParams.semitones, -4);
  assert.equal(eng.state().pitchNode.parameters.get("semitones").value, 0);
  assert.equal(eng.state().pitchWetGain.gain.value, 0);
  assert.equal(eng.state().pitchDryGain.gain.value, 1);

  // Direct applyRoutingToGraph call with movieMode: true and semitones: 3 forces pitchWetGain: 0, pitchDryGain: 1.
  const mockWet = { gain: { value: 1 } };
  const mockDry = { gain: { value: 0 } };
  eng.sandbox.applyRoutingToGraph({ bypassed: false, pitchBypassed: false, movieMode: true, semitones: 3, pitchWetGain: mockWet, pitchDryGain: mockDry });
  assert.equal(mockWet.gain.value, 0);
  assert.equal(mockDry.gain.value, 1);

  // Switching setMovieMode(false) rebuilds the playback graph and restores the saved -4 st shift on the new pitchNode.
  const exited = await eng.sandbox.setMovieMode(false);
  assert.equal(exited.success, true);
  assert.equal(exited.movieMode, false);
  assert.equal(exited.pitchLockedByMovie, false);
  assert.equal(exited.effectivePitch, -4);
  assert.equal(exited.effectivePitchBypassed, false);
  assert.equal(exited.effectiveSemitones, -4);
  assert.equal(eng.state().pitchNode.parameters.get("semitones").value, -4);
  eng.state().pitchNode.port.onmessage({ data: { primed: true } });
  assert.equal(eng.state().pitchWetGain.gain.value, 1);
  assert.equal(eng.state().pitchDryGain.gain.value, 0);
});

// ---------- 1.5.14: films in frames, the watch, the debounce, a dead output ----------

const SIZE = (width, height) => ({ rect: { width, height, top: 0, left: 0, right: width, bottom: height } });
const FILM = { src: '/film.mp4', readyState: 4, videoWidth: 1280, videoHeight: 720, currentTime: 5, ...SIZE(640, 360) };
const plain = (v) => JSON.parse(JSON.stringify(v));

test('content (1.5.14): a page is watched only while the worker asks, and a change on a page without video costs nothing', () => {
  const page = loadContent();
  let walks = 0;
  const all = page.document.querySelectorAll.bind(page.document);
  page.document.querySelectorAll = (sel) => { if (sel === '*') walks++; return all(sel); };
  // The EQ is off, or on another tab: nobody asks.
  page.change();
  for (const type of ['play', 'loadedmetadata', 'fullscreenchange']) page.listeners.find((l) => l.type === type).fn();
  assert.equal(page.observers.length, 0);
  assert.equal(page.timers.pending(), 0);
  assert.equal(walks, 0);
  assert.equal(page.hints.length, 0);
  // Asked: watched. Without a <video> on the page a change needs no look.
  assert.equal(page.ask().state, 'audio');
  assert.equal(page.observers[0].observing.length, 1);
  walks = 0;
  for (let i = 0; i < 50; i++) page.change();
  assert.equal(walks, 0);
  assert.equal(page.timers.pending(), 0);
  // The questions stop: the first change 5 s later ends the watch, and the next question starts it again.
  page.clock.now += 5000;
  page.change();
  assert.equal(page.observers[0].observing.length, 0);
  page.ask();
  assert.equal(page.observers.at(-1).observing.length, 1);
});

test('content (1.5.14): a page that never stops changing still gets its look, and says only what the worker does not know', () => {
  const page = loadContent();
  const film = page.add(page.document.body, 'video', FILM);
  assert.equal(page.ask().state, 'video');
  film.style.display = 'none';
  const started = page.timers.started();
  for (let i = 0; i < 20; i++) page.change(); // a progress bar, every few milliseconds
  assert.equal(page.timers.started(), started, 'a change started the wait again');
  page.timers.fire();
  assert.deepEqual(page.hints.map((h) => h.state), ['audio']);
  // Back again, but the worker's own question comes first: nothing left to say.
  film.style.display = 'block';
  assert.equal(page.ask().state, 'video');
  page.timers.fire();
  assert.equal(page.hints.length, 1);
});

test('content (1.5.14): player-sized frames are reported when the page shows no picture of its own, never on Tidal', () => {
  const page = loadContent();
  const player = page.add(page.document.body, 'iframe', SIZE(960, 540));
  page.add(page.document.body, 'iframe', SIZE(300, 250)); // an advertisement
  assert.deepEqual(plain(page.ask()), { state: 'audio', videoWidth: 0, videoHeight: 0, frames: 1 });
  page.styles.set(player, { display: 'block', visibility: 'hidden', opacity: '1' });
  assert.deepEqual(plain(page.ask()), { state: 'audio', videoWidth: 0, videoHeight: 0 });
  page.styles.clear();
  page.add(page.document.body, 'video', { src: '/teaser.mp4', readyState: 0, ...SIZE(640, 360) }); // never loads
  assert.deepEqual(plain(page.ask()), { state: 'unknown', videoWidth: 0, videoHeight: 0, frames: 1 });
  page.add(page.document.body, 'video', FILM);
  assert.deepEqual(plain(page.ask()), { state: 'video', videoWidth: 1280, videoHeight: 720 });
  const tidal = loadContent({ host: 'listen.tidal.com' });
  tidal.add(tidal.document.body, 'iframe', SIZE(960, 540));
  assert.deepEqual(plain(tidal.ask()), { state: 'audio', videoWidth: 0, videoHeight: 0 });
});

test('content (1.5.14): a video nobody started, or one that has run out, is not the film while music plays beside it', () => {
  const beside = (video, audio) => {
    const page = loadContent();
    if (audio) page.add(page.document.body, 'audio', { src: '/song.mp3', paused: false, ...audio });
    page.add(page.document.body, 'video', { ...FILM, ...video });
    return page.ask().state;
  };
  assert.equal(beside({ currentTime: 0 }, {}), 'audio', 'a loaded trailer beside music');
  assert.equal(beside({ currentTime: 90, ended: true }, {}), 'audio', 'a finished trailer beside music');
  assert.equal(beside({ currentTime: 12 }, {}), 'video', 'a paused film stays a film');
  assert.equal(beside({ currentTime: 0, paused: false }, {}), 'video', 'a starting film');
  assert.equal(beside({ currentTime: 0 }, { muted: true }), 'video', 'nothing else is heard');
  assert.equal(beside({ currentTime: 0 }, null), 'video', 'a film waiting at 0:00 is ready before it starts');
});

// filmInFrame as Chrome runs it: only its own source, inside a frame.
function inFrame(media, { known = false, top = false } = {}) {
  const bg = read('background.js');
  const source = bg.slice(bg.indexOf('function filmInFrame('), bg.indexOf('\nfunction askPage('));
  const window = {};
  window.top = top ? window : {};
  const list = media.map(({ w = 640, h = 360, ...m }) => ({
    tagName: 'VIDEO', nodeType: 1, paused: false, ended: false, muted: false, volume: 1, currentTime: 5, readyState: 4, currentSrc: 'blob:x',
    videoWidth: 1280, videoHeight: 720, parentElement: null, getRootNode: () => ({}), getBoundingClientRect: () => ({ width: w, height: h }), ...m
  }));
  const ctx = vm.createContext({
    window, document: { querySelectorAll: (sel) => (sel === '*' ? [] : list) },
    getComputedStyle: (el) => ({ display: 'block', visibility: 'visible', opacity: '1', ...el.css })
  });
  return plain(vm.runInContext(`(${source})(${known})`, ctx));
}

test('background (1.5.14): inside a frame a film is a picture of player size, on show, with its sound on', () => {
  const film = { videoWidth: 1280, videoHeight: 720, started: true };
  assert.deepEqual(inFrame([{}]), { film, loading: false, heard: true });
  assert.equal(inFrame([{ muted: true }]).film, null, 'a muted advertisement');
  assert.equal(inFrame([{ volume: 0 }]).film, null);
  assert.equal(inFrame([{ w: 300, h: 169 }]).film, null, 'a small one');
  assert.equal(inFrame([{ css: { visibility: 'hidden' } }]).film, null);
  assert.equal(inFrame([{ css: { opacity: '0' } }]).film, null);
  assert.equal(inFrame([{ videoWidth: 0, videoHeight: 0 }]).film, null, 'sound without a picture');
  assert.deepEqual(inFrame([{ muted: true }], { known: true }).film, film, 'the known film, muted for a moment');
  assert.equal(inFrame([{ paused: true, currentTime: 0 }]).film.started, false);
  assert.deepEqual(inFrame([{ paused: true, currentTime: 0 }, {}]).film, film, 'the one that is running wins');
  assert.equal(inFrame([{ videoWidth: 0, videoHeight: 0, readyState: 0 }], { known: true }).loading, true, 'the next episode is loading');
  assert.deepEqual(inFrame([{}], { top: true }), { film: null, loading: false, heard: true }, 'content.js answers for the page itself');
});

const inside = { film: { videoWidth: 1280, videoHeight: 720, started: true }, loading: false, heard: true };
const nothing = { film: null, loading: false, heard: false };

test('background (1.5.14): a film in an embedded player starts in Movie mode, and from then on only its frame is asked', async () => {
  const bg = loadBackground();
  await bg.ready();
  const asked = [];
  bg.videoByTab.set(7, { state: 'audio', videoWidth: 0, videoHeight: 0, frames: 2 });
  bg.setFrames({ 0: nothing, 11: nothing, 12: (known) => { asked.push(known); return inside; } });
  await capture(bg, 7);
  assert.equal(bg.engine.starts[0].movieMode, true);
  assert.equal(snap(bg).detected, true);
  const look = async () => { bg.log.length = 0; bg.clock.now += 1500; await bg.sandbox.pollCapturedTabVideo(); return bg.log.slice(); };
  assert.deepEqual(await look(), ['page', 'frame 12']);
  assert.deepEqual(asked, [false, true], 'the known frame is asked as the known one');
  // The next episode loads in the same frame: nothing changes meanwhile.
  bg.setFrames({ 0: nothing, 12: { film: null, loading: true, heard: false } });
  assert.deepEqual(await look(), ['page', 'frame 12']);
  assert.equal(snap(bg).audioSince, 0);
  // The player is put into a new frame: the old one refuses, and the same look finds the new one.
  bg.setFrames({ 0: nothing, 31: inside });
  assert.deepEqual(await look(), ['page', 'frame 12', 'all frames']);
  assert.deepEqual(await look(), ['page', 'frame 31']);
  assert.equal(snap(bg).detected, true);
  assert.equal(bg.engine.sets.length, 0, 'the engine was never switched');
  // The player is gone.
  bg.setFrames({ 0: nothing });
  await look();
  await look();
  assert.equal(snap(bg).detected, false);
  assert.deepEqual(bg.engine.sets.map((m) => m.movieMode), [false]);
});

test('background (1.5.14): frames are searched often after a change, every 6 s otherwise, and never without need', async () => {
  const bg = loadBackground();
  await bg.ready();
  bg.videoByTab.set(7, { state: 'audio', videoWidth: 0, videoHeight: 0, frames: 1 });
  bg.setFrames({ 0: nothing, 9: nothing });
  await capture(bg, 7);
  const searches = async (looks) => {
    bg.log.length = 0;
    for (let i = 0; i < looks; i++) { bg.clock.now += 1500; await bg.sandbox.pollCapturedTabVideo(); }
    return bg.log.filter((e) => e === 'all frames').length;
  };
  assert.equal(await searches(6), 6, 'with every look at first');
  bg.clock.now += 15000;
  assert.equal(await searches(12), 3, 'then every 6 s');
  // The tab starts to sound: the film may have begun.
  bg.tabUpdated(7, { audible: true });
  await drain();
  assert.equal(await searches(2), 2);
  bg.clock.now += 15000;
  await searches(1);
  // Another player-sized frame appears.
  bg.videoByTab.set(7, { state: 'audio', videoWidth: 0, videoHeight: 0, frames: 2 });
  assert.equal(await searches(1), 1);
  // MOVIE was set by hand: what the frames hold decides nothing.
  await bg.send({ type: 'SET_MOVIE_MODE', movieMode: false });
  assert.equal(await searches(4), 0);
  // Back to automatic asks at once, and finds the film.
  bg.setFrames({ 0: nothing, 9: inside });
  const auto = await bg.send({ type: 'SET_MOVIE_MODE', resetAuto: true });
  assert.equal(auto.movieMode, true);
  // No player-sized frame on the page (Tidal, most music pages): none is ever looked into.
  const quiet = loadBackground();
  await quiet.ready();
  await capture(quiet, 7);
  for (let i = 0; i < 8; i++) { quiet.clock.now += 1500; await quiet.sandbox.pollCapturedTabVideo(); }
  assert.deepEqual([...new Set(quiet.log)], ['page', 'engine page']);
});

test('background (1.5.14): a film in a frame that has not been started counts only while nothing else is heard', async () => {
  const waiting = { film: { ...inside.film, started: false }, loading: false, heard: false };
  for (const [music, want] of [[false, true], [true, false]]) {
    const bg = loadBackground();
    await bg.ready();
    bg.videoByTab.set(7, { state: 'audio', videoWidth: 0, videoHeight: 0, frames: 1 });
    bg.setFrames({ 0: { ...nothing, heard: music }, 5: waiting });
    await capture(bg, 7);
    assert.equal(bg.engine.starts[0].movieMode, want, `music beside it: ${music}`);
  }
});

test('background (1.5.14): the picture must be gone for a while; two readings in one moment change nothing', async () => {
  const bg = loadBackground();
  await bg.ready();
  const picture = { state: 'video', videoWidth: 1280, videoHeight: 720 };
  const gone = { state: 'audio', videoWidth: 0, videoHeight: 0 };
  bg.videoByTab.set(7, picture);
  await capture(bg, 7);
  assert.equal(snap(bg).effective, true);
  // The player swaps its <video> between episodes; the title and the status change in the same moment.
  bg.videoByTab.set(7, gone);
  bg.tabUpdated(7, { title: 'Episode 2' });
  bg.tabUpdated(7, { status: 'complete' });
  await drain();
  assert.equal(snap(bg).detected, true);
  bg.clock.now += 900;
  bg.videoByTab.set(7, picture);
  await bg.sandbox.pollCapturedTabVideo();
  assert.equal(snap(bg).audioSince, 0);
  assert.equal(bg.engine.sets.length, 0, 'the engine was switched for a moment without a picture');
  // Gone for good: the next regular look, 1.5 s after the first, switches.
  bg.videoByTab.set(7, gone);
  await bg.sandbox.pollCapturedTabVideo();
  bg.clock.now += 1500;
  await bg.sandbox.pollCapturedTabVideo();
  assert.equal(snap(bg).detected, false);
  assert.deepEqual(bg.engine.sets.map((m) => m.movieMode), [false]);
  // A look that changes nothing writes nothing.
  const writes = bg.sessionWrites();
  for (let i = 0; i < 5; i++) { bg.clock.now += 1500; await bg.sandbox.pollCapturedTabVideo(); }
  assert.equal(bg.sessionWrites(), writes);
});

test('background (1.5.14): the first look runs while the engine page opens, so a slow tab still starts in the right mode', async () => {
  const bg = loadBackground();
  await bg.ready();
  bg.videoByTab.set(7, { state: 'video', videoWidth: 640, videoHeight: 360 });
  bg.setHoldProbe(true);
  const starting = bg.send({ type: 'START_CAPTURE_FOR_TAB', tabId: 7 });
  await until(() => bg.log.includes('engine page'), 'engine page');
  await drain();
  assert.deepEqual(bg.log.slice(0, 2), ['page', 'engine page']);
  assert.equal(bg.engine.starts.length, 0, 'the engine waits for the answer');
  bg.probeHolds.shift()();
  const res = await starting;
  bg.sandbox.stopMovieWatchTimer();
  assert.equal(res.success, true, res.error);
  assert.equal(bg.engine.starts[0].movieMode, true);
});

test('offscreen (1.5.14): an output that stops by itself is replaced after a second, on the same stream and in the same mode', async () => {
  const eng = loadOffscreen();
  await eng.sandbox.startCapture('sid', { bass: 7 }, null, true);
  const { audioCtx: dead, currentStream: stream } = eng.state();
  assert.equal(eng.timers.pending(), 0);
  dead.state = 'suspended';
  dead.onerror();
  dead.onstatechange(); // Chrome sends both: one replacement
  assert.equal(eng.timers.pending(), 1);
  eng.timers.fire();
  await drain();
  const now = eng.state();
  assert.notEqual(now.audioCtx, dead);
  assert.equal(now.audioCtx.state, 'running');
  assert.equal(now.audioCtx.latencyHint, 'interactive');
  assert.equal(now.currentStream, stream);
  assert.equal(now.isCapturing, true);
  assert.equal(now.bassNode.gain.value, 7);
  assert.equal(dead.state, 'closed');
  assert.equal(eng.gumCalls(), 1);
  assert.equal(eng.timers.pending(), 0);
  assert.deepEqual(eng.messages, []);
  // The replaced context can say what it likes.
  dead.state = 'suspended';
  dead.onstatechange();
  assert.equal(eng.timers.pending(), 0);
});

test('offscreen (1.5.14): Chrome\'s own interruption, a recovery and a Stop are left alone', async () => {
  const eng = loadOffscreen();
  await eng.sandbox.startCapture('sid', {}, null, false);
  const ctx = eng.state().audioCtx;
  ctx.state = 'interrupted'; // for instance the lid was closed: Chrome runs it again by itself
  ctx.onstatechange();
  assert.equal(eng.timers.pending(), 0);
  ctx.state = 'suspended';
  ctx.onstatechange();
  ctx.state = 'running'; // back within the second
  eng.timers.fire();
  await drain();
  assert.equal(eng.state().audioCtx, ctx);
  assert.equal(eng.contexts.length, 1);
  ctx.state = 'suspended';
  ctx.onstatechange();
  assert.equal(eng.timers.pending(), 1);
  eng.sandbox.stopCapture();
  assert.equal(eng.timers.pending(), 0, 'a stopped engine must not come back');
  assert.equal(eng.state().isCapturing, false);
});

test('offscreen (1.5.14): after three failed tries the capture ends and says so, and a later start works', async () => {
  for (const kind of ['refuses', 'never answers', 'dies again each time']) {
    const eng = loadOffscreen();
    await eng.sandbox.startCapture('sid', {}, null, true);
    if (kind === 'refuses') eng.setFailResume(true);
    if (kind === 'never answers') eng.setHangResume(true);
    const die = () => { const c = eng.state().audioCtx; c.state = 'suspended'; c.onstatechange(); };
    die();
    for (let i = 1; i <= 3; i++) {
      assert.equal(eng.state().isCapturing, true, `${kind}, before try ${i}`);
      assert.equal(eng.timers.pending(), 1, `${kind}, try ${i}`);
      eng.timers.fire();
      await drain();
      if (kind === 'never answers') { eng.timers.fire(); await drain(); } // the 5 s limit
      if (kind === 'dies again each time') die();
    }
    assert.equal(eng.state().isCapturing, false, kind);
    assert.equal(eng.trackStops(), 1, 'the tab gets its own sound back');
    assert.deepEqual(eng.messages.map((m) => m.type), ['CAPTURE_ENDED'], kind);
    assert.equal(eng.timers.pending(), 0, kind);
    eng.setFailResume(false);
    eng.setHangResume(false);
    const again = await eng.sandbox.startCapture('sid-2', {}, null, true);
    assert.equal(again.success, true, `${kind}: ${again.error}`);
    die();
    eng.timers.fire(); await drain();
    assert.equal(eng.state().audioCtx?.state, 'running', 'a fresh capture gets its own recovery attempts');
  }
  // Well for a while in between: the count starts again.
  const eng = loadOffscreen();
  await eng.sandbox.startCapture('sid', {}, null, false);
  for (let i = 0; i < 6; i++) {
    const c = eng.state().audioCtx;
    c.state = 'suspended';
    c.onstatechange();
    eng.timers.fire();
    await drain();
    eng.clock.now += 60000;
  }
  assert.equal(eng.state().isCapturing, true);
  assert.deepEqual(eng.messages, []);
});

test('Guard and filters follow the current graph, AUTO, stage bypass and worklet failure', async () => {
  const eng = loadOffscreen();
  const p = { hpf: 75, hpfSlope: 24, bass: 24, bassShape: 'tight', autoBalance: true };
  await eng.sandbox.startCapture('sid', p, { bassGuard: true }, false);
  const check = (expected) => {
    const { guard, autoBalanceWetGain } = eng.state();
    assert.equal(guard.bass.parameters.get('active').value, expected);
    assert.equal(guard.voice.parameters.get('active').value, expected);
    assert.equal(guard.voiceGain.gain.value, expected);
    assert.equal(guard.wet.gain.value, expected);
    assert.equal(guard.dry.gain.value, 1 - expected);
    if (expected) assert.equal(autoBalanceWetGain.gain.value, 0);
  };
  const first = eng.state().guard;
  check(1);
  await eng.sandbox.setMovieMode(true);
  first.bass.onprocessorerror();
  check(1);
  const { filters, bassNode, guard } = eng.state();
  assert.equal(filters.steep.gain.value, 1);
  assert.equal(filters.pair[1].frequency.value, 75);
  assert.equal(bassNode.gain.value, 12);
  assert.equal(filters.second.gain.value, 12);
  await eng.call('UPDATE_PARAMS', { params: { stageBypass: { hpf: true, bass: true }, autoBalance: false } });
  check(0);
  assert.equal(filters.steep.gain.value, 0);
  assert.equal(eng.state().hpfNode.frequency.value, 20);
  assert.equal(bassNode.gain.value + filters.second.gain.value, 0);
  await eng.call('UPDATE_PARAMS', { params: { stageBypass: {}, autoBalance: true, bassShape: 'deep' } });
  check(1);
  assert.equal(bassNode.frequency.value, 80);
  assert.equal(bassNode.gain.value, 24);
  assert.equal(filters.second.gain.value, 0);
  guard.voice.onprocessorerror();
  check(0);
  assert.equal(eng.state().autoBalanceWetGain.gain.value, 1);
});

test('startup recovers an output suspended while the worklet was loading', async () => {
  const eng = loadOffscreen();
  eng.setHoldDyn(1);
  const starting = eng.sandbox.startCapture('sid', {}, null, true);
  await drain();
  const dead = eng.contexts[0];
  dead.state = 'suspended';
  await eng.releaseModules();
  assert.equal((await starting).success, true);
  assert.equal(eng.timers.pending(), 1);
  eng.timers.fire();
  await drain();
  assert.equal(dead.state, 'closed');
  assert.equal(eng.state().audioCtx.state, 'running');
  assert.equal(eng.state().audioCtx.latencyHint, 'interactive');
  assert.equal(eng.gumCalls(), 1);
  assert.equal(eng.timers.pending(), 0);
});

test('an idle embedded trailer gives up Movie mode when music starts in another frame', async () => {
  for (const started of [false, true]) {
    const bg = loadBackground();
    await bg.ready();
    const page = { ...nothing };
    const trailer = { ...nothing, film: { ...inside.film, started } };
    bg.videoByTab.set(7, { state: 'audio', frames: 1 });
    bg.setFrames({ 0: page, 5: trailer });
    await capture(bg, 7);
    assert.equal(snap(bg).effective, true);
    trailer.film.started = false;
    page.heard = true;
    bg.tabUpdated(7, { audible: true });
    await drain();
    for (let i = 0; i < 4; i++) {
      bg.clock.now += 1500;
      await bg.sandbox.pollCapturedTabVideo();
    }
    assert.equal(snap(bg).effective, false);
  }
});

// ---------- Release A: MV3 runtime & lifecycle hardening ----------

test('background: handleSetMovieMode after offscreen death clears dead session instead of failing', async () => {
  const bg = loadBackground();
  await bg.ready();
  await capture(bg, 7);
  assert.ok(snap(bg).captureSessionId > 0);
  // Offscreen document dies while worker stays awake: captureSessionId is still non-zero in memory.
  bg.setOffscreen(false);
  bg.engine.capturing = false;
  const toggled = await bg.send({ type: 'SET_MOVIE_MODE', toggle: true });
  assert.equal(toggled.success, true, toggled.error);
  assert.equal(snap(bg).captureSessionId, 0);
  assert.equal(bg.state().capturedTabId, null);
  assert.equal(toggled.movieMode, true);
  assert.equal(toggled.movieOverride, true);
  // Explicit off/auto while idle still work cleanly.
  const off = await bg.send({ type: 'SET_MOVIE_MODE', movieMode: false });
  assert.equal(off.success, true);
  assert.equal(off.movieOverride, false);
});

test('background: getActualCaptureStatus clears stale storage capturedTabId on restart and skips clean writes', async () => {
  const bg = loadBackground();
  await bg.ready();
  // Clean storage: checking status must not write.
  const writesBefore = bg.localWrites();
  const idle = await bg.sandbox.getActualCaptureStatus();
  assert.equal(idle.isCapturing, false);
  assert.equal(bg.localWrites(), writesBefore);
  // Simulate Chrome restart: in-memory capturedTabId is null, offscreen is closed, storage still has stale tab id.
  bg.local.capturedTabId = 42;
  bg.local.isAudioCapturing = true;
  const afterRestart = await bg.sandbox.getActualCaptureStatus();
  assert.equal(afterRestart.isCapturing, false);
  assert.equal(bg.local.capturedTabId, null);
  assert.equal(bg.local.isAudioCapturing, false);
  assert.equal(bg.localWrites(), writesBefore + 1);
  // Second check now sees clean { capturedTabId: null, isAudioCapturing: false } and skips writing.
  await bg.sandbox.getActualCaptureStatus();
  assert.equal(bg.localWrites(), writesBefore + 1);
});

test('background: setCaptureBadge deduplicates identical states and resets cache after flashBadgeAlert', async () => {
  const bg = loadBackground();
  await bg.ready();
  const afterBoot = bg.badge.history.length;
  // Calling setCaptureBadge(false) repeatedly emits zero extra chrome.action IPCs.
  for (let i = 0; i < 5; i++) bg.sandbox.setCaptureBadge(false);
  assert.equal(bg.badge.history.length, afterBoot);
  assert.equal(bg.badge.colorHistory.length, afterBoot);
  assert.equal(bg.badge.titleHistory.length, afterBoot);
  // Transitioning to ON writes once; repeating ON writes zero more times.
  bg.sandbox.setCaptureBadge(true);
  assert.equal(bg.badge.text, 'ON');
  assert.equal(bg.badge.history.length, afterBoot + 1);
  for (let i = 0; i < 5; i++) bg.sandbox.setCaptureBadge(true);
  assert.equal(bg.badge.history.length, afterBoot + 1);
  // flashBadgeAlert resets cache so expiring the alert restores ON, and repeats stay deduplicated.
  bg.sandbox.flashBadgeAlert('Test alert');
  assert.equal(bg.badge.text, '!');
  assert.equal(bg.badge.title, 'Test alert');
  const beforeRestore = bg.badge.history.length;
  bg.timers.fire();
  assert.equal(bg.badge.text, 'ON');
  assert.equal(bg.badge.history.length, beforeRestore + 1);
  bg.sandbox.setCaptureBadge(true);
  assert.equal(bg.badge.history.length, beforeRestore + 1);
});

test('background: recoverCaptureSessionOnWake makes one status call and adopts engine.sessionId', async () => {
  const bg = loadBackground();
  await bg.ready();
  bg.local.capturedTabId = 7;
  bg.local.isAudioCapturing = true;
  bg.setOffscreen(true);
  bg.engine.capturing = true;
  bg.engine.movieMode = true;
  bg.engine.owner = 777888;
  bg.sandbox.__resetHydration();
  const callsBefore = bg.statusCalls();
  await bg.sandbox.recoverCaptureSessionOnWake();
  bg.sandbox.stopMovieWatchTimer();
  assert.equal(bg.statusCalls() - callsBefore, 1, 'no duplicate GET_AUDIO_STATUS call');
  assert.equal(snap(bg).captureSessionId, 777888);
  assert.equal(bg.state().capturedTabTitle, 'Audio tab');
});

test('background: startAudioCapture reads fresh storage params after probe and normalises with engineParams', async () => {
  const bg = loadBackground();
  await bg.ready();
  bg.local.currentParams = { bass: 3, hpf: 30, mid: 0, high: 0, gain: 1, autoBalance: true, stageBypass: { eq: true } };
  bg.setHoldProbe(true);
  const starting = bg.send({ type: 'START_CAPTURE_FOR_TAB', tabId: 7 });
  await until(() => bg.probeHolds.length === 1, 'probe held');
  // User drags Bass and flips dynamics while capture startup is probing the tab.
  bg.local.currentParams = { bass: 12, hpf: 40, mid: 2, high: 1, gain: 1.1, autoBalance: true };
  bg.local.dynamics = { leveler: 'bass', match: true, limiter: 'lookahead', ceiling: 'warm' };
  bg.probeHolds.shift()();
  const res = await starting;
  bg.sandbox.stopMovieWatchTimer();
  assert.equal(res.success, true, res.error);
  const sent = plain(bg.engine.starts.at(-1));
  assert.equal(sent.params.bass, 12);
  assert.equal(sent.params.bypass, false);
  assert.equal(sent.params.semitones, 0);
  assert.deepEqual(sent.params.stageBypass, { hpf: false, bass: false, mid: false, high: false, gain: false, pitch: false });
  assert.deepEqual(sent.dynamics, { leveler: 'bass', match: true, limiter: 'lookahead', ceiling: 'warm' });
  const bcast = bg.engine.broadcasts.filter((m) => m && m.type === 'AUDIO_STATE_CHANGED').at(-1);
  assert.equal(bcast.isCapturing, true);
  assert.equal(bcast.capturedTabTitle, 'Audio tab');
});

test('background: tabs.onRemoved prunes maps without clobbering in-flight capture; tabs.onUpdated filters and coalesces polls', async () => {
  const bg = loadBackground();
  await bg.ready();
  // Seed reinjectedTabs & frameWatch for tab 9, then close tab 9 while a new start claims tab 7 across await.
  bg.sandbox.__markReinjected(9, 2);
  bg.sandbox.searchFramesAgain(9);
  bg.local.capturedTabId = 9;
  bg.holdNextLocalGet();
  const removing = bg.tabRemoved(9);
  await until(() => bg.localGetHolds.length === 1, 'onRemoved storage get');
  await capture(bg, 7);
  bg.localGetHolds.shift()();
  await removing;
  assert.equal(bg.state().capturedTabId, 7, 'in-flight capture must not be clobbered by stale onRemoved');
  assert.equal(bg.state().reinjectedTabs.some(([id]) => id === 9), false);
  assert.notEqual(bg.state().frameWatch.tabId, 9);

  // tabs.onUpdated updates capturedTabTitle and ignores favIconUrl for video polling.
  bg.log.length = 0;
  bg.tabUpdated(7, { favIconUrl: 'https://example.com/icon.png' });
  await drain();
  assert.equal(bg.log.length, 0, 'favIconUrl update must not poll video');
  bg.tabUpdated(7, { title: 'Track 2 - Artist' });
  await drain();
  assert.equal(bg.log.length, 0, 'title-only update must not poll video');
  assert.equal(bg.state().capturedTabTitle, 'Track 2 - Artist');
  const titleBcast = bg.engine.broadcasts.filter((m) => m && m.type === 'AUDIO_STATE_CHANGED').at(-1);
  assert.equal(titleBcast.capturedTabTitle, 'Track 2 - Artist');

  // Single-flight coalescing in pollCapturedTabVideo: 3 concurrent calls run at most 2 sequential probes (never overlapping).
  bg.setHoldProbe(true);
  const p1 = bg.sandbox.pollCapturedTabVideo();
  const p2 = bg.sandbox.pollCapturedTabVideo();
  const p3 = bg.sandbox.pollCapturedTabVideo();
  await until(() => bg.probeHolds.length === 1, 'first coalesced probe');
  await drain();
  assert.equal(bg.probeHolds.length, 1, 'overlapping polls must coalesce while one is in flight');
  bg.probeHolds.shift()();
  await until(() => bg.probeHolds.length === 1, 'trailing coalesced probe');
  bg.probeHolds.shift()();
  await Promise.all([p1, p2, p3]);
  assert.equal(bg.probeHolds.length, 0);
});

test('background: Alt+M opens sidePanel synchronously and tracks fallbackWindowId; Alt+E explains errors and arms pendingEq', async () => {
  const bg = loadBackground();
  await bg.ready();
  // Alt+M with tab.windowId calls sidePanel.open synchronously before returning from onCommand.
  const openPromise = bg.command('toggle-miniplayer', { id: 7, windowId: 55 });
  assert.deepEqual(plain(bg.sidePanelOpens), [{ windowId: 55 }], 'sidePanel.open invoked synchronously inside command handler');
  await openPromise;
  // When sidePanel fails, opens fallback window and tracks fallbackWindowId; second Alt+M closes it.
  bg.setSidePanelFail(true);
  await bg.command('toggle-miniplayer', { id: 7, windowId: 55 });
  assert.equal(bg.windowCreates.length, 1);
  const trackedId = bg.windowCreates[0].id;
  assert.equal(bg.state().fallbackWindowId, trackedId);
  await bg.command('toggle-miniplayer', { id: 7, windowId: 55 });
  assert.deepEqual(bg.windowRemoves, [trackedId]);
  assert.equal(bg.state().fallbackWindowId, null);
  // Closing the window externally clears fallbackWindowId via windows.onRemoved.
  await bg.command('toggle-miniplayer', { id: 7, windowId: 55 });
  const secondId = bg.windowCreates[1].id;
  assert.equal(bg.state().fallbackWindowId, secondId);
  bg.windowRemoved(secondId);
  assert.equal(bg.state().fallbackWindowId, null);

  // Alt+E with stayOpen on + activeTab error explains error and arms pendingEq.
  bg.local.stayOpen = true;
  bg.failNextStream('Extension has not been invoked for the current page.');
  await bg.command('toggle-eq', { id: 7, windowId: 55 });
  assert.equal(bg.badge.text, '!');
  assert.match(bg.badge.title, /Click the icon now/);
  assert.equal(bg.session.pendingEq?.tabId, 7);
});

test('background: getActualCaptureStatus broadcasts AUDIO_STATE_CHANGED false after silent offscreen death', async () => {
  const bg = loadBackground();
  await bg.ready();
  await capture(bg, 7);
  bg.engine.broadcasts.length = 0;
  // Simulate silent offscreen death (no CAPTURE_ENDED).
  bg.setOffscreen(false);
  bg.engine.capturing = false;
  const status = await bg.sandbox.getActualCaptureStatus();
  assert.equal(status.isCapturing, false);
  const offBroadcast = bg.engine.broadcasts.filter((m) => m && m.type === 'AUDIO_STATE_CHANGED').at(-1);
  assert.equal(offBroadcast?.isCapturing, false, 'silent offscreen death must broadcast AUDIO_STATE_CHANGED false');
});

test('background: Alt+M after SW sleep closes an open fallback window (focused, unfocused, or when sidePanel throws)', async () => {
  // 1. Focused fallback window after SW sleep (fallbackWindowId is null): closes synchronously without opening sidePanel.
  {
    const bg = loadBackground();
    await bg.ready();
    const url = bg.sandbox.chrome.runtime.getURL('popup.html?undocked=true');
    await bg.command('toggle-miniplayer', { id: 9, windowId: 88, url });
    assert.deepEqual(bg.windowRemoves, [88]);
    assert.equal(bg.sidePanelOpens.length, 0);
  }
  // 2. Normal tab focused while stale fallback window survived SW sleep: sidePanel opens AND stale fallback window closes.
  {
    const bg = loadBackground();
    await bg.ready();
    const url = bg.sandbox.chrome.runtime.getURL('popup.html?undocked=true');
    bg.sandbox.chrome.runtime.getContexts = async ({ contextTypes }) => (
      contextTypes?.includes('TAB') ? [{ documentUrl: url, windowId: 77 }] : []
    );
    await bg.command('toggle-miniplayer', { id: 7, windowId: 55, url: 'https://listen.tidal.com/' });
    assert.deepEqual(plain(bg.sidePanelOpens), [{ windowId: 55 }]);
    assert.deepEqual(bg.windowRemoves, [77], 'stale fallback window must not be left open');
  }
  // 3. sidePanel.open throws while fallback window survived SW sleep: closes existing fallback window instead of re-focusing.
  {
    const bg = loadBackground();
    await bg.ready();
    bg.setSidePanelFail(true);
    const url = bg.sandbox.chrome.runtime.getURL('popup.html?undocked=true');
    bg.sandbox.chrome.runtime.getContexts = async ({ contextTypes }) => (
      contextTypes?.includes('TAB') ? [{ documentUrl: url, windowId: 66 }] : []
    );
    await bg.command('toggle-miniplayer', { id: 7, windowId: 55, url: 'https://listen.tidal.com/' });
    assert.deepEqual(bg.windowRemoves, [66]);
    assert.equal(bg.windowCreates.length, 0);
  }
  // 4. Normal browser window (type: 'normal') holding popup.html?undocked=true as a tab is NEVER closed by Alt+M.
  {
    const bg = loadBackground();
    await bg.ready();
    const url = bg.sandbox.chrome.runtime.getURL('popup.html?undocked=true');
    bg.sandbox.chrome.runtime.getContexts = async ({ contextTypes }) => (
      contextTypes?.includes('TAB') ? [{ documentUrl: url, windowId: 1, tabId: 8 }] : []
    );
    await bg.command('toggle-miniplayer', { id: 7, windowId: 1, url: 'https://listen.tidal.com/' });
    assert.deepEqual(bg.windowRemoves, [], 'normal browser window must never be removed');
    await bg.command('toggle-miniplayer', { id: 8, windowId: 1, url });
    assert.deepEqual(bg.windowRemoves, [], 'normal browser window must never be removed even when undocked tab is focused');
  }
});

test('background: clearEndedCaptureMovieState broadcasts MOVIE_MODE_CHANGED false when clearing active movie session', async () => {
  const bg = loadBackground();
  await bg.ready();
  await bg.send({ type: 'SET_MOVIE_MODE', movieMode: true });
  await capture(bg, 7);
  assert.equal(snap(bg).effective, true);
  bg.engine.broadcasts.length = 0;
  bg.setOffscreen(false);
  bg.engine.capturing = false;
  const status = await bg.sandbox.getActualCaptureStatus();
  await bg.sandbox.clearEndedCaptureMovieState(status);
  const movieOff = bg.engine.broadcasts.filter((m) => m && m.type === 'MOVIE_MODE_CHANGED').at(-1);
  assert.equal(movieOff?.movieMode, false, 'clearing ended movie capture must broadcast MOVIE_MODE_CHANGED false');
});
