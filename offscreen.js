// offscreen.js - Web Audio DSP Pipeline & Tab Audio Routing Engine

let audioCtx = null;
let currentStream = null;
let sourceNode = null;
let isCapturing = false;

// Movie mode (1.5.5, L-01; 1.5.6, L-02): 'interactive' shortens the device buffer for video and locks Pitch off. Audio-only stays on 'playback'.
let currentMovieMode = false;
let captureGen = 0; // bumped synchronously at the public entry of start, stop and each real rebuild, before the engine queue, so a queued start cannot run after Stop
// The service worker's capture session that owns the engine (1.5.13). A stop that names a session stops only that one, so a
// start the worker abandons can never take down a newer capture; a stop without a session (the user's Stop) stops anything.
let ownerSession = null;
let engineQueue = Promise.resolve();

function enqueueEngine(fn) {
  const run = engineQueue.then(fn, fn);
  engineQueue = run.then(() => {}, () => {});
  return run;
}

// The literal 'playback' call stays in this function: tests/unit/clicks.test.mjs matches it.
function makeAudioContext(movieMode) {
  const ctx = movieMode
    ? new AudioContext({ latencyHint: 'interactive' })
    : new AudioContext({ latencyHint: 'playback' });
  // Chrome does not echo the constructor option. Remember it on this context so a later read
  // can tell the short video buffer from the large music buffer. A real getter is left alone.
  if (ctx.latencyHint == null) {
    try { ctx.latencyHint = movieMode ? 'interactive' : 'playback'; } catch (_) {}
  }
  return ctx;
}

// Start a context, but not for ever: with a failed output device resume() can stay unanswered, and every later start, stop
// and switch would wait behind it (1.5.14).
const RESUME_LIMIT_MS = 5000;
function resumeContext(ctx) {
  let timer = null;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('The audio output did not start')), RESUME_LIMIT_MS);
  });
  return Promise.race([ctx.resume(), late]).finally(() => clearTimeout(timer));
}

// A failed output device suspends the context by itself (Chrome reports an error, then 'suspended'). Nothing noticed: a
// captured tab has no sound of its own, so there was none at all while the EQ showed ON (1.5.14). Now a fresh graph is built
// on the same stream, exactly as a Movie switch does it. After three tries in a row the capture ends instead, which gives
// the tab its own sound back and shows the EQ as off everywhere. 'interrupted' is left alone: Chrome ends that by itself.
const REVIVE_WAIT_MS = 1000;
const REVIVE_TRIES = 3;
const REVIVED_WELL_MS = 10000; // running this long after a try, the next failure counts from one again
let reviveTimer = null, reviveTries = 0, revivedAt = 0;
const engineStalled = () => isCapturing && !!audioCtx && audioCtx.state === 'suspended';

function watchContext(ctx) {
  const check = () => { if (ctx === audioCtx && engineStalled() && !reviveTimer) reviveLater(); };
  ctx.onstatechange = ctx.onerror = check;
  check(); // The output may have stopped while the worklets were loading.
}

function reviveLater() {
  if (revivedAt && Date.now() - revivedAt > REVIVED_WELL_MS) reviveTries = 0;
  revivedAt = 0;
  if (++reviveTries > REVIVE_TRIES) {
    stopCapture();
    chrome.runtime.sendMessage({ type: 'CAPTURE_ENDED' }).catch(() => {});
    return;
  }
  const mine = reviveTimer = setTimeout(async () => {
    let ok = !engineStalled();
    if (!ok) {
      const res = await setMovieMode(currentMovieMode).catch(() => null); // the same mode again: a stalled graph is rebuilt
      ok = !!(res && res.success);
    }
    if (reviveTimer !== mine) return; // stopped or started anew meanwhile
    reviveTimer = null;
    if (ok && !engineStalled()) revivedAt = Date.now();
    else if (engineStalled()) reviveLater();
  }, REVIVE_WAIT_MS);
}

function latencyFields(extra) {
  return Object.assign({
    movieMode: currentMovieMode,
    latencyHint: currentMovieMode ? 'interactive' : 'playback',
    baseLatency: audioCtx ? audioCtx.baseLatency : null,
    pitchLockedByMovie: !!currentMovieMode,
    effectivePitch: pitchTarget(currentMovieMode),
    effectivePitchBypassed: Boolean(currentMovieMode || bypassState().pitch),
    effectiveSemitones: currentMovieMode ? 0 : currentParams.semitones
  }, extra || {});
}

// Audio DSP Nodes
let dspPathGain = null;
let directPassThroughGain = null;
let hpfNode = null;
let bassNode = null;
let midNode = null;
let highNode = null;
let autoBalanceComp = null;
let autoBalanceBypassGain = null;
let autoBalanceWetGain = null;
let volumeGain = null;
let masterLimiter = null;
let outputCeiling = null;

// Pitch (key shift, 1.4.0): a worklet stage at the head of the DSP path, routed around unless a shift is set.
const PITCH_WORKLET = 'pitch-shifter.worklet.js';
let pitchNode = null;
let pitchDryGain = null;
let pitchWetGain = null;
let pitchError = null; // set if the worklet could not be loaded; the EQ still runs, pitch has no effect
let pitchPrimed = false; // the shifter reports when it is producing audio; its path opens only then (1.5.2)
let pitchHoldUntil = 0;  // after the shifter ran dry, the unshifted path stays open at least 0.5 s (no flapping)
let pitchHoldTimer = null;


// Dynamics alternatives (1.5.0, decision D-01): switchable stages beside the 1.4.0 ones. The defaults route exactly
// as 1.4.0 did; every alternative is a parallel path opened by a gain, so the default sound is unchanged (W-DYN-BASELINE).
const DYN_WORKLET = 'dynamics.worklet.js';
// LIM "Look-ahead" also keeps the peaks between samples (true peak, 4x oversampled) under its 0.93 ceiling (1.5.13): a
// signal whose samples sit just under the ceiling can otherwise reconstruct up to +2 dB over it in the DAC. Only ever
// lower gain than 1.5.12's look-ahead, never higher. false = the 1.5.12 Look-ahead exactly. The default chain (Fast) is
// not affected.
const LOOKAHEAD_TRUE_PEAK = true;
const DEFAULT_DYNAMICS = { leveler: 'full', match: false, limiter: 'fast', ceiling: 'clean' };
let currentDynamics = { ...DEFAULT_DYNAMICS };
let dynError = null;                                       // set if the worklet module could not be loaded
let filters = null, guard = null;
let levelerOut = null;                                     // the sum of whichever leveler path is open
let bandLevelerNode = null, bandLevelerGain = null;        // AUTO "Bass only"
let matchNode = null, matchDryGain = null, matchWetGain = null; // MATCH (loudness match)
let limiterFastGain = null, lookaheadNode = null, lookaheadGain = null, limiterOut = null; // LIM
let warmPreGain = null, warmShaper = null, ceilingCleanGain = null, ceilingWarmGain = null, outputSum = null; // CEIL
let warmConnected = false;                                 // B1: 4x warmShaper connected only while Warm ceiling active
let warmDisconnectTimer = null;
let warmReadyAt = 0;                                       // B1: pre-prime 4x warmShaper 15 ms before opening ceilingWarmGain
let guardActive = false;                                   // track BassGuard parking so cold switch-in pre-primes its 2 ms buffer
let guardReadyAt = 0;
let lookaheadActive = false;                               // B1: track lookahead parking so switch-in pre-primes 6 ms
let lookaheadReadyAt = 0;
let metersActive = false;                                  // B1: demand-gated worklet meter posts
let meterIdleTimer = null;
const METER_IDLE_MS = 1500;
let ceilingTap = null, ceilingBuf = null;                  // meter: what the ceiling is being asked to bend
const dynMeters = { guard: 0, band: 0, trim: 0, lookahead: 0 };     // last figures posted by the worklets

