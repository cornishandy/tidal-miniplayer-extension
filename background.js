// background.js - Service Worker for Tab Audio Capture, Routing, and the Stay-open window

if (typeof importScripts === 'function') importScripts('musicbrainz.js', 'lookup-worker.js');

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';
// The Stay-open window: the popup screen in a window Chrome does not auto-close.
const FALLBACK_WINDOW_URL = 'popup.html?undocked=true';
// The page script, re-injected into tabs that were open before an update or reload (their copy is orphaned).
const PAGE_SCRIPT_FILES = ['content.js'];
const PAGE_WORLD_FILES = ['page-bridge.js']; // runs in Tidal's own page world (see the file); Tidal tabs only
const isTidalUrl = (url) => { try { const h = new URL(url).hostname; return h === 'tidal.com' || h.endsWith('.tidal.com'); } catch (_) { return false; } };
function isOtherMediaServiceUrl(url) {
  try {
    const hostname = new URL(url).hostname;
    return ['youtube.com', 'spotify.com', 'soundcloud.com', 'music.apple.com', 'netflix.com']
      .some(domain => hostname === domain || hostname.endsWith('.' + domain));
  } catch (_) {
    return false;
  }
}
const reinjectedTabs = new Map(); // tabId -> how many times the page script was re-injected (diagnostics)
let capturedTabId = null;
let capturedTabTitle = null;
let fallbackWindowId = null;
if (chrome.windows && chrome.windows.onRemoved) {
  chrome.windows.onRemoved.addListener((winId) => {
    if (winId === fallbackWindowId) fallbackWindowId = null;
  });
}

// Movie mode (1.5.5, L-01). The service worker is the authority: the offscreen engine only applies a mode it has acknowledged.
let movieState = {
  captureSessionId: 0,
  tabId: null,
  effective: false,     // what offscreen.js is currently running
  override: null,       // null = automatic, true = manual ON, false = manual OFF
  detected: false,      // stable auto-detected video state on capturedTabId
  audioSince: 0         // when the picture was first missed (ms), 0 while there is one; it must stay away for PICTURE_GONE_MS
};
// How long the picture must be gone before Movie mode lets go. In time, not in readings (1.5.14): title and status changes
// each cause a reading, so two of them in one moment (a player swapping its <video> between episodes) used to be enough.
const PICTURE_GONE_MS = 1400; // one look (they come every 1.5 s) must confirm the first
let movieStateHydrated = false;
let movieStateHydrating = null;
let movieOpQueue = Promise.resolve();
let movieWatchTimer = null;
let bgCaptureGen = 0; // the capture generation: Stop bumps it, and so does a start once it holds a stream (it then owns capture)
let bgStartSeq = 0;   // the newest start request, numbered before its first await

// A start request remembers the generation and its own number. Stop cancels it at any point. A newer request takes over
// only once it holds a stream of its own (1.5.13): one that fails before that, such as a second click while the first
// start is still committing (Chrome refuses a second stream for the same tab), leaves the first one running.
function beginStartRequest() {
  return { gen: bgCaptureGen, seq: ++bgStartSeq };
}

function enqueueMovieOp(fn) {
  const run = movieOpQueue.then(fn, fn);
  movieOpQueue = run.then(() => {}, () => {});
  return run;
}

async function ensureMovieState() {
  if (movieStateHydrated) return movieState;
  if (!movieStateHydrating) {
    movieStateHydrating = (async () => {
      try {
        const data = await chrome.storage.session.get('movieState');
        if (!movieStateHydrated && data && data.movieState && typeof data.movieState === 'object') {
          const s = data.movieState;
          movieState = {
            captureSessionId: s.captureSessionId || 0,
            tabId: s.tabId ?? null,
            effective: !!s.effective,
            override: s.override === true ? true : s.override === false ? false : null,
            detected: !!s.detected,
            audioSince: s.audioSince || 0
          };
        }
      } finally {
        movieStateHydrated = true;
        movieStateHydrating = null;
      }
    })();
  }
  await movieStateHydrating;
  return movieState;
}

function emptyMovieState() {
  return { captureSessionId: 0, tabId: null, effective: false, override: null, detected: false, audioSince: 0 };
}

// A save started under an older capture generation must not land after Stop or a newer capture.
// Snapshot first, then write the current state again if the generation changed during the write.
async function saveMovieState() {
  const genAtCall = bgCaptureGen;
  const snap = { ...movieState };
  await chrome.storage.session.set({ movieState: snap }).catch(() => {});
  if (genAtCall !== bgCaptureGen) {
    await chrome.storage.session.set({ movieState: { ...movieState } }).catch(() => {});
  }
}

// Hydration runs before capturedTabId is restored, so a live session must not be cleared there.
// Call only once status is known and capture is idle.
async function clearEndedCaptureMovieState(status) {
  if (!status || status.isCapturing || capturedTabId !== null) return;
  if (!(movieState.captureSessionId > 0)) return;
  stopMovieWatchTimer();
  movieState = emptyMovieState();
  await saveMovieState();
  broadcastMovieMode();
}

function moviePayload() {
  return {
    movieMode: !!movieState.effective,
    movieModeSource: movieState.override === null ? 'auto' : 'manual',
    movieOverride: movieState.override,
    detectedVideo: !!movieState.detected
  };
}

function broadcastMovieMode() {
  const sent = chrome.runtime.sendMessage({ type: 'MOVIE_MODE_CHANGED', ...moviePayload() });
  if (sent && typeof sent.catch === 'function') sent.catch(() => {});
}

function startMovieWatchTimer() {
  if (movieWatchTimer) return;
  movieWatchTimer = setInterval(() => { pollCapturedTabVideo().catch(() => {}); }, 1500);
}

function stopMovieWatchTimer() {
  if (movieWatchTimer) clearInterval(movieWatchTimer);
  movieWatchTimer = null;
}

function sendOffscreen(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ target: 'offscreen', ...message }, (res) => {
      const err = chrome.runtime.lastError;
      if (err) resolve({ success: false, error: err.message, lastError: err.message });
      else resolve(res == null ? null : res);
    });
  });
}

// Toolbar badge (1.5.13): "ON" while the EQ processes a tab, nothing when it is off, and a brief "!" when Alt+E could not
// do what it was asked. Badges are cosmetic: a failure here never affects capture.
const BADGE_ON_COLOR = '#00838f';
const BADGE_ALERT_COLOR = '#c62828';
let badgeCapturing = false;
let badgeAlertTimer = null;
let lastBadge = null; // { text, color, title }
function callAction(method, arg) {
  try {
    const fn = chrome.action && chrome.action[method];
    if (typeof fn !== 'function') return;
    const r = fn.call(chrome.action, arg);
    if (r && typeof r.catch === 'function') r.catch(() => {});
  } catch (_) { /* no badge in this context */ }
}
function setCaptureBadge(on) {
  badgeCapturing = !!on;
  if (badgeAlertTimer) return; // the alert shows out its time, then this state
  const text = badgeCapturing ? 'ON' : '';
  const color = BADGE_ON_COLOR;
  const title = badgeCapturing
    ? 'Universal Mini-Player & DJ Bass Booster (Audio EQ ON)'
    : 'Universal Mini-Player & DJ Bass Booster';
  if (lastBadge && lastBadge.text === text && lastBadge.color === color && lastBadge.title === title) return;
  lastBadge = { text, color, title };
  callAction('setBadgeBackgroundColor', { color });
  callAction('setBadgeText', { text });
  callAction('setTitle', { title });
}
function flashBadgeAlert(reason = 'Could not toggle Audio EQ', ms = 2500) {
  clearTimeout(badgeAlertTimer);
  lastBadge = null;
  callAction('setBadgeBackgroundColor', { color: BADGE_ALERT_COLOR });
  callAction('setBadgeText', { text: '!' });
  callAction('setTitle', { title: reason });
  badgeAlertTimer = setTimeout(() => { badgeAlertTimer = null; setCaptureBadge(badgeCapturing); }, ms);
}

// "Stay open": when on, the toolbar icon opens the screen in Chrome's side panel (docked beside the
// page, it stays while you click anything) instead of the auto-closing popup. Chrome without a side
// panel gets the standalone window instead. The icon click opens the panel through onActionClicked
// rather than Chrome's own toggle (1.5.4), so a click never closes the panel and can finish an EQ
// switch-on that Chrome refused (see pendingEq).
async function applyStayOpen(on) {
  await chrome.action.setPopup({ popup: on ? '' : 'popup.html' });
  if (chrome.sidePanel) {
    try { await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }); } catch (e) {}
  }
}

// Chrome lets the EQ attach to a tab only after the extension was invoked there (its icon or Alt+E); a reload
// of the tab or a Chrome restart takes that back. An EQ switch-on refused for that reason is remembered for
// 10 minutes, and the next icon click on the same tab, which is the permission, completes it.
let pendingEq = null; // { tabId, at }
const PENDING_EQ_MS = 10 * 60 * 1000;

// Any EQ start or stop, by any route (screen, Alt+E, icon), settles the pending switch-on.
function clearPendingEq() {
  pendingEq = null;
  return chrome.storage.session.remove('pendingEq').catch(() => {});
}

// The pending switch-on for this tab, taken (cleared); a click on another tab leaves it waiting.
async function takePendingEq(tabId) {
  let p = pendingEq;
  if (!p) p = (await chrome.storage.session.get('pendingEq')).pendingEq || null;
  if (!p) return null;
  const live = Date.now() - p.at < PENDING_EQ_MS;
  if (live && p.tabId !== tabId) return null;
  await clearPendingEq();
  return live ? p : null;
}

