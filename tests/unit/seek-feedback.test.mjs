// R-30: exercise the shipped transport functions with deterministic time; no browser or audio.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const content = readFileSync(new URL('../../content.js', import.meta.url), 'utf8');
const popup = readFileSync(new URL('../../popup.js', import.meta.url), 'utf8');
const between = (s, a, b) => s.slice(s.indexOf(a), s.indexOf(b, s.indexOf(a)));
function clock() {
  let now = 0, id = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { const key = ++id; timers.set(key, { at: now + ms, fn }); return key; },
    clearTimeout(key) { timers.delete(key); },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        timers.delete(due[0]); due[1].fn();
        for (let i = 0; i < 12; i++) await Promise.resolve();
      }
      now = end;
      for (let i = 0; i < 12; i++) await Promise.resolve();
    }
  };
}
function transport({ media = false, routes = {}, next = null, tidal = true } = {}) {
  const time = clock(), calls = [];
  const state = { title: 'First', artist: 'Artist', currentTime: 5, duration: 60, isPlaying: false };
  const drive = (route, target) => { calls.push(route); return routes[route]?.(state, target); };
  const element = {
    duration: 60,
    get currentTime() { return state.currentTime; },
    set currentTime(value) { drive('media', value); }
  };
  const ctx = vm.createContext({
    ...time, performance: { now: time.now }, transportSeq: 1, isTidal: tidal,
    document: { querySelector: () => media ? element : null },
    getTrackInfo: () => ({ ...state }),
    getNextButton: () => next && ({ disabled: next.disabled, getAttribute: () => null, click: () => { calls.push('next'); next.click?.(state); } }),
    seekWithBar: (target) => drive('bar', target) ? 'range' : false,
    bridge: (op, args) => op === 'next' ? { next: drive('sessionNext') ? 'session' : false }
      : { seeked: drive(args.route, args.time) ? args.route : false }
  });
  vm.runInContext(between(content, '  async function nextTrack', "  // Tidal's page-world helper")
    + between(content, '  async function seekAudio', '  function seekWithBar'), ctx);
  return { state, calls, ctx, time, run: (s) => vm.runInContext(s, ctx) };
}
const moves = (s, t) => { s.currentTime = t; return true; };

test('seek: direct media must move; ignored assignments fall through in the original order', async () => {
  const p = transport({ media: true, routes: { bar: () => true, session: moves } });
  const result = p.run('seekAudio(35)');
  await p.time.advance(3000);
  assert.equal((await result).status, 'confirmed');
  assert.equal((await result).seeked, 'session');
  assert.deepEqual(p.calls, ['media', 'bar', 'session']);
});

test('seek: every refused route reports exhaustion, never truthy unverified success', async () => {
  const p = transport({ media: true, routes: { bar: () => true, session: () => true, element: () => true } });
  const result = p.run('seekAudio(35)');
  await p.time.advance(5000);
  assert.equal((await result).status, 'exhausted');
  assert.equal((await result).seeked, false);
  assert.equal((await result).reason, 'seek');
  assert.deepEqual(p.calls, ['media', 'bar', 'session', 'element']);
  assert.equal(p.state.currentTime, 5);
});

test('seek: an empty or absent page helper explains the required reload', async () => {
  for (const absent of [false, true]) {
    const p = transport({ routes: { bar: () => true } });
    if (absent) p.ctx.bridge = () => null;
    const result = p.run('seekAudio(35)');
    await p.time.advance(1500);
    assert.equal((await result).status, 'exhausted');
    assert.equal((await result).reason, 'helper');
  }
});

test('seek: a newer command or manual movement cancels without any fallback', async () => {
  for (const newer of [false, true]) {
    const p = transport({ routes: { bar: () => true, session: moves } });
    const result = p.run('seekAudio(35)');
    await p.time.advance(100);
    if (newer) p.run('transportSeq++');
    else p.state.currentTime = 12;
    await p.time.advance(2000);
    assert.equal((await result).status, 'cancelled');
    assert.equal((await result).seeked, false);
    assert.deepEqual(p.calls, ['bar']);
  }
});

test('seek: small refused jumps are not confirmed by target tolerance or normal playback', async () => {
  const p = transport({ media: true, tidal: false });
  p.state.currentTime = 1;
  const result = p.run('seekAudio(0)');
  await p.time.advance(1500);
  assert.equal((await result).status, 'exhausted');
  const q = transport({ tidal: false, routes: { bar: () => true } });
  q.state.isPlaying = true;
  q.ctx.getTrackInfo = () => ({ ...q.state, currentTime: 5 + q.time.now() / 1000 });
  const ordinary = q.run('seekAudio(6)');
  await q.time.advance(1500);
  assert.equal((await ordinary).status, 'exhausted');
});

test('Next: a button must show a new track and is never retried or followed by an end seek', async () => {
  for (const orEnd of [false, true]) {
    const p = transport({ next: { click() {} }, routes: { bar: moves } });
    p.state.currentTime = 45;
    const result = p.run(`nextTrack(${orEnd})`);
    await p.time.advance(5000);
    assert.equal((await result).status, 'exhausted');
    assert.equal((await result).reason, 'next');
    assert.deepEqual(p.calls, ['next']);
  }
  const p = transport({ next: { click(s) { s.title = 'Second'; s.currentTime = 0; } } });
  const result = p.run('nextTrack()');
  await p.time.advance(200);
  assert.equal((await result).status, 'confirmed');
});

