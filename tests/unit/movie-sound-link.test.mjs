// movie-sound-link.js (1.5.7) in a fake page: what it posts, when, and that it only reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = readFileSync(join(root, 'movie-sound-link.js'), 'utf8');
const ORIGIN = 'http://127.0.0.1:8791';
const SAVED = {
  presets: { 'max-max-0': { bass: 13, hpf: 20, mid: 6, high: 0, gain: 1, semitones: 0, autoBalance: false } },
  currentPreset: 'max-max-0',
  currentParams: { bass: 13, hpf: 20, mid: 6, high: 0, gain: 1, semitones: 0, autoBalance: false },
  dynamics: { leveler: 'full', match: false, limiter: 'lookahead', ceiling: 'clean' },
  isAudioCapturing: true,
  capturedTabId: 42
};

function load({ origin = ORIGIN, top = true, getThrows = false, getRejects = false } = {}) {
  let now = 1000;
  let transient = []; // 1.5.13: the next reads fail like a passing storage error ('reject' or 'throw'), the extension still there
  const timers = [];
  const posted = [];
  const listeners = {};
  const docListeners = {};
  const changeListeners = [];
  const reads = [];
  const writes = [];
  const window = {
    postMessage(data, target) { posted.push({ data: JSON.parse(JSON.stringify(data)), target }); },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      const list = listeners[type];
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
  };
  window.top = top ? window : {};
  const document = {
    visibilityState: 'visible',
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      const list = docListeners[type];
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(evt) {
      for (const fn of [...(docListeners[evt.type] || [])]) fn(evt);
    }
  };
  class FakeCustomEvent {
    constructor(type, init = {}) { this.type = type; this.detail = init.detail; }
  }
  const chrome = {
    runtime: { id: 'abc' },
    storage: {
      local: {
        get(keys) {
          reads.push(keys);
          const blip = transient.shift();
          if (blip === 'throw') throw new Error('IO error: storage busy');
          if (blip === 'reject') return Promise.reject(new Error('IO error: storage busy'));
          if (getThrows) throw new Error('Extension context invalidated.');
          if (getRejects) return Promise.reject(new Error('Extension context invalidated.'));
          return Promise.resolve(Object.fromEntries(keys.filter((k) => k in SAVED).map((k) => [k, structuredClone(SAVED[k])])));
        },
        set(...args) { writes.push(args); return Promise.resolve(); },
        remove(...args) { writes.push(args); return Promise.resolve(); }
      },
      onChanged: {
        addListener(fn) { changeListeners.push(fn); },
        removeListener(fn) { const i = changeListeners.indexOf(fn); if (i >= 0) changeListeners.splice(i, 1); }
      }
    }
  };
  const sandbox = {
    window, document, chrome, location: { origin }, CustomEvent: FakeCustomEvent,
    Date: { now: () => now },
    setTimeout(fn, ms) { const t = { fn, at: now + ms, cleared: false }; timers.push(t); return t; },
    clearTimeout(t) { if (t) t.cleared = true; },
    setInterval(fn, ms) { const t = { fn, every: ms, cleared: false, interval: true }; timers.push(t); return t; },
    clearInterval(t) { if (t) t.cleared = true; }
  };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  const settle = () => new Promise((r) => setImmediate(r));
  return {
    posted, reads, writes, chrome, timers, listeners, docListeners, document, window, sandbox,
    failNext(...modes) { transient.push(...modes); },
    ask(extra = {}) {
      for (const fn of [...(listeners.message || [])]) fn({ source: window, origin: ORIGIN, data: { source: 'movie-sound', type: 'request-chrome-eq', version: 1, ...extra } });
    },
    send(event) { for (const fn of [...(listeners.message || [])]) fn(event); },
    setVisible(visible) {
      document.visibilityState = visible ? 'visible' : 'hidden';
      for (const fn of [...(docListeners.visibilitychange || [])]) fn();
    },
    window,
    change(changes, area = 'local') { for (const fn of changeListeners) fn(changes, area); },
    async advance(ms) {
      now += ms;
      for (;;) {
        const due = timers.find((t) => !t.cleared && !t.interval && t.at <= now);
        if (!due) break;
        due.cleared = true;
        due.fn();
        await settle();
      }
      for (const t of timers.filter((t) => t.interval && !t.cleared)) t.fn();
      await settle();
    },
    settle
  };
}

const settingsPosts = (page) => page.posted.filter((p) => p.data.type === 'chrome-eq-settings');

test('does nothing on any other origin or in a frame', () => {
  for (const opts of [{ origin: 'http://127.0.0.1:8792' }, { origin: 'http://localhost:8791' }, { top: false }]) {
    const page = load(opts);
    assert.equal(page.posted.length, 0);
    page.ask();
    assert.equal(page.reads.length, 0);
  }
});