function onActionClicked(tab) {
  // Only fires while no popup is set (Stay open on). Opening the panel must happen inside the click.
  if (chrome.sidePanel && chrome.sidePanel.open && tab && tab.windowId !== undefined) {
    chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => openFallbackWindow().catch(() => {}));
  } else {
    openFallbackWindow().catch(() => {});
  }
  if (!tab || tab.id === undefined) return Promise.resolve(false);
  return takePendingEq(tab.id)
    .then((p) => (p && capturedTabId !== tab.id ? startAudioCapture(tab.id, beginStartRequest(), tab.title || null).then(() => true) : false))
    .catch(() => false);
}
chrome.action.onClicked.addListener(onActionClicked);

async function openPanelOrWindow(windowId) {
  if (chrome.sidePanel && typeof chrome.sidePanel.open === 'function') {
    try {
      const id = windowId !== undefined ? windowId : (await chrome.windows.getLastFocused({ windowTypes: ['normal'] })).id;
      await chrome.sidePanel.open({ windowId: id });
      return 'panel';
    } catch (e) {}
  }
  await openFallbackWindow();
  return 'window';
}

async function restoreStayOpen() {
  const { stayOpen } = await chrome.storage.local.get('stayOpen');
  await applyStayOpen(!!stayOpen);
}
chrome.runtime.onStartup.addListener(() => { restoreStayOpen().catch(() => {}); });

// Built-in presets
const FACTORY_PRESETS = {
  "Punchy Bass & Clarity": {
    bass: 5.0,
    hpf: 30,
    mid: 1.5,
    high: 2.0,
    gain: 1.0,
    semitones: 0,
    autoBalance: true
  },
  "Clean DJ (Anti-Distortion)": {
    bass: 4.5,
    hpf: 35,
    mid: 1.0,
    high: 2.5,
    gain: 1.0,
    semitones: 0,
    autoBalance: true
  },
  "Deep Sub-Bass (Dub/Trap)": {
    bass: 8.0,
    hpf: 25,
    mid: 0.0,
    high: 1.0,
    gain: 1.0,
    semitones: 0,
    autoBalance: true
  },
  "Club / Festival Bangers": {
    bass: 7.0,
    hpf: 32,
    mid: 2.0,
    high: 3.5,
    gain: 1.0,
    semitones: 0,
    autoBalance: true
  },
  "Audiophile Clean (Flat Bass)": {
    bass: 2.0,
    hpf: 20,
    mid: 0.5,
    high: 1.5,
    gain: 1.0,
    semitones: 0,
    autoBalance: false
  },
  "Late Night Movies & Dialogue": {
    bass: 3.5,
    hpf: 45,
    mid: 3.0,
    high: 1.0,
    gain: 1.0,
    semitones: 0,
    autoBalance: true
  },
  "Acoustic & Live": {
    bass: 3.0,
    hpf: 40,
    mid: 2.0,
    high: 3.0,
    gain: 1.0,
    semitones: 0,
    autoBalance: false
  },
  "Flat (Bypass)": {
    bass: 0.0,
    hpf: 20,
    mid: 0.0,
    high: 0.0,
    gain: 1.0,
    semitones: 0,
    autoBalance: false,
    bypass: true
  }
};

const FACTORY_PRESET_NAMES = Object.keys(FACTORY_PRESETS);
const DEFAULT_PRESETS = { ...FACTORY_PRESETS };

// Dynamics modes (1.5.0, D-01; a saved preset may remember them from 1.5.8, R-28). The top-level `dynamics`
// key is the sound in force. Factory definitions never carry it. A preset saved or updated from 1.5.8 may
// store its own copy; a stored preset without that field is never rewritten to add one. The defaults are
// the 1.4.0 chain.
const DEFAULT_DYNAMICS = { leveler: 'full', match: false, limiter: 'fast', ceiling: 'clean' };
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

// Preset writes share one queue so a slow storage reply cannot land after a newer choice, and so
// currentPreset, currentParams and (only when the preset has them) dynamics go out in one local set.
// Movie Sound reads those keys on a throttle; a split write can hand it one preset's EQ with another's switches.
let presetWriteChain = Promise.resolve();
function enqueuePresetWrite(fn) {
  const run = presetWriteChain.then(fn, fn);
  presetWriteChain = run.then(() => {}, () => {});
  return run;
}

function isFactoryPresetName(name) {
  if (typeof name !== 'string') return false;
  const folded = name.trim().toLowerCase();
  return FACTORY_PRESET_NAMES.some((factory) => factory.toLowerCase() === folded);
}

function paramsWithoutDynamics(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return params;
  const copy = { ...params };
  delete copy.dynamics;
  return copy;
}

// An edit is a delta, not a replacement made from a screen's cached controls.
// Keep untouched values (including legacy fields); validate just the fields being edited.
function mergeParamEdit(stored, delta) {
  const merged = { ...paramsWithoutDynamics(stored) };
  // Match the screen/engine's legacy aliases before overlaying one stage's new value.
  // Otherwise a retained `eq` or `comp` alias could silently override that edit.
  if (merged.stageBypass && typeof merged.stageBypass === 'object') {
    const stages = { ...merged.stageBypass };
    if (stages.eq) stages.bass = stages.mid = stages.high = true;
    if (stages.comp) merged.autoBalance = false;
    if (stages.speed) stages.pitch = true;
    delete stages.eq;
    delete stages.comp;
    delete stages.speed;
    merged.stageBypass = stages;
  }
  const patch = delta && typeof delta === 'object' && !Array.isArray(delta) ? delta : {};
  const ranges = { bass: [0, 56], hpf: [20, 200], mid: [-24, 24], high: [-24, 24], gain: [0.5, 2.5], semitones: [-12, 12] };
  let soundEdit = false;
  for (const [key, [min, max]] of Object.entries(ranges)) {
    if (typeof patch[key] === 'number' && Number.isFinite(patch[key])) {
      merged[key] = Math.min(max, Math.max(min, patch[key]));
      soundEdit = true;
    }
  }
  if (['classic', 'tight', 'deep'].includes(patch.bassShape)) {
    merged.bassShape = patch.bassShape;
    soundEdit = true;
  }
  if ([12, 24].includes(patch.hpfSlope)) {
    merged.hpfSlope = patch.hpfSlope;
    soundEdit = true;
  }
  if (typeof patch.autoBalance === 'boolean') {
    merged.autoBalance = patch.autoBalance;
    soundEdit = true;
  }
  if (patch.stageBypass && typeof patch.stageBypass === 'object' && !Array.isArray(patch.stageBypass)) {
    const stages = { ...(merged.stageBypass || {}) };
    for (const key of ['hpf', 'bass', 'mid', 'high', 'gain', 'pitch']) {
      if (typeof patch.stageBypass[key] === 'boolean') {
        stages[key] = patch.stageBypass[key];
        soundEdit = true;
      }
    }
    merged.stageBypass = stages;
  }
  // A valid sound edit leaves Flat's master bypass; an explicit switch wins.
  if (typeof patch.bypass === 'boolean') merged.bypass = patch.bypass;
  else if (soundEdit) merged.bypass = false;
  return merged;
}

function presetSavedDynamics(preset) {
  if (!preset || !Object.prototype.hasOwnProperty.call(preset, 'dynamics')) return null;
  const d = preset.dynamics;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  return normaliseDynamics(d);
}

// One write rule for every screen (popup, side panel, window). `stateRev` counts accepted writes of the
// preset state: a slider, a switch, a pick, Save, Update, Delete, Reset and restore-defaults. `lastWriter`
// is the screen that made the last one. Each message carries the screen's `surfaceId` and `viewRev`, the
// revision its controls show. A write is accepted from the last writer, or from a screen whose `viewRev`
// is the stored `stateRev`; otherwise nothing is written and the screen gets the stored state to paint.
// Both keys go out in the same set as the write, so the last writer survives a worker restart.
function storedStateRev(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function storedPresetName(value) {
  return typeof value === 'string' && value ? value : 'Punchy Bass & Clarity';
}

function askOffscreen(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (res) => {
      const err = chrome.runtime.lastError;
      if (err) resolve({ ok: false, error: err.message || String(err) });
      else resolve({ ok: true, res: res ?? null });
    });
  });
}

// `saved` on a preset reply means storage accepted the write. `applied` is the offscreen
// document's own acknowledgement, and is false when that document is closed or rejects the message.
// The engine merges what it is sent (offscreen.js updateParams), so a field left out keeps its previous value.
// Send every field the 1.5.7 screen always sent: bypass and all six stage flags explicit, semitones 0 for a preset
// saved before pitch existed, and the legacy `eq` / `comp` / `speed` aliases read the way the screen reads them.
// Without this, picking a factory preset after Flat (Bypass) left the engine bypassed (Fable, 1.5.8 final gate).
function engineParams(params) {
  const p = paramsWithoutDynamics(params) || {};
  const out = { ...p };
  const raw = { ...(p.stageBypass && typeof p.stageBypass === 'object' && !Array.isArray(p.stageBypass) ? p.stageBypass : {}) };
  if (raw.eq) raw.bass = raw.mid = raw.high = true;
  if (raw.comp) out.autoBalance = false;
  out.stageBypass = { hpf: !!raw.hpf, bass: !!raw.bass, mid: !!raw.mid, high: !!raw.high, gain: !!raw.gain, pitch: !!(raw.pitch || raw.speed) };
  out.bypass = p.bypass === true;
  if (typeof p.semitones !== 'number' || !Number.isFinite(p.semitones)) out.semitones = 0;
  return out;
}