test('Next: preserve disabled-queue and no-button/no-op handler end fallbacks', async () => {
  for (const next of [null, { disabled: true }]) {
    const p = transport({ next, routes: { sessionNext: () => true, bar: moves } });
    p.state.currentTime = 45;
    const result = p.run('nextTrack(true)');
    await p.time.advance(3500);
    assert.equal((await result).status, 'confirmed');
    assert.equal((await result).next, 'end');
    assert.equal(p.state.currentTime, 60);
    assert.deepEqual(p.calls, next ? ['bar'] : ['sessionNext', 'bar']);
  }
});

function screen() {
  const time = clock(), calls = [], classes = new Set();
  const hint = { textContent: '', hidden: true, classList: { add: (s) => classes.add(s), remove: (s) => classes.delete(s), contains: (s) => classes.has(s) } };
  const runtime = { lastError: undefined, sendMessage: (m, reply) => calls.push({ m, reply }) };
  const ctx = vm.createContext({
    ...time, Date: { now: time.now }, hintEl: hint, chrome: { runtime },
    currentTrackInfo: { title: 'First', currentTime: 5, duration: 60 },
    updatePlayerUI() {}, refreshTrackInfo() {}
  });
  vm.runInContext(between(popup, 'function showHint(', '// Stay-open window only:')
    + between(popup, 'function playerCommand(', 'function handleFav('), ctx);
  const run = (s) => vm.runInContext(s, ctx);
  return { time, hint, runtime, calls, run,
    reply(res, error, index = calls.length - 1) { runtime.lastError = error; calls[index].reply(res); runtime.lastError = undefined; } };
}
const confirmed = { status: 'confirmed', success: true, seeked: 'range', title: 'First', currentTime: 35, duration: 60 };

test('screen: progress starts after 400 ms only, then confirmed playback clears it', async () => {
  const p = screen();
  p.run('handleJump(30)');
  await p.time.advance(399);
  assert.equal(p.hint.hidden, true);
  await p.time.advance(1);
  assert.equal(p.hint.textContent, 'Moving playback…');
  p.reply(confirmed);
  assert.equal(p.hint.hidden, true);
  assert.equal(p.run('currentTrackInfo.currentTime'), 35);
  await p.time.advance(11000);
  assert.equal(p.hint.hidden, true);
});

test('screen: all exhausted routes show the exact approved text', () => {
  for (const [reason, text] of [
    ['seek', "This page isn't allowing seeking right now"],
    ['helper', 'Reload the tab once, then try again'],
    ['next', "The page didn't move to the next track"]
  ]) {
    const p = screen();
    p.run('handleJump(30)');
    p.reply({ status: 'exhausted', success: false, reason });
    assert.equal(p.hint.textContent, text);
    assert.equal(p.hint.hidden, false);
    assert.equal(p.run('currentTrackInfo.currentTime'), 5);
  }
});

test('screen: missing, failed, malformed, runtime-error and never-returning replies cannot fake movement', async () => {
  for (const res of [undefined, {}, { success: false }, { ...confirmed, success: false }, { success: true, unverified: true }]) {
    const p = screen();
    p.run('handleJump(30)');
    p.reply(res);
    assert.equal(p.hint.textContent, "Can't reach the tab. Reload it and try again");
    assert.equal(p.run('currentTrackInfo.currentTime'), 5);
  }
  const p = screen();
  p.run('handleJump(30)');
  p.reply(confirmed, { message: 'Port closed' });
  assert.equal(p.hint.textContent, "Can't reach the tab. Reload it and try again");
  const q = screen();
  q.run('handleJump(30)');
  await q.time.advance(10000);
  assert.equal(q.hint.textContent, "Can't reach the tab. Reload it and try again");
  q.reply(confirmed);
  assert.equal(q.run('currentTrackInfo.currentTime'), 5);
});

test('screen: held repeats explain the wait without a second command; start and unknown duration also explain', async () => {
  const p = screen();
  p.run('currentTrackInfo.currentTime = 45; handleJump(30); handleJump(30)');
  assert.equal(p.calls.length, 1);
  assert.equal(p.hint.textContent, 'Waiting for the track to change');
  await p.time.advance(500);
  assert.equal(p.hint.textContent, 'Waiting for the track to change');
  p.reply({ status: 'confirmed', success: true, next: 'button', title: 'Second', currentTime: 0, duration: 60 });
  assert.equal(p.hint.hidden, true);
  p.run('handleJump(-15)');
  assert.equal(p.hint.textContent, 'Already at the start');
  assert.equal(p.calls.length, 1);
  p.run('currentTrackInfo.duration = 0; handleJump(30)');
  assert.equal(p.hint.textContent, 'Reload the tab once, then try again');
  assert.equal(p.calls.length, 1);
});

test('screen: late responses and cancelled attempts never overwrite a newer hint or track', async () => {
  const p = screen();
  p.run('handleJump(30); handleJump(-15)');
  p.reply({ status: 'exhausted', reason: 'seek' });
  p.reply(confirmed, undefined, 0);
  assert.equal(p.hint.textContent, "This page isn't allowing seeking right now");
  assert.equal(p.run('currentTrackInfo.currentTime'), 5);
  p.run('handleJump(30)');
  await p.time.advance(450);
  p.reply({ status: 'cancelled', success: false });
  assert.equal(p.hint.hidden, true);
  assert.equal(p.run('currentTrackInfo.currentTime'), 5);
});

