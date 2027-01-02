// popup.js - Controller for the DJ Bass Booster screen: toolbar popup, Stay-open window and the mini bar.

let currentParams = {};
let currentPresetName = "Punchy Bass & Clarity";
let presets = {};
let factoryPresetNames = [];
let isCapturingActive = false;
let currentTrackInfo = null;
let mediaTabMissing = false; // the worker found no media tab at all (1.5.13): the header says so instead of "Connecting…"
let activePresetBaseline = null;
let stayOpen = false;
let currentMovieMode = false;
let currentMovieOverride = null;
let movieAlertText = '';
let movieAlertTimer = null;
let lastCapturedTabTitle = null;
let eqToggleInFlight = false;
let currentWindowId = null;
// Dynamics modes (1.5.0, D-01). From 1.5.8 (R-28) Save and Update may store a copy on the preset.
// The top-level `dynamics` value is still the sound in force. The defaults are the 1.4.0 chain.
const DYN_DEFAULT = { leveler: 'full', match: false, limiter: 'fast', ceiling: 'clean' };
let dynamics = { ...DYN_DEFAULT };
let switchBaseline = null; // saved switches on the selected preset, or null when that preset has none
let presetUiGen = 0; // a newer select, save, update, delete or reset ignores a stale reply
let surfaceEditSeq = 0; // slider and switch edits since this screen opened
// R-28: the worker accepts a write from the screen that wrote last, or from a screen whose controls show the
// latest revision. This screen's id, one per page load, and the revision its controls show. `viewRev` moves
// only with this screen's own accepted writes and the reads it paints, never with another screen's event.
const surfaceId = (typeof crypto !== 'undefined' && crypto.randomUUID)
  ? crypto.randomUUID()
  : `s${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
let viewRev = 0;
let presetOpsInFlight = 0;
let authoritativePresetPaint = false;
let presetCacheRev = -1;
let presetViewWatching = false;
let dynUnavailableTold = false;
const query = new URLSearchParams(window.location.search);
const isUndocked = query.get('undocked') === 'true';
const isPanel = query.get('panel') === '1';       // Chrome's side panel (Stay open)
const isLongLived = isUndocked || isPanel;        // documents that survive clicks elsewhere
// Share the responsive panel layout with the fallback window; lifecycle flags stay distinct.
if (isLongLived) document.body.classList.add('panel');
if (isUndocked) document.body.classList.add('undocked');

const THEMES = ['theme-cyan', 'theme-amber', 'theme-synthwave', 'theme-matrix', 'theme-oled'];

// ---------- Band cut model (display only; no audio nodes or parameter writes) ----------
const EqCuts = (() => {
  const ranges = { bass: [45, 80], mid: [800, 1250], high: [6000, 10000] };
  // spectrumPoints reports maxima of 72 logarithmic spans, not 72 endpoint samples.
  const frequencies = Array.from({ length: 72 }, (_, i) => 20 * 1000 ** ((i + 0.5) / 72));
  const points = Object.fromEntries(Object.entries(ranges).map(([band, [lo, hi]]) =>
    [band, frequencies.flatMap((f, i) => f >= lo && f <= hi ? [i] : [])]));

  // Web Audio's biquad coefficients (Audio EQ Cookbook, shelf slope S = 1).
  // HPF Q is in dB in Web Audio; peaking Q is linear:
  // https://webaudio.github.io/web-audio-api/#filters-characteristics
  function biquadDb(type, f, f0, gain, q, rate) {
    const w0 = 2 * Math.PI * f0 / rate;
    const c = Math.cos(w0), s = Math.sin(w0), A = 10 ** (gain / 40);
    let b0, b1, b2, a0, a1, a2;
    if (type === 'highpass') {
      const alpha = s / (2 * 10 ** (q / 20));
      b0 = (1 + c) / 2; b1 = -(1 + c); b2 = b0;
      a0 = 1 + alpha; a1 = -2 * c; a2 = 1 - alpha;
    } else if (type === 'peaking') {
      const alpha = s / (2 * q);
      b0 = 1 + alpha * A; b1 = -2 * c; b2 = 1 - alpha * A;
      a0 = 1 + alpha / A; a1 = -2 * c; a2 = 1 - alpha / A;
    } else {
      const beta = Math.sqrt(2 * A) * s;
      if (type === 'lowshelf') {
        b0 = A * ((A + 1) - (A - 1) * c + beta);
        b1 = 2 * A * ((A - 1) - (A + 1) * c);
        b2 = A * ((A + 1) - (A - 1) * c - beta);
        a0 = (A + 1) + (A - 1) * c + beta;
        a1 = -2 * ((A - 1) + (A + 1) * c);
        a2 = (A + 1) + (A - 1) * c - beta;
      } else {
        b0 = A * ((A + 1) + (A - 1) * c + beta);
        b1 = -2 * A * ((A - 1) + (A + 1) * c);
        b2 = A * ((A + 1) + (A - 1) * c - beta);
        a0 = (A + 1) - (A - 1) * c + beta;
        a1 = 2 * ((A - 1) - (A + 1) * c);
        a2 = (A + 1) - (A - 1) * c - beta;
      }
    }
    const w = 2 * Math.PI * f / rate;
    const magnitude = (x0, x1, x2) => Math.hypot(
      x0 + x1 * Math.cos(w) + x2 * Math.cos(2 * w),
      x1 * Math.sin(w) + x2 * Math.sin(2 * w));
    return 20 * Math.log10(Math.max(1e-12, magnitude(b0, b1, b2) / magnitude(a0, a1, a2)));
  }

  function askedDb(p, f, rate = 48000) {
    if (p.bypass) return 0;
    const off = p.stageBypass || {};
    let db = off.gain ? 0 : 20 * Math.log10(p.gain ?? 1);
    const spec = filterSettings(p, off);
    if (!off.hpf) {
      for (const q of spec.steep ? STEEP_Q : [0.707]) db += biquadDb('highpass', f, spec.hpf, 0, q, rate);
    }
    if (spec.first) db += biquadDb('lowshelf', f, spec.shelf, spec.first, 0, rate);
    if (spec.second) db += biquadDb('lowshelf', f, spec.shelf, spec.second, 0, rate);
    if (!off.mid) db += biquadDb('peaking', f, 1000, p.mid || 0, 0.8, rate);
    if (!off.high) db += biquadDb('highshelf', f, 5000, p.high || 0, 0, rate);
    return db;
  }

  function allowed(p, active, movieMode) {
    return active && !p.bypass && !(p.semitones && !p.stageBypass?.pitch && !movieMode);
  }

  function measure(frame, p, active, movieMode) {
    const cuts = { bass: null, mid: null, high: null };
    if (!allowed(p, active, movieMode) || !frame?.isCapturing
      || frame.input?.length !== 72 || frame.output?.length !== 72) return cuts;
    const rate = Number.isFinite(frame.sampleRate) && frame.sampleRate > 0 ? frame.sampleRate : 48000;
    const meter = (key) => Number.isFinite(frame.dyn?.[key]) ? frame.dyn[key] : 0;
    const fullBandLeveler = !frame.dyn?.modes?.bassGuard && p.autoBalance && !p.stageBypass?.comp
      && ['full', 'slow'].includes(frame.dyn?.modes?.leveler) ? meter('leveler') : 0;
    const netFullBandReduction = meter('limiter') + fullBandLeveler - meter('match');
    for (const [band, indices] of Object.entries(points)) {
      const valid = indices.filter((i) => Number.isFinite(frame.input[i])
        && frame.input[i] >= -70 && Number.isFinite(frame.output[i]));
      if (valid.length < 2) continue;
      // Independent spectrum maxima can mistake distortion for retained sound. Keep the
      // spectral estimate, floored at live net full-band reduction (not the peak-based ceiling).
      const sum = valid.reduce((total, i) =>
        total + askedDb(p, frequencies[i], rate) - (frame.output[i] - frame.input[i]), 0);
      cuts[band] = Math.max(0, sum / valid.length, netFullBandReduction);
    }
    return cuts;
  }

  function smooth(previous, raw, elapsedMs) {
    if (raw == null || !Number.isFinite(raw)) return { value: 0, visible: false };
    const value = previous.value + (Math.max(0, raw) - previous.value) * -Math.expm1(-Math.max(0, elapsedMs) / 600);
    return { value, visible: previous.visible ? value >= 1 : value >= 2 };
  }

  function position(value, cut, min, max) {
    return Math.max(0, Math.min(1, (value - Math.max(0, cut) - min) / (max - min)));
  }
  return { frequencies, points, biquadDb, askedDb, allowed, measure, smooth, position };
})();
// ---------- End band cut model ----------

// DOM: player
const artCover = document.getElementById('art-cover');
const artSlice = document.getElementById('art-slice');
const playerTitle = document.getElementById('player-title');
const playerArtist = document.getElementById('player-artist');
const playerMeta = document.getElementById('player-meta');
const playerProgressFill = document.getElementById('player-progress-fill');
const playerBtnFav = document.getElementById('player-btn-fav');
const playerBtnPrev = document.getElementById('player-btn-prev');
const playerBtnBack15 = document.getElementById('player-btn-back15');
const playerBtnPlay = document.getElementById('player-btn-play');
const playIcon = document.getElementById('play-icon');
const playerBtnFwd30 = document.getElementById('player-btn-fwd30');
const playerBtnNext = document.getElementById('player-btn-next');

// DOM: EQ power, presets, footer
const toggleEqPower = document.getElementById('toggle-eq-power');
const eqPowerStatusBadge = document.getElementById('eq-power-status-badge');
const btnMovieMode = document.getElementById('btn-movie-mode');
const movieStatusLine = document.getElementById('movie-status-line');
const presetSelect = document.getElementById('preset-select');
const presetPicker = document.getElementById('preset-picker');
const presetInlineBar = document.getElementById('preset-inline-bar');
const presetInlinePrompt = document.getElementById('preset-inline-prompt');
const presetInlineInput = document.getElementById('preset-inline-input');
const presetInlineConfirm = document.getElementById('preset-inline-confirm');
const presetInlineCancel = document.getElementById('preset-inline-cancel');
const btnPrevPreset = document.getElementById('btn-prev-preset');
const btnNextPreset = document.getElementById('btn-next-preset');
const presetStatusBadge = document.getElementById('preset-status-badge');
const presetSwitchLabel = document.getElementById('preset-switch-label');
const btnResetModes = document.getElementById('btn-reset-modes');
const btnUpdatePreset = document.getElementById('btn-update-preset');
const btnSavePreset = document.getElementById('btn-save-preset');
const btnDeletePreset = document.getElementById('btn-delete-preset');
const btnResetDefaults = document.getElementById('btn-reset-defaults');
const toggleStayOpen = document.getElementById('toggle-stay-open');
const themeDots = document.getElementById('theme-dots');
const btnMinibar = document.getElementById('btn-minibar');
const hintEl = document.getElementById('hint');
const minibarScrim = document.getElementById('minibar-scrim');
const btnMinibarScrimCancel = document.getElementById('btn-minibar-scrim-cancel');
const sigEls = {
  pill: document.getElementById('sig-status-pill'),
  engine: document.getElementById('sig-engine'),
  buffer: document.getElementById('sig-buffer'),
  spectrum: document.getElementById('sig-spectrum'),
  modes: document.getElementById('sig-modes'),
  preset: document.getElementById('sig-preset')
};
const sigLast = {};

// DOM: sliders and values
const sliderBass = document.getElementById('slider-bass');
const sliderHpf = document.getElementById('slider-hpf');
const sliderMid = document.getElementById('slider-mid');
const sliderHigh = document.getElementById('slider-high');
const sliderGain = document.getElementById('slider-gain');
const sliderPitch = document.getElementById('slider-pitch');
const valBass = document.getElementById('val-bass');
const valHpf = document.getElementById('val-hpf');
const valMid = document.getElementById('val-mid');
const valHigh = document.getElementById('val-high');
const valGain = document.getElementById('val-gain');
const valPitch = document.getElementById('val-pitch');
const pitchRow = document.querySelector('.eq-row[data-band="pitch"]');
const pitchTag = document.querySelector('.band-tag[data-band="pitch"]');
const pitchSub = pitchRow ? pitchRow.querySelector('.eq-label small') : null;
const pitchNudges = [...document.querySelectorAll('.eq-nudge-btn[data-target="slider-pitch"]')];

// DOM: dynamics modes and meters (AUTO, MATCH, LIM, CEIL)
const modeHpf = document.getElementById('mode-hpf');
const modeBass = document.getElementById('mode-bass');
const modeLeveler = document.getElementById('mode-leveler');
const modeLimiter = document.getElementById('mode-limiter');
const modeCeiling = document.getElementById('mode-ceiling');
const meters = {
  comp: { bar: document.getElementById('meter-comp'), val: document.getElementById('val-comp'), shown: 0 },
  match: { bar: document.getElementById('meter-match'), val: document.getElementById('val-match'), shown: 0, shownSigned: 0 },
  limiter: { bar: document.getElementById('meter-limiter'), val: document.getElementById('val-limiter'), shown: 0 },
  ceiling: { bar: document.getElementById('meter-ceiling'), val: document.getElementById('val-ceiling'), shown: 0 }
};

const bandCuts = Object.fromEntries(['bass', 'mid', 'high'].map((band) => {
  const caption = document.getElementById(`cut-${band}`);
  return [band, {
    caption, normal: caption.textContent,
    tick: document.getElementById(`cut-tick-${band}`),
    slider: document.getElementById(`slider-${band}`),
    state: { value: 0, visible: false }
  }];
}));
let cutFrameAt = null;

function paintBandCuts() {
  for (const ui of Object.values(bandCuts)) {
    const { caption, normal, tick, slider, state } = ui;
    const visible = !!state.visible;
    const n = visible ? Math.round(state.value) : 0;
    const left = visible ? (() => {
      const ratio = EqCuts.position(+slider.value, state.value, +slider.min, +slider.max);
      // Range thumbs travel within the track's 7 px end insets (14 px thumb).
      return `calc(${ratio * 100}% + ${7 - 14 * ratio}px)`;
    })() : '';
    if (ui.lastVisible === visible && ui.lastN === n && ui.lastLeft === left) continue;
    if (ui.lastVisible !== visible || ui.lastN !== n) {
      caption.textContent = visible ? `cut ${n} dB` : normal;
      if (visible) {
        caption.title = `About ${n} dB of this band is being taken back by the leveler, limiter and ceiling right now. Measured from the audio, so it shows only while this band has sound.`;
      } else {
        caption.removeAttribute('title');
      }
    }
    if (ui.lastVisible !== visible) {
      caption.classList.toggle('cutting', visible);
      tick.hidden = !visible;
    }
    if (visible && ui.lastLeft !== left) {
      tick.style.left = left;
    }
    ui.lastVisible = visible;
    ui.lastN = n;
    ui.lastLeft = left;
  }
}

function updateBandCuts(frame) {
  const now = Date.now();
  let effectiveFrame = frame;
  let effectiveParams = currentParams;
  if (frame && frame.params && typeof frame.params === 'object') {
    effectiveParams = frame.params;
  } else if (frame && typeof frame.bypass === 'boolean' && frame.bypass !== !!currentParams.bypass) {
    // Frame bypass disagrees with stale local sliders and omits authoritative params: suppress cut estimates until synchronized.
    effectiveFrame = null;
  }
  const cuts = EqCuts.measure(effectiveFrame, effectiveParams, isCapturingActive, currentMovieMode);
  for (const [band, ui] of Object.entries(bandCuts)) {
    ui.state = EqCuts.smooth(ui.state, cuts[band], cutFrameAt == null ? 66 : now - cutFrameAt);
  }
  cutFrameAt = effectiveFrame ? now : null;
  paintBandCuts();
}

function syncBandCutVisibility() {
  if (!EqCuts.allowed(currentParams, isCapturingActive, currentMovieMode)) updateBandCuts(null);
  else paintBandCuts();
}

// Per-band on/off. Off keeps the slider value but takes that stage out of the chain.
// `comp` is the Auto-Balancing switch (autoBalance); the others live in stageBypass.
let bandOff = { hpf: false, bass: false, mid: false, high: false, comp: false, gain: false, pitch: false };

const physics = new PhysicsView({
  liveCanvas: document.getElementById('live-canvas'),
  bodeCanvas: document.getElementById('bode-canvas'),
  readoutEl: document.getElementById('physics-readout')
});

// Live spectrum frames come straight from the offscreen audio document while the EQ is on.
let frameTimer = null;
let frameInFlight = false;
let consecutiveFrameMisses = 0;
function requestAudioFrame() {
  if (!isCapturingActive || document.hidden || frameInFlight) return;
  frameInFlight = true;
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'GET_AUDIO_FRAME' }, (res) => {
    frameInFlight = false;
    if (!isCapturingActive || document.hidden) return;
    if (chrome.runtime.lastError || !res || !res.isCapturing) {
      physics.setFrame(null);
      updateMeters(null);
      updateBandCuts(null);
      if (typeof updateLocalSignalCard === 'function') updateLocalSignalCard(null);
      consecutiveFrameMisses += 1;
      if (consecutiveFrameMisses >= 2) {
        consecutiveFrameMisses = 0;
        reconcileAudioState();
      }
      return;
    }
    consecutiveFrameMisses = 0;
    physics.setFrame(res);
    const frameBypass = typeof res.bypass === 'boolean' ? res.bypass : null;
    updateMeters(res.dyn || null, frameBypass);
    updateBandCuts(res);
    if (typeof updateLocalSignalCard === 'function') updateLocalSignalCard(res);
  });
}
function startFrames() {
  if (frameTimer || document.hidden) return;
  consecutiveFrameMisses = 0;
  frameTimer = setInterval(requestAudioFrame, 66);
}
function pauseFrames() {
  if (frameTimer) clearInterval(frameTimer);
  frameTimer = null;
  frameInFlight = false;
  consecutiveFrameMisses = 0;
}
function stopFrames() {
  pauseFrames();
  physics.setFrame(null);
  updateMeters(null);
  updateBandCuts(null);
  if (typeof updateLocalSignalCard === 'function') updateLocalSignalCard(null);
}

// ---------- Dynamics meters ----------
// 2B: signed asymmetric -14..+6 dB MATCH bar (unity tick at 70%), explicit "off" when AUTO/MATCH bypassed.
const METER_MAX_DB = 12;
const MATCH_MIN_DB = -14;
const MATCH_MAX_DB = 6;
const MATCH_SPAN_DB = MATCH_MAX_DB - MATCH_MIN_DB; // 20 dB; unity 0 dB sits at 70%
const METER_FALL_PER_FRAME = 1.4;

function isMeterStageOff(key, frameBypass = null, frameDyn = null) {
  const bypassed = typeof frameBypass === 'boolean'
    ? frameBypass
    : (typeof currentParams !== 'undefined' && !!currentParams.bypass);
  if (bypassed) return true;
  if (key === 'comp') {
    if (frameDyn && typeof frameDyn.compOff === 'boolean') return frameDyn.compOff;
    if (frameDyn?.stageOff && typeof frameDyn.stageOff.comp === 'boolean') return frameDyn.stageOff.comp;
    return typeof bandOff !== 'undefined' && !!bandOff.comp;
  }
  if (key === 'match') {
    if (frameDyn?.modes && typeof frameDyn.modes.match === 'boolean') return !frameDyn.modes.match;
    return typeof dynamics !== 'undefined' && !dynamics.match;
  }
  return false;
}

function paintMeterResting(key, m, label) {
  if (m.idle === label) return;
  m.shown = 0;
  m.shownSigned = 0;
  m.idle = label;
  m.lastTransform = 'scaleX(0)';
  m.lastBand = 0;
  m.lastBoost = false;
  m.lastNow = '0';
  m.lastText = label;
  m.bar.firstElementChild.style.transform = 'scaleX(0)';
  m.bar.classList.remove('warn', 'heavy', 'boost');
  m.bar.setAttribute('aria-valuenow', '0');
  if (label === 'off') m.bar.setAttribute('aria-valuetext', 'off');
  else m.bar.removeAttribute('aria-valuetext');
  m.val.textContent = label;
  m.val.classList.add('idle');
}

function updateMeters(dyn, frameBypass = null) {
  for (const [key, m] of Object.entries(meters)) {
    if (!m.bar || !m.val) continue;
    if (isMeterStageOff(key, frameBypass, dyn)) {
      paintMeterResting(key, m, 'off');
      continue;
    }
    if (!dyn) {
      paintMeterResting(key, m, 'idle');
      continue;
    }
    const raw = Number(dyn[key === 'comp' ? 'leveler' : key]) || 0;
    if (key === 'match') {
      const prev = Number(m.shownSigned) || 0;
      const sameSign = (raw >= 0 && prev >= 0) || (raw <= 0 && prev <= 0);
      if (!sameSign || Math.abs(raw) >= Math.abs(prev) - METER_FALL_PER_FRAME) {
        m.shownSigned = raw;
      } else {
        m.shownSigned = prev > 0 ? Math.max(0, prev - METER_FALL_PER_FRAME) : Math.min(0, prev + METER_FALL_PER_FRAME);
      }
      const clamped = Math.max(MATCH_MIN_DB, Math.min(MATCH_MAX_DB, m.shownSigned));
      let tf = 'scaleX(0)';
      if (clamped < -0.02) {
        const startPct = ((clamped - MATCH_MIN_DB) / MATCH_SPAN_DB) * 100;
        const span = Math.abs(clamped) / MATCH_SPAN_DB;
        tf = `translateX(${startPct.toFixed(2)}%) scaleX(${span.toFixed(3)})`;
      } else if (clamped > 0.02) {
        const span = clamped / MATCH_SPAN_DB;
        tf = `translateX(70%) scaleX(${span.toFixed(3)})`;
      }
      if (m.lastTransform !== tf) {
        m.lastTransform = tf;
        m.bar.firstElementChild.style.transform = tf;
      }
      const isBoost = clamped > 0.05;
      const band = clamped <= -8 ? 2 : (clamped <= -3 ? 1 : 0);
      if (m.lastBand !== band || m.lastBoost !== isBoost) {
        m.lastBand = band;
        m.lastBoost = isBoost;
        m.bar.classList.toggle('boost', isBoost);
        m.bar.classList.toggle('warn', !isBoost && band === 1);
        m.bar.classList.toggle('heavy', !isBoost && band === 2);
      }
      const nowStr = clamped.toFixed(1);
      if (m.lastNow !== nowStr) {
        m.lastNow = nowStr;
        m.bar.setAttribute('aria-valuenow', nowStr);
      }
      const text = `${m.shownSigned > 0.05 ? '+' : m.shownSigned < -0.05 ? '−' : ''}${Math.abs(m.shownSigned).toFixed(1)} dB`;
      if (m.lastText !== text) {
        m.lastText = text;
        m.val.textContent = text;
        m.bar.setAttribute('aria-valuetext', text);
      }
      if (m.idle !== false) {
        m.idle = false;
        m.val.classList.remove('idle');
      }
      continue;
    }

    const size = Math.abs(raw);
    if (size >= m.shown - METER_FALL_PER_FRAME) { m.shown = size; m.sign = raw < 0 ? -1 : 1; }
    else m.shown -= METER_FALL_PER_FRAME;
    const scale = Math.max(0, Math.min(1, m.shown / METER_MAX_DB));
    const tf = `scaleX(${scale.toFixed(3)})`;
    if (m.lastTransform !== tf) {
      m.lastTransform = tf;
      m.bar.firstElementChild.style.transform = tf;
    }
    const band = m.shown >= 8 ? 2 : (m.shown >= 3 ? 1 : 0);
    if (m.lastBand !== band) {
      m.lastBand = band;
      m.bar.classList.toggle('warn', band === 1);
      m.bar.classList.toggle('heavy', band === 2);
    }
    const nowStr = Math.min(METER_MAX_DB, m.shown).toFixed(1);
    if (m.lastNow !== nowStr) {
      m.lastNow = nowStr;
      m.bar.setAttribute('aria-valuenow', nowStr);
    }
    const signed = -m.shown;
    const text = `${signed < -0.05 ? '−' : ''}${Math.abs(signed).toFixed(1)} dB`;
    if (m.lastText !== text) {
      m.lastText = text;
      m.val.textContent = text;
      m.bar.setAttribute('aria-valuetext', text);
    }
    if (m.idle !== false) {
      m.idle = false;
      m.val.classList.remove('idle');
    }
  }
  if (dyn && dyn.available === false && !dynUnavailableTold) {
    dynUnavailableTold = true;
    showHint('Some audio options are unavailable. The EQ uses the original stage where needed.', 8000);
  }
}

function syncMeterBypassLabels() {
  for (const [key, m] of Object.entries(meters)) {
    if (!m.bar || !m.val) continue;
    if (isMeterStageOff(key)) paintMeterResting(key, m, 'off');
    else if (!isCapturingActive) paintMeterResting(key, m, 'idle');
  }
}

function normaliseDyn(d) {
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

function applyDynamicsToUI() {
  if (modeLeveler) modeLeveler.value = dynamics.bassGuard ? 'guard' : dynamics.leveler;
  if (modeLimiter) modeLimiter.value = dynamics.limiter;
  if (modeCeiling) modeCeiling.value = dynamics.ceiling;
  renderBandTags();
}

// ---------- Side panel Local Signal card (3A-local, strictly measurable local values, no F-09 delay guess) ----------
function setSigField(key, text) {
  const el = sigEls[key];
  if (!el || sigLast[key] === text) return;
  sigLast[key] = text;
  el.textContent = text;
}

function describeActiveModes(frameBypass = null, frameDyn = null) {
  const p = getParamsFromUI();
  const bypassed = typeof frameBypass === 'boolean' ? frameBypass : !!p.bypass;
  if (bypassed) return 'Bypassed (direct pass-through)';
  const localOff = typeof bandOff !== 'undefined' ? bandOff : {};
  const stageOff = frameDyn && typeof frameDyn.stageOff === 'object' ? frameDyn.stageOff : null;
  const hpfOff = stageOff && typeof stageOff.hpf === 'boolean' ? stageOff.hpf : !!localOff.hpf;
  const bassOff = stageOff && typeof stageOff.bass === 'boolean' ? stageOff.bass : !!localOff.bass;
  const compOff = (frameDyn && typeof frameDyn.compOff === 'boolean')
    ? frameDyn.compOff
    : (stageOff && typeof stageOff.comp === 'boolean' ? stageOff.comp : !!localOff.comp);
  const fm = frameDyn && typeof frameDyn.filterModes === 'object' ? frameDyn.filterModes : null;
  const hpfSlope = fm ? fm.hpfSlope : p.hpfSlope;
  const bassShape = fm ? fm.bassShape : p.bassShape;
  const d = (frameDyn && typeof frameDyn.modes === 'object') ? frameDyn.modes : dynamics;
  const active = [];
  if (!hpfOff && hpfSlope === 24) active.push('Steep HPF');
  if (!bassOff) {
    if (bassShape === 'tight') active.push('Tight Bass');
    else if (bassShape === 'deep') active.push('Deep Bass');
  }
  if (!compOff) {
    if (d.bassGuard) active.push('Bass guard');
    else if (d.leveler === 'slow') active.push('Slow release');
    else if (d.leveler === 'bass') active.push('Bass only');
  }
  if (d.match) active.push('MATCH on');
  if (d.limiter === 'lookahead') active.push('Look-ahead');
  if (d.ceiling === 'warm') active.push('Warm ceiling');
  return active.length ? active.join(' · ') : '1.4.0 defaults';
}

function updateLocalSignalCard(frame = physics.frame) {
  if (!sigEls.pill) return;
  const sum = frame && typeof physics.spectrumSummary === 'function' ? physics.spectrumSummary(frame) : null;
  const frameBypass = (frame && typeof frame.bypass === 'boolean') ? frame.bypass : null;
  const frameDyn = (frame && typeof frame.dyn === 'object') ? frame.dyn : null;
  const isBypassed = frameBypass !== null ? frameBypass : !!currentParams.bypass;
  setSigField('pill', isCapturingActive ? 'Live' : 'Standby');
  setSigField('engine', isCapturingActive
    ? `${sum ? sum.rateLabel : `${+(physics.sampleRate / 1000).toFixed(1)} kHz`} · Stereo · ${isBypassed ? 'Bypassed' : 'Active'}`
    : 'Standby (EQ off)');
  setSigField('buffer', currentMovieMode ? 'Movie (low-delay)' : 'Music (playback)');
  if (!isCapturingActive || !sum) {
    setSigField('spectrum', 'idle');
  } else if (sum.silent) {
    setSigField('spectrum', isBypassed ? 'bypass · silent' : 'silent');
  } else {
    const fmtDb = (v) => `${v < -0.05 ? '−' : ''}${Math.abs(v).toFixed(1)}`;
    setSigField('spectrum', isBypassed
      ? `bypass · ${fmtDb(sum.outDb)} dB`
      : `in ${fmtDb(sum.inDb)} → out ${fmtDb(sum.outDb)} dB`);
  }
  setSigField('modes', describeActiveModes(frameBypass, frameDyn));
  const isFactory = factoryPresetNames.includes(currentPresetName);
  const hasSwitches = presetHasSavedSwitches(presets[currentPresetName]);
  const scope = (!isFactory && hasSwitches) ? 'EQ + switches' : 'EQ only';
  setSigField('preset', `${scope} · ${currentPresetName}`);
}

function noteSurfaceEdit() {
  surfaceEditSeq += 1;
  return surfaceEditSeq;
}

function sendDynamicsUpdate(delta) {
  flushPendingSliderEdit();
  const editAtSend = noteSurfaceEdit();
  const gen = presetUiGen;
  dynamics = normaliseDyn(dynamics);
  chrome.runtime.sendMessage({ type: 'EDIT_DYNAMICS', dynamics: delta, ...viewTag() }, (res) => {
    if (chrome.runtime.lastError) return;
    if (handleRefusal(res, gen, editAtSend)) return;
    noteAccepted(res);
    if (mayPaint(res, gen, editAtSend)) paintPresetSnapshot(res);
  });
  applyDynamicsToUI();
  checkPresetModificationState();
}

if (modeHpf) modeHpf.onchange = () => sendAudioParamUpdate({ hpfSlope: Number(modeHpf.value) });
if (modeBass) modeBass.onchange = () => sendAudioParamUpdate({ bassShape: modeBass.value });
if (modeLeveler) modeLeveler.onchange = () => {
  const guard = modeLeveler.value === 'guard';
  const delta = guard ? { bassGuard: true, leveler: 'full' } : { leveler: modeLeveler.value };
  delete dynamics.bassGuard;
  Object.assign(dynamics, delta);
  sendDynamicsUpdate(delta);
};
if (modeLimiter) modeLimiter.onchange = () => { dynamics.limiter = modeLimiter.value; sendDynamicsUpdate({ limiter: dynamics.limiter }); };
if (modeCeiling) modeCeiling.onchange = () => { dynamics.ceiling = modeCeiling.value; sendDynamicsUpdate({ ceiling: dynamics.ceiling }); };
let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { physics.resize(); }, 60);
});

// Hints float just above the footer (popup.css .hint, 1.5.13), so showing one never makes the screen taller; keep that
// offset in step with the footer's height.
const footEl = document.querySelector('.foot');
function syncHintDock() {
  const style = document.body && document.body.style;
  if (footEl && style && typeof style.setProperty === 'function') style.setProperty('--foot-h', `${footEl.offsetHeight}px`);
}
syncHintDock();
if (footEl && typeof ResizeObserver === 'function') new ResizeObserver(syncHintDock).observe(footEl);

function showHint(text, ms = 4000) {
  if (!hintEl) return;
  clearTimeout(hintHideTimer);
  hintEl.classList.remove('transport-hint', 'error');
  if (typeof hintEl.setAttribute === 'function') hintEl.setAttribute('role', 'status');
  hintEl.textContent = text;
  hintEl.hidden = !text;
  if (text && ms) hintHideTimer = setTimeout(() => { hintEl.hidden = true; }, ms);
}
let hintHideTimer = null;

function showErrorBanner(text) {
  if (!hintEl) return;
  clearTimeout(hintHideTimer);
  hintEl.classList.remove('transport-hint');
  hintEl.classList.add('error');
  if (typeof hintEl.setAttribute === 'function') hintEl.setAttribute('role', 'alert');
  hintEl.textContent = '';
  const msg = document.createElement('span');
  msg.textContent = text;
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'hint-dismiss';
  dismiss.textContent = 'Dismiss';
  dismiss.onclick = () => { hintEl.hidden = true; hintEl.classList.remove('error'); };
  hintEl.appendChild(msg);
  hintEl.appendChild(dismiss);
  hintEl.hidden = false;
}

// Stay-open window only: size the window to its content. (Chrome sizes the toolbar popup itself.)
function fitUndockedWindow() {
  if (!isUndocked || !chrome.windows) return;
  const targetW = document.body.offsetWidth || 440;
  const targetH = document.querySelector('.popup-container').offsetHeight;
  chrome.windows.getCurrent((win) => {
    if (chrome.runtime.lastError || !win || win.type !== 'popup') return;
    const chromeW = Math.max(0, window.outerWidth - window.innerWidth);
    const chromeH = Math.max(0, window.outerHeight - window.innerHeight);
    chrome.windows.update(win.id, { width: targetW + chromeW, height: targetH + chromeH });
  });
}

// ---------- Themes ----------
function applyTheme(theme) {
  document.body.classList.remove(...THEMES);
  if (theme && theme !== 'theme-cyan') document.body.classList.add(theme);
  themeDots.querySelectorAll('.dot').forEach((d) => {
    const sel = d.dataset.theme === (theme || 'theme-cyan');
    d.classList.toggle('sel', sel);
    d.setAttribute('aria-pressed', String(sel));
  });
  if (typeof physics.syncTheme === 'function') physics.syncTheme();
  if (typeof physics.drawBode === 'function') physics.drawBode();
  if (!physics.frame && typeof physics.drawIdle === 'function') physics.drawIdle();
  if (minibar.win) syncMinibarTheme();
}

chrome.storage.local.get('visualTheme', (data) => applyTheme(THEMES.includes(data.visualTheme) ? data.visualTheme : 'theme-cyan'));

if (chrome.windows && typeof chrome.windows.getCurrent === 'function') {
  chrome.windows.getCurrent((win) => {
    if (!chrome.runtime.lastError && win && win.id !== undefined) currentWindowId = win.id;
  });
}

themeDots.querySelectorAll('.dot').forEach((dot) => {
  dot.onclick = () => {
    applyTheme(dot.dataset.theme);
    chrome.storage.local.set({ visualTheme: dot.dataset.theme });
  };
});

// ---------- Initial state ----------
function normaliseBypass(p) {
  // Older saved values used `eq` for the whole 3-band EQ, `comp` beside autoBalance, and `speed` for the pitch switch.
  const b = { ...(p.stageBypass || {}) };
  if (b.eq) { b.bass = b.mid = b.high = true; delete b.eq; }
  if (b.comp) { p.autoBalance = false; delete b.comp; }
  p.stageBypass = { hpf: !!b.hpf, bass: !!b.bass, mid: !!b.mid, high: !!b.high, gain: !!b.gain, pitch: !!(b.pitch || b.speed) };
  return p;
}

chrome.runtime.sendMessage({ type: 'GET_STATE' }, (response) => {
  if (chrome.runtime.lastError || !response) return;

  isCapturingActive = !!response.isCapturing;
  factoryPresetNames = response.factoryPresets || [];
  // A refusal reply can already have painted a newer state here; this older read must not replace it.
  const openedRev = Number.isInteger(response.stateRev) ? response.stateRev : 0;
  const opened = openedRev >= viewRev;
  if (opened) {
    viewRev = openedRev;
    presets = response.presets || {};
    presetCacheRev = openedRev;
    authoritativePresetPaint = true;
    currentPresetName = response.currentPreset || "Punchy Bass & Clarity";
    currentParams = normaliseBypass(stripDynamics(response.currentParams || presets[currentPresetName] || {}));
    // Hydrate only. A preset's saved switches are not applied again on open.
    dynamics = normaliseDyn(response.dynamics);
  }
  stayOpen = !!response.stayOpen;
  toggleStayOpen.checked = stayOpen;

  updateEqPowerUI(isCapturingActive, response.capturedTabTitle);
  populatePresets(currentPresetName);
  if (opened) {
    applyParamsToUI(currentParams);
    applyDynamicsToUI();
  }
  updateMovieModeUI(response, { checkSavedPitch: true });

  if (opened) {
    const selected = presets[currentPresetName];
    activePresetBaseline = selected ? { ...normaliseBypass(stripDynamics(selected)) } : null;
    // EQ-only presets (legacy custom and factory) compare EQ only, so opening one does not
    // treat the switches already in force as a saved baseline.
    switchBaseline = presetHasSavedSwitches(selected) ? normaliseDyn(selected.dynamics) : null;
  }
  checkPresetModificationState();

  physics.updateState(currentParams, isCapturingActive);
  if (isCapturingActive) startFrames();
  requestAnimationFrame(fitUndockedWindow);

  watchPresetView();

  if (query.get('minibar') === '1') {
    showMinibarScrim('Click "Mini bar" here to float it. Chrome only lets it open from this window, and it stays as long as this window is open.');
  }
  if (isPanel) {
    chrome.storage.local.get('minibarHint', (d) => {
      if (!d.minibarHint) return;
      const ts = Number(d.minibarHint);
      chrome.storage.local.remove('minibarHint');
      if (Number.isFinite(ts) && Date.now() - ts < 10000) {
        showMinibarScrim('Click "Mini bar" here to float it. It stays as long as this panel is open.');
      }
    });
  }
});

if (isPanel && chrome.storage?.onChanged?.addListener) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.minibarHint?.newValue) {
      const ts = Number(changes.minibarHint.newValue);
      chrome.storage.local.remove('minibarHint');
      if (Number.isFinite(ts) && Date.now() - ts < 10000) {
        showMinibarScrim('Click "Mini bar" here to float it. It stays as long as this panel is open.');
      }
    }
  });
}

// ---------- Track info polling ----------
let trackRead = 0;
function refreshTrackInfo() {
  const read = ++trackRead;
  chrome.runtime.sendMessage({ type: 'FORWARD_PLAYER_COMMAND', command: { type: 'GET_TRACK_INFO' } }, (res) => {
    if (read !== trackRead) return;
    if (chrome.runtime.lastError || !res?.title) globalThis.releasePanel?.update(null);
    if (chrome.runtime.lastError) return;
    if (res && res.title) {
      mediaTabMissing = false;
      currentTrackInfo = res;
      updatePlayerUI(res);
    } else if (res && res.success === false && res.error === 'No media tab found') {
      showNoMediaTab();
    } else if (res && res.success === false && /^Connecting/i.test(playerTitle.textContent || '')) {
      playerTitle.textContent = 'Tab unreachable';
      playerArtist.textContent = 'Reload the media tab';
    }
  });
}

// No media tab is open (1.5.13): say so in the header, which otherwise kept "Connecting…" for as long as the screen was
// open. The next poll that finds a tab shows it as usual.
function showNoMediaTab() {
  if (mediaTabMissing) return;
  mediaTabMissing = true;
  currentTrackInfo = null;
  playerTitle.textContent = 'No media tab found';
  playerArtist.textContent = 'Open a music or video tab';
  playerMeta.textContent = '';
  playerProgressFill.style.transform = 'scaleX(0)';
  lastArtwork = '';
  if (typeof lastPlayerUi !== 'undefined') lastPlayerUi = null;
  setArtwork('');
  playIcon.setAttribute('href', '#s-play');
  if (typeof minibar !== 'undefined' && minibar.win && typeof renderMinibarNoMedia === 'function') renderMinibarNoMedia();
}

// m:ss, and h:mm:ss from an hour up (films, long sets).
function formatTime(secs) {
  if (!Number.isFinite(secs) || secs < 0) return '0:00';
  const total = Math.floor(secs);
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const two = (n) => (n < 10 ? '0' : '') + n;
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

let lastArtwork = null;
let lastPlayerUi = null;
function updatePlayerUI(info) {
  if (!info) return;
  globalThis.releasePanel?.update(info);
  const title = info.title || 'Unknown Track';
  const artist = info.artist || 'Unknown Artist';
  const hasTime = typeof info.duration === 'number' && info.duration > 0;
  const meta = hasTime ? ` · ${formatTime(info.currentTime || 0)} / ${formatTime(info.duration)}` : '';
  const ratio = hasTime ? Math.max(0, Math.min(1, (info.currentTime || 0) / info.duration)) : 0;
  const progressTransform = `scaleX(${ratio.toFixed(4)})`;
  const isPlaying = !!info.isPlaying;
  const favFound = !!info.favoriteFound;
  const isFav = favFound && !!info.isFavorite;
  const prev = lastPlayerUi;

  if (!prev || prev.title !== title) playerTitle.textContent = title;
  if (!prev || prev.artist !== artist) playerArtist.textContent = artist;
  if (!prev || prev.meta !== meta) playerMeta.textContent = meta;
  if (!prev || prev.progressTransform !== progressTransform) playerProgressFill.style.transform = progressTransform;

  if (info.artwork !== lastArtwork) {
    lastArtwork = info.artwork;
    setArtwork(info.artwork);
  }

  if (!prev || prev.isPlaying !== isPlaying) {
    playIcon.setAttribute('href', isPlaying ? '#s-pause' : '#s-play');
    playerBtnPlay.title = isPlaying ? 'Pause' : 'Play';
    playerBtnPlay.setAttribute('aria-label', isPlaying ? 'Pause' : 'Play');
  }
  if (!prev || prev.favFound !== favFound || prev.isFav !== isFav) {
    updateHeartUI(info);
  }
  lastPlayerUi = { title, artist, meta, progressTransform, isPlaying, favFound, isFav };
  if (minibar.win) renderMinibar(info);
}

// Both art images share one URL. Tidal's 1280 px size is missing for some old albums: step down on error.
function setArtwork(url) {
  for (const img of [artCover, artSlice]) {
    if (url) { img.src = url; img.hidden = false; }
    else { img.hidden = true; img.removeAttribute('src'); }
  }
}
artCover.onerror = () => {
  const src = artCover.getAttribute('src') || '';
  const smaller = src.includes('/1280x1280.') ? src.replace('/1280x1280.', '/640x640.')
    : src.includes('/640x640.') ? src.replace('/640x640.', '/320x320.') : '';
  if (smaller) setArtwork(smaller); else setArtwork('');
};

function updateHeartUI(info) {
  const found = !!info.favoriteFound;
  const on = found && !!info.isFavorite;
  playerBtnFav.classList.toggle('unavailable', !found);
  playerBtnFav.classList.toggle('on', on);
  playerBtnFav.setAttribute('aria-pressed', String(on));
  if (!found) playerBtnFav.setAttribute('aria-disabled', 'true');
  else playerBtnFav.removeAttribute('aria-disabled');
  playerBtnFav.title = !found
    ? "Tidal's heart button was not found on this page, so this can't be changed from here."
    : (on ? 'In My Collection. Click to remove.' : 'Add to My Collection');
}

let trackPollInterval = null;
function startTrackPolling() {
  if (trackPollInterval) return;
  trackPollInterval = setInterval(refreshTrackInfo, 1000);
}
function pauseTrackPolling() {
  if (trackPollInterval) {
    clearInterval(trackPollInterval);
    trackPollInterval = null;
  }
}
if (!document.hidden) {
  refreshTrackInfo();
  startTrackPolling();
}

let audioReconcileInFlight = false;
function reconcileAudioState() {
  if (audioReconcileInFlight) return;
  audioReconcileInFlight = true;
  chrome.runtime.sendMessage({ type: 'GET_STATE' }, (res) => {
    audioReconcileInFlight = false;
    if (chrome.runtime.lastError || !res) return;
    if (typeof res.isCapturing === 'boolean') {
      const wasCapturing = isCapturingActive;
      const title = res.capturedTabTitle || null;
      if (res.isCapturing !== wasCapturing || (res.isCapturing && title !== lastCapturedTabTitle)) {
        updateEqPowerUI(res.isCapturing, title);
        if (res.isCapturing !== wasCapturing) physics.updateState(currentParams, res.isCapturing);
      }
    }
    if ('movieMode' in res) updateMovieModeUI(res);
  });
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    pauseFrames();
    if (!minibar.win) pauseTrackPolling();
  } else {
    if (isCapturingActive) {
      startFrames();
      requestAudioFrame();
    }
    startTrackPolling();
    refreshTrackInfo();
    reconcileAudioState();
  }
});
window.addEventListener('pagehide', () => {
  flushPendingSliderEdit();
  stopFrames();
  pauseTrackPolling();
  if (typeof physics.destroy === 'function') physics.destroy();
});

// ---------- Transport ----------
function playerCommand(command, after = 250) {
  chrome.runtime.sendMessage({ type: 'FORWARD_PLAYER_COMMAND', command }, (res) => {
    if (chrome.runtime.lastError) return;
    if (res && res.title) updatePlayerUI(res);
    setTimeout(refreshTrackInfo, after);
  });
}

function handlePlayPause() { cancelTransportFeedback(); playerCommand({ type: 'TOGGLE_PLAY_PAUSE' }); }
// After Next, Previous or a jump into the next track, the screen still shows the old track for up to a second;
// jumps wait for the new one (at most 2 s, 3 s after an end jump), so a quick click never skips it or seeks it
// to the old track's time. Previous that only restarts the same track holds jumps for those 2 s.
let leavingTrack = null;
const leaveTrack = (ms) => { leavingTrack = currentTrackInfo ? { title: currentTrackInfo.title, until: Date.now() + ms } : null; };

const jumpHints = {
  moving: 'Moving playback…',
  held: 'Waiting for the track to change',
  start: 'Already at the start',
  seek: "This page isn't allowing seeking right now",
  helper: 'Reload the tab once, then try again',
  unreachable: "Can't reach the tab. Reload it and try again",
  missing: 'No media tab found. Open one and try again',
  next: "The page didn't move to the next track"
};
let pendingTransport = null;

function showTransportHint(text, ms = 4000) {
  showHint(text, ms);
  if (hintEl && text) hintEl.classList.add('transport-hint');
}

function cancelTransportFeedback() {
  if (pendingTransport) {
    clearTimeout(pendingTransport.progress);
    clearTimeout(pendingTransport.deadline);
    pendingTransport = null;
  }
  if (hintEl && hintEl.classList.contains('transport-hint')) showTransportHint('');
}

function heldForTrack() {
  if ((pendingTransport && pendingTransport.command.type === 'NEXT_TRACK')
    || (leavingTrack && currentTrackInfo && currentTrackInfo.title === leavingTrack.title && Date.now() < leavingTrack.until)) {
    if (pendingTransport) pendingTransport.held = true;
    showTransportHint(jumpHints.held);
    return true;
  }
  return false;
}

function confirmedPlayerCommand(command) {
  cancelTransportFeedback();
  const attempt = { command, held: false, track: currentTrackInfo };
  pendingTransport = attempt;
  attempt.progress = setTimeout(() => {
    if (pendingTransport === attempt && !attempt.held) showTransportHint(jumpHints.moving, 0);
  }, 400);
  const finish = (res, failed) => {
    if (pendingTransport !== attempt) return; // a newer command owns the feedback
    clearTimeout(attempt.progress);
    clearTimeout(attempt.deadline);
    pendingTransport = null;
    let text = '';
    if (failed || !res || !['confirmed', 'cancelled', 'exhausted'].includes(res.status)) {
      text = res?.error === 'No media tab found' ? jumpHints.missing : jumpHints.unreachable;
    }
    else if (res.status === 'exhausted') text = jumpHints[res.reason] || jumpHints.seek;
    else if (res.status === 'confirmed' && res.success !== true) text = jumpHints.unreachable;
    if (text || res?.status === 'cancelled' || res?.status === 'confirmed') leavingTrack = null;
    showTransportHint(text);
    // Paint only observed playback, never the requested target or an unverified reply.
    if (!text && res?.status === 'confirmed' && res.title) {
      currentTrackInfo = res;
      updatePlayerUI(res);
    }
    setTimeout(refreshTrackInfo, 250);
  };
  // All seek routes, including a no-button Next's end fallback, finish within this bound.
  attempt.deadline = setTimeout(() => finish(null, true), 10000);
  try {
    chrome.runtime.sendMessage({ type: 'FORWARD_PLAYER_COMMAND', command }, (res) => finish(res, !!chrome.runtime.lastError));
  } catch (_) { finish(null, true); }
}

function handlePrev() { cancelTransportFeedback(); leaveTrack(2000); playerCommand({ type: 'PREV_TRACK' }, 300); }
function handleNext() {
  if (heldForTrack()) return;
  leaveTrack(3000);
  confirmedPlayerCommand({ type: 'NEXT_TRACK' });
}

function handleJump(deltaSecs) {
  if (heldForTrack()) return;
  leavingTrack = null;
  // A jump still on its way is where the next one starts (1.5.13): two quick +30 s taps move 60 s. The second tap used
  // to start from the old position again, so it landed where the first one did and was lost.
  const previous = pendingTransport?.track;
  const sameTrack = previous && currentTrackInfo && previous.title === currentTrackInfo.title
    && previous.artist === currentTrackInfo.artist
    && (!previous.trackUrl || !currentTrackInfo.trackUrl || previous.trackUrl === currentTrackInfo.trackUrl)
    && (!previous.mediaSrc || !currentTrackInfo.mediaSrc || previous.mediaSrc === currentTrackInfo.mediaSrc);
  const onItsWay = sameTrack && pendingTransport.command.type === 'SEEK_AUDIO' ? pendingTransport.command.time : null;
  cancelTransportFeedback();
  if (!currentTrackInfo || !currentTrackInfo.duration) {
    showTransportHint(currentTrackInfo ? jumpHints.helper : mediaTabMissing ? jumpHints.missing : jumpHints.unreachable);
    return;
  }
  const dur = currentTrackInfo.duration;
  const cur = onItsWay !== null ? onItsWay : (currentTrackInfo.currentTime || 0);
  if (deltaSecs < 0 && cur <= 0) {
    showTransportHint(jumpHints.start);
    return;
  }
  if (deltaSecs > 0 && cur + deltaSecs >= dur - 0.5) {
    // The jump reaches the end: finish this track and go to the next one, as if it had played out.
    leaveTrack(3000);
    confirmedPlayerCommand({ type: 'NEXT_TRACK', orEnd: true });
    return;
  }
  // `time` is where that leads as far as this screen knows; the page works it out again from `delta` and its own clock,
  // which at 2x is up to 2 s further on than the last look (1.5.14).
  const newTime = Math.max(0, Math.min(dur, cur + deltaSecs));
  confirmedPlayerCommand({ type: 'SEEK_AUDIO', time: newTime, delta: deltaSecs });
}

function handleFav() {
  if (playerBtnFav.classList.contains('unavailable')) {
    showHint("Tidal's heart button was not found in the player bar, so nothing was changed.");
    return;
  }
  chrome.runtime.sendMessage({ type: 'FORWARD_PLAYER_COMMAND', command: { type: 'TOGGLE_FAVORITE' } }, (res) => {
    if (chrome.runtime.lastError) return;
    if (res && res.found === false) showHint("Tidal's heart button was not found in the player bar, so nothing was changed.");
    setTimeout(refreshTrackInfo, 300);
  });
}

playerBtnPlay.onclick = handlePlayPause;
playerBtnPrev.onclick = handlePrev;
playerBtnNext.onclick = handleNext;
playerBtnBack15.onclick = () => handleJump(-15);
playerBtnFwd30.onclick = () => handleJump(30);
playerBtnFav.onclick = handleFav;

// ---------- EQ power & Movie mode (1.5.5 L-01, 1.5.6 L-02) ----------
function flashMovieAlert(text, ms = 4500) {
  if (!movieStatusLine) return;
  clearTimeout(movieAlertTimer);
  movieAlertText = text || '';
  syncMoviePresentation();
  if (movieAlertText && ms > 0) {
    movieAlertTimer = setTimeout(() => {
      movieAlertText = '';
      syncMoviePresentation();
    }, ms);
  }
}

function showMoviePitchAlert(customMsg, ms = 4500) {
  if (customMsg) {
    flashMovieAlert(customMsg, ms);
    return;
  }
  const savedSt = parseFloat(sliderPitch.value) || 0;
  const detail = Math.abs(savedSt) >= 0.05 ? ` (${fmt.pitch(savedSt)} saved)` : '';
  flashMovieAlert(`Pitch${detail} is disabled in Movie mode (~140 ms delay) — click MOVIE to allow`, ms);
}

function notifyPitchLocked() {
  showMoviePitchAlert();
}

function syncMoviePresentation() {
  syncBandCutVisibility();
  if (btnMovieMode) {
    const on = !!currentMovieMode;
    const manualOff = currentMovieOverride === false;
    const auto = currentMovieOverride == null;
    btnMovieMode.className = 'movie-badge ' + (manualOff ? 'manual-off' : (on ? 'on' : 'off'));
    btnMovieMode.setAttribute('aria-pressed', on ? 'true' : 'false');
    btnMovieMode.setAttribute('aria-label', auto ? 'Movie mode, automatic' : 'Movie mode, manual');
    btnMovieMode.textContent = manualOff ? 'MOVIE · OFF' : (auto ? (on ? 'MOVIE · AUTO' : 'MOVIE') : (on ? 'MOVIE · ON' : 'MOVIE · OFF'));
  }

  const savedSt = sliderPitch ? (parseFloat(sliderPitch.value) || 0) : 0;
  const hasSavedShift = Math.abs(savedSt) >= 0.05 && !bandOff.pitch;

  if (pitchRow && pitchTag && sliderPitch && valPitch) {
    if (currentMovieMode) {
      pitchRow.classList.add('is-off', 'movie-locked');
      pitchTag.classList.add('off', 'movie-locked');
      pitchTag.setAttribute('aria-pressed', 'false');
      pitchTag.setAttribute('aria-disabled', 'true');
      pitchTag.title = 'Pitch is disabled in Movie mode (~140 ms granular window). Saved preset pitch is preserved and resumes when Movie mode turns off.';
      if (pitchSub) pitchSub.textContent = 'off in Movie';
      valPitch.textContent = 'OFF';
      valPitch.title = hasSavedShift
        ? `Saved: ${fmt.pitch(savedSt)} (disabled in Movie mode)`
        : 'Disabled in Movie mode (~140 ms granular window)';
      sliderPitch.setAttribute('aria-disabled', 'true');
      pitchNudges.forEach((b) => b.setAttribute('aria-disabled', 'true'));
    } else {
      pitchRow.classList.remove('movie-locked');
      pitchTag.classList.remove('movie-locked');
      pitchTag.removeAttribute('aria-disabled');
      sliderPitch.removeAttribute('aria-disabled');
      pitchNudges.forEach((b) => b.removeAttribute('aria-disabled'));
      if (pitchSub) pitchSub.textContent = 'key, same speed';
      valPitch.textContent = fmt.pitch(savedSt);
      valPitch.title = 'Double-click: neutral / restore';
      const off = !!bandOff.pitch;
      pitchTag.classList.toggle('off', off);
      pitchTag.setAttribute('aria-pressed', String(!off));
      pitchRow.classList.toggle('is-off', off);
      pitchTag.title = off
        ? 'Pitch is off (the value is kept). Click to switch it back on.'
        : 'Pitch is on. Click to switch it off without losing the value.';
    }
  }

  if (movieStatusLine) {
    if (movieAlertText) {
      movieStatusLine.className = 'movie-status-line on active alert';
      movieStatusLine.textContent = movieAlertText;
    } else if (currentMovieMode) {
      movieStatusLine.className = 'movie-status-line on active';
      movieStatusLine.textContent = hasSavedShift
        ? `Pitch off (${fmt.pitch(savedSt)} saved) · short video buffer`
        : 'Pitch off for sync · short video buffer';
    } else if (currentMovieOverride === false) {
      movieStatusLine.className = 'movie-status-line manual-off off';
      movieStatusLine.textContent = 'Movie off (manual) · music buffer · Pitch on';
    } else {
      movieStatusLine.className = 'movie-status-line off';
      movieStatusLine.textContent = 'Music buffer · auto low-delay on video';
    }
  }
}

function updateMovieModeUI(res, { checkSavedPitch = false } = {}) {
  if (!res) return;
  const wasMovie = currentMovieMode;
  currentMovieMode = !!res.movieMode;
  if ('movieOverride' in res) {
    currentMovieOverride = res.movieOverride ?? null;
  }
  if (!currentMovieMode && movieAlertText) {
    clearTimeout(movieAlertTimer);
    movieAlertText = '';
  }
  syncMoviePresentation();
  updateLocalSignalCard();
  if (currentMovieMode && (!wasMovie || checkSavedPitch)) {
    const savedSt = sliderPitch ? (parseFloat(sliderPitch.value) || 0) : 0;
    if (Math.abs(savedSt) >= 0.05 && !bandOff.pitch) {
      flashMovieAlert(`Pitch (${fmt.pitch(savedSt)}) disabled in Movie mode — saved value kept`);
    }
  }
}

function updateEqPowerUI(active, tabTitle) {
  isCapturingActive = !!active;
  toggleEqPower.checked = isCapturingActive;
  if (isCapturingActive) startFrames(); else stopFrames();
  if (isCapturingActive) {
    if (tabTitle !== undefined) lastCapturedTabTitle = tabTitle || null;
    const shownTitle = lastCapturedTabTitle;
    eqPowerStatusBadge.className = 'power-badge on';
    eqPowerStatusBadge.textContent = shownTitle ? `● ON · ${shownTitle}` : '● ON';
    eqPowerStatusBadge.title = shownTitle ? `Processing the tab "${shownTitle}"` : 'Processing';
  } else {
    lastCapturedTabTitle = null;
    eqPowerStatusBadge.className = 'power-badge off';
    eqPowerStatusBadge.textContent = '○ OFF';
    eqPowerStatusBadge.title = '';
  }
  if (minibar.win) renderMinibarEq();
  updateLocalSignalCard();
}

function handleToggleEqPower() {
  if (eqToggleInFlight) {
    toggleEqPower.checked = isCapturingActive;
    return;
  }
  const wantActive = !isCapturingActive;
  eqToggleInFlight = true;
  if (wantActive) {
    // Sent synchronously from the click so Chrome's user-gesture token is still fresh for tabCapture.
    chrome.runtime.sendMessage({ type: 'START_CAPTURE_FOR_TAB' }, (res) => {
      eqToggleInFlight = false;
      const err = chrome.runtime.lastError;
      if (!err && res?.success) {
        updateEqPowerUI(true, res.tabTitle);
        updateMovieModeUI(res);
        physics.updateState(currentParams, true);
      } else {
        updateEqPowerUI(false);
        if (!err && res && 'movieMode' in res) updateMovieModeUI(res);
        showErrorBanner((!err && res?.error) || err?.message || 'Could not attach to the audio tab. Make sure Tidal or a music tab is open.');
      }
    });
  } else {
    chrome.runtime.sendMessage({ type: 'STOP_CAPTURE' }, (res) => {
      eqToggleInFlight = false;
      const err = chrome.runtime.lastError;
      if (err) {
        updateEqPowerUI(isCapturingActive);
        showHint('Could not reach the audio engine. Try again.');
        return;
      }
      if (res && res.success === false && res.isCapturing === true) {
        // The engine did not confirm the stop and is still playing (1.5.13): show it on, and say so.
        updateEqPowerUI(true);
        showHint(res.error || 'The audio engine did not confirm that it stopped. Try again.');
        return;
      }
      updateEqPowerUI(false);
      if (res && 'movieMode' in res) updateMovieModeUI(res);
      else updateMovieModeUI({ movieMode: false, movieOverride: null });
      physics.updateState(currentParams, false);
    });
  }
}

if (btnMovieMode) {
  btnMovieMode.onclick = (e) => {
    const msg = e.shiftKey ? { type: 'SET_MOVIE_MODE', resetAuto: true } : { type: 'SET_MOVIE_MODE', toggle: true };
    chrome.runtime.sendMessage(msg, (res) => {
      const err = chrome.runtime.lastError;
      if (err) {
        showHint('Could not reach the audio engine. Try again.');
        return;
      }
      if (res && 'movieMode' in res) updateMovieModeUI(res);
      if (!res || res.success === false) {
        showHint(res?.error || 'Could not switch Movie mode. Try again.');
      }
    });
  };
}

toggleEqPower.onchange = () => handleToggleEqPower();

// ---------- Stay open / mini bar ----------
let minibarScrimTimer = null;
function hideMinibarScrim() {
  clearTimeout(minibarScrimTimer);
  minibarScrimTimer = null;
  if (minibarScrim) minibarScrim.hidden = true;
}

function showMinibarScrim(fallbackHintText) {
  showMinibarPulseHint(fallbackHintText, 8000);
  if (!isLongLived || !minibarScrim || minibar.win) return;
  clearTimeout(minibarScrimTimer);
  minibarScrim.hidden = false;
  minibarScrimTimer = setTimeout(hideMinibarScrim, 8000);
}

if (minibarScrim) {
  minibarScrim.onclick = (e) => {
    if (btnMinibarScrimCancel && (e.target === btnMinibarScrimCancel || btnMinibarScrimCancel.contains(e.target))) {
      hideMinibarScrim();
      return;
    }
    hideMinibarScrim();
    openMinibar();
  };
}
if (btnMinibarScrimCancel) {
  btnMinibarScrimCancel.onclick = (e) => {
    e.stopPropagation();
    hideMinibarScrim();
  };
}

function showMinibarPulseHint(text, ms = 8000) {
  if (!btnMinibar) return;
  btnMinibar.classList.remove('pulse');
  void btnMinibar.offsetWidth;
  btnMinibar.classList.add('pulse');
  showHint(text, ms);
}

// Hand the screen over to Chrome's side panel (docked beside the page, survives clicks anywhere).
// Must run inside the click's activation; falls back to the standalone window where there is no side panel.
async function handOverToPanel({ minibar = false, waitFor = null } = {}) {
  if (chrome.sidePanel && chrome.sidePanel.open) {
    try {
      let openPromise;
      let hintPromise = null;
      if (currentWindowId !== null) {
        // Invoke sidePanel.open synchronously inside the user gesture before awaiting storage or messages.
        openPromise = chrome.sidePanel.open({ windowId: currentWindowId });
        if (minibar) hintPromise = chrome.storage.local.set({ minibarHint: Date.now() });
      } else {
        if (minibar) await chrome.storage.local.set({ minibarHint: Date.now() });
        const win = await chrome.windows.getCurrent();
        openPromise = chrome.sidePanel.open({ windowId: win.id });
      }
      await openPromise;
      if (hintPromise) await hintPromise;
      if (waitFor) await waitFor;
      window.close();
      return;
    } catch (e) { /* fall through to the window */ }
  }
  if (waitFor) await waitFor;
  chrome.runtime.sendMessage({ type: 'OPEN_WINDOW', minibar }, () => {
    void chrome.runtime.lastError;
    window.close();
  });
}

toggleStayOpen.onchange = () => {
  stayOpen = toggleStayOpen.checked;
  const setPromise = new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'SET_STAY_OPEN', on: stayOpen }, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
  // The toolbar popup itself cannot be kept open: move to the side panel now.
  if (stayOpen && !isLongLived) handOverToPanel({ waitFor: setPromise });
};

btnMinibar.onclick = () => {
  if (isLongLived) openMinibar();
  else handOverToPanel({ minibar: true }); // Chrome only floats a window from a click inside a page that stays alive
};

// The mini bar is a Document Picture-in-Picture window owned by this (Stay-open) window.
const minibar = { win: null, els: null };
let lastMinibarArt = null;

function setMinibarArtwork(url) {
  const e = minibar.els;
  if (!e) return;
  if (url) {
    e.art.src = url;
    e.art.hidden = false;
  } else {
    e.art.hidden = true;
    e.art.removeAttribute('src');
  }
}

function syncMinibarTheme() {
  if (!minibar.win) return;
  const b = minibar.win.document.body;
  b.classList.remove(...THEMES);
  const t = THEMES.find((c) => document.body.classList.contains(c));
  if (t) b.classList.add(t);
}

async function openMinibar() {
  if (minibar.win) { minibar.win.focus(); return; }
  if (!('documentPictureInPicture' in window)) {
    showHint('This Chrome cannot float a window (Document Picture-in-Picture is unavailable).');
    return;
  }
  let win;
  try {
    win = await window.documentPictureInPicture.requestWindow({ width: 480, height: 66 });
  } catch (err) {
    showHint(`Could not float the mini bar: ${err.message}`);
    return;
  }
  const doc = win.document;
  doc.title = 'DJ Bass Booster';
  for (const href of ['popup.css', 'themes.css']) {
    const link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = chrome.runtime.getURL(href);
    doc.head.appendChild(link);
  }
  doc.body.className = 'minibar';
  doc.body.innerHTML = `
    <svg width="0" height="0" style="position:absolute" aria-hidden="true">${document.querySelector('svg[aria-hidden]').innerHTML}</svg>
    <div class="mb">
      <img class="mb-art" id="mb-art" alt="" hidden>
      <div class="mb-text"><div class="mb-title" id="mb-title">…</div><div class="mb-artist" id="mb-artist"></div></div>
      <button class="tbtn heart" id="mb-fav" aria-label="Favorite track" aria-pressed="false" title="Add to / remove from My Collection"><svg><use href="#s-heart"/></svg></button>
      <button class="tbtn jump" id="mb-back" aria-label="Back 15 seconds" title="Back 15 seconds"><svg><use href="#s-back"/></svg><span>15</span></button>
      <button class="tbtn play" id="mb-play" aria-label="Play" title="Play / Pause"><svg><use id="mb-play-icon" href="#s-play"/></svg></button>
      <button class="tbtn jump" id="mb-fwd" aria-label="Forward 30 seconds" title="Forward 30 seconds"><svg><use href="#s-fwd"/></svg><span>30</span></button>
      <button class="eq-pill off" id="mb-eq" aria-label="Audio EQ" aria-pressed="false" title="Audio EQ on / off">○ EQ</button>
      <button class="mb-close" id="mb-close" aria-label="Close mini bar" title="Close">✕</button>
    </div>`;
  const $ = (id) => doc.getElementById(id);
  minibar.win = win;
  lastMinibarArt = null;
  minibar.els = { art: $('mb-art'), title: $('mb-title'), artist: $('mb-artist'), fav: $('mb-fav'), play: $('mb-play'), playIcon: $('mb-play-icon'), eq: $('mb-eq') };
  minibar.els.art.onerror = () => {
    const src = minibar.els?.art.getAttribute('src') || '';
    const smaller = src.includes('/1280x1280.') ? src.replace('/1280x1280.', '/640x640.')
      : src.includes('/640x640.') ? src.replace('/640x640.', '/320x320.') : '';
    setMinibarArtwork(smaller);
  };
  $('mb-play').onclick = handlePlayPause;
  $('mb-back').onclick = () => handleJump(-15);
  $('mb-fwd').onclick = () => handleJump(30);
  $('mb-fav').onclick = handleFav;
  $('mb-eq').onclick = () => handleToggleEqPower();
  $('mb-close').onclick = () => win.close();
  win.addEventListener('pagehide', () => {
    minibar.win = null;
    minibar.els = null;
    lastMinibarArt = null;
    if (document.hidden) pauseTrackPolling();
  });
  startTrackPolling();
  syncMinibarTheme();
  if (currentTrackInfo) renderMinibar(currentTrackInfo);
  else if (mediaTabMissing) renderMinibarNoMedia();
  renderMinibarEq();
}

function renderMinibar(info) {
  const e = minibar.els;
  if (!e) return;
  e.title.textContent = info.title || 'Unknown Track';
  e.artist.textContent = info.artist || '';
  const artUrl = info.artwork || '';
  if (artUrl !== lastMinibarArt) {
    lastMinibarArt = artUrl;
    setMinibarArtwork(artUrl);
  }
  const isPlaying = !!info.isPlaying;
  e.playIcon.setAttribute('href', isPlaying ? '#s-pause' : '#s-play');
  e.play.title = isPlaying ? 'Pause' : 'Play';
  e.play.setAttribute('aria-label', isPlaying ? 'Pause' : 'Play');
  const found = !!info.favoriteFound;
  const on = found && !!info.isFavorite;
  e.fav.classList.toggle('unavailable', !found);
  e.fav.classList.toggle('on', on);
  e.fav.setAttribute('aria-pressed', String(on));
  if (!found) e.fav.setAttribute('aria-disabled', 'true');
  else e.fav.removeAttribute('aria-disabled');
}

function renderMinibarNoMedia() {
  const e = minibar.els;
  if (!e) return;
  e.title.textContent = 'No media tab found';
  e.artist.textContent = 'Open a music or video tab';
  lastMinibarArt = '';
  setMinibarArtwork('');
  e.playIcon.setAttribute('href', '#s-play');
  e.play.title = 'Play';
  e.play.setAttribute('aria-label', 'Play');
}

function renderMinibarEq() {
  const e = minibar.els;
  if (!e) return;
  e.eq.className = `eq-pill ${isCapturingActive ? 'on' : 'off'}`;
  e.eq.textContent = isCapturingActive ? '● EQ' : '○ EQ';
  e.eq.setAttribute('aria-pressed', String(isCapturingActive));
}

// ---------- Presets ----------
function populatePresets(selectedName) {
  presetSelect.innerHTML = '';
  const optGroupFactory = document.createElement('optgroup');
  optGroupFactory.label = 'Default Presets';
  const optGroupCustom = document.createElement('optgroup');
  optGroupCustom.label = 'My Custom Presets';

  Object.keys(presets).forEach(name => {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    (factoryPresetNames.includes(name) ? optGroupFactory : optGroupCustom).appendChild(opt);
  });

  presetSelect.appendChild(optGroupFactory);
  if (optGroupCustom.children.length > 0) presetSelect.appendChild(optGroupCustom);

  if (selectedName && presets[selectedName]) {
    presetSelect.value = selectedName;
    currentPresetName = selectedName;
  }
  updatePresetButtonsVisibility();
}

function presetHasSavedSwitches(preset) {
  if (!preset || !Object.prototype.hasOwnProperty.call(preset, 'dynamics')) return false;
  const d = preset.dynamics;
  return !!d && typeof d === 'object' && !Array.isArray(d);
}

function isFactoryPresetNameUi(name) {
  const folded = String(name || '').toLowerCase();
  return factoryPresetNames.some((factory) => String(factory).toLowerCase() === folded);
}

function stripDynamics(preset) {
  const copy = { ...(preset || {}) };
  delete copy.dynamics;
  return copy;
}

function sameSwitches(a, b) {
  const x = normaliseDyn(a);
  const y = normaliseDyn(b);
  return x.bassGuard === y.bassGuard && x.leveler === y.leveler && x.match === y.match && x.limiter === y.limiter && x.ceiling === y.ceiling;
}

function bumpPresetUi() { return ++presetUiGen; }
function presetUiCurrent(gen) { return gen === presetUiGen; }

const SWITCH_LABELS = {
  saved: ['EQ + switches', 'Picking this preset or pressing Reset also sets Leveler, MATCH, Limiter and Ceiling.'],
  custom: ['EQ only', 'Picking this preset sets the EQ only; Leveler, MATCH, Limiter and Ceiling stay as they are. Press Update to save the current switches with it.'],
  factory: ['EQ only', 'Default presets set the EQ only. Save a copy to keep switches with it.']
};
const RESET_TITLE_SWITCHES = "Restore this preset's saved EQ and switches";
const RESET_TITLE_VALUES = "Restore this preset's saved values (factory values for a default preset)";
const FACTORY_NAME_HINT = 'That name belongs to a default preset. Pick another name.';

function updatePresetButtonsVisibility() {
  const isFactory = factoryPresetNames.includes(presetSelect.value);
  btnDeletePreset.style.display = isFactory ? 'none' : 'inline-block';
  checkPresetModificationState();
}

function hasNonDefaultModes() {
  const p = getParamsFromUI();
  return p.hpfSlope === 24 ||
    p.bassShape === 'tight' || p.bassShape === 'deep' ||
    !!dynamics.bassGuard ||
    dynamics.leveler !== 'full' ||
    !!dynamics.match ||
    dynamics.limiter !== 'fast' ||
    dynamics.ceiling !== 'clean';
}

function checkPresetModificationState() {
  if (!activePresetBaseline || !presetStatusBadge) return;
  const currentUI = getParamsFromUI();
  const b = activePresetBaseline;
  const bb = b.stageBypass || {};
  const cb = currentUI.stageBypass;

  const eqModified =
    (currentUI.bassShape || 'classic') !== (b.bassShape || 'classic') ||
    (currentUI.hpfSlope || 12) !== (b.hpfSlope || 12) ||
    Math.abs(currentUI.bass - b.bass) > 0.01 ||
    Math.abs(currentUI.hpf - b.hpf) > 0.5 ||
    Math.abs(currentUI.mid - b.mid) > 0.01 ||
    Math.abs(currentUI.high - b.high) > 0.01 ||
    Math.abs(currentUI.gain - b.gain) > 0.01 ||
    Math.abs((currentUI.semitones || 0) - (b.semitones || 0)) > 0.01 ||
    currentUI.autoBalance !== b.autoBalance ||
    ['hpf', 'bass', 'mid', 'high', 'gain', 'pitch'].some((k) => !!cb[k] !== !!bb[k]);
  const isFactory = factoryPresetNames.includes(currentPresetName);
  const hasSwitches = presetHasSavedSwitches(presets[currentPresetName]);
  // A switch change marks Modified only when this preset stored its switches. EQ-only presets
  // keep Update visible so the current switches can be saved with one click.
  const switchesChanged = hasSwitches && !!switchBaseline && !sameSwitches(dynamics, switchBaseline);
  const isModified = eqModified || switchesChanged;
  presetStatusBadge.className = isModified ? 'preset-badge-modified' : 'preset-badge-saved';
  presetStatusBadge.textContent = isModified ? '● Modified' : '● Saved';
  btnUpdatePreset.style.display = (!isFactory && (isModified || !hasSwitches)) ? 'inline-block' : 'none';
  if (btnResetModes) btnResetModes.hidden = !hasNonDefaultModes();

  const kind = isFactory ? 'factory' : (hasSwitches ? 'saved' : 'custom');
  if (presetSwitchLabel) {
    presetSwitchLabel.textContent = SWITCH_LABELS[kind][0];
    presetSwitchLabel.title = SWITCH_LABELS[kind][1];
  }
  if (btnResetDefaults) {
    btnResetDefaults.title = (!isFactory && hasSwitches) ? RESET_TITLE_SWITCHES : RESET_TITLE_VALUES;
  }
  updateLocalSignalCard();
}

const STALE_VIEW_HINT = 'Another window changed your presets, so this one has been refreshed. Please try again.';

// Every write of the preset state carries these.
function viewTag() {
  return { surfaceId, viewRev };
}

function replyRev(res) {
  if (!res) return null;
  if (Number.isInteger(res.stateRev)) return res.stateRev;
  if (res.state && Number.isInteger(res.state.stateRev)) return res.state.stateRev;
  return null;
}

// This screen's own write was accepted, so viewRev moves up to its revision (never back), even when the reply
// does not repaint. Anything these controls show beyond it is this screen's own later edits: accepted ones, or
// refused ones, and a refusal means the stored revision had already moved past this one.
function noteAccepted(res) {
  if (!res || res.success !== true) return;
  refreshPresetCache(res);
  const rev = replyRev(res);
  if (rev == null || rev < viewRev) return;
  viewRev = rev;
  // This screen's own accepted slider/mode edit keeps its open inline bar current so a rapid
  // edit-then-Reset/Save never becomes a silent no-op; external changes still invalidate via paintPresetSnapshot.
  if (inlineBarMode && (inlineBarTarget == null || inlineBarTarget === currentPresetName)) {
    inlineBarRev = rev;
  }
}

function refreshPresetCache(snap) {
  const rev = replyRev(snap);
  if (snap?.presets && rev != null && rev >= presetCacheRev) {
    presets = snap.presets;
    presetCacheRev = rev;
  }
}

function mayPaint(res, gen, editAtSend) {
  if (!res || res.success !== true) return false;
  if (!presetUiCurrent(gen)) return false;
  if (surfaceEditSeq !== editAtSend) return false;
  const rev = replyRev(res);
  return rev != null && rev >= viewRev;
}

function presetOpButtons() {
  return [btnResetModes, btnSavePreset, btnUpdatePreset, btnDeletePreset, btnResetDefaults, btnPrevPreset, btnNextPreset];
}

function presetEditControls() {
  return [...presetOpButtons(), presetSelect, sliderBass, sliderHpf, sliderMid, sliderHigh, sliderGain, sliderPitch,
    modeBass, modeHpf, modeLeveler, modeLimiter, modeCeiling, ...document.querySelectorAll('.eq-nudge-btn'),
    ...document.querySelectorAll('button.band-tag')];
}

// Disabling the control the keyboard is on drops it to the page, so stepping through presets with Enter stopped after one
// (1.5.14). It goes back when the controls do, unless the user has moved on.
let keyboardWasOn = null;
function lockPresetOps() {
  if (typeof closePresetInlineBar === 'function') closePresetInlineBar({ restoreFocus: false });
  const controls = presetEditControls();
  if (presetOpsInFlight === 0) keyboardWasOn = controls.includes(document.activeElement) ? document.activeElement : null;
  presetOpsInFlight += 1;
  authoritativePresetPaint = false;
  for (const control of controls) if (control) control.disabled = true;
}

function unlockPresetOps() {
  presetOpsInFlight = Math.max(0, presetOpsInFlight - 1);
  if (presetOpsInFlight === 0) {
    for (const control of presetEditControls()) if (control) control.disabled = false;
    const back = keyboardWasOn;
    keyboardWasOn = null;
    // A button that has gone meanwhile (Update after saving) hands over to the preset menu.
    if (back && document.activeElement === document.body) (back.offsetParent ? back : presetSelect).focus({ preventScroll: true });
  }
}

// A closed message port normally calls back with lastError; a lost callback must not lock a screen forever.
// Ignore a response delivered after its deadline, then reconcile through the same worker queue.
const PRESET_REPLY_TIMEOUT_MS = 5000;
function presetRequest(message, done) {
  let settled = false;
  const finish = (res) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    done(res);
  };
  const timer = setTimeout(() => finish(null), PRESET_REPLY_TIMEOUT_MS);
  try {
    chrome.runtime.sendMessage(message, (res) => finish(chrome.runtime.lastError ? null : res));
  } catch {
    finish(null);
  }
}

// The stored state, from the worker's queue. Never painted over a newer state these controls already show.
function paintPresetSnapshot(snap) {
  if (!snap) return;
  refreshPresetCache(snap);
  const rev = Number.isInteger(snap.stateRev) ? snap.stateRev : null;
  if (rev == null || rev < viewRev) return;
  const revAdvanced = rev > viewRev;
  viewRev = rev;
  authoritativePresetPaint = true;
  const name = snap.currentPreset || currentPresetName;
  if (inlineBarMode && (revAdvanced || (inlineBarTarget != null && name !== inlineBarTarget))) {
    closePresetInlineBar({ restoreFocus: false });
  }
  currentPresetName = name;
  populatePresets(name);
  const p = normaliseBypass(stripDynamics(snap.currentParams || presets[name] || {}));
  currentParams = p;
  applyParamsToUI(p);
  currentParams = getParamsFromUI();
  activePresetBaseline = normaliseBypass(stripDynamics(presets[name] || p));
  if (snap.dynamics) {
    dynamics = normaliseDyn(snap.dynamics);
    applyDynamicsToUI();
  }
  const selected = presets[name];
  switchBaseline = presetHasSavedSwitches(selected) ? normaliseDyn(selected.dynamics) : null;
  checkPresetModificationState();
  physics.updateState(currentParams, isCapturingActive);
  if (typeof updateMeters === 'function') updateMeters(isCapturingActive ? (physics.frame?.dyn || null) : null);
  return true;
}

// The worker refused this screen's write and wrote nothing. Paint the stored state it sent, with the hint,
// unless this screen has made an edit or started a preset operation since that message: the newer one's own
// reply settles the screen, so a drag converges and a late refusal never paints over a newer accepted edit.
function handleRefusal(res, gen, editAtSend) {
  if (!res || res.error !== 'stale-view') return false;
  refreshPresetCache(res.state);
  const rev = replyRev(res);
  if (res.state && presetUiCurrent(gen) && surfaceEditSeq === editAtSend && rev != null && rev >= viewRev) {
    cancelPendingSliderEdit();
    paintPresetSnapshot(res.state);
    showHint(STALE_VIEW_HINT);
  }
  return true;
}

// A newer local edit is already on screen. Read the queue, which runs after that edit, and paint the result.
function hydrateFromAuthoritativeState(gen, done = () => {}) {
  const seq = surfaceEditSeq;
  presetRequest({ type: 'READ_PRESET_STATE' }, (res) => {
    if (res?.success) refreshPresetCache(res);
    if (!res?.success || !presetUiCurrent(gen)) { done(); return; }
    if (surfaceEditSeq !== seq) {
      hydrateFromAuthoritativeState(gen, done);
      return;
    }
    paintPresetSnapshot(res);
    done();
  });
}

// On focus or visibility: repaint when the stored state is newer than these controls, unless this screen
// made an edit or started a preset operation after the read was sent.
function refreshPresetView() {
  const gen = presetUiGen;
  const editAtSend = surfaceEditSeq;
  chrome.runtime.sendMessage({ type: 'READ_PRESET_STATE', repair: false }, (res) => {
    if (chrome.runtime.lastError || !res?.success) return;
    refreshPresetCache(res);
    if (!presetUiCurrent(gen) || surfaceEditSeq !== editAtSend) return;
    if (!Number.isInteger(res.stateRev) || res.stateRev <= viewRev) return;
    cancelPendingSliderEdit();
    paintPresetSnapshot(res);
  });
}

function watchPresetView() {
  if (presetViewWatching) return;
  presetViewWatching = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshPresetView();
  });
  window.addEventListener('focus', () => {
    refreshPresetView();
    reconcileAudioState();
  });
}

function runPresetOperation(message, onPaint = () => {}, hydrateAfterEdit = true) {
  flushPendingSliderEdit();
  const gen = bumpPresetUi();
  const editAtSend = surfaceEditSeq;
  lockPresetOps();
  presetRequest({ ...message, ...viewTag() }, (res) => {
    const refused = handleRefusal(res, gen, editAtSend);
    noteAccepted(res);
    if (res?.error === 'factory-name') showHint(FACTORY_NAME_HINT);
    if (!res?.success || refused || (hydrateAfterEdit && presetUiCurrent(gen) && surfaceEditSeq !== editAtSend)) {
      hydrateFromAuthoritativeState(gen, unlockPresetOps);
      return;
    }
    if (mayPaint(res, gen, editAtSend) && paintPresetSnapshot(res)) onPaint();
    unlockPresetOps();
  });
}

function canSavePreset() {
  if (presetOpsInFlight) return false;
  if (authoritativePresetPaint) return true;
  // A failed recovery read cannot authorise a Save from an unconfirmed display.
  lockPresetOps();
  hydrateFromAuthoritativeState(presetUiGen, unlockPresetOps);
  return false;
}

function pickPreset(name) {
  runPresetOperation({ type: 'APPLY_PRESET', presetName: name }, () => {
    const savedSt = parseFloat(sliderPitch.value) || 0;
    if (currentMovieMode && Math.abs(savedSt) >= 0.05 && !bandOff.pitch) {
      flashMovieAlert(`Pitch (${fmt.pitch(savedSt)}) disabled in Movie mode — saved value kept`);
    }
  });
}

presetSelect.onchange = () => {
  const name = presetSelect.value;
  // Even the selector keeps the confirmed name until the worker returns its stored snapshot.
  presetSelect.value = currentPresetName;
  pickPreset(name);
};

function stepPreset(direction) {
  if (presetOpsInFlight || presetSelect.disabled) return;
  // Read the rendered optgroups: defaults first, then custom presets, exactly as in the menu.
  const names = Array.from(presetSelect.options, option => option.value);
  if (!names.length) return;
  const index = names.indexOf(currentPresetName);
  const next = index < 0 ? (direction > 0 ? 0 : names.length - 1) : (index + direction + names.length) % names.length;
  pickPreset(names[next]);
}

btnPrevPreset.onclick = () => { if (!btnPrevPreset.disabled) stepPreset(-1); };
btnNextPreset.onclick = () => { if (!btnNextPreset.disabled) stepPreset(1); };

// Zero-shift inline bar replacing native prompt/confirm dialogs (1A, 0.0 px popup height change).
let inlineBarAction = null;
let inlineBarTrigger = null;
let inlineBarMode = null;
let inlineBarRev = null;
let inlineBarTarget = null;

function closePresetInlineBar({ restoreFocus = true } = {}) {
  inlineBarAction = null;
  inlineBarMode = null;
  inlineBarRev = null;
  inlineBarTarget = null;
  const trigger = inlineBarTrigger;
  inlineBarTrigger = null;
  if (presetInlineBar) presetInlineBar.hidden = true;
  if (presetPicker) presetPicker.hidden = false;
  if (restoreFocus && trigger && typeof trigger.focus === 'function' && trigger.offsetParent !== null) {
    trigger.focus({ preventScroll: true });
  }
}

function openPresetInlineBar({ mode, promptText, defaultValue, confirmLabel, danger = false, trigger, target = null, onConfirm }) {
  if (!presetInlineBar || !presetPicker || !presetInlineConfirm) return;
  inlineBarAction = onConfirm;
  inlineBarTrigger = trigger || null;
  inlineBarMode = mode || null;
  inlineBarRev = viewRev;
  inlineBarTarget = target;
  presetPicker.hidden = true;
  presetInlineBar.hidden = false;
  if (presetInlinePrompt) {
    presetInlinePrompt.hidden = mode !== 'input' ? false : true;
    presetInlinePrompt.textContent = promptText || '';
  }
  if (presetInlineInput) {
    presetInlineInput.hidden = mode !== 'input';
    if (mode === 'input') presetInlineInput.value = defaultValue || '';
  }
  presetInlineConfirm.textContent = confirmLabel || 'OK';
  presetInlineConfirm.classList.toggle('danger', danger);
  presetInlineConfirm.classList.toggle('primary', !danger);
  if (mode === 'input' && presetInlineInput) {
    if (typeof presetInlineInput.focus === 'function') presetInlineInput.focus({ preventScroll: true });
    if (typeof presetInlineInput.select === 'function') presetInlineInput.select();
  } else if (typeof presetInlineConfirm.focus === 'function') {
    presetInlineConfirm.focus({ preventScroll: true });
  }
}

if (presetInlineConfirm) {
  presetInlineConfirm.onclick = () => {
    const fn = inlineBarAction;
    if (!fn) { closePresetInlineBar(); return; }
    if (inlineBarMode && (viewRev !== inlineBarRev || (inlineBarTarget != null && currentPresetName !== inlineBarTarget))) {
      closePresetInlineBar({ restoreFocus: false });
      return;
    }
    const keepOpen = fn(presetInlineInput ? presetInlineInput.value : '');
    if (keepOpen !== true) closePresetInlineBar({ restoreFocus: false });
  };
}
if (presetInlineCancel) {
  presetInlineCancel.onclick = () => closePresetInlineBar({ restoreFocus: true });
}
if (presetInlineInput) {
  presetInlineInput.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (presetInlineConfirm) presetInlineConfirm.onclick();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePresetInlineBar({ restoreFocus: true });
    }
  };
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (minibarScrim && !minibarScrim.hidden) {
    e.preventDefault();
    hideMinibarScrim();
    return;
  }
  if (presetInlineBar && !presetInlineBar.hidden) {
    e.preventDefault();
    closePresetInlineBar({ restoreFocus: true });
    return;
  }
  if (hintEl && !hintEl.hidden && hintEl.classList.contains('error')) {
    e.preventDefault();
    hintEl.hidden = true;
    hintEl.classList.remove('error');
  }
});

if (btnResetModes) {
  btnResetModes.onclick = () => {
    if (btnResetModes.disabled || !hasNonDefaultModes()) return;
    closePresetInlineBar({ restoreFocus: false });
    runPresetOperation({ type: 'RESET_MODES' });
  };
}

btnSavePreset.onclick = () => {
  if (btnSavePreset.disabled || !canSavePreset()) return;
  const defaultName = factoryPresetNames.includes(currentPresetName)
    ? `${currentPresetName} (Custom)`
    : `${currentPresetName} (New)`;
  openPresetInlineBar({
    mode: 'input',
    defaultValue: defaultName,
    confirmLabel: 'Save',
    trigger: btnSavePreset,
    target: currentPresetName,
    onConfirm: (rawName) => {
      const trimmed = String(rawName || '').trim();
      if (!trimmed) {
        showHint('Enter a preset name first.');
        if (presetInlineInput && typeof presetInlineInput.focus === 'function') presetInlineInput.focus({ preventScroll: true });
        return true;
      }
      if (isFactoryPresetNameUi(trimmed)) {
        showHint(FACTORY_NAME_HINT);
        if (presetInlineInput && typeof presetInlineInput.focus === 'function') presetInlineInput.focus({ preventScroll: true });
        return true;
      }
      const p = getParamsFromUI();
      const dyn = normaliseDyn(dynamics);
      runPresetOperation({ type: 'SAVE_PRESET', name: trimmed, params: p, dynamics: dyn }, undefined, false);
      return false;
    }
  });
};

btnUpdatePreset.onclick = () => {
  if (btnUpdatePreset.disabled || !canSavePreset()) return;
  if (!currentPresetName || isFactoryPresetNameUi(currentPresetName)) return;
  closePresetInlineBar({ restoreFocus: false });
  const p = getParamsFromUI();
  const dyn = normaliseDyn(dynamics);
  runPresetOperation({ type: 'UPDATE_PRESET', name: currentPresetName, params: p, dynamics: dyn }, () => {
    if (btnUpdatePreset.style.display !== 'none') {
      const orig = btnUpdatePreset.textContent;
      btnUpdatePreset.textContent = 'Saved';
      setTimeout(() => { btnUpdatePreset.textContent = orig; }, 1200);
    }
  }, false);
};

btnDeletePreset.onclick = () => {
  if (btnDeletePreset.disabled) return;
  if (!currentPresetName || factoryPresetNames.includes(currentPresetName)) return;
  const target = currentPresetName;
  openPresetInlineBar({
    mode: 'confirm',
    promptText: `Delete "${target}"?`,
    confirmLabel: 'Delete',
    danger: true,
    trigger: btnDeletePreset,
    target,
    onConfirm: () => {
      runPresetOperation({ type: 'DELETE_PRESET', name: target });
      return false;
    }
  });
};

btnResetDefaults.onclick = () => {
  if (btnResetDefaults.disabled) return;
  const target = currentPresetName;
  const isFactory = factoryPresetNames.includes(target);
  openPresetInlineBar({
    mode: 'confirm',
    promptText: isFactory ? `Restore factory "${target}"?` : `Reset "${target}" to saved?`,
    confirmLabel: 'Reset',
    trigger: btnResetDefaults,
    target,
    onConfirm: () => {
      runPresetOperation({ type: 'RESET_DEFAULT_PRESETS', currentPreset: target });
      return false;
    }
  });
};

// ---------- Values, band switches and the audio engine ----------
const fmt = {
  bass: (v) => `+${parseFloat(v).toFixed(1)} dB`,
  hpf: (v) => `${Math.round(v)} Hz`,
  mid: (v) => `${parseFloat(v) >= 0 ? '+' : ''}${parseFloat(v).toFixed(1)} dB`,
  high: (v) => `${parseFloat(v) >= 0 ? '+' : ''}${parseFloat(v).toFixed(1)} dB`,
  gain: (v) => `${Math.round(parseFloat(v) * 100)}%`,
  pitch: (v) => { const st = parseFloat(v); return `${st > 0 ? '+' : ''}${st.toFixed(1)} st`; }
};

function renderBandTags() {
  document.querySelectorAll('.band-tag').forEach((tag) => {
    const band = tag.dataset.band;
    if (!band) return; // LIM and CEIL: always on, labels only
    const off = band === 'match' ? !dynamics.match : !!bandOff[band];
    tag.classList.toggle('off', off);
    tag.setAttribute('aria-pressed', String(!off));
    tag.closest('.eq-row')?.classList.toggle('is-off', off);
    const names = { hpf: 'High-pass filter', bass: 'Bass', mid: 'Mid', high: 'High', comp: 'Auto-Balancing', gain: 'Master volume', pitch: 'Pitch' };
    if (band === 'match') {
      tag.title = off
        ? 'Loudness match is off (more bass means more loudness). Click to switch it on.'
        : 'Loudness match is on: the music is kept as loud as the untouched tab. Click to switch it off.';
      return;
    }
    if (band === 'comp') {
      tag.title = off
        ? 'Leveler is off (the selected mode is kept). Click to switch it back on.'
        : 'Leveler is on. Click to switch it off without losing the selected mode.';
      return;
    }
    tag.title = off
      ? `${names[band]} is off (the value is kept). Click to switch it back on.`
      : `${names[band]} is on. Click to switch it off without losing the value.`;
  });
  syncMoviePresentation();
  syncMeterBypassLabels();
  updateLocalSignalCard();
}

function applyParamsToUI(p) {
  if (modeHpf) modeHpf.value = p.hpfSlope === 24 ? '24' : '12';
  if (modeBass) modeBass.value = ['tight', 'deep'].includes(p.bassShape) ? p.bassShape : 'classic';
  if (typeof p.bass === 'number') { sliderBass.value = p.bass; valBass.textContent = fmt.bass(p.bass); }
  if (typeof p.hpf === 'number') { sliderHpf.value = p.hpf; valHpf.textContent = fmt.hpf(p.hpf); }
  if (typeof p.mid === 'number') { sliderMid.value = p.mid; valMid.textContent = fmt.mid(p.mid); }
  if (typeof p.high === 'number') { sliderHigh.value = p.high; valHigh.textContent = fmt.high(p.high); }
  if (typeof p.gain === 'number') { sliderGain.value = p.gain; valGain.textContent = fmt.gain(p.gain); }
  // Semitones (1.4.0). Presets saved before that carry a speed ratio under `pitch`, which is ignored: they load at 0 st.
  const st = typeof p.semitones === 'number' ? p.semitones : 0;
  sliderPitch.value = st; valPitch.textContent = fmt.pitch(st);
  const b = p.stageBypass || {};
  bandOff = {
    hpf: !!b.hpf, bass: !!b.bass, mid: !!b.mid, high: !!b.high, gain: !!b.gain, pitch: !!(b.pitch || b.speed),
    comp: typeof p.autoBalance === 'boolean' ? !p.autoBalance : bandOff.comp
  };
  renderBandTags();
}

function getParamsFromUI() {
  return {
    ...(modeHpf?.value === '24' ? { hpfSlope: 24 } : {}),
    ...(['tight', 'deep'].includes(modeBass?.value) ? { bassShape: modeBass.value } : {}),
    bass: parseFloat(sliderBass.value),
    hpf: parseFloat(sliderHpf.value),
    mid: parseFloat(sliderMid.value),
    high: parseFloat(sliderHigh.value),
    gain: parseFloat(sliderGain.value),
    semitones: parseFloat(sliderPitch.value),
    autoBalance: !bandOff.comp,
    bypass: currentParams.bypass === true,
    stageBypass: { hpf: bandOff.hpf, bass: bandOff.bass, mid: bandOff.mid, high: bandOff.high, gain: bandOff.gain, pitch: bandOff.pitch }
  };
}

const SLIDER_THROTTLE_MS = 60;
let sliderThrottleTimer = null;
let pendingSliderDelta = null;
let lastSliderKey = null;
let nudgeImmediate = false;

function cancelPendingSliderEdit() {
  if (sliderThrottleTimer) {
    clearTimeout(sliderThrottleTimer);
    sliderThrottleTimer = null;
  }
  pendingSliderDelta = null;
  lastSliderKey = null;
}

function flushPendingSliderEdit() {
  if (sliderThrottleTimer) {
    clearTimeout(sliderThrottleTimer);
    sliderThrottleTimer = null;
  }
  lastSliderKey = null;
  if (!pendingSliderDelta) return;
  const delta = pendingSliderDelta;
  pendingSliderDelta = null;
  sendAudioParamUpdateNow(delta, { localApplied: true });
}

function startSliderThrottleWindow() {
  if (sliderThrottleTimer) clearTimeout(sliderThrottleTimer);
  sliderThrottleTimer = setTimeout(() => {
    sliderThrottleTimer = null;
    if (pendingSliderDelta) {
      const delta = pendingSliderDelta;
      pendingSliderDelta = null;
      sendAudioParamUpdateNow(delta, { localApplied: true });
      startSliderThrottleWindow();
    } else {
      lastSliderKey = null;
    }
  }, SLIDER_THROTTLE_MS);
}

function applyLocalParamDelta(delta) {
  currentParams = getParamsFromUI();
  // Match mergeParamEdit before a Save can read these controls, even with the edit reply pending.
  const patch = delta && typeof delta === 'object' && !Array.isArray(delta) ? delta : {};
  const stages = patch.stageBypass;
  const soundEdit = ['bass', 'hpf', 'mid', 'high', 'gain', 'semitones']
    .some(key => typeof patch[key] === 'number' && Number.isFinite(patch[key]))
    || ['classic', 'tight', 'deep'].includes(patch.bassShape) || [12, 24].includes(patch.hpfSlope)
    || typeof patch.autoBalance === 'boolean'
    || (stages && typeof stages === 'object' && !Array.isArray(stages)
      && ['hpf', 'bass', 'mid', 'high', 'gain', 'pitch'].some(key => typeof stages[key] === 'boolean'));
  if (typeof patch.bypass === 'boolean') currentParams.bypass = patch.bypass;
  else if (soundEdit) currentParams.bypass = false;
  syncBandCutVisibility();
  checkPresetModificationState();
  physics.updateState(currentParams, isCapturingActive);
}

function sendAudioParamUpdateNow(delta, { localApplied = false } = {}) {
  const editAtSend = noteSurfaceEdit();
  const gen = presetUiGen;
  if (!localApplied) applyLocalParamDelta(delta);
  chrome.runtime.sendMessage({ type: 'EDIT_PARAMS', params: delta, ...viewTag() }, (res) => {
    if (chrome.runtime.lastError) return;
    if (handleRefusal(res, gen, editAtSend)) return;
    noteAccepted(res);
    if (mayPaint(res, gen, editAtSend)) paintPresetSnapshot(res);
  });
}

function sendAudioParamUpdate(delta) {
  flushPendingSliderEdit();
  sendAudioParamUpdateNow(delta);
}

function sendSliderParamUpdate(delta) {
  if (nudgeImmediate) {
    sendAudioParamUpdate(delta);
    return;
  }
  applyLocalParamDelta(delta);
  const key = Object.keys(delta)[0] || null;
  if (!sliderThrottleTimer || (key && lastSliderKey && key !== lastSliderKey)) {
    if (pendingSliderDelta) flushPendingSliderEdit();
    lastSliderKey = key;
    sendAudioParamUpdateNow(delta, { localApplied: true });
    startSliderThrottleWindow();
    return;
  }
  noteSurfaceEdit();
  pendingSliderDelta = delta;
}

document.querySelectorAll('button.band-tag').forEach((tag) => {
  tag.onclick = () => {
    const band = tag.dataset.band;
    if (band === 'pitch' && currentMovieMode) {
      notifyPitchLocked();
      return;
    }
    if (band === 'match') { // the live switch; a preset remembers it only when you Save or Update (R-28)
      dynamics.match = !dynamics.match;
      sendDynamicsUpdate({ match: dynamics.match });
      return;
    }
    bandOff[band] = !bandOff[band];
    renderBandTags();
    sendAudioParamUpdate(band === 'comp' ? { autoBalance: !bandOff.comp } : { stageBypass: { [band]: bandOff[band] } });
  };
});

// Double-click a value (or press 0 / Backspace on its slider): snap to neutral; repeat to restore.
function setupValueToggle(valEl, sliderEl, neutralVal, formatFn, onChange) {
  let prevVal = parseFloat(sliderEl.value);
  const toggleNeutral = () => {
    if (presetOpsInFlight) return;
    if (sliderEl === sliderPitch && currentMovieMode) {
      notifyPitchLocked();
      return;
    }
    const cur = parseFloat(sliderEl.value);
    if (Math.abs(cur - neutralVal) < 0.001) {
      sliderEl.value = (prevVal !== undefined && Math.abs(prevVal - neutralVal) >= 0.001) ? prevVal : parseFloat(sliderEl.defaultValue || neutralVal);
    } else {
      prevVal = cur;
      sliderEl.value = neutralVal;
    }
    valEl.textContent = formatFn(sliderEl.value);
    const key = sliderEl === sliderPitch ? 'semitones' : sliderEl.id.replace('slider-', '');
    sendAudioParamUpdate({ [key]: parseFloat(sliderEl.value) });
    if (onChange) onChange();
  };
  valEl.ondblclick = (e) => {
    e.preventDefault();
    toggleNeutral();
  };
  sliderEl.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
    if (e.key === '0' || e.key === 'Backspace') {
      e.preventDefault();
      toggleNeutral();
    }
  });
}

setupValueToggle(valBass, sliderBass, 0, fmt.bass);
setupValueToggle(valHpf, sliderHpf, 20, fmt.hpf);
setupValueToggle(valMid, sliderMid, 0, fmt.mid);
setupValueToggle(valHigh, sliderHigh, 0, fmt.high);
setupValueToggle(valGain, sliderGain, 1.0, fmt.gain);
setupValueToggle(valPitch, sliderPitch, 0, fmt.pitch);

if (valPitch) {
  valPitch.addEventListener('click', (e) => {
    if (!currentMovieMode) return;
    e.preventDefault();
    notifyPitchLocked();
  });
}

if (sliderPitch) {
  const guardPitchPointer = (e) => {
    if (!currentMovieMode) return;
    e.preventDefault();
    notifyPitchLocked();
  };
  sliderPitch.addEventListener('pointerdown', guardPitchPointer);
  sliderPitch.addEventListener('mousedown', guardPitchPointer);
  sliderPitch.addEventListener('click', guardPitchPointer);
  sliderPitch.addEventListener('keydown', (e) => {
    if (!currentMovieMode) return;
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
      e.preventDefault();
      notifyPitchLocked();
    }
  });
}

sliderBass.oninput = (e) => { valBass.textContent = fmt.bass(e.target.value); sendSliderParamUpdate({ bass: parseFloat(e.target.value) }); };
sliderHpf.oninput = (e) => { valHpf.textContent = fmt.hpf(e.target.value); sendSliderParamUpdate({ hpf: parseFloat(e.target.value) }); };
sliderMid.oninput = (e) => { valMid.textContent = fmt.mid(e.target.value); sendSliderParamUpdate({ mid: parseFloat(e.target.value) }); };
sliderHigh.oninput = (e) => { valHigh.textContent = fmt.high(e.target.value); sendSliderParamUpdate({ high: parseFloat(e.target.value) }); };
sliderGain.oninput = (e) => { valGain.textContent = fmt.gain(e.target.value); sendSliderParamUpdate({ gain: parseFloat(e.target.value) }); };
sliderPitch.oninput = (e) => {
  if (currentMovieMode) {
    sliderPitch.value = typeof currentParams.semitones === 'number' ? currentParams.semitones : 0;
    syncMoviePresentation();
    notifyPitchLocked();
    return;
  }
  valPitch.textContent = fmt.pitch(e.target.value);
  sendSliderParamUpdate({ semitones: parseFloat(e.target.value) });
};
for (const slider of [sliderBass, sliderHpf, sliderMid, sliderHigh, sliderGain, sliderPitch]) {
  if (slider) slider.onchange = flushPendingSliderEdit;
}

// − / + nudges; only Pitch supports the 5× finer Shift-click on its native range step.
document.querySelectorAll('.eq-nudge-btn').forEach(btn => {
  btn.onclick = (e) => {
    e.preventDefault();
    const targetId = btn.getAttribute('data-target');
    if (targetId === 'slider-pitch' && currentMovieMode) {
      notifyPitchLocked();
      return;
    }
    const slider = document.getElementById(targetId);
    if (!slider) return;
    let step = parseFloat(btn.getAttribute('data-step') || '0.5');
    if (e.shiftKey) step = step / 5;
    const min = parseFloat(slider.min), max = parseFloat(slider.max);
    let cur = parseFloat(slider.value);
    cur = btn.getAttribute('data-action') === 'up' ? Math.min(max, cur + step) : Math.max(min, cur - step);
    const decimals = step < 0.1 ? 2 : (step < 1 ? 1 : 0);
    slider.value = cur.toFixed(decimals);
    nudgeImmediate = true;
    try {
      slider.dispatchEvent(new Event('input'));
    } finally {
      nudgeImmediate = false;
    }
  };
});

// Hint from the background when the window was opened for the mini bar and already existed.
chrome.runtime.onMessage.addListener((message) => {
  if (!message) return;
  if (message.type === 'AUDIO_STATE_CHANGED') {
    if (typeof message.isCapturing === 'boolean') {
      const title = 'capturedTabTitle' in message ? message.capturedTabTitle : undefined;
      const wasCapturing = isCapturingActive;
      if (message.isCapturing !== wasCapturing || (message.isCapturing && title !== undefined && (title || null) !== lastCapturedTabTitle)) {
        updateEqPowerUI(message.isCapturing, title);
        if (message.isCapturing !== wasCapturing) physics.updateState(currentParams, message.isCapturing);
      }
    }
    if ('movieMode' in message) updateMovieModeUI(message);
  } else if (message.type === 'MOVIE_MODE_CHANGED' && 'movieMode' in message) {
    updateMovieModeUI(message);
  }
  if (message.type === 'MINIBAR_HINT' && isLongLived) {
    showMinibarPulseHint('Click "Mini bar" here to float it.', 6000);
  }
});