async function tellOffscreen(params, dynamics) {
  const acks = [];
  if (params && typeof params === 'object') {
    acks.push(await askOffscreen({ target: 'offscreen', type: 'UPDATE_AUDIO_PARAMS', params: engineParams(params) }));
  }
  if (dynamics) {
    acks.push(await askOffscreen({ target: 'offscreen', type: 'SET_DYNAMICS', dynamics }));
  }
  const failed = acks.find((ack) => !ack.ok);
  return { ok: !failed, error: failed ? failed.error : null, acks };
}

// One local set. `dynamics` is omitted entirely for a preset that has none, so the switches stay as they are.
// The comparison for Modified is the preset's own saved switches, so nothing is written to session storage.
async function writeSelection({ presetName, params, dynamics, extra, stamp }) {
  const payload = { ...(extra || {}), currentPreset: presetName, ...stamp };
  if (params && typeof params === 'object') payload.currentParams = paramsWithoutDynamics(params);
  else if (params !== undefined) payload.currentParams = params;
  if (dynamics) payload.dynamics = normaliseDynamics(dynamics);
  await chrome.storage.local.set(payload);
  // Once committed, dispatch the written values before any fallible presentation read.
  // If that later read fails, the screen recovers through READ_PRESET_STATE.
  const open = await isOffscreenOpen();
  const offscreen = open ? await tellOffscreen(payload.currentParams, payload.dynamics || null) : null;
  const state = await readPresetSnapshot();
  return {
    ...state,
    currentPreset: payload.currentPreset,
    currentParams: payload.currentParams || state.currentParams,
    dynamics: payload.dynamics || state.dynamics,
    dynamicsApplied: !!payload.dynamics,
    switchBaseline: payload.dynamics || null,
    applied: !!(offscreen && offscreen.ok),
    offscreen,
    stateRev: stamp.stateRev
  };
}

async function readPresetSnapshot() {
  const stored = await chrome.storage.local.get(['presets', 'currentParams', 'currentPreset', 'dynamics', 'stateRev']);
  const presets = { ...DEFAULT_PRESETS, ...(stored.presets || {}) };
  const currentPreset = storedPresetName(stored.currentPreset);
  const currentParams = stored.currentParams || presets[currentPreset] || DEFAULT_PRESETS['Punchy Bass & Clarity'];
  return {
    success: true,
    saved: true,
    presets,
    currentPreset,
    currentParams: paramsWithoutDynamics(currentParams),
    dynamics: normaliseDynamics(stored.dynamics),
    stateRev: storedStateRev(stored.stateRev),
    factoryPresets: FACTORY_PRESET_NAMES
  };
}

// Inside the preset queue, before any write. Accepted: `stamp` goes into the write's own set.
// Refused (another screen wrote since this one painted, or the message has no surfaceId/viewRev):
// nothing is written and `refusal` carries the snapshot the screen paints instead.
async function admitWrite(message) {
  const stored = await chrome.storage.local.get(['stateRev', 'lastWriter']);
  const stateRev = storedStateRev(stored.stateRev);
  const surfaceId = typeof message.surfaceId === 'string' && message.surfaceId ? message.surfaceId : null;
  const tagged = surfaceId !== null && Number.isInteger(message.viewRev);
  if (tagged && (surfaceId === stored.lastWriter || message.viewRev === stateRev)) {
    return { stateRev, stamp: { stateRev: stateRev + 1, lastWriter: surfaceId } };
  }
  const state = await readPresetSnapshot();
  return { refusal: { success: false, saved: false, error: 'stale-view', stateRev: state.stateRev, state } };
}

chrome.runtime.onInstalled.addListener(async (details) => {
  await enqueuePresetWrite(async () => {
    const data = await chrome.storage.local.get(['presets', 'currentParams', 'currentPreset']);
    const updates = {};
    if (!data.presets || typeof data.presets !== 'object' || Array.isArray(data.presets)) {
      updates.presets = { ...DEFAULT_PRESETS };
    } else {
      // Only write when factory keys are missing, avoiding an unconditional rewrite on reload that wakes movie-sound-link.js.
      // Each stored entry is copied as it is: no normalisation and no backfill of `dynamics` (R-28).
      const missingFactory = FACTORY_PRESET_NAMES.some(
        (name) => !Object.prototype.hasOwnProperty.call(data.presets, name)
      );
      if (missingFactory) {
        updates.presets = { ...DEFAULT_PRESETS, ...data.presets };
      }
    }
    if (!data.currentParams) {
      updates.currentParams = DEFAULT_PRESETS["Punchy Bass & Clarity"];
    }
    if (!data.currentPreset) {
      updates.currentPreset = "Punchy Bass & Clarity";
    }
    if (Object.keys(updates).length > 0) {
      await chrome.storage.local.set(updates);
    }
  });
  // Settings of removed features (floating button, Physics side panel).
  await chrome.storage.local.remove(['showFloatingButton', 'showFloatingButton_userExplicit', 'physicsPanelOpen']);
  await restoreStayOpen();
  // Re-inject the Movie Sound link into already-open Movie Sound tabs on install/update/reload (not chrome_update)
  // so reload reconnects without a page refresh.
  const reason = details && details.reason;
  if ((!reason || reason === 'install' || reason === 'update') && chrome.tabs?.query && chrome.scripting?.executeScript) {
    try {
      const movieTabs = await chrome.tabs.query({ url: 'http://127.0.0.1:8791/*' });
      for (const tab of movieTabs || []) {
        if (tab && tab.id !== undefined && typeof tab.url === 'string' && tab.url.startsWith('http://127.0.0.1:8791/')) {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['movie-sound-link.js'],
            injectImmediately: true
          }).catch(() => {});
        }
      }
    } catch (_) { /* ignore if Movie Sound tab query/inject is unavailable */ }
  }
});

async function isOffscreenOpen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH)]
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument() {
  if (await isOffscreenOpen()) return;

  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: ['USER_MEDIA'],
      justification: 'Process tab audio with Web Audio API for EQ and bass boost'
    });
  } catch (err) {
    if (!err.message?.includes('single offscreen document')) {
      throw err;
    }
  }

  // Ping offscreen document until its listener is ready
  for (let i = 0; i < 15; i++) {
    const ready = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ target: 'offscreen', type: 'GET_AUDIO_STATUS' }, (res) => {
        if (chrome.runtime.lastError || !res) resolve(false);
        else resolve(true);
      });
    });
    if (ready) break;
    await new Promise(r => setTimeout(r, 40));
  }
}

function broadcastAudioState(isCapturing, tabId = null) {
  if (!isCapturing) capturedTabTitle = null;
  const sent = chrome.runtime.sendMessage({
    type: 'AUDIO_STATE_CHANGED',
    isCapturing,
    tabId,
    capturedTabTitle: isCapturing ? capturedTabTitle : null,
    ...moviePayload()
  });
  if (sent && typeof sent.catch === 'function') sent.catch(() => {});
  setCaptureBadge(isCapturing);
}

async function clearStaleCaptureStorage(statusGen) {
  if (statusGen !== bgCaptureGen) return false;
  const hadMem = capturedTabId !== null;
  capturedTabId = null;
  capturedTabTitle = null;
  const stored = await chrome.storage.local.get(['capturedTabId', 'isAudioCapturing']);
  if (statusGen !== bgCaptureGen) return false;
  const wasActive = hadMem || stored.capturedTabId != null || stored.isAudioCapturing === true;
  if (wasActive) {
    await chrome.storage.local.set({ capturedTabId: null, isAudioCapturing: false });
  }
  return wasActive;
}

// Check live audio capture status directly from the running offscreen document
async function getActualCaptureStatus() {
  const statusGen = bgCaptureGen;
  const offscreenOpen = await isOffscreenOpen();
  if (!offscreenOpen) {
    if (statusGen === bgCaptureGen) {
      const wasActive = await clearStaleCaptureStorage(statusGen);
      if (statusGen === bgCaptureGen) {
        if (wasActive) broadcastAudioState(false);
        else setCaptureBadge(false);
      }
    }
    return { isCapturing: false, tabId: null, engine: null };
  }

  if (!capturedTabId) {
    const data = await chrome.storage.local.get('capturedTabId');
    if (statusGen === bgCaptureGen && !capturedTabId && data.capturedTabId) {
      capturedTabId = data.capturedTabId;
    }
  }

  const res = await sendOffscreen({ type: 'GET_AUDIO_STATUS' });
  if (!res || res.lastError || res.success === false) {
    if (statusGen === bgCaptureGen) {
      const wasActive = await clearStaleCaptureStorage(statusGen);
      if (statusGen === bgCaptureGen) {
        if (wasActive) broadcastAudioState(false);
        else setCaptureBadge(false);
      }
    }
    return { isCapturing: false, tabId: null, engine: null };
  }

  const isCapturing = !!res.isCapturing;
  if (statusGen === bgCaptureGen) {
    if (!isCapturing) {
      const wasActive = await clearStaleCaptureStorage(statusGen);
      if (statusGen === bgCaptureGen) {
        if (wasActive) broadcastAudioState(false);
        else setCaptureBadge(false);
      }
    } else {
      setCaptureBadge(true);
    }
  }
  return { isCapturing, tabId: isCapturing ? capturedTabId : null, engine: res };
}

// Translate Chrome's tabCapture errors into something actionable.
// `docked`: asked from the side panel or the Stay-open window, where an icon click completes the switch-on.
function explainCaptureError(err, tab, docked = false) {
  const msg = err?.message || String(err);
  const name = tab?.title ? `"${tab.title}"` : 'the tab that is playing';
  if (/invoked|activeTab/i.test(msg)) {
    return docked
      ? `Chrome wants one click on this extension's icon in the toolbar while ${name} is showing (it asks again after Chrome restarts or that tab reloads). Click the icon now and the EQ turns on by itself.`
      : `Chrome only lets the EQ attach to a tab after you open this extension on that tab. Switch to ${name}, click the extension icon there, then turn Audio EQ on.`;
  }
  if (/active stream/i.test(msg)) {
    return `${name} is already being captured, possibly by another copy of this extension or another audio extension. Turn that one off first.`;
  }
  if (/Chrome pages cannot be captured/i.test(msg)) {
    return 'Chrome system pages cannot be captured. Switch to a music or video tab.';
  }
  return msg;
}