// Sol review regressions, retained verbatim from repro.mjs and hint-timer.mjs.
test('B1: successful playing seek from 0.2 s to zero is confirmed', async () => {
  const p = transport({ media: true, tidal: false });
  p.state.currentTime = 0.2;
  p.state.isPlaying = true;
  let base = 0.2, at = 0, assignments = 0;
  const media = { duration: 60,
    get currentTime() { return base + (p.time.now() - at) / 1000; },
    set currentTime(value) { base = value; at = p.time.now(); assignments++; }
  };
  p.ctx.document.querySelector = () => media;
  p.ctx.getTrackInfo = () => ({ ...p.state, currentTime: media.currentTime });
  const result = p.run('seekAudio(0)');
  await p.time.advance(1400);
  const response = await result;
  const ui = screen();
  ui.run('handleJump(-15)'); ui.reply({success:response.status==='confirmed',...response});
  assert.equal(response.status, 'confirmed', 'the seek happened and normal playback resumed');
});

test('B2: Next confirms a different resource with unchanged title and artist', async () => {
  let trackId = 'album-one/track-one';
  const p = transport({ next: { click(s) { trackId = 'album-two/track-two'; s.currentTime = 0; } } });
  p.state.currentTime = 2;
  const result = p.run('nextTrack()');
  await p.time.advance(3200);
  const response = await result;
  const ui = screen();
  ui.run('handleNext()'); ui.reply({success:response.status==='confirmed',...response});
  assert.equal(response.status, 'confirmed', 'Next loaded another track; same display text is valid');
});

test('S1: an old hint timer cannot hide a newer failure', async () => {
 const p=screen();
 p.run('handleJump(30)');p.reply({status:'exhausted',reason:'seek'});
 await p.time.advance(3000);
 p.run('handleJump(30)');await p.time.advance(500);
 p.reply({status:'exhausted',reason:'seek'});
 await p.time.advance(500);
 assert.equal(p.hint.hidden,false,'the newer failure is only 500 ms old');
});

test('B1: each playing fallback allows elapsed playback since that route, including delayed seeks', async () => {
  for (const route of ['bar', 'session', 'element']) {
    for (const delay of [0, 100]) {
      let base = 0.2, at = 0, p;
      const drive = (s, target) => {
        const move = () => { base = target; at = p.time.now(); };
        if (delay) p.time.setTimeout(move, delay);
        else move();
        return true;
      };
      p = transport({ routes: { bar: () => true, session: () => true, [route]: drive } });
      p.state.isPlaying = true;
      p.ctx.getTrackInfo = () => ({ ...p.state, currentTime: base + (p.time.now() - at) / 1000 });
      const result = p.run('seekAudio(0)');
      await p.time.advance(5000);
      assert.equal((await result).status, 'confirmed', `${route}, delay ${delay}`);
      assert.equal((await result).seeked, route === 'bar' ? 'range' : route);
      assert.deepEqual(p.calls, ['bar', 'session', 'element'].slice(0, ['bar', 'session', 'element'].indexOf(route) + 1));
    }
  }
});

test('B1: a refused short playing seek stays on its original course and cannot confirm', async () => {
  const p = transport({ media: true, routes: { bar: () => true, session: () => true, element: () => true } });
  p.state.isPlaying = true;
  p.ctx.getTrackInfo = () => ({ ...p.state, currentTime: 0.2 + p.time.now() / 1000 });
  p.ctx.document.querySelector = () => ({
    duration: 60, get currentTime() { return 0.2 + p.time.now() / 1000; }, set currentTime(value) {}
  });
  const result = p.run('seekAudio(0)');
  await p.time.advance(5000);
  assert.equal((await result).status, 'exhausted');
  assert.equal((await result).seeked, false);
});

test('B2: either stable identity confirms Next at zero without changed display text or a backward time jump', async () => {
  for (const field of ['trackUrl', 'mediaSrc']) {
    const p = transport({ next: { click(s) { s[field] = 'second'; } } });
    p.state.currentTime = 0;
    p.state[field] = 'first';
    const result = p.run('nextTrack()');
    await p.time.advance(3200);
    assert.equal((await result).status, 'confirmed', field);
    assert.deepEqual(p.calls, ['next']);
  }
});

test('B2: an observed near-start restart confirms while a newer command cancels it', async () => {
  for (const newer of [false, true]) {
    const p = transport({ next: { click(s) { s.currentTime = 0; s.trackUrl = 'second'; } } });
    p.state.currentTime = 2;
    p.state.isPlaying = true;
    p.ctx.getTrackInfo = () => ({ ...p.state, currentTime: p.state.currentTime + p.time.now() / 1000 });
    const result = p.run('nextTrack(true)');
    if (newer) p.run('transportSeq++');
    await p.time.advance(3200);
    assert.equal((await result).status, newer ? 'cancelled' : 'confirmed');
    assert.deepEqual(p.calls, ['next']);
  }
});

test('S1: repeated identical hints each keep their full lifetime and a persistent hint stays visible', async () => {
  const p = screen();
  p.run('showHint("Repeated")');
  await p.time.advance(3500);
  p.run('showHint("Repeated")');
  await p.time.advance(3999);
  assert.equal(p.hint.hidden, false);
  await p.time.advance(1);
  assert.equal(p.hint.hidden, true);
  p.run('showHint("Repeated")');
  await p.time.advance(3500);
  p.run('showHint("Repeated", 0)');
  await p.time.advance(5000);
  assert.equal(p.hint.hidden, false);
  p.run('showHint("")');
  assert.equal(p.hint.hidden, true);
});

test('Fable 1.5.12 #1: whole-second playing reads cannot confirm a refused backward jump from 1 s', async () => {
  const p = transport({ routes: { bar: () => true } });
  p.state.isPlaying = true;
  let samples = 0;
  p.ctx.getTrackInfo = () => {
    if (p.time.now() > 0) samples++;
    return { ...p.state, currentTime: Math.floor(1 + p.time.now() / 1000) };
  };
  const result = p.run('seekAudio(0)');
  await p.time.advance(1200);
  assert.equal((await result).status, 'exhausted');
  assert.equal(samples, 6);
  assert.deepEqual(p.calls, ['bar', 'session', 'element']);
});

