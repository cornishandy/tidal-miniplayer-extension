// movie-sound-link.js: hands this extension's saved EQ to the Movie Sound page, so films in Safari play through
// the same preset (https://github.com/cornishandy/movie-sound). Everything for Movie Sound lives in this one file;
// deleting it and its manifest entry removes the link.
//
// The manifest runs it only on http://127.0.0.1:8791/ (the Movie Sound page), top frame only. It reads the four
// EQ keys from chrome.storage.local and posts them to that page's own window. It never writes storage, never
// touches capture or audio, and sends nothing anywhere else. The AUDIO EQ switch (isAudioCapturing) isn't read:
// Movie Sound deliberately doesn't follow it.
(() => {
  'use strict';
  const ORIGIN = 'http://127.0.0.1:8791';
  if (location.origin !== ORIGIN || window.top !== window) return;

  const KEYS = ['presets', 'currentPreset', 'currentParams', 'dynamics'];
  const MIN_GAP_MS = 100; // at most ten posts a second while a slider is dragged; the last value always follows
  const RETRY_MS = [500, 2000, 5000]; // after a storage read that failed while the extension is still there (1.5.13)
  const INSTANCE_KEY = '__tidalEqLinkRetire';
  const SUPERSEDE_EVENT = 'tidal-eq-link-superseded';
  const instanceId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const doc = typeof document !== 'undefined' ? document : null;
  let asked = false; // nothing is posted until the page asks
  let gone = false; // the extension was reloaded, updated or removed: this copy can't read storage any more
  let reading = false;
  let again = false;
  let timer = null;
  let retryTimer = null;
  let lastPost = 0;
  let watch = null;
  let failures = 0;

  const post = (message) => window.postMessage({ source: 'tidal-eq-link', version: 1, ...message }, ORIGIN);

  function cancelRetry() {
    if (!retryTimer) return;
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  function detach() {
    gone = true;
    clearTimeout(timer);
    timer = null;
    cancelRetry();
    clearInterval(watch);
    watch = null;
    if (typeof window.removeEventListener === 'function') window.removeEventListener('message', onMessage);
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      doc.removeEventListener(SUPERSEDE_EVENT, onSuperseded);
    }
    try {
      if (chrome.storage?.onChanged?.removeListener) chrome.storage.onChanged.removeListener(onStorageChanged);
    } catch (_) { /* ignore if extension context is already invalidated */ }
    if (window[INSTANCE_KEY] === retireSilently) delete window[INSTANCE_KEY];
  }

  function retireSilently() {
    if (gone) return;
    detach();
  }

  function lost() {
    if (gone) return;
    detach();
    post({ type: 'chrome-eq-link-lost' });
  }

  // Retire any active copy in this isolated world (e.g. accidental double-inject) or from a previous extension
  // reload (via shared DOM CustomEvent) without posting a false chrome-eq-link-lost message.
  if (typeof window[INSTANCE_KEY] === 'function') {
    try { window[INSTANCE_KEY](); } catch (_) {}
  }
  window[INSTANCE_KEY] = retireSilently;
  if (doc && typeof doc.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    try { doc.dispatchEvent(new CustomEvent(SUPERSEDE_EVENT, { detail: instanceId })); } catch (_) {}
  }

  function onSuperseded(event) {
    if (event && event.detail !== instanceId) retireSilently();
  }

  // Is this copy cut off from the extension for good (reloaded, updated or removed)? Then chrome.runtime.id is gone, and
  // Chrome's own calls fail with "Extension context invalidated".
  function contextGone(err) {
    try {
      if (!chrome.runtime || !chrome.runtime.id) return true;
    } catch (_) {
      return true;
    }
    return /context invalidated/i.test(String((err && err.message) || err || ''));
  }

  // A read that failed: for good when the extension is gone; otherwise the link stays and tries again a few times, and
  // any later request or change reads afresh as well (1.5.13; a single failed read used to end the link for good).
  function failed(err) {
    reading = false;
    if (contextGone(err)) { lost(); return; }
    if (again) { schedule(); return; }
    if (failures < RETRY_MS.length && !retryTimer) {
      retryTimer = setTimeout(() => { retryTimer = null; read(); }, RETRY_MS[failures]);
    }
    failures++;
  }

  function read({ fresh = false } = {}) {
    if (gone) return;
    cancelRetry();
    if (fresh) failures = 0;
    if (reading) { again = true; return; }
    reading = true;
    again = false;
    let pending;
    try {
      pending = chrome.storage.local.get(KEYS);
    } catch (err) {
      failed(err);
      return;
    }
    pending.then((saved) => {
      reading = false;
      failures = 0;
      if (gone) return;
      lastPost = Date.now();
      post({
        type: 'chrome-eq-settings',
        presets: saved.presets ?? null,
        currentPreset: saved.currentPreset ?? null,
        currentParams: saved.currentParams ?? null,
        dynamics: saved.dynamics ?? null
      });
      if (again) schedule();
    }, failed);
  }

  // A trailing throttle, not a debounce: a long drag still sends updates, and the final value is never dropped.
  // Retry backoff lives on its own timer so a failed read never blocks a fresh request or slider drag.
  function schedule({ fresh = false } = {}) {
    if (gone) return;
    cancelRetry();
    if (fresh) failures = 0;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      read();
    }, Math.max(0, MIN_GAP_MS - (Date.now() - lastPost)));
  }

  function onMessage(event) {
    if (gone || event.source !== window || event.origin !== ORIGIN) return;
    const data = event.data;
    if (!data || data.version !== 1) return;
    if (data.source === 'movie-sound' && data.type === 'request-chrome-eq') {
      asked = true;
      schedule({ fresh: true });
      return;
    }
    // Compatibility recovery: if an older pre-reload orphaned copy (e.g. 1.5.15) posts chrome-eq-link-lost after
    // this fresh copy has already connected, immediately re-assert the live link so Movie Sound clears the lost state.
    if (data.source === 'tidal-eq-link' && data.type === 'chrome-eq-link-lost' && !contextGone()) {
      if (asked) schedule({ fresh: true });
      else post({ type: 'chrome-eq-link-ready' });
    }
  }

  function onStorageChanged(changes, area) {
    if (gone || area !== 'local' || !asked) return;
    if (KEYS.some((key) => key in changes)) schedule({ fresh: true });
  }

  function onVisibilityChange() {
    if (gone || !doc || doc.visibilityState !== 'visible') return;
    if (contextGone()) lost();
  }

  window.addEventListener('message', onMessage);
  if (doc && typeof doc.addEventListener === 'function') doc.addEventListener(SUPERSEDE_EVENT, onSuperseded);

  try {
    chrome.storage.onChanged.addListener(onStorageChanged);
  } catch (err) {
    lost();
  }

  // After an extension reload this copy is orphaned: storage events stop and chrome.runtime.id disappears.
  // Notice that, so the page stops claiming to follow.
  if (!gone) {
    if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', onVisibilityChange);
    watch = setInterval(() => {
      try {
        if (!chrome.runtime || !chrome.runtime.id) lost();
      } catch (err) {
        lost();
      }
    }, 3000);
  }

  // The page may have asked before this script was listening.
  if (!gone) post({ type: 'chrome-eq-link-ready' });
})();