// Stop, or a newer start, won after this attempt's engine had started and it had touched session or storage. Stop this
// attempt's engine (by session: a newer capture that owns the engine by now is left alone), and leave neither session nor
// storage saying capture is on. Without the engine stop a newer start that then failed left the engine playing with
// storage saying off (1.5.13).
async function abandonCaptureStartup(tabId, sessionId) {
  const stopped = await stopEngineConfirmed(sessionId);
  if (!stopped) {
    return new Error('Audio engine did not confirm stop during startup cleanup');
  }
  const stillOurs = movieState.captureSessionId === sessionId || (movieState.captureSessionId === 0 && capturedTabId === tabId);
  if (stillOurs) {
    if (capturedTabId === tabId) {
      capturedTabId = null;
      capturedTabTitle = null;
    }
    movieState = emptyMovieState();
    try { await saveMovieState(); } catch (_) {}
    stopMovieWatchTimer();
    try { await chrome.storage.local.set({ capturedTabId: null, isAudioCapturing: false }); } catch (_) {}
    broadcastAudioState(false, tabId);
    broadcastMovieMode();
  }
  return new Error('Capture stopped during startup');
}

// `entry` (beginStartRequest) is taken synchronously by the caller (or here, before the first await). Once the stream id
// is in hand the request claims a new generation, which every later wait checks.
async function startAudioCapture(tabId, entry = beginStartRequest(), knownTitle = null) {
  if (entry.gen !== bgCaptureGen) throw new Error('Capture cancelled before stream acquisition');
  // CRITICAL: Call getMediaStreamId immediately so the user gesture token from the message is fresh!
  const streamId = await chrome.tabCapture.getMediaStreamId({
    targetTabId: tabId
  });
  if (entry.gen !== bgCaptureGen) throw new Error('Capture cancelled during stream acquisition');
  if (entry.seq !== bgStartSeq) throw new Error('Capture cancelled: a newer request is starting');
  const myBgGen = ++bgCaptureGen; // this request owns capture now; an older start still on its way gives way

  return enqueueMovieOp(async () => {
    if (myBgGen !== bgCaptureGen) throw new Error('Capture cancelled while waiting in queue');
    await ensureMovieState();
    if (myBgGen !== bgCaptureGen) throw new Error('Capture cancelled');

    const stagedOverride = (movieState.captureSessionId === 0 && movieState.override !== null) ? movieState.override : null;

    if (capturedTabId && capturedTabId !== tabId) {
      const prior = await stopAudioCapture({ preserveGen: true });
      if (myBgGen !== bgCaptureGen) throw new Error('Capture cancelled during prior-capture cleanup');
      if (prior && prior.success === false) throw new Error(prior.error);
    }

    const sessionId = Date.now() + Math.floor(Math.random() * 1000);
    // The look at the page runs while the engine's page opens (1.5.14). It may take 0.6 s instead of 0.25: a tab that
    // answered late started its film on the music buffer and was switched, with a short gap, within the first second.
    searchFramesAgain(tabId);
    const looking = probeTabVideoState(tabId, 600);
    const titleLookup = knownTitle !== null
      ? Promise.resolve(knownTitle)
      : chrome.tabs.get(tabId).then((t) => t?.title || null).catch(() => null);
    const [, vRes, resolvedTitle] = await Promise.all([ensureOffscreenDocument(), looking, titleLookup]);
    if (myBgGen !== bgCaptureGen) throw new Error('Capture cancelled during probe');

    // Read params/dynamics AFTER setup & probe finish so slider/preset edits during startup are never overwritten.
    const stored = await chrome.storage.local.get(['currentParams', 'currentPreset', 'presets', 'dynamics']);
    if (myBgGen !== bgCaptureGen) throw new Error('Capture cancelled during probe');
    const presets = { ...DEFAULT_PRESETS, ...(stored.presets || {}) };
    const currentPreset = stored.currentPreset || 'Punchy Bass & Clarity';
    const params = stored.currentParams || presets[currentPreset] || DEFAULT_PRESETS['Punchy Bass & Clarity'];
    const dynamics = normaliseDynamics(stored.dynamics);

    const effectiveOverride = (movieState.captureSessionId === 0 && movieState.override !== null) ? movieState.override : stagedOverride;
    const initialDetected = vRes?.state === 'video';
    const initialEffective = effectiveOverride !== null ? effectiveOverride : initialDetected;

    const response = await sendOffscreen({
      type: 'START_AUDIO_CAPTURE',
      streamId,
      params: engineParams(params),
      dynamics,
      movieMode: initialEffective,
      sessionId
    });

    if (myBgGen !== bgCaptureGen) {
      const cleaned = await stopEngineConfirmed(sessionId); // this attempt's engine only, never a newer capture
      throw new Error(cleaned ? 'Capture stopped during startup' : 'Audio engine did not confirm stop during startup');
    }
    if (response?.lastError || response?.success !== true || typeof response?.movieMode !== 'boolean') {
      await stopEngineConfirmed(sessionId); // an unacknowledged start must not keep playing
      throw new Error(response?.lastError || response?.error || 'Audio engine did not acknowledge startup');
    }

    // Clear the pending switch-on before publishing this session. Stop during any of these
    // waits must not leave storage, the watcher, or a broadcast saying capture is on.
    await clearPendingEq();
    if (myBgGen !== bgCaptureGen) throw await abandonCaptureStartup(tabId, sessionId);

    capturedTabId = tabId;
    capturedTabTitle = resolvedTitle || null;
    movieState = {
      captureSessionId: sessionId,
      tabId,
      effective: response.movieMode,
      override: effectiveOverride,
      detected: initialDetected,
      audioSince: 0
    };
    await saveMovieState();
    if (myBgGen !== bgCaptureGen) throw await abandonCaptureStartup(tabId, sessionId);
    await chrome.storage.local.set({ capturedTabId: tabId, isAudioCapturing: true });
    if (myBgGen !== bgCaptureGen) throw await abandonCaptureStartup(tabId, sessionId);
    startMovieWatchTimer();
    setTimeout(() => { pollCapturedTabVideo().catch(() => {}); }, 400);
    broadcastAudioState(true, tabId);
    broadcastMovieMode();
    return response;
  });
}

async function stopAudioCapture({ preserveGen = false } = {}) {
  const myStopGen = preserveGen ? bgCaptureGen : ++bgCaptureGen;
  stopMovieWatchTimer();
  const oldTabId = capturedTabId;
  await ensureMovieState();
  if (myStopGen !== bgCaptureGen) return { success: true }; // a newer capture took ownership
  const oldSessionId = movieState.captureSessionId || 0;

  if (await isOffscreenOpen()) {
    if (myStopGen !== bgCaptureGen) return { success: true }; // never kill a newer capture
    const confirmed = await stopEngineConfirmed(undefined, myStopGen);
    if (!confirmed) {
      return { success: false, error: 'The audio engine did not confirm that it stopped. Try again.' };
    }
  }

  if (myStopGen !== bgCaptureGen) return { success: true }; // a newer capture started while stopping
  capturedTabId = null;
  capturedTabTitle = null;
  movieState = emptyMovieState();
  try { await saveMovieState(); } catch (_) {}
  try { await clearPendingEq(); } catch (_) {}
  try { await chrome.storage.local.set({ capturedTabId: null, isAudioCapturing: false }); } catch (_) {}
  broadcastAudioState(false, oldTabId);
  broadcastMovieMode();
  return { success: true };
}

// Stop the engine and make sure it stopped: its acknowledgement, else its own status report, else close the offscreen
// document (which ends its streams). When sessionId/expectedGen is given, leave any newer session untouched.
async function stopEngineConfirmed(sessionId, expectedGen) {
  if (expectedGen != null && expectedGen !== bgCaptureGen) return true;
  const msg = sessionId != null ? { type: 'STOP_AUDIO_CAPTURE', sessionId } : { type: 'STOP_AUDIO_CAPTURE' };
  const res = await sendOffscreen(msg);
  if (res && res.success === true) {
    if (res.isCapturing !== true) return true;
    if (sessionId != null && res.stopped === false) return true; // another session owns the engine now
  }
  const status = await sendOffscreen({ type: 'GET_AUDIO_STATUS' });
  if (status && status.isCapturing === false) return true;
  if (sessionId != null && status && status.sessionId != null && status.sessionId !== sessionId) return true;
  if (expectedGen != null && expectedGen !== bgCaptureGen) return true;
  if (sessionId == null || !status || status.sessionId == null || status.sessionId === sessionId) {
    try {
      if (chrome.offscreen && typeof chrome.offscreen.closeDocument === 'function') await chrome.offscreen.closeDocument();
    } catch (_) { /* reported below */ }
    return !(await isOffscreenOpen());
  }
  return false;
}

// Is a film showing in this tab? The page answers for itself; when it shows no picture but holds frames big enough for a
// player, the frames are looked into as well (1.5.14). `frames: false` leaves that out (a manual MOVIE choice is in force).
async function probeTabVideoState(tabId, timeoutMs = 600, { frames = true } = {}) {
  const until = Date.now() + timeoutMs;
  const page = await askPage(tabId, timeoutMs);
  if (page.state === 'video' || !frames || !(page.frames > 0)) return page;
  const answer = await Promise.race([
    lookInFrames(tabId, page.frames).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve('late'), Math.max(50, until - Date.now())))
  ]);
  if (answer === 'late') return { state: 'unknown', videoWidth: 0, videoHeight: 0 };
  return answer || page;
}