test('Fable 1.5.12 #1: actual backward movement still confirms with whole-second and precise reads', async () => {
  for (const from of [0.2, 1.3, 15.2]) {
    for (const rounded of [false, true]) {
      if (rounded && from < 1) continue;
      let base = from, at = 0;
      const p = transport({ routes: { bar: (_s, target) => { base = target; at = p.time.now(); return true; } } });
      p.state.isPlaying = true;
      p.ctx.getTrackInfo = () => {
        const position = base + (p.time.now() - at) / 1000;
        return { ...p.state, currentTime: rounded ? Math.floor(position) : position };
      };
      const result = p.run(`seekAudio(${Math.max(0, Math.floor(from) - 15)})`);
      await p.time.advance(1200);
      assert.equal((await result).status, 'confirmed', `${from}, rounded=${rounded}`);
      assert.deepEqual(p.calls, ['bar']);
    }
  }
});

test('Fable 1.5.12 #2: helper, unreachable and Next hints work on non-Tidal tabs', () => {
  for (const [action, response, expected] of [
    ['currentTrackInfo.duration = 0; handleJump(30)', null, 'Reload the tab once, then try again'],
    ['handleJump(30)', { success: false }, "Can't reach the tab. Reload it and try again"],
    ['handleNext()', { status: 'exhausted', reason: 'next' }, "The page didn't move to the next track"]
  ]) {
    const p = screen();
    p.run("currentTrackInfo.artist = '127.0.0.1'; " + action);
    if (response) p.reply(response);
    assert.equal(p.hint.textContent, expected);
    assert.doesNotMatch(p.hint.textContent, /Tidal/);
    assert.equal(p.run('currentTrackInfo.currentTime'), 5);
  }
});

test('Fable 1.5.12 #3: only a missing media tab asks to open one; failed re-injection asks to reload', () => {
  for (const [error, expected] of [
    ['No media tab found', 'No media tab found. Open one and try again'],
    ['Could not establish connection. Receiving end does not exist.', "Can't reach the tab. Reload it and try again"]
  ]) {
    const p = screen();
    p.run('handleJump(30)');
    p.reply({ success: false, error });
    assert.equal(p.hint.textContent, expected);
    assert.equal(p.run('currentTrackInfo.currentTime'), 5);
  }
});

test('Fable 1.5.12 #4: Previous holds a jump with direction-neutral wording', async () => {
  const p = screen();
  p.run('handlePrev(); handleJump(30)');
  assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0].m.command.type, 'PREV_TRACK');
  assert.equal(p.hint.textContent, 'Waiting for the track to change');
  await p.time.advance(2000);
  p.run('handleJump(30)');
  assert.equal(p.calls.length, 2);
  assert.equal(p.calls[1].m.command.type, 'SEEK_AUDIO');
});

test('Fable 1.5.12 #5: confirmed same-title Next releases the hold immediately', () => {
  const p = screen();
  p.run('handleNext()');
  p.reply({ status: 'confirmed', success: true, next: 'button', title: 'First', currentTime: 0, duration: 60 });
  p.run('handleJump(30)');
  assert.equal(p.calls.length, 2);
  assert.equal(p.calls[1].m.command.type, 'SEEK_AUDIO');
  assert.equal(p.calls[1].m.command.time, 30);
  assert.equal(p.hint.hidden, true);
  p.reply(confirmed);
  assert.equal(p.run('currentTrackInfo.currentTime'), 35);
});

// ---------- 1.5.13 ----------

test('seek (1.5.13): a paused, muted decoy video before the playing audio never takes or confirms the jump', async () => {
  for (const realPlaying of [true, false]) {
    const p = transport({ media: true, tidal: false });
    p.state.isPlaying = realPlaying;
    let base = 5, at = 0, realSets = 0, decoySets = 0, decoyTime = 3;
    const real = { paused: !realPlaying, ended: false, muted: false, volume: 1, duration: 60, currentSrc: 'blob:music',
      get currentTime() { return base + (realPlaying ? (p.time.now() - at) / 1000 : 0); },
      set currentTime(v) { realSets++; base = v; at = p.time.now(); } };
    const decoy = { paused: true, ended: false, muted: true, volume: 1, duration: 30, currentSrc: 'blob:preview',
      get currentTime() { return decoyTime; }, set currentTime(v) { decoySets++; decoyTime = v; } };
    p.ctx.document.querySelector = () => decoy; // first in the page: what 1.5.12 used
    p.ctx.document.querySelectorAll = () => [decoy, real];
    p.ctx.getTrackInfo = () => ({ ...p.state, currentTime: real.currentTime });
    const result = p.run('seekAudio(35)');
    await p.time.advance(1500);
    assert.equal((await result).status, 'confirmed', `playing=${realPlaying}`);
    assert.equal(realSets, 1);
    assert.equal(decoySets, 0, 'the decoy was moved');
    assert.ok(real.currentTime >= 35 && real.currentTime < 37);
  }
});