test('says it is ready, but posts no settings until the page asks', async () => {
  const page = load();
  assert.deepEqual(page.posted.map((p) => p.data.type), ['chrome-eq-link-ready']);
  page.change({ currentParams: { newValue: {} } });
  await page.advance(500);
  assert.equal(settingsPosts(page).length, 0, 'a storage change before the page asks posts nothing');
});

test('answers a request with the four EQ keys only, to the page origin only', async () => {
  const page = load();
  page.ask();
  await page.advance(0);
  const posts = settingsPosts(page);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].target, ORIGIN);
  const { source, version, type, ...payload } = posts[0].data;
  assert.deepEqual([source, version, type], ['tidal-eq-link', 1, 'chrome-eq-settings']);
  assert.deepEqual(Object.keys(payload).sort(), ['currentParams', 'currentPreset', 'dynamics', 'presets']);
  assert.deepEqual(payload.currentParams, SAVED.currentParams);
  assert.ok(!('isAudioCapturing' in payload), 'the AUDIO EQ switch is not sent');
  assert.equal(page.writes.length, 0, 'never writes storage');
});

test('ignores requests from other windows, origins or senders', async () => {
  const page = load();
  page.send({ source: {}, origin: ORIGIN, data: { source: 'movie-sound', type: 'request-chrome-eq', version: 1 } });
  page.send({ source: page.window, origin: 'http://evil.example', data: { source: 'movie-sound', type: 'request-chrome-eq', version: 1 } });
  page.send({ source: page.window, origin: ORIGIN, data: { source: 'someone', type: 'request-chrome-eq', version: 1 } });
  page.send({ source: page.window, origin: ORIGIN, data: { source: 'movie-sound', type: 'request-chrome-eq', version: 2 } });
  await page.advance(500);
  assert.equal(page.reads.length, 0);
});

test('follows EQ changes after the request, ignores other keys and other storage areas', async () => {
  const page = load();
  page.ask();
  await page.advance(0);
  page.change({ isAudioCapturing: { newValue: false } });
  page.change({ currentParams: { newValue: {} } }, 'sync');
  await page.advance(500);
  assert.equal(settingsPosts(page).length, 1, 'no post for the power switch or sync storage');
  page.change({ currentPreset: { oldValue: 'a' } }); // a deletion entry still means "read again"
  await page.advance(500);
  assert.equal(settingsPosts(page).length, 2);
});

test('a long slider drag keeps posting at most every 100 ms, and the last value always arrives', async () => {
  const page = load();
  page.ask();
  await page.advance(0);
  const before = settingsPosts(page).length;
  for (let ms = 0; ms < 1000; ms += 10) {
    page.change({ currentParams: { newValue: { bass: ms } } });
    await page.advance(10);
  }
  await page.advance(200);
  const during = settingsPosts(page).length - before;
  assert.ok(during >= 8 && during <= 11, `posts during a 1 s drag: ${during}`);
  page.change({ currentParams: { newValue: { bass: 99 } } });
  await page.advance(200);
  assert.equal(settingsPosts(page).length - before, during + 1, 'the final change is posted');
});

test('after an extension reload it says the link is lost once and goes quiet', async () => {
  for (const opts of [{ getThrows: true }, { getRejects: true }]) {
    const page = load(opts);
    page.ask();
    await page.advance(0);
    page.ask();
    await page.advance(500);
    assert.equal(page.posted.filter((p) => p.data.type === 'chrome-eq-link-lost').length, 1);
    assert.equal(settingsPosts(page).length, 0);
  }
  const page = load();
  page.ask();
  await page.advance(0);
  delete page.chrome.runtime.id;
  await page.advance(3000);
  await page.advance(3000);
  assert.equal(page.posted.filter((p) => p.data.type === 'chrome-eq-link-lost').length, 1, 'the watch notices a silent orphan');
});