// Films in embedded players (1.5.14). content.js runs in the page only, so a <video> inside an <iframe> was never seen:
// the sound stayed on the music buffer, about 45 ms later than it needs to be, unless MOVIE was switched on by hand.
// Once a frame has shown a film, only that frame is asked. Otherwise all of them are: with every look for 15 s after
// something changed (the EQ was switched on, the page's address, its number of player-sized frames, or the tab starting or
// ceasing to sound), and every 6 s after that.
const FRAME_SEARCH_MS = 15000;
const FRAME_SEARCH_REST_MS = 6000;
let frameWatch = { tabId: null, frames: 0, changedAt: 0, searchedAt: 0, filmFrame: null };
function searchFramesAgain(tabId) {
  if (frameWatch.tabId !== tabId) frameWatch = { tabId, frames: 0, filmFrame: null };
  frameWatch.changedAt = Date.now();
  frameWatch.searchedAt = 0;
}

async function lookInFrames(tabId, frames) {
  if (frameWatch.tabId !== tabId) searchFramesAgain(tabId);
  const watch = frameWatch;
  const film = (v) => ({ state: 'video', videoWidth: v.videoWidth, videoHeight: v.videoHeight });
  if (watch.filmFrame !== null) {
    // If that frame is gone executeScript refuses, and the search below starts at once.
    const [reply] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [watch.filmFrame] }, func: filmInFrame, args: [true], injectImmediately: true
    }).catch(() => []);
    const seen = reply && reply.result;
    if (seen?.film?.started) return film(seen.film);
    if (seen && !seen.film && seen.loading) return { state: 'unknown', videoWidth: 0, videoHeight: 0 };
    watch.filmFrame = null;
    searchFramesAgain(tabId);
  }
  if (watch.frames !== frames) { watch.frames = frames; searchFramesAgain(tabId); }
  const now = Date.now();
  if (now - watch.changedAt >= FRAME_SEARCH_MS && now - watch.searchedAt < FRAME_SEARCH_REST_MS) return null;
  watch.searchedAt = now;
  const replies = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true }, func: filmInFrame, args: [false], injectImmediately: true
  });
  const seen = (replies || []).filter((r) => r && r.result);
  // A film that has not been started counts only while nothing else in the tab is being heard, as in the page itself.
  const heard = seen.some((r) => r.result.heard);
  const hit = seen.find((r) => r.result.film && r.result.film.started) || (heard ? null : seen.find((r) => r.result.film));
  if (!hit) return null;
  // An idle trailer is only provisional. Check all frames again next time in case
  // music starts elsewhere while the same picture is still on screen.
  if (hit.result.film.started) watch.filmFrame = hit.frameId;
  else searchFramesAgain(tabId);
  return film(hit.result.film);
}

// Runs inside a frame of the captured tab, handed over by executeScript: it can use nothing from outside itself. A film
// there is a picture of at least 320 x 180 that is on show and has its sound on, which leaves out the usual muted
// advertisement. `known`: this frame has shown the film already, so muting it for a moment changes nothing.
function filmInFrame(known) {
  const media = [];
  const walk = (root) => {
    media.push(...root.querySelectorAll('video, audio'));
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
  };
  walk(document);
  const playing = (m) => !m.paused && !m.ended;
  const soundOn = (m) => !m.muted && m.volume > 0;
  const heard = media.some((m) => playing(m) && soundOn(m));
  if (window === window.top) return { film: null, loading: false, heard }; // content.js has answered for the page itself
  const onShow = (v) => {
    const r = v.getBoundingClientRect();
    if (r.width < 320 || r.height < 180) return false;
    for (let e = v; e && e.nodeType === 1; e = e.parentElement || e.getRootNode().host || null) {
      const cs = getComputedStyle(e);
      if (cs.display === 'none' || cs.visibility !== 'visible' || parseFloat(cs.opacity) <= 0.05) return false;
    }
    return true;
  };
  let film = null, loading = false;
  for (const v of media) {
    if (v.tagName !== 'VIDEO' || !onShow(v) || !(known || soundOn(v))) continue;
    if (!(v.videoWidth > 0 && v.videoHeight > 0)) {
      if (v.readyState === 0 && (v.currentSrc || v.srcObject)) loading = true;
      continue;
    }
    const started = !v.ended && (!v.paused || v.currentTime > 0);
    if (!film || (started && !film.started)) film = { videoWidth: v.videoWidth, videoHeight: v.videoHeight, started };
  }
  return { film, loading, heard };
}

function askPage(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value && value.state ? value : { state: 'unknown', videoWidth: 0, videoHeight: 0 });
    };
    const timer = setTimeout(() => finish({ state: 'unknown' }), timeoutMs);
    const ask = (allowInject) => {
      let callbackRan = false;
      try {
        chrome.tabs.sendMessage(tabId, { type: 'GET_VIDEO_STATE' }, (res) => {
          callbackRan = true;
          const err = (chrome.runtime.lastError && chrome.runtime.lastError.message) || '';
          if (settled) return;
          const missing = err.includes('Receiving end does not exist') || err.includes('Could not establish connection');
          if (err && allowInject && missing) {
            Promise.resolve(chrome.scripting.executeScript({
              target: { tabId },
              files: PAGE_SCRIPT_FILES,
              injectImmediately: true
            })).then(() => {
              reinjectedTabs.set(tabId, (reinjectedTabs.get(tabId) || 0) + 1);
              if (!settled) ask(false);
            }).catch(() => finish({ state: 'unknown' }));
            return;
          }
          if (err || !res || !res.state) finish({ state: 'unknown' });
          else finish(res);
        });
      } catch (_) {
        if (!callbackRan) finish({ state: 'unknown' });
      }
    };
    ask(true);
  });
}

let videoPollInFlight = false;
let videoPollAgain = false;

async function pollCapturedTabVideo(opts = {}) {
  if (videoPollInFlight) {
    videoPollAgain = true;
    return;
  }
  videoPollInFlight = true;
  let pendingApply = null;
  try {
    do {
      videoPollAgain = false;
      await ensureMovieState();
      if (!capturedTabId || !movieState.captureSessionId) return;
      const sessionId = movieState.captureSessionId;
      const tabId = capturedTabId;
      const res = await probeTabVideoState(tabId, 700, { frames: movieState.override === null });
      if (capturedTabId !== tabId || movieState.captureSessionId !== sessionId) return;
      const before = `${movieState.detected} ${movieState.audioSince}`;
      if (res.state === 'video') {
        movieState.audioSince = 0;
        movieState.detected = true;
      } else if (res.state === 'audio') {
        if (!movieState.detected) movieState.audioSince = 0;
        else if (!movieState.audioSince) movieState.audioSince = Date.now();
        else if (Date.now() - movieState.audioSince >= PICTURE_GONE_MS) {
          movieState.detected = false;
          movieState.audioSince = 0;
        }
      }
      if (before !== `${movieState.detected} ${movieState.audioSince}`) await saveMovieState(); // most looks change nothing
      if (capturedTabId !== tabId || movieState.captureSessionId !== sessionId) return;
      if (movieState.override === null && movieState.detected !== movieState.effective) {
        pendingApply = { sessionId, tabId };
      } else {
        pendingApply = null;
      }
    } while (videoPollAgain);
  } finally {
    videoPollInFlight = false;
  }
  if (pendingApply) {
    const { sessionId, tabId } = pendingApply;
    // Wake recovery is already on this queue, so it applies the switch itself. Every other caller waits its turn.
    const run = () => applyDetectedMovieMode(sessionId, tabId);
    if (opts.inline) await run();
    else await enqueueMovieOp(run);
  }
}

async function applyDetectedMovieMode(sessionId, tabId) {
  if (capturedTabId !== tabId || movieState.captureSessionId !== sessionId || movieState.override !== null) return;
  const wantMode = !!movieState.detected;
  if (wantMode === movieState.effective) return;
  const engineRes = await sendOffscreen({ type: 'SET_ENGINE_MOVIE_MODE', movieMode: wantMode });
  if (capturedTabId !== tabId || movieState.captureSessionId !== sessionId || movieState.override !== null) return;
  if (engineRes?.success === true && typeof engineRes.movieMode === 'boolean') {
    movieState.effective = engineRes.movieMode;
    await saveMovieState();
    broadcastMovieMode();
  }
}