function postWorkletMeters(on, nodes = [bandLevelerNode, matchNode, lookaheadNode, guard?.bass]) {
  for (const n of nodes) {
    if (n && n.port && typeof n.port.postMessage === 'function') {
      try { n.port.postMessage({ type: 'meters', on: !!on }); } catch (_) {}
    }
  }
}

function touchMeterDemand() {
  if (!metersActive) {
    metersActive = true;
    postWorkletMeters(true);
  }
  clearTimeout(meterIdleTimer);
  meterIdleTimer = setTimeout(() => {
    meterIdleTimer = null;
    metersActive = false;
    postWorkletMeters(false);
  }, METER_IDLE_MS);
}

// Schedule a worklet's k-rate `active` AudioParam: wake immediately, or park after the 20 ms parallel
// crossfade decays below -90 dB (250 ms) so parking never truncates an active audio tail.
// Idempotent when wantActive is unchanged so slider drags never postpone a pending park.
function scheduleWorkletActive(node, wantActive, now, immediate) {
  const param = node?.parameters?.get('active');
  if (!param) return;
  const want = !!wantActive;
  if (immediate || typeof param.setValueAtTime !== 'function') {
    if (typeof param.cancelScheduledValues === 'function') param.cancelScheduledValues(now);
    param.value = want ? 1 : 0;
    node.__b1Want = want;
    return;
  }
  if (want) {
    if (node.__b1Want === true && param.value > 0.5) return;
    param.cancelScheduledValues(now);
    param.setValueAtTime(1, now);
    node.__b1Want = true;
  } else {
    if (node.__b1Want === false) return;
    param.cancelScheduledValues(now);
    param.setValueAtTime(0, now + 0.25);
    node.__b1Want = false;
  }
}

// Live display taps: what the tab sends (before the chain) and what you hear (after the ceiling).
let inputAnalyser = null;
let outputAnalyser = null;
let frameBuf = null;
const FRAME_POINTS = 72; // log-spaced 20 Hz .. 20 kHz

// Final safety ceiling after the limiter. DynamicsCompressorNode can overshoot on fast peaks
// (measured +0.2 dBFS at extreme settings), so samples above CEILING_KNEE are bent smoothly
// toward CEILING_MAX (-0.3 dBFS). Below the knee the curve is exact identity (no coloration).
const CEILING_KNEE = 0.93;
const CEILING_MAX = 0.966; // -0.3 dBFS

function makeCeilingCurve(points = 8193) {
  const curve = new Float32Array(points);
  const span = CEILING_MAX - CEILING_KNEE;
  for (let i = 0; i < points; i++) {
    const x = (i / (points - 1)) * 2 - 1;
    const ax = Math.abs(x);
    const y = ax <= CEILING_KNEE ? ax : CEILING_KNEE + span * Math.tanh((ax - CEILING_KNEE) / span);
    curve[i] = Math.sign(x) * y;
  }
  return curve;
}

// The warm ceiling (CEIL "Warm"): a soft clip, y = MAX * tanh(x / MAX), unity slope at zero, never above MAX. A gain
// of 0.5 in front of it and a doubled curve domain let it shape inputs up to +6 dBFS instead of clamping above 0 dBFS.
function makeWarmCurve(points = 8193) {
  const curve = new Float32Array(points);
  for (let i = 0; i < points; i++) {
    const x = (i / (points - 1)) * 2 - 1;
    curve[i] = CEILING_MAX * Math.tanh(2 * x / CEILING_MAX);
  }
  return curve;
}
const ceilingCleanOf = (ax) => ax <= CEILING_KNEE ? ax : CEILING_KNEE + (CEILING_MAX - CEILING_KNEE) * Math.tanh((Math.min(ax, 1) - CEILING_KNEE) / (CEILING_MAX - CEILING_KNEE));
const ceilingWarmOf = (ax) => CEILING_MAX * Math.tanh(Math.min(ax, 2) / CEILING_MAX);

function normaliseDynamics(d) {
  const x = d || {};
  return {
    // Keep the original leveler vocabulary for older Movie Sound readers.
    ...(x.bassGuard === true ? { bassGuard: true } : {}),
    leveler: ['full', 'slow', 'bass'].includes(x.leveler) ? x.leveler : 'full',
    match: x.match === true,
    limiter: ['fast', 'lookahead'].includes(x.limiter) ? x.limiter : 'fast',
    ceiling: ['clean', 'warm'].includes(x.ceiling) ? x.ceiling : 'clean'
  };
}

// The modes actually in force: an alternative that needs a worklet falls back to the 1.4.0 stage if the module failed.
function effectiveDynamics() {
  const d = currentDynamics;
  return {
    ...(d.bassGuard && guard?.ready ? { bassGuard: true } : {}),
    leveler: d.leveler === 'bass' && !bandLevelerNode ? 'full' : d.leveler,
    match: d.match && !!matchNode,
    limiter: d.limiter === 'lookahead' && !lookaheadNode ? 'fast' : d.limiter,
    ceiling: d.ceiling
  };
}

let currentParams = {
  bass: 5.0,
  hpf: 30,
  mid: 1.5,
  high: 2.0,
  gain: 1.0,
  semitones: 0,
  autoBalance: true,
  bypass: false,
  stageBypass: {
    hpf: false,
    bass: false,
    mid: false,
    high: false,
    comp: false,
    gain: false,
    pitch: false
  }
};

// Which stages are switched off. `eq` is the pre-1.3 flag for the whole 3-band EQ and is still honoured.
function bypassState() {
  const b = currentParams.stageBypass || {};
  return {
    hpf: !!b.hpf,
    bass: !!(b.bass || b.eq),
    mid: !!(b.mid || b.eq),
    high: !!(b.high || b.eq),
    comp: !!b.comp || !currentParams.autoBalance,
    gain: !!b.gain,
    pitch: !!(b.pitch || b.speed) // `speed` is the pre-1.4 name of this switch
  };
}