test('a storage read that fails while the extension is still loaded does not end the link; it recovers (1.5.13)', async () => {
  const lostPosts = (page) => page.posted.filter((p) => p.data.type === 'chrome-eq-link-lost').length;
  for (const mode of ['reject', 'throw']) {
    const page = load();
    page.failNext(mode);
    page.ask();
    await page.advance(0);
    assert.equal(settingsPosts(page).length, 0, `${mode}: nothing to post yet`);
    assert.equal(lostPosts(page), 0, `${mode}: a passing error is not a lost link`);
    await page.advance(500); // the link tries again by itself
    assert.equal(settingsPosts(page).length, 1, `${mode}: the retry posts the settings`);
    // Later failures are passing too: the next change still gets through.
    page.failNext(mode, mode);
    page.change({ currentParams: { newValue: { bass: 1 } } });
    await page.advance(200);
    page.change({ currentParams: { newValue: { bass: 2 } } });
    await page.advance(200);
    await page.advance(500); // first retry: fails again
    await page.advance(2000); // second retry: through
    assert.equal(settingsPosts(page).length, 2, `${mode}: changes followed again`);
    assert.equal(lostPosts(page), 0);
    assert.equal(page.writes.length, 0, 'never writes storage');
    // A real reload still ends it, once.
    delete page.chrome.runtime.id;
    await page.advance(3000);
    assert.equal(lostPosts(page), 1);
  }
});

test('a pending 5s retry timer never blocks a fresh slider drag or request-chrome-eq, and failures reset on fresh triggers', async () => {
  // 1. Fresh storage.onChanged during a 5000ms retry window posts within 100ms and cancels the stale retry timer.
  {
    const page = load();
    page.ask();
    await page.advance(0);
    assert.equal(settingsPosts(page).length, 1);
    page.failNext('reject', 'reject', 'reject');
    page.change({ currentParams: { newValue: { bass: 5 } } });
    await page.advance(100);  // fail #1 -> arms 500ms retry
    await page.advance(500);  // fail #2 -> arms 2000ms retry
    await page.advance(2000); // fail #3 -> arms 5000ms retry
    assert.equal(settingsPosts(page).length, 1);
    // Just 100ms into the 5000ms wait, user drags slider: must deliver immediately, not after 5s.
    page.change({ currentParams: { newValue: { bass: 8 } } });
    await page.advance(100);
    assert.equal(settingsPosts(page).length, 2, 'fresh drag posted immediately without waiting for 5s retry');
    const readsAfter = page.reads.length;
    await page.advance(6000); // old 5000ms retry timer was cancelled
    assert.equal(page.reads.length, readsAfter, 'cancelled retry timer must not fire later');
  }
  // 2. Fresh request-chrome-eq during a 5000ms retry window posts within 100ms, and resets exhausted failure count.
  {
    const page = load();
    page.failNext('reject', 'reject', 'reject', 'reject');
    page.ask();
    await page.advance(0);    // fail #1 -> 500ms
    await page.advance(500);  // fail #2 -> 2000ms
    await page.advance(2000); // fail #3 -> 5000ms
    await page.advance(5000); // fail #4 -> retries exhausted (failures === 3)
    assert.equal(settingsPosts(page).length, 0);
    // Fresh request-chrome-eq resets failures = 0 so a single transient error gets a fresh 500ms retry.
    page.failNext('reject');
    page.ask();
    await page.advance(100); // fails once, arms 500ms retry
    assert.equal(settingsPosts(page).length, 0);
    await page.advance(500); // retry succeeds
    assert.equal(settingsPosts(page).length, 1);
  }
});

test('visibilitychange notices an orphaned context immediately and lost() removes message and visibility listeners', async () => {
  const page = load();
  assert.equal((page.listeners.message || []).length, 1);
  assert.equal((page.docListeners.visibilitychange || []).length, 1);
  delete page.chrome.runtime.id;
  page.setVisible(false);
  assert.equal(page.posted.filter((p) => p.data.type === 'chrome-eq-link-lost').length, 0);
  page.setVisible(true);
  assert.equal(page.posted.filter((p) => p.data.type === 'chrome-eq-link-lost').length, 1);
  assert.equal((page.listeners.message || []).length, 0, 'message listener removed in lost()');
  assert.equal((page.docListeners.visibilitychange || []).length, 0, 'visibilitychange listener removed in lost()');
});