async function handleSetMovieMode(message) {
  await ensureMovieState();
  const status = await getActualCaptureStatus();
  if (!status.isCapturing) {
    await clearEndedCaptureMovieState(status);
  }
  const sessionId = movieState.captureSessionId;
  const tabId = status.tabId;
  let candidateOverride;
  if (message.resetAuto === true) candidateOverride = null;
  else if (typeof message.movieMode === 'boolean') candidateOverride = message.movieMode;
  else {
    const cur = status.isCapturing ? !!movieState.effective : (movieState.override !== null ? !!movieState.override : false);
    candidateOverride = !cur;
  }

  if (!status.isCapturing) {
    if (capturedTabId !== null || movieState.captureSessionId !== 0) {
      return { success: false, error: 'Capture session changed', ...moviePayload() };
    }
    movieState.override = candidateOverride;
    movieState.effective = candidateOverride !== null ? candidateOverride : false;
    await saveMovieState();
    broadcastMovieMode();
    return { success: true, ...moviePayload() };
  }

  if (candidateOverride === null) {
    const vRes = await probeTabVideoState(tabId, 400);
    if (capturedTabId !== tabId || movieState.captureSessionId !== sessionId) {
      return { success: false, error: 'Capture session changed', ...moviePayload() };
    }
    if (vRes?.state === 'video') { movieState.detected = true; movieState.audioSince = 0; }
    else if (vRes?.state === 'audio') { movieState.detected = false; movieState.audioSince = 0; }
  }
  const targetMode = candidateOverride !== null ? candidateOverride : !!movieState.detected;
  const engineRes = await sendOffscreen({ type: 'SET_ENGINE_MOVIE_MODE', movieMode: targetMode });
  if (capturedTabId !== tabId || movieState.captureSessionId !== sessionId) {
    return { success: false, error: 'Capture session changed', ...moviePayload() };
  }
  if (engineRes?.success === true && typeof engineRes.movieMode === 'boolean') {
    movieState.override = candidateOverride;
    movieState.effective = engineRes.movieMode;
    await saveMovieState();
    broadcastMovieMode();
    return { success: true, ...moviePayload(), baseLatency: engineRes.baseLatency ?? null };
  }
  return { success: false, error: engineRes?.error || 'Could not switch Movie mode', ...moviePayload() };
}

async function recoverCaptureSessionOnWake() {
  return enqueueMovieOp(async () => {
    const wakeGen = bgCaptureGen;
    await ensureMovieState();
    if (wakeGen !== bgCaptureGen) return;
    const status = await getActualCaptureStatus();
    if (wakeGen !== bgCaptureGen) return;
    if (!(status.isCapturing && status.tabId)) {
      await clearEndedCaptureMovieState(status);
      return;
    }
    const engine = status.engine;
    try {
      const tab = await chrome.tabs.get(status.tabId);
      if (wakeGen !== bgCaptureGen) return;
      capturedTabTitle = tab?.title || null;
    } catch (_) {
      if (wakeGen !== bgCaptureGen) return;
      capturedTabTitle = null;
    }
    const engineMovieMode = !!engine?.movieMode;
    const engineSessionId = engine?.sessionId || null;
    if (movieState.tabId !== status.tabId || !movieState.captureSessionId) {
      movieState = {
        captureSessionId: engineSessionId ?? Date.now(),
        tabId: status.tabId,
        effective: engineMovieMode,
        override: movieState.tabId === status.tabId ? movieState.override : null,
        detected: engineMovieMode,
        audioSince: 0
      };
    } else {
      if (engineSessionId !== null) movieState.captureSessionId = engineSessionId;
      movieState.effective = engineMovieMode;
    }
    await saveMovieState();
    if (wakeGen !== bgCaptureGen) return;
    if (movieState.override !== null && movieState.effective !== movieState.override) {
      const sessionId = movieState.captureSessionId;
      const tabId = status.tabId;
      const want = movieState.override;
      // Already on the movie queue. Waiting for another turn here would wait for this function.
      if (capturedTabId === tabId && movieState.captureSessionId === sessionId && movieState.override === want) {
        const res = await sendOffscreen({ type: 'SET_ENGINE_MOVIE_MODE', movieMode: !!want });
        if (wakeGen !== bgCaptureGen) return;
        if (capturedTabId === tabId && movieState.captureSessionId === sessionId && movieState.override === want
            && res?.success === true && typeof res.movieMode === 'boolean') {
          movieState.effective = res.movieMode;
          await saveMovieState();
          if (wakeGen !== bgCaptureGen) return;
          broadcastMovieMode();
        }
      }
    }
    if (wakeGen !== bgCaptureGen) return;
    startMovieWatchTimer();
    await pollCapturedTabVideo({ inline: true }).catch(() => {});
  });
}

// Target tab finder specifically for player commands & track info
async function findMediaTabForPlayer() {
  const allTabs = await chrome.tabs.query({});
  if (!allTabs || allTabs.length === 0) return null;

  // 1. Any Tidal tab: first active/audible, then any open Tidal tab
  const activeTidal = allTabs.find(t => t.active && isTidalUrl(t.url));
  if (activeTidal) return activeTidal;

  const audibleTidal = allTabs.find(t => t.audible && isTidalUrl(t.url));
  if (audibleTidal) return audibleTidal;

  const anyTidal = allTabs.find(t => isTidalUrl(t.url));
  if (anyTidal) return anyTidal;

  // 2. Currently captured tab (if active capture)
  if (capturedTabId) {
    const captured = allTabs.find(t => t.id === capturedTabId);
    if (captured) return captured;
  }

  // 3. Any currently audible tab across any window
  const audible = allTabs.find(t => t.audible);
  if (audible) return audible;

  // 4. Any media streaming service tab
  const media = allTabs.find(t => isOtherMediaServiceUrl(t.url));
  if (media) return media;

  // 5. Active web tab in current focused window
  const activeWeb = allTabs.find(t => t.active && t.url && !t.url.startsWith('chrome'));
  return activeWeb || null;
}

// Target tab finder specifically for Audio EQ Capture
async function findAudioCaptureTab(preferredTabId = null) {
  const allTabs = await chrome.tabs.query({});
  if (!allTabs || allTabs.length === 0) return null;

  // If a valid tab was explicitly passed from popup or content script
  if (preferredTabId) {
    const pref = allTabs.find(t => t.id === preferredTabId);
    if (pref && pref.url && !pref.url.startsWith('chrome')) {
      return pref;
    }
  }

  // 1. Audible Tidal tab
  const audibleTidal = allTabs.find(t => t.audible && isTidalUrl(t.url));
  if (audibleTidal) return audibleTidal;

  // 2. Any currently audible tab across all windows
  const audible = allTabs.find(t => t.audible);
  if (audible) return audible;

  // 3. Any open Tidal tab (even if paused right now)
  const anyTidal = allTabs.find(t => isTidalUrl(t.url));
  if (anyTidal) return anyTidal;

  // 4. Other media streaming tabs (YouTube, Spotify, etc.)
  const media = allTabs.find(t => isOtherMediaServiceUrl(t.url));
  if (media) return media;

  // 5. Active tab in normal window
  const activeTab = allTabs.find(t => t.active && t.url && !t.url.startsWith('chrome'));
  return activeTab || null;
}

// Clean up when tabs close. The in-memory id is lost when the worker restarts, so fall back to storage.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  reinjectedTabs.delete(tabId);
  if (frameWatch.tabId === tabId) {
    frameWatch = { tabId: null, frames: 0, changedAt: 0, searchedAt: 0, filmFrame: null };
  }
  if (tabId === capturedTabId) {
    await stopAudioCapture();
    return;
  }
  if (capturedTabId !== null) return;
  const genBefore = bgCaptureGen;
  const storedId = (await chrome.storage.local.get('capturedTabId')).capturedTabId || null;
  if (genBefore !== bgCaptureGen || capturedTabId !== null) return;
  if (tabId === storedId) {
    capturedTabId = storedId;
    await stopAudioCapture();
  }
});

// A navigation on the captured tab can swap audio for video. The watcher also polls on its own timer.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (!tabId || tabId !== capturedTabId || !change) return;
  if (typeof change.title === 'string' && change.title !== capturedTabTitle) {
    capturedTabTitle = change.title || null;
    broadcastAudioState(true, tabId);
  }
  // Another address, or the tab starting or ceasing to sound: a film in a frame may have begun (1.5.14).
  if (change.url || typeof change.audible === 'boolean') searchFramesAgain(tabId);
  if (change.url || typeof change.audible === 'boolean' || change.status === 'complete') {
    pollCapturedTabVideo().catch(() => {});
  }
});

// Only remove a dedicated fallback popup window, never an ordinary browser window holding other tabs.
async function isDedicatedFallbackPopup(windowId) {
  if (windowId === undefined || windowId === null || !chrome.windows || typeof chrome.windows.get !== 'function') return false;
  try {
    const win = await chrome.windows.get(windowId);
    return !!win && win.type === 'popup';
  } catch (_) {
    return false;
  }
}

// Stay-open window (single instance). `minibar` asks the window to highlight its Mini bar button.
async function findFallbackWindow() {
  const url = chrome.runtime.getURL(FALLBACK_WINDOW_URL);
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'] });
  for (const c of contexts) {
    if (!c.documentUrl || !c.documentUrl.startsWith(url)) continue;
    if (await isDedicatedFallbackPopup(c.windowId)) return c;
  }
  return null;
}

async function openFallbackWindow({ minibar = false } = {}) {
  const existing = await findFallbackWindow();
  if (existing) {
    if (existing.windowId !== undefined) fallbackWindowId = existing.windowId;
    await chrome.windows.update(existing.windowId, { focused: true });
    if (minibar) chrome.runtime.sendMessage({ type: 'MINIBAR_HINT' }).catch(() => {});
    return;
  }
  // Initial size only; the page then fits the window to its content (popup.js fitUndockedWindow).
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL(FALLBACK_WINDOW_URL + (minibar ? '&minibar=1' : '')),
    type: 'popup',
    width: 440,
    height: 600
  });
  if (win && win.id !== undefined) fallbackWindowId = win.id;
}