// The shift the worklet should apply: 0 when the stage is switched off. Legacy `pitch` (a speed ratio) is ignored.
function pitchSetting() {
  const st = Number(currentParams.semitones);
  return bypassState().pitch || !isFinite(st) ? 0 : Math.max(-12, Math.min(12, st));
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.type) {
    case 'START_AUDIO_CAPTURE':
    case 'START_CAPTURE':
      // Popup talks to the service worker. An untargeted start must not be answered here,
      // or this document wins the race and the worker never commits Movie mode.
      if (message.target !== 'offscreen') return false;
      startCapture(message.streamId, message.params, message.dynamics, message.movieMode, message.sessionId)
        .then(res => sendResponse(res))
        .catch(err => sendResponse(latencyFields({ success: false, error: err.message })));
      return true;

    case 'SET_ENGINE_MOVIE_MODE':
      if (message.target !== 'offscreen') return false;
      setMovieMode(message.movieMode)
        .then(res => sendResponse(res))
        .catch(err => sendResponse(latencyFields({ success: false, error: err.message })));
      return true;

    case 'STOP_AUDIO_CAPTURE':
    case 'STOP_CAPTURE':
      // Same race as start: the popup's STOP_CAPTURE has no target, and the worker is the
      // one that returns movieMode / movieOverride. The worker then sends a targeted stop.
      if (message.target !== 'offscreen') return false;
      if (message.sessionId != null && message.sessionId !== ownerSession) {
        sendResponse({ success: true, stopped: false, isCapturing }); // another session owns the engine now: leave it
        return true;
      }
      stopCapture();
      sendResponse({ success: true, stopped: true, isCapturing: false });
      return true;

    case 'UPDATE_AUDIO_PARAMS':
    case 'UPDATE_PARAMS':
      // The worker sends a complete EQ snapshot. A legacy preset has neither mode.
      if (message.target === 'offscreen' && message.type === 'UPDATE_AUDIO_PARAMS') {
        delete currentParams.bassShape;
        delete currentParams.hpfSlope;
      }
      updateParams(message.params);
      sendResponse(latencyFields({ success: true, currentParams }));
      return true;

    case 'SET_DYNAMICS':
      if (message.target === 'offscreen') delete currentDynamics.bassGuard;
      updateDynamics(message.dynamics);
      sendResponse({ success: true, dynamics: currentDynamics });
      return true;

    case 'GET_AUDIO_STATUS':
      sendResponse(latencyFields({
        isCapturing, sessionId: ownerSession, currentParams,
        pitchAvailable: !!pitchNode, pitchError, dynamics: currentDynamics, dynAvailable: !dynError, dynError,
        b1: {
          bandActive: !!(bandLevelerNode && bandLevelerNode.parameters.get('active')?.value > 1e-5),
          guardActive: !!(guard?.bass && guard.bass.parameters.get('active')?.value > 1e-5),
          lookaheadActive: !!(lookaheadNode && lookaheadNode.parameters.get('active')?.value > 1e-5),
          warmConnected,
          metersActive,
          analyserFft: inputAnalyser ? inputAnalyser.fftSize : null
        }
      }));
      return true;

    case 'GET_AUDIO_FRAME':
      // One snapshot of both spectra, in dB (0 = full-scale sine), for the popup's live display.
      if (isCapturing && inputAnalyser && outputAnalyser && audioCtx) {
        touchMeterDemand();
        sendResponse({ isCapturing: true, sampleRate: audioCtx.sampleRate, bypass: currentParams.bypass === true, params: currentParams, input: spectrumPoints(inputAnalyser), output: spectrumPoints(outputAnalyser), dyn: dynamicsFrame() });
      } else {
        sendResponse({ isCapturing: false });
      }
      return true;
  }
});

// Collapse an analyser's bins into FRAME_POINTS log-spaced points (max within each span).
function spectrumPoints(analyser) {
  const n = analyser.frequencyBinCount;
  if (!frameBuf || frameBuf.length !== n) frameBuf = new Float32Array(n);
  analyser.getFloatFrequencyData(frameBuf);
  const hz = audioCtx.sampleRate / analyser.fftSize;
  const out = new Array(FRAME_POINTS);
  for (let i = 0; i < FRAME_POINTS; i++) {
    const f0 = 20 * Math.pow(1000, i / FRAME_POINTS);
    const f1 = 20 * Math.pow(1000, (i + 1) / FRAME_POINTS);
    const b0 = Math.floor(f0 / hz);
    const b1 = Math.max(b0 + 1, Math.floor(f1 / hz));
    let m = -Infinity;
    for (let b = b0; b < b1 && b < n; b++) if (frameBuf[b] > m) m = frameBuf[b];
    out[i] = isFinite(m) ? Math.round(m * 10) / 10 : -120;
  }
  return out;
}

// What each dynamics stage is doing right now, for the meters: reductions in dB (0 = resting), the match trim signed.
function dynamicsFrame() {
  const dyn = effectiveDynamics();
  const off = bypassState();
  const stageOff = { hpf: off.hpf, bass: off.bass, comp: off.comp };
  const filterModes = {
    hpfSlope: currentParams.hpfSlope === 24 ? 24 : 12,
    bassShape: ['tight', 'deep'].includes(currentParams.bassShape) ? currentParams.bassShape : 'classic'
  };
  if (currentParams.bypass === true) {
    return { modes: dyn, compOff: off.comp, stageOff, filterModes, available: !dynError, error: dynError, leveler: 0, match: 0, limiter: 0, ceiling: 0, peakIn: 0 };
  }
  const compOff = off.comp;
  const r1 = (v) => Math.round(v * 10) / 10;
  const leveler = compOff ? 0 : dyn.bassGuard ? dynMeters.guard : dyn.leveler === 'bass' ? dynMeters.band : Math.max(0, -(autoBalanceComp ? autoBalanceComp.reduction : 0));
  const match = dyn.match ? dynMeters.trim : 0;
  const limiter = dyn.limiter === 'lookahead' ? dynMeters.lookahead : Math.max(0, -(masterLimiter ? masterLimiter.reduction : 0));
  let ceiling = 0, peak = 0;
  if (ceilingTap) {
    if (!ceilingBuf || ceilingBuf.length !== ceilingTap.fftSize) ceilingBuf = new Float32Array(ceilingTap.fftSize);
    ceilingTap.getFloatTimeDomainData(ceilingBuf);
    for (let i = 0; i < ceilingBuf.length; i++) { const a = Math.abs(ceilingBuf[i]); if (a > peak) peak = a; }
    if (peak > 1e-6) {
      const y = dyn.ceiling === 'warm' ? ceilingWarmOf(peak) : ceilingCleanOf(peak);
      ceiling = Math.max(0, 20 * Math.log10(peak / y));
    }
  }
  return { modes: dyn, compOff, stageOff, filterModes, available: !dynError, error: dynError, leveler: r1(leveler), match: r1(match), limiter: r1(limiter), ceiling: r1(ceiling), peakIn: Math.round(peak * 1000) / 1000 };
}

function startCapture(streamId, initialParams = {}, initialDynamics = null, movieMode, sessionId = null) {
  // Take the generation before queueing. Stop during the wait then makes this attempt stale,
  // instead of the body minting a fresh generation and starting capture after Stop.
  if (isCapturing) cleanupCaptureState();
  ownerSession = sessionId ?? null; // the newest start owns the engine from here on
  const myGen = ++captureGen;
  return enqueueEngine(() => startCaptureBody(streamId, initialParams, initialDynamics, movieMode, myGen));
}

async function startCaptureBody(streamId, initialParams = {}, initialDynamics = null, movieMode, myGen) {
  let stream = null;
  try {
    if (myGen !== captureGen) {
      return latencyFields({ success: false, stale: true, error: 'Capture stopped while queued' });
    }

    delete currentParams.bassShape;
    delete currentParams.hpfSlope;
    Object.assign(currentParams, initialParams || {});
    if (initialDynamics) currentDynamics = normaliseDynamics(initialDynamics);

    const wantMovie = typeof movieMode === 'boolean' ? !!movieMode : !!currentMovieMode;

    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId
        }
      },
      video: false
    });
    // Stop, or a newer start, won while the stream id was turning into a stream. Do not keep it.
    if (myGen !== captureGen) {
      stream.getTracks().forEach((t) => t.stop());
      return latencyFields({ success: false, stale: true, error: 'Capture stopped or superseded during startup' });
    }
    currentStream = stream;

    // The track ends when the captured tab closes or Chrome revokes capture: release everything
    // and tell the service worker so every surface shows EQ as OFF.
    stream.getAudioTracks().forEach(track => {
      track.addEventListener('ended', () => {
        if (currentStream !== stream) return;
        stopCapture();
        chrome.runtime.sendMessage({ type: 'CAPTURE_ENDED' }).catch(() => {});
      });
    });

    const g = await buildAudioGraph(stream, wantMovie, myGen);
    if (!g || g.stale || myGen !== captureGen) {
      if (g && g.abortCtx) g.abortCtx();
      if (currentStream === stream) {
        stream.getTracks().forEach((t) => t.stop());
        currentStream = null;
      }
      return latencyFields({ success: false, stale: true, error: 'Capture stopped or superseded during startup' });
    }
    if (g.error || !g.audioCtx) {
      if (currentStream === stream) {
        stream.getTracks().forEach((t) => t.stop());
        currentStream = null;
      }
      return latencyFields({ success: false, error: g.error || 'Could not build audio graph' });
    }

    installGraph(g);
    applyRoutingState({ immediate: true });
    directPassThroughGain.connect(audioCtx.destination);
    outputSum.connect(audioCtx.destination);
    isCapturing = true;
    currentMovieMode = !!wantMovie;
    watchContext(audioCtx);
    return latencyFields({ success: true, isCapturing: true });
  } catch (err) {
    if (stream && currentStream === stream) {
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      currentStream = null;
    }
    if (isCapturing || currentStream) stopCapture();
    return latencyFields({ success: false, error: err.message });
  }
}