function timelineBar() {
  const node = (attrs, parent = null) => ({
    attrs, parentElement: parent, events: [], _v: '0', min: attrs.min, max: attrs.max,
    getAttribute(k) { return this.attrs[k] ?? null; },
    dispatchEvent(e) { this.events.push(e.type); },
    contains(x) { return x === this; },
    getBoundingClientRect: () => ({ left: 100, top: 10, width: 200, height: 6 })
  });
  const footer = node({ id: 'footerPlayer' });
  const ranges = [], sliders = [];
  footer.querySelectorAll = (sel) => (sel === 'input[type="range"]' ? ranges : sliders);
  footer.querySelector = (sel) => footer.querySelectorAll(sel)[0] || null; // first match, as 1.5.12 took it
  class HTMLInputElement {}
  Object.defineProperty(HTMLInputElement.prototype, 'value', { get() { return this._v; }, set(v) { this._v = v; } });
  class Ev { constructor(type) { this.type = type; } }
  const ctx = vm.createContext({
    HTMLInputElement, Event: Ev, PointerEvent: Ev, MouseEvent: Ev, isFinite,
    document: { elementFromPoint: () => null, querySelector: () => null },
    getFooterPlayerElement: () => footer, currentTrackInfo: { duration: 60 }, getTrackInfo: () => ({ duration: 60 })
  });
  vm.runInContext(between(content, '  function pickMedia', '  function setMediaVolume'), ctx);
  return { ctx, footer, ranges, sliders, node, seek: (t) => vm.runInContext(`seekWithBar(${t})`, ctx) };
}

test('seek bar (1.5.13): the footer volume slider is never mistaken for the timeline', () => {
  // Two range inputs, volume first.
  let b = timelineBar();
  const volWrap = b.node({ class: 'volume-control' }, b.footer);
  const volume = b.node({ 'aria-label': 'Volume', min: '0', max: '1' }, volWrap);
  const progress = b.node({ 'data-test': 'progress-bar', min: '0', max: '100' }, b.node({ class: 'player-progress' }, b.footer));
  b.ranges.push(volume, progress);
  assert.equal(b.seek(30), 'range');
  assert.equal(progress._v, '50');
  assert.equal(volume._v, '0', 'the volume moved');
  assert.deepEqual(volume.events, []);
  // Only a volume range input; the timeline is a custom slider.
  b = timelineBar();
  const onlyVolume = b.node({ name: 'vol', min: '0', max: '100' }, b.footer);
  b.ranges.push(onlyVolume);
  const volSlider = b.node({ role: 'slider', 'aria-label': 'Volume' }, b.footer);
  const seekSlider = b.node({ role: 'slider', 'data-test': 'seek-slider' }, b.footer);
  b.sliders.push(volSlider, seekSlider);
  assert.equal(b.seek(15), 'bar');
  assert.deepEqual(volSlider.events, []);
  assert.deepEqual(onlyVolume.events, []);
  assert.ok(seekSlider.events.includes('click'));
  // Nothing says what either is: the first, as before.
  b = timelineBar();
  const first = b.node({ min: '0', max: '100' }, b.footer), second = b.node({ min: '0', max: '100' }, b.footer);
  b.ranges.push(first, second);
  assert.equal(b.seek(30), 'range');
  assert.equal(first._v, '50');
});

test('screen (1.5.13): quick repeated jumps add up while the first is still on its way', () => {
  const p = screen();
  p.run('currentTrackInfo.duration = 600; handleJump(30); handleJump(30)');
  assert.deepEqual(p.calls.map((c) => c.m.command.time), [35, 65], 'two +30 s taps move 60 s');
  p.run('handleJump(-15)');
  assert.equal(p.calls[2].m.command.time, 50);
  // The newest one owns the feedback; the older replies change nothing.
  p.reply({ ...confirmed, currentTime: 50, duration: 600 });
  p.reply(confirmed, undefined, 0);
  assert.equal(p.run('currentTrackInfo.currentTime'), 50);
  // Once nothing is on its way, a jump starts from the shown position again.
  p.run('handleJump(30)');
  assert.equal(p.calls[3].m.command.time, 80);
  // A refused jump is not a starting point.
  p.reply({ status: 'exhausted', reason: 'seek' });
  p.run('handleJump(30)');
  assert.equal(p.calls[4].m.command.time, 80);
  // Adding up still ends the track at its end.
  const q = screen();
  q.run('currentTrackInfo.duration = 64; handleJump(30); handleJump(30)');
  assert.equal(q.calls[1].m.command.type, 'NEXT_TRACK');
  assert.equal(q.calls[1].m.command.orEnd, true);
});

function header() {
  const el = () => ({ textContent: '', style: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } });
  const replies = [];
  const ctx = vm.createContext({
    chrome: { runtime: { lastError: undefined, sendMessage: (m, cb) => replies.push({ m, cb }) } },
    currentTrackInfo: null, mediaTabMissing: false, isCapturingActive: false, currentParams: {},
    playerTitle: el(), playerArtist: el(), playerMeta: el(), playerProgressFill: el(), playIcon: el(),
    setArtwork() {}, updatePlayerUI(info) { ctx.shown = info; }, updateEqPowerUI() {}, updateMovieModeUI() {}, physics: { updateState() {} }
  });
  vm.runInContext(between(popup, 'function refreshTrackInfo(', 'let lastArtwork'), ctx);
  return { ctx, replies, run: (s) => vm.runInContext(s, ctx) };
}

test('screen (1.5.13): times from an hour up read h:mm:ss', () => {
  const h = header();
  for (const [secs, text] of [[0, '0:00'], [59.9, '0:59'], [61, '1:01'], [3599, '59:59'], [3600, '1:00:00'], [3725.4, '1:02:05'], [36000, '10:00:00'], [NaN, '0:00'], [Infinity, '0:00'], [-3, '0:00']]) {
    assert.equal(h.run(`formatTime(${secs})`), text, String(secs));
  }
});