// Keyboard shortcut handlers
chrome.commands.onCommand.addListener(async (command, tab) => {
  try {
    if (command === 'toggle-miniplayer') {
      // Opens the screen in the side panel; a second press while the window fallback is open closes it.
      if (fallbackWindowId !== null) {
        const winId = fallbackWindowId;
        fallbackWindowId = null;
        if (await isDedicatedFallbackPopup(winId)) {
          try {
            await chrome.windows.remove(winId);
            return;
          } catch (_) { /* already closed; fall through */ }
        }
        await openPanelOrWindow(tab?.windowId);
        return;
      }
      // Pressing Alt+M inside a dedicated fallback popup after SW sleep closes it without opening sidePanel.
      const fallbackUrl = chrome.runtime.getURL(FALLBACK_WINDOW_URL);
      if (tab && typeof tab.url === 'string' && tab.url.startsWith(fallbackUrl) && tab.windowId !== undefined) {
        if (await isDedicatedFallbackPopup(tab.windowId)) {
          fallbackWindowId = null;
          await chrome.windows.remove(tab.windowId);
          return;
        }
      }
      if (chrome.sidePanel && typeof chrome.sidePanel.open === 'function' && tab && tab.windowId !== undefined) {
        // Call synchronously before any await so Chrome's user-gesture token stays valid.
        try {
          await chrome.sidePanel.open({ windowId: tab.windowId });
          // If a dedicated fallback popup survived across SW sleep, close it so both surfaces are never open together.
          const stale = await findFallbackWindow();
          if (stale) {
            fallbackWindowId = null;
            await chrome.windows.remove(stale.windowId).catch(() => {});
          }
          return;
        } catch (_) {
          const existing = await findFallbackWindow();
          if (existing) {
            fallbackWindowId = null;
            await chrome.windows.remove(existing.windowId);
            return;
          }
          await openFallbackWindow();
          return;
        }
      }
      const existing = await findFallbackWindow();
      if (existing) {
        fallbackWindowId = null;
        await chrome.windows.remove(existing.windowId);
        return;
      }
      await openPanelOrWindow();
    } else if (command === 'toggle-eq') {
      const status = await getActualCaptureStatus();
      if (status.isCapturing) {
        const res = await stopAudioCapture();
        if (res && res.success === false) flashBadgeAlert(res.error || 'Audio EQ did not stop');
      } else {
        const entry = beginStartRequest();
        const targetTab = await findAudioCaptureTab();
        if (entry.gen !== bgCaptureGen || entry.seq !== bgStartSeq) return;
        if (!targetTab?.id) {
          flashBadgeAlert('No audio tab found to capture'); // nothing to attach to
          return;
        }
        try {
          await startAudioCapture(targetTab.id, entry, targetTab.title || null);
        } catch (err) {
          const stayOn = !!(await chrome.storage.local.get('stayOpen')).stayOpen;
          if (stayOn && /invoked|activeTab/i.test(err?.message || '')) {
            pendingEq = { tabId: targetTab.id, at: Date.now() };
            await chrome.storage.session.set({ pendingEq }).catch(() => {});
          }
          flashBadgeAlert(explainCaptureError(err, targetTab, stayOn));
        }
      }
    }
  } catch (err) {
    if (command === 'toggle-eq') flashBadgeAlert(err?.message || 'Could not toggle Audio EQ');
    console.warn(`Command "${command}" failed:`, err?.message || err);
  }
});