test('double-injection and cross-reload replacement retire prior copy silently and recover from legacy orphan link-lost', async () => {
  const lostPosts = (p) => p.posted.filter((x) => x.data.type === 'chrome-eq-link-lost').length;
  // 1. Same-world double-injection retires first copy silently -> 0 link-lost and exactly 1 settings reply per request.
  {
    const page = load();
    vm.runInContext(SRC, page.sandbox);
    assert.equal(lostPosts(page), 0, 're-injection must not post chrome-eq-link-lost');
    assert.equal((page.listeners.message || []).length, 1, 'old message listener detached');
    page.ask();
    await page.advance(0);
    assert.equal(settingsPosts(page).length, 1, 'single settings response despite double-inject');
  }
  // 2. Two copies across reload sharing DOM document + window.postMessage:
  //    new copy supersedes old copy silently via CustomEvent -> old copy's 3s watch never posts chrome-eq-link-lost.
  {
    let now = 1000;
    const timers = [];
    const posted = [];
    const winListeners = [];
    const docListeners = {};
    const sharedWindow = {
      postMessage(data, target) {
        const copy = JSON.parse(JSON.stringify(data));
        posted.push({ data: copy, target });
        // Deliver window.postMessage asynchronously like Chrome (to any live listener on shared window).
        timers.push({ at: now, cleared: false, fn: () => {
          for (const fn of [...winListeners]) fn({ source: sharedWindow, origin: ORIGIN, data: copy });
        } });
      },
      addEventListener(type, fn) { if (type === 'message') winListeners.push(fn); },
      removeEventListener(type, fn) { const i = winListeners.indexOf(fn); if (i >= 0) winListeners.splice(i, 1); }
    };
    sharedWindow.top = sharedWindow;
    const sharedDoc = {
      visibilityState: 'visible',
      addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
      removeEventListener(type, fn) { const l = docListeners[type]; const i = l ? l.indexOf(fn) : -1; if (i >= 0) l.splice(i, 1); },
      dispatchEvent(evt) { for (const fn of [...(docListeners[evt.type] || [])]) fn(evt); }
    };
    class FakeCustomEvent { constructor(t, o = {}) { this.type = t; this.detail = o.detail; } }
    const makeCopy = (id) => {
      // Distinct isolated world per extension reload (own window wrapper, shared DOM & message bus).
      const isolatedWin = Object.create(sharedWindow);
      isolatedWin.top = isolatedWin;
      isolatedWin.postMessage = sharedWindow.postMessage;
      isolatedWin.addEventListener = (type, fn) => {
        if (type !== 'message') return;
        const wrapped = (e) => fn({ ...e, source: isolatedWin });
        fn._wrapped = wrapped;
        winListeners.push(wrapped);
      };
      isolatedWin.removeEventListener = (type, fn) => {
        const target = fn._wrapped || fn;
        const i = winListeners.indexOf(target);
        if (i >= 0) winListeners.splice(i, 1);
      };
      const chrome = {
        runtime: { id },
        storage: {
          local: { get(keys) { return Promise.resolve(Object.fromEntries(keys.filter((k) => k in SAVED).map((k) => [k, structuredClone(SAVED[k])]))); } },
          onChanged: { addListener() {}, removeListener() {} }
        }
      };
      const sb = vm.createContext({
        window: isolatedWin, document: sharedDoc, chrome, location: { origin: ORIGIN }, CustomEvent: FakeCustomEvent,
        Date: { now: () => now },
        setTimeout(fn, ms) { const t = { fn, at: now + ms, cleared: false }; timers.push(t); return t; },
        clearTimeout(t) { if (t) t.cleared = true; },
        setInterval(fn, ms) { const t = { fn, every: ms, cleared: false, interval: true }; timers.push(t); return t; },
        clearInterval(t) { if (t) t.cleared = true; }
      });
      vm.runInContext(SRC, sb);
      return { chrome, isolatedWin };
    };
    const advance = async (ms) => {
      const end = now + ms;
      while (true) {
        const next = timers.filter((t) => !t.cleared && t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = next.at;
        if (next.interval) next.at += next.every;
        else next.cleared = true;
        next.fn();
        await new Promise((r) => setImmediate(r));
      }
      now = end;
      await new Promise((r) => setImmediate(r));
    };

    const oldCopy = makeCopy('ext-old');
    delete oldCopy.chrome.runtime.id; // extension reloaded!
    const newCopy = makeCopy('ext-new');
    // Page responds to ready with request-chrome-eq.
    sharedWindow.postMessage({ source: 'movie-sound', type: 'request-chrome-eq', version: 1 }, ORIGIN);
    await advance(3500);
    assert.equal(posted.filter((p) => p.data.type === 'chrome-eq-link-lost').length, 0, 'superseded copy never posts link-lost');
    assert.equal(posted.filter((p) => p.data.type === 'chrome-eq-settings').length, 1, 'new copy serves settings once');

    // 3. Simulate an already-shipped pre-Release-A legacy orphan posting chrome-eq-link-lost AFTER reconnect:
    //    new copy immediately re-asserts settings so Movie Sound clears follow.lost.
    sharedWindow.postMessage({ source: 'tidal-eq-link', type: 'chrome-eq-link-lost', version: 1 }, ORIGIN);
    await advance(150);
    const tail = posted.filter((p) => p.data.source === 'tidal-eq-link').map((p) => p.data.type);
    assert.equal(tail.at(-1), 'chrome-eq-settings', 'live copy immediately recovers with fresh settings after legacy orphan link-lost');
    assert.equal(newCopy.chrome.runtime.id, 'ext-new');
  }
});