test('screen (1.5.13): with no media tab the header says so instead of "Connecting…", and a jump asks to open one', () => {
  const h = header();
  h.run('refreshTrackInfo()');
  h.replies[0].cb({ success: false, error: 'No media tab found' });
  assert.equal(h.ctx.playerTitle.textContent, 'No media tab found');
  assert.equal(h.ctx.playerArtist.textContent, 'Open a music or video tab');
  assert.equal(h.run('mediaTabMissing'), true);
  // A tab appears: shown as usual.
  h.run('refreshTrackInfo()');
  assert.equal(h.replies.length, 2, 'refreshTrackInfo sends GET_TRACK_INFO only, no redundant 1 Hz GET_STATE poll');
  h.replies[1].cb({ title: 'Song', artist: 'Artist', currentTime: 1, duration: 200 });
  assert.equal(h.ctx.shown.title, 'Song');
  assert.equal(h.run('mediaTabMissing'), false);
  // An unreachable tab is not "no tab": the header is left alone.
  const g = header();
  g.run('refreshTrackInfo()');
  g.replies[0].cb({ success: false, error: 'Could not establish connection. Receiving end does not exist.' });
  assert.equal(g.ctx.playerTitle.textContent, '');
  // The jump buttons say the same as the header.
  const p = screen();
  p.run('currentTrackInfo = null; mediaTabMissing = true; handleJump(30)');
  assert.equal(p.hint.textContent, 'No media tab found. Open one and try again');
  assert.equal(p.calls.length, 0);
  p.run('mediaTabMissing = false; handleJump(30)');
  assert.equal(p.hint.textContent, "Can't reach the tab. Reload it and try again");
});

test('meters (1.5.13): the figure shows the held value the bar shows, falling with it', () => {
  const el = () => ({ attrs: {}, textContent: '', classList: { add() {}, remove() {}, toggle() {} }, firstElementChild: { style: {} },
    setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } });
  const meters = { limiter: { bar: el(), val: el(), shown: 0 }, match: { bar: el(), val: el(), shown: 0 } };
  const ctx = vm.createContext({ meters, showHint() {}, dynUnavailableTold: false });
  vm.runInContext(between(popup, 'const METER_MAX_DB', 'function normaliseDyn('), ctx);
  const frame = (limiter, match) => vm.runInContext(`updateMeters(${JSON.stringify({ limiter, match, available: true })})`, ctx);
  frame(6, -3);
  assert.equal(meters.limiter.val.textContent, '−6.0 dB');
  assert.equal(meters.match.val.textContent, '−3.0 dB');
  frame(0, 0); // the hit is over: bar and figure fall together
  assert.equal(meters.limiter.val.textContent, '−4.6 dB');
  assert.equal(meters.limiter.bar.firstElementChild.style.transform, `scaleX(${(4.6 / 12).toFixed(3)})`);
  assert.equal(meters.match.val.textContent, '−1.6 dB', 'the match keeps its sign while it falls');
  for (let i = 0; i < 6; i++) frame(0, 0);
  assert.equal(meters.limiter.val.textContent, '0.0 dB');
  assert.equal(meters.limiter.bar.attrs['aria-valuetext'], meters.limiter.val.textContent);
  frame(2, 1.5);
  assert.equal(meters.limiter.val.textContent, '−2.0 dB');
  assert.equal(meters.match.val.textContent, '+1.5 dB');
});

// ---------- 1.5.14: films that play faster than 1x ----------

// A reachable film: its clock runs at `rate`; `refuse` ignores every move.
function film(p, { at = 5, rate = 2, duration = 600, refuse = false } = {}) {
  let base = at, since = p.time.now();
  const media = { duration, playbackRate: rate, paused: false, ended: false, muted: false, volume: 1, currentSrc: 'blob:film', moves: [],
    get currentTime() { return base + rate * (p.time.now() - since) / 1000; },
    set currentTime(v) { this.moves.push(v); if (!refuse) { base = v; since = p.time.now(); } } };
  p.state.isPlaying = true;
  p.state.duration = duration;
  p.ctx.document.querySelector = () => media;
  p.ctx.getTrackInfo = () => ({ ...p.state, currentTime: media.currentTime, playbackRate: rate });
  return media;
}
const near = (a, b, tol, why) => assert.ok(Math.abs(a - b) <= tol, `${why || ''} ${a} is not within ${tol} of ${b}`);

test('jump (1.5.14): the page steps from where the film is now, not from where the screen last saw it', async () => {
  for (const rate of [1, 1.5, 2, 3]) {
    const p = transport({ media: true, tidal: false });
    const media = film(p, { at: 100, rate });
    await p.time.advance(950); // the screen's last look was at 100 s; the film has moved on since
    const live = media.currentTime;
    const result = p.run('seekAudio(jumpTarget(30))');
    near(media.currentTime, live + 30, 0.001, `${rate}x`);
    await p.time.advance(400);
    assert.equal((await result).status, 'confirmed', `${rate}x`);
    const back = p.run('seekAudio(jumpTarget(-15))');
    near(media.currentTime, live + 30 + rate * 0.4 - 15, 0.001, `${rate}x back`);
    await p.time.advance(400);
    assert.equal((await back).status, 'confirmed', `${rate}x back`);
  }
});