// Message Router
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target === 'offscreen') return false;

  (async () => {
    try {
      switch (message.type) {
        case 'START_CAPTURE_FOR_TAB': {
          const entry = beginStartRequest(); // before the first await, so Stop during tab lookup still owns this request
          const targetTab = await findAudioCaptureTab(message.tabId || sender.tab?.id);
          if (entry.gen !== bgCaptureGen || entry.seq !== bgStartSeq) {
            sendResponse({ success: false, error: 'Capture cancelled before stream acquisition', ...moviePayload() });
            return;
          }
          if (!targetTab?.id) {
            sendResponse({ success: false, error: 'No active media tab found. Open Tidal or any music/video tab.', ...moviePayload() });
            return;
          }
          try {
            const result = await startAudioCapture(targetTab.id, entry, targetTab.title || null); // first, while the click is fresh
            sendResponse({ success: true, result, capturedTabId, tabTitle: targetTab.title || null, ...moviePayload() });
          } catch (err) {
            // The icon completes a refused switch-on only while it opens the panel (Stay open on); otherwise it
            // opens the popup, and the popup's own advice applies.
            const docked = /[?&](panel=1|undocked=true)/.test(sender.url || '') && !!(await chrome.storage.local.get('stayOpen')).stayOpen;
            if (docked && /invoked|activeTab/i.test(err?.message || '')) {
              pendingEq = { tabId: targetTab.id, at: Date.now() };
              await chrome.storage.session.set({ pendingEq }).catch(() => {});
            }
            await ensureMovieState();
            sendResponse({ success: false, error: explainCaptureError(err, targetTab, docked), ...moviePayload() });
          }
          break;
        }

        case 'CAPTURE_ENDED': {
          // Sent by the offscreen document when the captured stream ends (e.g. the tab was closed).
          if (!capturedTabId) {
            capturedTabId = (await chrome.storage.local.get('capturedTabId')).capturedTabId || null;
          }
          await stopAudioCapture();
          sendResponse({ success: true, ...moviePayload() });
          break;
        }

        case 'STOP_CAPTURE': {
          const result = await stopAudioCapture();
          const stopped = result?.success !== false;
          sendResponse({ success: stopped, result, ...(stopped ? {} : { error: result.error, isCapturing: true }), ...moviePayload() });
          break;
        }

        case 'SET_MOVIE_MODE': {
          const result = await enqueueMovieOp(() => handleSetMovieMode(message));
          sendResponse(result);
          break;
        }

        case 'VIDEO_STATE_HINT': {
          const hintTab = sender.tab && sender.tab.id;
          if (!hintTab) { sendResponse({ ignored: true }); break; }
          let liveId = capturedTabId;
          if (!liveId) liveId = (await getActualCaptureStatus()).tabId;
          if (hintTab !== liveId) { sendResponse({ ignored: true }); break; }
          startMovieWatchTimer();
          await pollCapturedTabVideo();
          sendResponse({ success: true, ...moviePayload() });
          break;
        }

        // Screens send their slider and switch edits as EDIT_PARAMS and EDIT_DYNAMICS, names the offscreen document
        // does not answer. A screen's untargeted UPDATE_AUDIO_PARAMS or SET_DYNAMICS also reaches that document, which
        // would apply a refused edit to the engine and answer before this queue does.
        case 'EDIT_PARAMS': {
          // Sliders and band switches. One set, and never the dynamics key: a slider must not reapply a preset's switches.
          // Nor the current preset's name: an accepted screen already shows the stored one.
          const result = await enqueuePresetWrite(async () => {
            const admit = await admitWrite(message);
            if (admit.refusal) return admit.refusal;
            const state = await readPresetSnapshot();
            const clean = mergeParamEdit(state.currentParams, message.params);
            await chrome.storage.local.set({ currentParams: clean, ...admit.stamp });
            const open = await isOffscreenOpen();
            const offscreen = open ? await tellOffscreen(clean, null) : null;
            return { ...state, currentParams: clean, applied: !!(offscreen && offscreen.ok), offscreen, stateRev: admit.stamp.stateRev };
          });
          sendResponse(result);
          break;
        }

        case 'SET_ACTIVE_PRESET':
        case 'APPLY_PRESET': {
          // The caller's cached EQ and switches are ignored. The stored preset, read inside the
          // write queue, is the one that gets published, so a stale open screen cannot apply an old copy.
          const result = await enqueuePresetWrite(async () => {
            const admit = await admitWrite(message);
            if (admit.refusal) return admit.refusal;
            const data = await chrome.storage.local.get('presets');
            const presets = { ...DEFAULT_PRESETS, ...(data.presets || {}) };
            const preset = presets[message.presetName];
            if (!preset) {
              return { success: false, saved: false, error: 'missing-preset', stateRev: admit.stateRev };
            }
            return writeSelection({
              presetName: message.presetName,
              params: preset,
              dynamics: presetSavedDynamics(preset),
              stamp: admit.stamp
            });
          });
          sendResponse(result);
          break;
        }

        case 'EDIT_DYNAMICS': {
          const result = await enqueuePresetWrite(async () => {
            const admit = await admitWrite(message);
            if (admit.refusal) return admit.refusal;
            const state = await readPresetSnapshot();
            // Selecting any of the original levelers exits Guard, even from a stale surface.
            const change = message.dynamics || {};
            const dynamics = normaliseDynamics({ ...state.dynamics,
              ...(['full', 'slow', 'bass'].includes(change.leveler) ? { bassGuard: false } : {}), ...change });
            await chrome.storage.local.set({ dynamics, ...admit.stamp });
            const open = await isOffscreenOpen();
            const offscreen = open ? await tellOffscreen(null, dynamics) : null;
            return { ...state, dynamics, applied: !!(offscreen && offscreen.ok), offscreen, stateRev: admit.stamp.stateRev };
          });
          sendResponse(result);
          break;
        }

        case 'READ_PRESET_STATE': {
          // Queued behind earlier preset writes, so a screen that edited after Reset or pick
          // hydrates the state those writes left, not the reply that was already in flight.
          // Recovery also repairs an interrupted engine dispatch unless the caller asks for read-only (repair: false).
          const result = await enqueuePresetWrite(async () => {
            const state = await readPresetSnapshot();
            if (message.repair === false) return state;
            const open = await isOffscreenOpen();
            const offscreen = open ? await tellOffscreen(state.currentParams, state.dynamics) : null;
            return { ...state, applied: !!(offscreen && offscreen.ok), offscreen };
          });
          sendResponse(result);
          break;
        }

        case 'GET_STATE': {
          await ensureMovieState();
          const stored = await chrome.storage.local.get(['presets', 'currentParams', 'currentPreset', 'stayOpen', 'dynamics', 'stateRev']);
          const presets = { ...DEFAULT_PRESETS, ...(stored.presets || {}) };
          const currentPreset = storedPresetName(stored.currentPreset);
          const status = await getActualCaptureStatus();
          await clearEndedCaptureMovieState(status);
          let tabTitle = null;
          if (status.isCapturing && status.tabId) {
            try { tabTitle = (await chrome.tabs.get(status.tabId)).title || null; } catch { tabTitle = null; }
            capturedTabTitle = tabTitle;
          } else {
            capturedTabTitle = null;
          }
          sendResponse({
            capturedTabId: status.tabId,
            capturedTabTitle: tabTitle,
            isCapturing: status.isCapturing,
            presets,
            factoryPresets: FACTORY_PRESET_NAMES,
            currentPreset,
            currentParams: stored.currentParams || presets[currentPreset] || DEFAULT_PRESETS["Punchy Bass & Clarity"],
            stayOpen: !!stored.stayOpen,
            dynamics: normaliseDynamics(stored.dynamics),
            stateRev: storedStateRev(stored.stateRev),
            ...moviePayload()
          });
          break;
        }

        case 'SET_STAY_OPEN': {
          await chrome.storage.local.set({ stayOpen: !!message.on });
          await applyStayOpen(!!message.on);
          sendResponse({ success: true, stayOpen: !!message.on });
          break;
        }

        case 'OPEN_WINDOW':
        case 'TOGGLE_MINIPLAYER':
        case 'OPEN_MINIPLAYER':
        case 'CREATE_FALLBACK_WINDOW': {
          await openFallbackWindow({ minibar: !!message.minibar });
          sendResponse({ success: true });
          break;
        }

        case 'SAVE_PRESET':
        case 'UPDATE_PRESET': {
          const { params } = message;
          const rawName = typeof message.name === 'string' ? message.name : '';
          const trimmedName = rawName.trim();
          if (!trimmedName) {
            sendResponse({ success: false, error: 'invalid-name' });
            break;
          }
          if (isFactoryPresetName(rawName) || (message.type === 'SAVE_PRESET' && isFactoryPresetName(trimmedName))) {
            sendResponse({ success: false, error: 'factory-name' });
            break;
          }
          const result = await enqueuePresetWrite(async () => {
            const admit = await admitWrite(message);
            if (admit.refusal) return admit.refusal;
            const data = await chrome.storage.local.get(['presets', 'dynamics']);
            const p = { ...DEFAULT_PRESETS, ...(data.presets || {}) };
            // Preserve exact legacy preset key on UPDATE_PRESET so updating "Custom " never overwrites "Custom".
            const name = (message.type === 'UPDATE_PRESET' && Object.prototype.hasOwnProperty.call(p, rawName))
              ? rawName : trimmedName;
            if (isFactoryPresetName(name)) {
              return { success: false, error: 'factory-name' };
            }
            const clean = paramsWithoutDynamics(params);
            const dyn = message.dynamics === undefined ? normaliseDynamics(data.dynamics) : normaliseDynamics(message.dynamics);
            p[name] = { ...clean, dynamics: dyn };
            // Preset, the EQ in force, the switches in force and the new revision, in one set.
            // The map was just read inside the queue, so this cannot drop a preset another screen saved earlier.
            // The EQ and switches stored are the ones in this message: the screen that has the controls.
            await chrome.storage.local.set({ presets: p, currentPreset: name, currentParams: clean, dynamics: dyn, ...admit.stamp });
            const open = await isOffscreenOpen();
            const offscreen = open ? await tellOffscreen(clean, dyn) : null;
            return { ...await readPresetSnapshot(), savedName: name, applied: !!(offscreen && offscreen.ok), offscreen };
          });
          sendResponse(result);
          break;
        }

        case 'DELETE_PRESET': {
          const rawName = typeof message.name === 'string' ? message.name : '';
          const trimmed = rawName.trim();
          if (!trimmed) {
            sendResponse({ success: false, error: 'invalid-name' });
            break;
          }
          if (isFactoryPresetName(rawName) || isFactoryPresetName(trimmed)) {
            sendResponse({ success: false, error: 'factory-name' });
            break;
          }
          const result = await enqueuePresetWrite(async () => {
            const admit = await admitWrite(message);
            if (admit.refusal) return admit.refusal;
            const data = await chrome.storage.local.get('presets');
            const p = { ...DEFAULT_PRESETS, ...(data.presets || {}) };
            const targetName = Object.prototype.hasOwnProperty.call(p, rawName) ? rawName : trimmed;
            if (isFactoryPresetName(targetName)) {
              return { success: false, error: 'factory-name' };
            }
            delete p[targetName];
            // Delete and the fallback selection are one operation and one publication.
            const selectedName = FACTORY_PRESET_NAMES[0];
            return writeSelection({
              presetName: selectedName, params: p[selectedName],
              dynamics: presetSavedDynamics(p[selectedName]),
              extra: { presets: p }, stamp: admit.stamp
            });
          });
          sendResponse(result);
          break;
        }

        case 'RESET_MODES': {
          const result = await enqueuePresetWrite(async () => {
            const admit = await admitWrite(message);
            if (admit.refusal) return admit.refusal;
            const data = await chrome.storage.local.get('currentParams');
            const clean = paramsWithoutDynamics(data.currentParams || {});
            delete clean.hpfSlope;
            delete clean.bassShape;
            const dyn = { ...DEFAULT_DYNAMICS };
            // Reset only mode switches (HPF slope, Bass shape, dynamics) to 1.4.0 defaults.
            // Never mutates saved presets, EQ slider values, or Flat's bypass flag.
            await chrome.storage.local.set({ currentParams: clean, dynamics: dyn, ...admit.stamp });
            const open = await isOffscreenOpen();
            const offscreen = open ? await tellOffscreen(clean, dyn) : null;
            return { ...await readPresetSnapshot(), applied: !!(offscreen && offscreen.ok), offscreen };
          });
          sendResponse(result);
          break;
        }

        case 'RESET_DEFAULT_PRESETS': {
          const result = await enqueuePresetWrite(async () => {
            const admit = await admitWrite(message);
            if (admit.refusal) return admit.refusal;
            const presetToReset = message.currentPreset;
            const data = await chrome.storage.local.get('presets');
            const p = { ...DEFAULT_PRESETS, ...(data.presets || {}) };

            if (presetToReset && !FACTORY_PRESETS[presetToReset] && p[presetToReset]) {
              // Custom preset: discard unsaved changes. The saved entry itself is not rewritten.
              const savedDyn = presetSavedDynamics(p[presetToReset]);
              const applied = await writeSelection({
                presetName: presetToReset,
                params: p[presetToReset],
                dynamics: savedDyn,
                stamp: admit.stamp
              });
              return { ...applied, selectedName: presetToReset };
            }

            let selectedName = presetToReset;
            let presetsOut = p;
            let params;
            if (presetToReset && FACTORY_PRESETS[presetToReset]) {
              p[presetToReset] = { ...FACTORY_PRESETS[presetToReset] };
              params = p[presetToReset];
            } else {
              // Restore factory values for every factory preset; custom presets are kept.
              presetsOut = { ...p, ...DEFAULT_PRESETS };
              selectedName = 'Punchy Bass & Clarity';
              params = DEFAULT_PRESETS['Punchy Bass & Clarity'];
            }
            const applied = await writeSelection({
              presetName: selectedName,
              params,
              dynamics: null,
              extra: { presets: presetsOut },
              stamp: admit.stamp
            });
            return { ...applied, selectedName };
          });
          sendResponse(result);
          break;
        }

        case 'FORWARD_PLAYER_COMMAND': {
          const targetTab = await findMediaTabForPlayer();
          if (!targetTab?.id) {
            sendResponse({ success: false, error: 'No media tab found' });
            return;
          }
          chrome.tabs.sendMessage(targetTab.id, message.command, async (response) => {
            if (chrome.runtime.lastError) {
              const errMsg = chrome.runtime.lastError.message || '';
              if (errMsg.includes('Receiving end does not exist') || errMsg.includes('Could not establish connection')) {
                try {
                  await chrome.scripting.executeScript({
                    target: { tabId: targetTab.id },
                    files: PAGE_SCRIPT_FILES,
                    injectImmediately: true // the screen is asking now; do not wait for the page to go idle
                  });
                  // Tidal tabs only. The helper has no tie to the extension, so it outlives a Reload; it is missing only
                  // in Tidal tabs opened before 1.5.3 was installed, where it comes late: it misses what Tidal set up
                  // before and catches the next play(). Reloading the Tidal tab once gives it everything.
                  if (isTidalUrl(targetTab.url)) {
                    await chrome.scripting.executeScript({
                      target: { tabId: targetTab.id },
                      files: PAGE_WORLD_FILES,
                      world: 'MAIN',
                      injectImmediately: true
                    }).catch(() => {});
                  }
                  reinjectedTabs.set(targetTab.id, (reinjectedTabs.get(targetTab.id) || 0) + 1);
                  chrome.tabs.sendMessage(targetTab.id, message.command, (retryRes) => {
                    if (chrome.runtime.lastError) {
                      sendResponse({ success: false, error: chrome.runtime.lastError.message });
                    } else {
                      sendResponse(retryRes);
                    }
                  });
                  return;
                } catch (injectErr) {
                  sendResponse({ success: false, error: errMsg });
                  return;
                }
              }
              sendResponse({ success: false, error: errMsg });
            } else {
              sendResponse(response);
            }
          });
          break;
        }

        default:
          sendResponse({ error: 'Unknown message type' });
      }
    } catch (error) {
      sendResponse({ success: false, error: error.message });
    }
  })();

  return true;
});

// Wake the movie-mode watcher even when every popup and panel is closed. The script runs again each time the worker starts.
recoverCaptureSessionOnWake().catch(() => {});