// Builds a complete DSP graph on a fresh context without touching the live globals or the destination.
// Routing gains are set on this local bundle before it is installed, so the first samples are not both paths at once.
async function buildAudioGraph(stream, movieMode, gen) {
  const ctx = makeAudioContext(!!movieMode);
  const abortCtx = () => { try { ctx.close().catch(() => {}); } catch (_) {} };
  const stale = () => gen !== captureGen || currentStream !== stream;
  try {
    if (ctx.state === 'suspended') await resumeContext(ctx);
    if (stale()) { abortCtx(); return { stale: true }; }

    const sourceNodeLocal = ctx.createMediaStreamSource(stream);

    // Pitch stage (key shift). The module is loaded per context; if that fails the EQ runs without it.
    let builtPitch = null;
    let pitchErrorLocal = null;
    try {
      await ctx.audioWorklet.addModule(chrome.runtime.getURL(PITCH_WORKLET));
      if (stale()) { abortCtx(); return { stale: true }; }
      builtPitch = new AudioWorkletNode(ctx, 'pitch-shifter', {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit'
      });
      const node = builtPitch;
      node.port.onmessage = (e) => {
        if (pitchNode !== node || audioCtx !== ctx || typeof e.data?.primed !== 'boolean') return;
        if (!e.data.primed && pitchPrimed && pitchTarget(currentMovieMode) !== 0) pitchHoldUntil = audioCtx.currentTime + 0.5;
        pitchPrimed = e.data.primed;
        if (pitchPrimed) reopenAfterHold(node);
        applyRoutingState();
      };
    } catch (err) {
      pitchErrorLocal = err.message;
    }
    if (stale()) { abortCtx(); return { stale: true }; }

    // The alternative dynamics stages (D-01) come from one worklet module; without it the 1.4.0 stages stand alone.
    let dynErrorLocal = null;
    let dynReady = false;
    try {
      await ctx.audioWorklet.addModule(chrome.runtime.getURL(DYN_WORKLET));
      dynReady = true;
    } catch (err) {
      dynErrorLocal = err.message;
    }
    if (stale()) { abortCtx(); return { stale: true }; }

    const makeDyn = (name, numberOfInputs, processorOptions = null) => {
      try {
        const node = new AudioWorkletNode(ctx, name, { numberOfInputs, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit', ...(processorOptions ? { processorOptions } : {}) });
        node.port.onmessage = (e) => {
          if (audioCtx !== ctx) return;
          if (name === 'bass-guard' && guard?.bass !== node) return;
          if (name === 'band-leveler' && bandLevelerNode !== node) return;
          if (name === 'lookahead-limiter' && lookaheadNode !== node) return;
          if (name === 'loudness-match' && matchNode !== node) return;
          const d = e.data || {};
          if (name === 'bass-guard' && typeof d.red === 'number') dynMeters.guard = guardActive ? d.red : 0;
          if (name === 'band-leveler' && typeof d.red === 'number') dynMeters.band = bandLevelerNode?.__b1Want ? d.red : 0;
          if (name === 'lookahead-limiter' && typeof d.red === 'number') dynMeters.lookahead = lookaheadActive ? d.red : 0;
          if (name === 'loudness-match' && typeof d.trim === 'number') dynMeters.trim = d.trim;
        };
        return node;
      } catch (err) {
        dynErrorLocal = dynErrorLocal || err.message;
        return null;
      }
    };

    // Nodes are configured from the params and dynamics as they stand now, after the worklet loads.
    const pitchDryGain = ctx.createGain();
    const pitchWetGain = ctx.createGain();

    const directPassThroughGain = ctx.createGain();
    const dspPathGain = ctx.createGain();

    const hpfNode = ctx.createBiquadFilter();
    hpfNode.type = 'highpass';
    // After every await (including the dynamics worklet). A pitch change that arrived while that
    // module was loading has to be the value this graph is installed with; Movie mode forces 0.
    if (builtPitch) builtPitch.parameters.get('semitones').value = pitchTarget(!!movieMode);
    const off = bypassState();
    hpfNode.Q.value = 0.707; // legacy Web Audio Q, in dB
    const filters = {
      normal: ctx.createGain(), steep: ctx.createGain(),
      pair: STEEP_Q.map(q => {
        const hp = ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.Q.value = q;
        return hp;
      }),
      second: ctx.createBiquadFilter()
    };
    filters.second.type = 'lowshelf';
    filters.second.frequency.value = 100;

    const bassNode = ctx.createBiquadFilter();
    bassNode.type = 'lowshelf';
    bassNode.frequency.value = 120;
    configureFilters({ hpfNode, bassNode, filters }, off, ctx.currentTime, true);

    const midNode = ctx.createBiquadFilter();
    midNode.type = 'peaking';
    midNode.frequency.value = 1000;
    midNode.Q.value = 0.8;
    midNode.gain.value = off.mid ? 0 : currentParams.mid;

    const highNode = ctx.createBiquadFilter();
    highNode.type = 'highshelf';
    highNode.frequency.value = 5000;
    highNode.gain.value = off.high ? 0 : currentParams.high;

    const autoBalanceComp = ctx.createDynamicsCompressor();
    autoBalanceComp.threshold.value = -18;
    autoBalanceComp.knee.value = 20;
    autoBalanceComp.ratio.value = 3.5;
    autoBalanceComp.attack.value = 0.01;
    autoBalanceComp.release.value = 0.2;

    const autoBalanceBypassGain = ctx.createGain();
    const autoBalanceWetGain = ctx.createGain();

    const levelerOut = ctx.createGain();
    const bandLevelerGain = ctx.createGain();
    const builtBand = dynReady ? makeDyn('band-leveler', 1) : null;

    const guard = {
      voice: dynReady ? makeDyn('voice-leveler', 1) : null,
      bass: dynReady ? makeDyn('bass-guard', 1) : null,
      voiceGain: ctx.createGain(), wet: ctx.createGain(), dry: ctx.createGain(),
      sum: ctx.createGain()
    };
    guard.ready = !!(guard.voice && guard.bass);
    if (guard.ready) {
      // Treat both halves as one switch even if only one worklet fails.
      guard.voice.onprocessorerror = guard.bass.onprocessorerror = () => {
        guard.ready = false;
        if (audioCtx !== ctx) return;
        dynError = 'Bass guard unavailable';
        applyRoutingState();
      };
    }

    const matchDryGain = ctx.createGain();
    const matchWetGain = ctx.createGain();
    const builtMatch = dynReady ? makeDyn('loudness-match', 2) : null;

    const volumeGain = ctx.createGain();
    volumeGain.gain.value = off.gain ? 1.0 : currentParams.gain;

    const masterLimiter = ctx.createDynamicsCompressor();
    masterLimiter.threshold.value = -0.3; // -0.3 dBFS safety margin
    masterLimiter.knee.value = 0.0;
    masterLimiter.ratio.value = 20.0;
    masterLimiter.attack.value = 0.001;
    masterLimiter.release.value = 0.05;

    const limiterFastGain = ctx.createGain();
    const lookaheadGain = ctx.createGain();
    const limiterOut = ctx.createGain();
    const builtLookahead = dynReady ? makeDyn('lookahead-limiter', 1, { truePeak: LOOKAHEAD_TRUE_PEAK }) : null;

    const outputCeiling = ctx.createWaveShaper();
    outputCeiling.curve = makeCeilingCurve();
    outputCeiling.oversample = 'none';

    const ceilingCleanGain = ctx.createGain();
    const ceilingWarmGain = ctx.createGain();
    const warmPreGain = ctx.createGain();
    warmPreGain.gain.value = 0.5;
    const warmShaper = ctx.createWaveShaper();
    warmShaper.curve = makeWarmCurve();
    warmShaper.oversample = '4x';
    const outputSum = ctx.createGain();
    const ceilingTap = ctx.createAnalyser();
    ceilingTap.fftSize = 4096;
    ceilingTap.smoothingTimeConstant = 0;

    // B1: match 48 kHz bin resolution (5.86 Hz/bin) at 96 kHz so low-frequency spectrum energy
    // does not smear across wider bins and trigger phantom Bass cut badges.
    const analyserFft = ctx.sampleRate > 48000 ? 16384 : 8192;
    const inputAnalyser = ctx.createAnalyser();
    inputAnalyser.fftSize = analyserFft;
    inputAnalyser.smoothingTimeConstant = 0.75;
    const outputAnalyser = ctx.createAnalyser();
    outputAnalyser.fftSize = analyserFft;
    outputAnalyser.smoothingTimeConstant = 0.75;

    const g = {
      audioCtx: ctx,
      sourceNode: sourceNodeLocal,
      pitchNode: builtPitch,
      pitchError: pitchErrorLocal,
      pitchPrimed: false,
      pitchHoldUntil: 0,
      pitchDryGain,
      pitchWetGain,
      dynError: dynErrorLocal,
      directPassThroughGain,
      dspPathGain,
      hpfNode, filters, guard,
      guardActive: false,
      guardReadyAt: 0,
      bassNode,
      midNode,
      highNode,
      autoBalanceComp,
      autoBalanceBypassGain,
      autoBalanceWetGain,
      volumeGain,
      masterLimiter,
      outputCeiling,
      levelerOut,
      bandLevelerGain,
      bandLevelerNode: builtBand,
      matchDryGain,
      matchWetGain,
      matchNode: builtMatch,
      limiterFastGain,
      lookaheadGain,
      limiterOut,
      lookaheadNode: builtLookahead,
      lookaheadActive: false,
      lookaheadReadyAt: 0,
      ceilingCleanGain,
      ceilingWarmGain,
      warmPreGain,
      warmShaper,
      warmConnected: false,
      warmReadyAt: 0,
      outputSum,
      ceilingTap,
      inputAnalyser,
      outputAnalyser,
      movieMode: !!movieMode,
      abortCtx
    };

    // Local routing only. The global applyRoutingState() runs after these nodes are installed.
    applyRoutingToGraph(g, { immediate: true });
    postWorkletMeters(metersActive, [builtBand, builtMatch, builtLookahead, guard.bass]);
    if (stale()) { abortCtx(); return { stale: true }; }

    sourceNodeLocal.connect(directPassThroughGain);
    sourceNodeLocal.connect(dspPathGain);
    dspPathGain.connect(pitchDryGain);
    const connectFilters = input => {
      input.connect(hpfNode);
      input.connect(filters.pair[0]);
    };
    connectFilters(pitchDryGain);
    if (builtPitch) {
      dspPathGain.connect(builtPitch);
      builtPitch.connect(pitchWetGain);
      connectFilters(pitchWetGain);
    }
    hpfNode.connect(filters.normal);
    filters.normal.connect(bassNode);
    filters.pair[0].connect(filters.pair[1]);
    filters.pair[1].connect(filters.steep);
    filters.steep.connect(bassNode);
    bassNode.connect(filters.second);
    filters.second.connect(midNode);
    midNode.connect(highNode);

    highNode.connect(autoBalanceComp);
    autoBalanceComp.connect(autoBalanceWetGain);
    autoBalanceWetGain.connect(levelerOut);

    highNode.connect(autoBalanceBypassGain);
    autoBalanceBypassGain.connect(levelerOut);

    if (builtBand) {
      highNode.connect(builtBand);
      builtBand.connect(bandLevelerGain);
      bandLevelerGain.connect(levelerOut);
    }

    levelerOut.connect(matchDryGain);
    matchDryGain.connect(volumeGain);
    if (builtMatch) {
      levelerOut.connect(builtMatch, 0, 0);
      pitchDryGain.connect(builtMatch, 0, 1);
      if (builtPitch) pitchWetGain.connect(builtMatch, 0, 1);
      builtMatch.connect(matchWetGain);
      matchWetGain.connect(volumeGain);
    }

    if (guard.ready) {
      highNode.connect(guard.voice);
      guard.voice.connect(guard.voiceGain);
      guard.voiceGain.connect(levelerOut);
      volumeGain.connect(guard.bass);
      guard.bass.connect(guard.wet);
      guard.wet.connect(guard.sum);
    }
    volumeGain.connect(guard.dry);
    guard.dry.connect(guard.sum);
    guard.sum.connect(masterLimiter);
    masterLimiter.connect(limiterFastGain);
    limiterFastGain.connect(limiterOut);
    if (builtLookahead) {
      guard.sum.connect(builtLookahead);
      builtLookahead.connect(lookaheadGain);
      lookaheadGain.connect(limiterOut);
    }

    limiterOut.connect(outputCeiling);
    outputCeiling.connect(ceilingCleanGain);
    ceilingCleanGain.connect(outputSum);
    limiterOut.connect(warmPreGain);
    // B1: connect 4x oversampled warmShaper only while Warm ceiling is selected.
    if (currentDynamics.ceiling === 'warm') {
      warmPreGain.connect(warmShaper);
      g.warmConnected = true;
    }
    warmShaper.connect(ceilingWarmGain);
    ceilingWarmGain.connect(outputSum);
    limiterOut.connect(ceilingTap);

    sourceNodeLocal.connect(inputAnalyser);
    outputSum.connect(outputAnalyser);
    directPassThroughGain.connect(outputAnalyser);
    return g;
  } catch (err) {
    abortCtx();
    if (stale()) return { stale: true };
    return { error: err.message || String(err) };
  }
}

function installGraph(g) {
  audioCtx = g.audioCtx;
  sourceNode = g.sourceNode;
  pitchNode = g.pitchNode;
  pitchError = g.pitchError;
  pitchPrimed = g.pitchPrimed;
  pitchHoldUntil = g.pitchHoldUntil;
  pitchDryGain = g.pitchDryGain;
  pitchWetGain = g.pitchWetGain;
  dynError = g.dynError;
  directPassThroughGain = g.directPassThroughGain;
  dspPathGain = g.dspPathGain;
  filters = g.filters;
  guard = g.guard;
  guardActive = !!g.guardActive;
  guardReadyAt = g.guardReadyAt || 0;
  hpfNode = g.hpfNode;
  bassNode = g.bassNode;
  midNode = g.midNode;
  highNode = g.highNode;
  autoBalanceComp = g.autoBalanceComp;
  autoBalanceBypassGain = g.autoBalanceBypassGain;
  autoBalanceWetGain = g.autoBalanceWetGain;
  volumeGain = g.volumeGain;
  masterLimiter = g.masterLimiter;
  outputCeiling = g.outputCeiling;
  levelerOut = g.levelerOut;
  bandLevelerGain = g.bandLevelerGain;
  bandLevelerNode = g.bandLevelerNode;
  matchDryGain = g.matchDryGain;
  matchWetGain = g.matchWetGain;
  matchNode = g.matchNode;
  limiterFastGain = g.limiterFastGain;
  lookaheadGain = g.lookaheadGain;
  limiterOut = g.limiterOut;
  lookaheadNode = g.lookaheadNode;
  lookaheadActive = !!g.lookaheadActive;
  lookaheadReadyAt = g.lookaheadReadyAt || 0;
  ceilingCleanGain = g.ceilingCleanGain;
  ceilingWarmGain = g.ceilingWarmGain;
  warmPreGain = g.warmPreGain;
  warmShaper = g.warmShaper;
  warmConnected = !!g.warmConnected;
  warmReadyAt = g.warmReadyAt || 0;
  outputSum = g.outputSum;
  ceilingTap = g.ceilingTap;
  inputAnalyser = g.inputAnalyser;
  outputAnalyser = g.outputAnalyser;
  currentMovieMode = !!g.movieMode;
}

function setMovieMode(requestedMode) {
  const want = !!requestedMode;
  let myGen = null;
  if (isCapturing && currentStream && currentStream.getAudioTracks().some((t) => t.readyState === 'live')) {
    const same = want === currentMovieMode && audioCtx && audioCtx.state === 'running';
    if (!same) myGen = ++captureGen;
  }
  return enqueueEngine(() => setMovieModeBody(requestedMode, myGen));
}

async function setMovieModeBody(requestedMode, myGen) {
  if (myGen !== null && myGen !== captureGen) {
    return latencyFields({ success: false, stale: true, error: 'Capture stopped while queued' });
  }
  const want = !!requestedMode;
  if (!isCapturing || !currentStream) {
    currentMovieMode = want;
    return latencyFields({ success: true, isCapturing: false, baseLatency: null });
  }
  if (!currentStream.getAudioTracks().some((t) => t.readyState === 'live')) {
    return latencyFields({ success: false, error: 'Capture stream is not active' });
  }
  if (want === currentMovieMode && audioCtx && audioCtx.state === 'running') {
    return latencyFields({ success: true, isCapturing: true });
  }

  const gen = myGen !== null ? myGen : ++captureGen;
  const stream = currentStream;
  let g;
  try {
    g = await buildAudioGraph(stream, want, gen);
  } catch (err) {
    return latencyFields({ success: false, error: err.message });
  }
  if (!g || g.stale || gen !== captureGen || currentStream !== stream) {
    if (g && g.abortCtx) g.abortCtx();
    return latencyFields({ success: false, stale: true });
  }
  if (g.error || !g.audioCtx) {
    return latencyFields({ success: false, error: g.error || 'Could not build audio graph' });
  }
  if (g.audioCtx.state !== 'running') {
    try { await resumeContext(g.audioCtx); }
    catch (err) {
      if (g.abortCtx) g.abortCtx();
      return latencyFields({ success: false, error: err.message });
    }
    if (gen !== captureGen || currentStream !== stream) {
      if (g.abortCtx) g.abortCtx();
      return latencyFields({ success: false, stale: true });
    }
  }

  const oldCtx = audioCtx;
  const oldSource = sourceNode;
  const oldPitch = pitchNode;
  const oldBand = bandLevelerNode;
  const oldMatch = matchNode;
  const oldLa = lookaheadNode;
  for (const n of [oldPitch, oldBand, oldMatch, oldLa, guard?.bass, guard?.voice]) if (n && n.port) n.port.onmessage = null;
  clearTimeout(pitchHoldTimer);
  pitchHoldTimer = null;
  clearTimeout(warmDisconnectTimer);
  warmDisconnectTimer = null;
  pitchPrimed = false;
  pitchHoldUntil = 0;
  dynMeters.guard = dynMeters.band = dynMeters.trim = dynMeters.lookahead = 0;

  installGraph(g);
  currentMovieMode = want;
  applyRoutingState({ immediate: true });
  outputSum.connect(audioCtx.destination);
  directPassThroughGain.connect(audioCtx.destination);
  try { if (oldSource) oldSource.disconnect(); } catch (_) {}
  if (oldCtx && oldCtx !== audioCtx) oldCtx.close().catch(() => {});
  watchContext(audioCtx);
  return latencyFields({ success: true, isCapturing: true });
}

function cleanupCaptureState() {
  for (const n of [pitchNode, bandLevelerNode, matchNode, lookaheadNode, guard?.bass, guard?.voice]) {
    if (n && n.port) n.port.onmessage = null;
  }
  clearTimeout(pitchHoldTimer);
  pitchHoldTimer = null;
  clearTimeout(warmDisconnectTimer);
  warmDisconnectTimer = null;
  clearTimeout(meterIdleTimer);
  meterIdleTimer = null;
  metersActive = false;
  warmConnected = false;
  warmReadyAt = 0;
  guardActive = false;
  guardReadyAt = 0;
  lookaheadActive = false;
  lookaheadReadyAt = 0;
  clearTimeout(reviveTimer);
  reviveTimer = null;
  reviveTries = revivedAt = 0;
  filters = guard = null;
  if (currentStream) {
    currentStream.getTracks().forEach(track => track.stop());
    currentStream = null;
  }
  if (audioCtx && audioCtx.state !== 'closed') {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  isCapturing = false;
  sourceNode = null;
  pitchNode = null;
  pitchPrimed = false;
  pitchHoldUntil = 0;
  pitchDryGain = null;
  pitchWetGain = null;
  inputAnalyser = null;
  outputAnalyser = null;
  levelerOut = bandLevelerNode = bandLevelerGain = null;
  matchNode = matchDryGain = matchWetGain = null;
  limiterFastGain = lookaheadNode = lookaheadGain = limiterOut = null;
  warmPreGain = warmShaper = ceilingCleanGain = ceilingWarmGain = outputSum = null;
  ceilingTap = null;
  dynMeters.guard = dynMeters.band = dynMeters.trim = dynMeters.lookahead = 0;
}

function stopCapture() {
  captureGen++;
  ownerSession = null;
  cleanupCaptureState();
}


function updateDynamics(d) {
  currentDynamics = normaliseDynamics({ ...currentDynamics, ...(d || {}) });
  if (!audioCtx || audioCtx.state === 'closed') return;
  applyRoutingState();
}

function configureFilters(g, off, now, immediate = false) {
  const spec = filterSettings(currentParams, off);
  const set = (param, value) => {
    if (immediate) param.value = value;
    else param.setTargetAtTime(value, now, 0.03);
  };
  set(g.hpfNode.frequency, spec.hpf);
  for (const hp of g.filters.pair) set(hp.frequency, spec.hpf);
  set(g.filters.normal.gain, spec.steep ? 0 : 1);
  set(g.filters.steep.gain, spec.steep ? 1 : 0);
  set(g.bassNode.frequency, spec.shelf);
  set(g.bassNode.gain, spec.first);
  set(g.filters.second.gain, spec.second);
}

function updateParams(newParams) {
  if (!newParams) return;
  Object.assign(currentParams, newParams);

  if (!audioCtx || audioCtx.state === 'closed') return;

  const now = audioCtx.currentTime;
  const rampTime = 0.03; // 30ms smooth crossfade to eliminate pops
  const off = bypassState();

  if (filters) configureFilters({ hpfNode, bassNode, filters }, off, now);
  if (midNode) midNode.gain.setTargetAtTime(off.mid ? 0 : (currentParams.mid || 0), now, rampTime);
  if (highNode) highNode.gain.setTargetAtTime(off.high ? 0 : (currentParams.high || 0), now, rampTime);
  if (volumeGain) volumeGain.gain.setTargetAtTime(off.gain ? 1.0 : (currentParams.gain || 1.0), now, rampTime);
  if (pitchNode) schedulePitch(now, rampTime);

  applyRoutingState();
}

function applyRoutingState({ immediate = false } = {}) {
  if (!audioCtx || audioCtx.state === 'closed') return;
  const bundle = {
    audioCtx, pitchNode, pitchPrimed, pitchHoldUntil,
    dspPathGain, directPassThroughGain, autoBalanceWetGain, autoBalanceBypassGain, bandLevelerGain, autoBalanceComp,
    matchWetGain, matchDryGain, lookaheadGain, limiterFastGain, ceilingWarmGain, ceilingCleanGain, pitchWetGain, pitchDryGain,
    bandLevelerNode, matchNode, lookaheadNode, lookaheadActive, lookaheadReadyAt, warmPreGain, warmShaper, warmConnected, warmReadyAt, guard, guardActive, guardReadyAt,
    movieMode: currentMovieMode,
    isLive: true
  };
  applyRoutingToGraph(bundle, { immediate });
  guardActive = !!bundle.guardActive;
  guardReadyAt = bundle.guardReadyAt || 0;
  lookaheadActive = !!bundle.lookaheadActive;
  lookaheadReadyAt = bundle.lookaheadReadyAt || 0;
  warmConnected = !!bundle.warmConnected;
  warmReadyAt = bundle.warmReadyAt || 0;
}

// Gain routing for one graph bundle. `g` carries its own nodes, its own primed flag and its own context, so a graph
// that is still being built can be set before it replaces the live one. The live path calls this through applyRoutingState.
function applyRoutingToGraph(g, { immediate = false } = {}) {
  if (!g) return;
  const audioCtx = g.audioCtx;
  const pitchNode = g.pitchNode;
  const pitchPrimed = g.pitchPrimed;
  const pitchHoldUntil = g.pitchHoldUntil;
  const now = audioCtx ? audioCtx.currentTime : 0;
  const rampTime = 0.02;
  const set = (node, value) => {
    if (!node) return;
    const param = node.gain || node;
    if (immediate || !audioCtx || typeof param.setTargetAtTime !== 'function') param.value = value;
    else param.setTargetAtTime(value, now, rampTime);
  };
  if (!audioCtx && ('semitones' in g || 'pitchBypassed' in g || 'bypassed' in g)) {
    const active = !g.bypassed && !g.pitchBypassed && !g.movieMode && Math.abs(g.semitones || 0) >= 0.001;
    set(g.pitchWetGain, active ? 1.0 : 0.0);
    set(g.pitchDryGain, active ? 0.0 : 1.0);
    return;
  }
  if (!audioCtx || audioCtx.state === 'closed') return;

  const isBypass = currentParams.bypass === true;
  const isCompBypassed = bypassState().comp;
  const d = currentDynamics;
  const dyn = {
    leveler: d.leveler === 'bass' && !g.bandLevelerNode ? 'full' : d.leveler,
    match: d.match === true && !!g.matchNode,
    limiter: d.limiter === 'lookahead' && !g.lookaheadNode ? 'fast' : d.limiter,
    ceiling: d.ceiling
  };

  set(g.dspPathGain, isBypass ? 0.0 : 1.0);
  set(g.directPassThroughGain, isBypass ? 1.0 : 0.0);

  // AUTO: off = the dry path; on = the 1.4.0 compressor ("Full band", or "Slow release" = the same with a 0.6 s
  // release instead of 0.2 s) or the bass-only leveler.
  // Park idle worklets (Guard, Bass-only, Look-ahead) and disconnect 4x warmShaper during global Bypass;
  // on un-bypass the always-live 1.4.0 stages carry the smooth fade-in while each cold stage pre-primes.
  const useGuard = !isBypass && !isCompBypassed && d.bassGuard && g.guard?.ready;
  const wasGuard = !!g.guardActive;
  if (g.guard) {
    set(g.guard.voiceGain, useGuard ? 1 : 0);
    for (const node of [g.guard.voice, g.guard.bass]) {
      scheduleWorkletActive(node, useGuard, now, immediate);
    }
    if (useGuard && !wasGuard && !immediate) {
      g.guardReadyAt = now + 0.003; // pre-prime BassGuard's 2 ms delay buffer before crossfading wet in
    } else if (!useGuard || immediate) {
      g.guardReadyAt = 0;
    }
    if (useGuard && !immediate && g.guardReadyAt > now && g.guard.wet && g.guard.dry && typeof g.guard.wet.gain.cancelScheduledValues === 'function') {
      g.guard.wet.gain.cancelScheduledValues(now);
      g.guard.wet.gain.setValueAtTime(g.guard.wet.gain.value, now);
      g.guard.wet.gain.setTargetAtTime(1.0, g.guardReadyAt, rampTime);
      g.guard.dry.gain.cancelScheduledValues(now);
      g.guard.dry.gain.setValueAtTime(g.guard.dry.gain.value, now);
      g.guard.dry.gain.setTargetAtTime(0.0, g.guardReadyAt, rampTime);
    } else {
      if (!immediate && g.guard.wet && typeof g.guard.wet.gain.cancelScheduledValues === 'function') {
        g.guard.wet.gain.cancelScheduledValues(now);
        g.guard.wet.gain.setValueAtTime(g.guard.wet.gain.value, now);
      }
      if (!immediate && g.guard.dry && typeof g.guard.dry.gain.cancelScheduledValues === 'function') {
        g.guard.dry.gain.cancelScheduledValues(now);
        g.guard.dry.gain.setValueAtTime(g.guard.dry.gain.value, now);
      }
      set(g.guard.wet, useGuard ? 1 : 0);
      set(g.guard.dry, useGuard ? 0 : 1);
    }
  }
  g.guardActive = !!useGuard;
  if (g.isLive && !useGuard) dynMeters.guard = 0;
  const useBand = !isBypass && !isCompBypassed && !useGuard && dyn.leveler === 'bass';
  set(g.autoBalanceWetGain, !isCompBypassed && !useBand && !useGuard ? 1.0 : 0.0);
  set(g.autoBalanceBypassGain, isCompBypassed ? 1.0 : 0.0);
  set(g.bandLevelerGain, useBand ? 1.0 : 0.0);
  scheduleWorkletActive(g.bandLevelerNode, useBand, now, immediate);
  if (g.isLive && !useBand) dynMeters.band = 0;
  if (g.autoBalanceComp) {
    const release = dyn.leveler === 'slow' ? 0.6 : 0.2;
    if (g.autoBalanceComp.release.value !== release) g.autoBalanceComp.release.value = release;
  }

  // MATCH, LIM, CEIL: each a pair of gains, the 1.4.0 stage open by default.
  // MATCH is never parked (even in Bypass) because ITU-R BS.1770 loudness integration needs ~3 s running history.
  set(g.matchWetGain, dyn.match ? 1.0 : 0.0);
  set(g.matchDryGain, dyn.match ? 0.0 : 1.0);

  // B1: park idle lookahead-limiter; on cold switch-in pre-prime its 5 ms delay buffer for 6 ms
  // before opening lookaheadGain so there is zero silent dip or peak overshoot.
  const useLookahead = !isBypass && dyn.limiter === 'lookahead';
  const wasLookahead = !!g.lookaheadActive;
  scheduleWorkletActive(g.lookaheadNode, useLookahead, now, immediate);
  if (g.isLive && !useLookahead) dynMeters.lookahead = 0;
  if (useLookahead && !wasLookahead && !immediate) {
    const prePrimeAt = now + 0.006;
    g.lookaheadReadyAt = prePrimeAt;
  } else if (!useLookahead || immediate) {
    g.lookaheadReadyAt = 0;
  }
  if (useLookahead && !immediate && g.lookaheadReadyAt > now && g.lookaheadGain && g.limiterFastGain && typeof g.lookaheadGain.gain.cancelScheduledValues === 'function') {
    g.lookaheadGain.gain.cancelScheduledValues(now);
    g.lookaheadGain.gain.setValueAtTime(g.lookaheadGain.gain.value, now);
    g.lookaheadGain.gain.setTargetAtTime(1.0, g.lookaheadReadyAt, rampTime);
    g.limiterFastGain.gain.cancelScheduledValues(now);
    g.limiterFastGain.gain.setValueAtTime(g.limiterFastGain.gain.value, now);
    g.limiterFastGain.gain.setTargetAtTime(0.0, g.lookaheadReadyAt, rampTime);
  } else {
    if (!immediate && g.lookaheadGain && typeof g.lookaheadGain.gain.cancelScheduledValues === 'function') {
      g.lookaheadGain.gain.cancelScheduledValues(now);
      g.lookaheadGain.gain.setValueAtTime(g.lookaheadGain.gain.value, now);
    }
    if (!immediate && g.limiterFastGain && typeof g.limiterFastGain.gain.cancelScheduledValues === 'function') {
      g.limiterFastGain.gain.cancelScheduledValues(now);
      g.limiterFastGain.gain.setValueAtTime(g.limiterFastGain.gain.value, now);
    }
    set(g.lookaheadGain, useLookahead ? 1.0 : 0.0);
    set(g.limiterFastGain, useLookahead ? 0.0 : 1.0);
  }
  g.lookaheadActive = useLookahead;

  // B1: connect 4x oversampled warmShaper only when Warm ceiling is active; on cold connect pre-prime
  // 15 ms before opening ceilingWarmGain so Blink's graph commit and 4x oversampler settle click-free.
  const useWarm = !isBypass && dyn.ceiling === 'warm';
  let warmJustConnected = false;
  if (g.isLive && g.warmPreGain && g.warmShaper) {
    if (useWarm) {
      clearTimeout(warmDisconnectTimer);
      warmDisconnectTimer = null;
      if (!g.warmConnected) {
        try { g.warmPreGain.connect(g.warmShaper); } catch (_) {}
        g.warmConnected = true;
        warmJustConnected = true;
      }
    } else if (g.warmConnected && immediate) {
      clearTimeout(warmDisconnectTimer);
      warmDisconnectTimer = null;
      try { g.warmPreGain.disconnect(g.warmShaper); } catch (_) {}
      g.warmConnected = false;
    } else if (g.warmConnected && !immediate && !warmDisconnectTimer) {
      const ctxRef = audioCtx;
      const preRef = g.warmPreGain;
      const shaperRef = g.warmShaper;
      warmDisconnectTimer = setTimeout(() => {
        warmDisconnectTimer = null;
        if (audioCtx === ctxRef && (currentParams.bypass === true || currentDynamics.ceiling !== 'warm') && warmConnected) {
          try { preRef.disconnect(shaperRef); } catch (_) {}
          warmConnected = false;
        }
      }, 250);
    }
  }
  if (useWarm && warmJustConnected && !immediate) {
    g.warmReadyAt = now + 0.015;
  } else if (!useWarm || immediate) {
    g.warmReadyAt = 0;
  }
  if (useWarm && !immediate && g.warmReadyAt > now && g.ceilingWarmGain && g.ceilingCleanGain && typeof g.ceilingWarmGain.gain.cancelScheduledValues === 'function') {
    g.ceilingWarmGain.gain.cancelScheduledValues(now);
    g.ceilingWarmGain.gain.setValueAtTime(g.ceilingWarmGain.gain.value, now);
    g.ceilingWarmGain.gain.setTargetAtTime(1.0, g.warmReadyAt, rampTime);
    g.ceilingCleanGain.gain.cancelScheduledValues(now);
    g.ceilingCleanGain.gain.setValueAtTime(g.ceilingCleanGain.gain.value, now);
    g.ceilingCleanGain.gain.setTargetAtTime(0.0, g.warmReadyAt, rampTime);
  } else {
    if (!immediate && g.ceilingWarmGain && typeof g.ceilingWarmGain.gain.cancelScheduledValues === 'function') {
      g.ceilingWarmGain.gain.cancelScheduledValues(now);
      g.ceilingWarmGain.gain.setValueAtTime(g.ceilingWarmGain.gain.value, now);
    }
    if (!immediate && g.ceilingCleanGain && typeof g.ceilingCleanGain.gain.cancelScheduledValues === 'function') {
      g.ceilingCleanGain.gain.cancelScheduledValues(now);
      g.ceilingCleanGain.gain.setValueAtTime(g.ceilingCleanGain.gain.value, now);
    }
    set(g.ceilingWarmGain, useWarm ? 1.0 : 0.0);
    set(g.ceilingCleanGain, useWarm ? 0.0 : 1.0);
  }

  // The shifter is in the path only while a shift is set and it is producing audio (it adds about 0.14 s of delay);
  // 0 st is a true bypass, and the shifter is parked then. Movie mode (1.5.6, L-02) locks Pitch off for video sync.
  const shifting = !!pitchNode && pitchTarget() !== 0 && pitchPrimed && audioCtx.currentTime >= pitchHoldUntil;
  const pitchOpen = !g.movieMode && shifting && pitchTarget(!!g.movieMode) !== 0;
  set(g.pitchWetGain, pitchOpen ? 1.0 : 0.0);
  set(g.pitchDryGain, pitchOpen ? 0.0 : 1.0);
}

// Re-route once the audio clock has passed the hold. A timer runs on the computer's clock and the audio clock lags it by
// the output buffer, so the check repeats until the hold is really over (or the shifter or the capture is replaced).
function reopenAfterHold(node) {
  clearTimeout(pitchHoldTimer);
  if (!audioCtx || pitchNode !== node) return;
  const wait = pitchHoldUntil - audioCtx.currentTime;
  if (wait <= 0) { applyRoutingState(); return; }
  pitchHoldTimer = setTimeout(() => reopenAfterHold(node), wait * 1000 + 20);
}

// The shift the worklet is given: below 0.05 st it is exactly 0, which parks it. Movie mode forces 0 without changing currentParams.
function pitchTarget(forMovieMode = currentMovieMode) {
  if (forMovieMode) return 0;
  const st = pitchSetting();
  return Math.abs(st) >= 0.05 ? st : 0;
}

// Glide to a new shift in 30 ms. Going to 0, the value is set to exactly 0 once the crossfade back to the unshifted path
// is over (250 ms), so the shifter parks.
function schedulePitch(now, rampTime) {
  const p = pitchNode.parameters.get('semitones');
  const st = pitchTarget(currentMovieMode);
  p.cancelScheduledValues(now);
  p.setValueAtTime(p.value, now);
  p.setTargetAtTime(st, now, rampTime);
  if (st === 0) p.setValueAtTime(0, now + 0.25);
}