test('jump (1.5.14): quick taps add up, whether the first has landed or is still on its way', async () => {
  // Landed at once (a reachable film): the second tap steps from the live position.
  const p = transport({ media: true, tidal: false });
  const media = film(p, { at: 100, rate: 2 });
  p.run('seekAudio(jumpTarget(30))');
  await p.time.advance(150);
  p.run('transportSeq++; seekAudio(jumpTarget(30))');
  near(media.currentTime, 160.3, 0.001);
  // Still on its way (Tidal's bar answers late): it steps from the first one's goal.
  const q = transport({ routes: { bar: (s, t) => { q.time.setTimeout(() => { s.currentTime = t; }, 300); return true; } } });
  q.state.duration = 600;
  const first = q.run('seekAudio(jumpTarget(30))');
  await q.time.advance(100);
  q.run('transportSeq++; seekAudio(jumpTarget(30))');
  await q.time.advance(1500);
  assert.equal((await first).status, 'cancelled');
  assert.equal(q.state.currentTime, 65);
  // Over: the next one starts from what is there, not from an old goal.
  q.state.currentTime = 200;
  assert.equal(q.run('jumpTarget(30)'), 230);
});

test('jump (1.5.14): near either end it stays inside the film', () => {
  const p = transport({ media: true, tidal: false });
  const media = film(p, { at: 590, rate: 2, duration: 600 });
  assert.equal(p.run('jumpTarget(30)'), 599.75, 'just before the end, so it plays out');
  media.currentTime = 4;
  assert.equal(p.run('jumpTarget(-15)'), 0);
});

test('jump (1.5.14): a refused jump at 4x is explained, not taken for the user moving the film', async () => {
  const p = transport({ media: true, tidal: false });
  film(p, { at: 100, rate: 4, refuse: true });
  const result = p.run('seekAudio(jumpTarget(30))');
  await p.time.advance(3000);
  assert.equal((await result).status, 'exhausted');
  assert.equal((await result).reason, 'seek');
});

test('jump (1.5.14): a player inside an open shadow root takes Play and the jumps', async () => {
  const p = transport({ media: true, tidal: false });
  const media = film(p, { at: 100, rate: 1 });
  const host = { shadowRoot: { querySelectorAll: (sel) => (sel === '*' ? [] : [media]) } };
  p.ctx.document.querySelector = () => null;
  p.ctx.document.querySelectorAll = (sel) => (sel === '*' ? [{}, host] : []);
  assert.equal(p.run('pickMedia()'), media);
  p.ctx.isTidal = true; // Tidal has none: no walk through its page every second
  assert.equal(p.run('pickMedia()'), null);
});

test('screen (1.5.14): a jump carries the button that was pressed as well as the expected position', () => {
  const p = screen();
  p.run('handleJump(30)');
  assert.deepEqual({ ...p.calls[0].m.command }, { type: 'SEEK_AUDIO', time: 35, delta: 30 });
  p.run('handleJump(-15)');
  assert.deepEqual({ ...p.calls[1].m.command }, { type: 'SEEK_AUDIO', time: 20, delta: -15 });
});

test('screen (1.5.14): the keyboard stays on its control through a preset change', () => {
  const doc = { body: { name: 'body' }, activeElement: null };
  const control = (name) => {
    let off = false;
    return { name, offsetParent: {}, get disabled() { return off; },
      set disabled(v) { off = v; if (v && doc.activeElement === this) doc.activeElement = doc.body; }, // what Chrome does
      focus() { doc.activeElement = this; } };
  };
  const next = control('next'), update = control('update'), menu = control('menu');
  const ctx = vm.createContext({ document: doc, presetOpsInFlight: 0, authoritativePresetPaint: true, presetSelect: menu,
    presetEditControls: () => [next, update, menu, null] });
  vm.runInContext(between(popup, 'let keyboardWasOn', '// A closed message port'), ctx);
  const run = (s) => vm.runInContext(s, ctx);
  next.focus();
  run('lockPresetOps(); lockPresetOps()');
  assert.equal(doc.activeElement, doc.body);
  run('unlockPresetOps()');
  assert.equal(doc.activeElement, doc.body, 'one is still running');
  run('unlockPresetOps()');
  assert.equal(doc.activeElement, next);
  // Update disappears once it has saved: the preset menu takes over.
  update.focus();
  run('lockPresetOps()');
  update.offsetParent = null;
  run('unlockPresetOps()');
  assert.equal(doc.activeElement, menu);
  // The user has gone elsewhere, or was never on one of these: nothing is taken from them.
  const elsewhere = control('elsewhere');
  next.focus();
  run('lockPresetOps()');
  elsewhere.focus();
  run('unlockPresetOps()');
  assert.equal(doc.activeElement, elsewhere);
  doc.activeElement = doc.body;
  run('lockPresetOps(); unlockPresetOps()');
  assert.equal(doc.activeElement, doc.body);
});

test('a pending jump never moves the next track, even if both tracks have the same title', async () => {
  for (const key of ['title', 'artist', 'trackUrl', 'mediaSrc']) {
    const p = transport({ routes: { bar: () => true } });
    p.state.duration = 600;
    p.state[key] = 'first';
    const pending = p.run('seekAudio(jumpTarget(30))');
    p.state[key] = 'second';
    assert.equal(p.run('jumpTarget(30)'), 35, key);
    await p.time.advance(1500);
    assert.equal((await pending).status, 'cancelled', key);
    assert.deepEqual(p.calls, ['bar']);
  }
});

test('a pending jump on the previous track cannot send Next on the new track', () => {
  const p = screen();
  p.run("currentTrackInfo.mediaSrc = 'first'; handleJump(30)");
  p.run("currentTrackInfo = { ...currentTrackInfo, mediaSrc: 'second' }; handleJump(30)");
  assert.equal(p.calls[1].m.command.type, 'SEEK_AUDIO');
  assert.equal(p.calls[1].m.command.time, 35);
});

test('slider keyboard neutral shortcut ignores Cmd/Ctrl/Alt modifiers and key repeat', () => {
  let sent = [];
  let keydownFn = null;
  const valEl = { textContent: '+5.0 dB', ondblclick: null };
  const sliderEl = {
    id: 'slider-bass',
    value: '5',
    addEventListener(type, fn) { if (type === 'keydown') keydownFn = fn; }
  };
  const ctx = vm.createContext({
    presetOpsInFlight: 0,
    currentMovieMode: false,
    sliderPitch: {},
    sendAudioParamUpdate: (delta) => sent.push(delta),
    notifyPitchLocked: () => {}
  });
  vm.runInContext(between(popup, 'function setupValueToggle(', 'setupValueToggle(valBass'), ctx);
  ctx.setupValueToggle(valEl, sliderEl, 0, (v) => `${v} dB`);
  for (const mod of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }, { repeat: true }]) {
    let prevented = false;
    keydownFn({ key: '0', ...mod, preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
    assert.equal(sliderEl.value, '5');
    assert.equal(sent.length, 0);
  }
  let prevented = false;
  keydownFn({ key: '0', metaKey: false, ctrlKey: false, altKey: false, repeat: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(Number(sliderEl.value), 0);
  assert.deepEqual(structuredClone(sent), [{ bass: 0 }]);
});

test('two consecutive failed GET_AUDIO_FRAME reads trigger reconcileAudioState so dead offscreen clears ON state', () => {
  let reconciled = 0;
  let clearedFrames = 0;
  let pendingCb = null;
  const ctx = vm.createContext({
    isCapturingActive: true,
    document: { hidden: false },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage(msg, cb) { pendingCb = cb; }
      }
    },
    physics: { setFrame(f) { if (f === null) clearedFrames++; } },
    updateMeters() {},
    updateBandCuts() {},
    reconcileAudioState() { reconciled++; },
    setInterval() { return 1; },
    clearInterval() {}
  });
  vm.runInContext(between(popup, 'let frameTimer = null;', '// ---------- Dynamics meters ----------'), ctx);
  ctx.requestAudioFrame();
  pendingCb(null);
  assert.equal(reconciled, 0, 'single transient miss does not reconcile yet');
  ctx.requestAudioFrame();
  pendingCb({ isCapturing: false });
  assert.equal(reconciled, 1, 'two consecutive misses trigger reconcileAudioState');
  assert.equal(clearedFrames, 2);
});

test('2B meters: MATCH uses asymmetric -14..+6 dB bipolar geometry and bypassed AUTO/MATCH show explicit "off"', () => {
  const el = () => {
    const classes = new Set();
    return {
      attrs: {}, textContent: '', classes,
      classList: {
        add(...cs) { cs.forEach((c) => classes.add(c)); },
        remove(...cs) { cs.forEach((c) => classes.delete(c)); },
        toggle(c, on) { if (on) classes.add(c); else classes.delete(c); },
        contains(c) { return classes.has(c); }
      },
      firstElementChild: { style: {} },
      setAttribute(k, v) { this.attrs[k] = v; },
      removeAttribute(k) { delete this.attrs[k]; }
    };
  };
  const meters = {
    comp: { bar: el(), val: el(), shown: 0 },
    match: { bar: el(), val: el(), shown: 0, shownSigned: 0 },
    limiter: { bar: el(), val: el(), shown: 0 },
    ceiling: { bar: el(), val: el(), shown: 0 }
  };
  const ctx = vm.createContext({
    meters, showHint() {}, dynUnavailableTold: false,
    bandOff: { comp: true },
    dynamics: { match: false }
  });
  vm.runInContext(between(popup, 'const METER_MAX_DB', 'function normaliseDyn('), ctx);
  const frame = (d) => vm.runInContext(`updateMeters(${JSON.stringify(d)})`, ctx);

  // Bypassed AUTO & MATCH must read "off" even while active frames arrive.
  frame({ leveler: 4, match: -5, limiter: 2, ceiling: 0.5, available: true });
  assert.equal(meters.comp.val.textContent, 'off');
  assert.equal(meters.comp.bar.attrs['aria-valuetext'], 'off');
  assert.equal(meters.match.val.textContent, 'off');
  assert.equal(meters.match.bar.attrs['aria-valuetext'], 'off');

  // Enable MATCH: attenuation fills left from 70% tick; boost fills right from 70% tick with .boost class.
  ctx.bandOff.comp = false;
  ctx.dynamics.match = true;
  frame({ leveler: 4, match: -7, limiter: 1, ceiling: 0, available: true });
  assert.equal(meters.match.val.textContent, '−7.0 dB');
  assert.equal(meters.match.bar.attrs['aria-valuenow'], '-7.0');
  assert.equal(meters.match.bar.firstElementChild.style.transform, 'translateX(35.00%) scaleX(0.350)');
  assert.equal(meters.match.bar.classes.has('warn'), true);
  assert.equal(meters.match.bar.classes.has('boost'), false);

  frame({ leveler: 0, match: 3, limiter: 0, ceiling: 0, available: true });
  assert.equal(meters.match.val.textContent, '+3.0 dB');
  assert.equal(meters.match.bar.attrs['aria-valuenow'], '3.0');
  assert.equal(meters.match.bar.firstElementChild.style.transform, 'translateX(70%) scaleX(0.150)');
  assert.equal(meters.match.bar.classes.has('boost'), true);

  // Clamp aria-valuenow inside [-14, 6].
  frame({ leveler: 0, match: -18, limiter: 0, ceiling: 0, available: true });
  assert.equal(meters.match.bar.attrs['aria-valuenow'], '-14.0');
  assert.equal(meters.match.bar.classes.has('heavy'), true);
});
