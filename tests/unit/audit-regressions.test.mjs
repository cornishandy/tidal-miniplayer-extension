// Synthetic rendering and hostname checks: no browser or extension load.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const read = name => readFileSync(new URL('../../' + name, import.meta.url), 'utf8');
function loadPhysics() {
  const points = [];
  const texts = [];
  function ctx2d() {
    const ctx = {
      lineWidth: 1,
      strokeStyle: '',
      fillStyle: '',
      font: '',
      textAlign: '',
      shadowColor: '',
      shadowBlur: 0,
      clearRect() {}, beginPath() {}, moveTo() {}, closePath() {}, stroke() {}, fill() {},
      fillText(t) { texts.push(String(t)); }, setTransform() {},
      lineTo(x, y) { points.push({ x, y, w: ctx.lineWidth }); },
      createLinearGradient() { return { addColorStop() {} }; }
    };
    return ctx;
  }
  function canvas() {
    return {
      width: 300, height: 50, clientWidth: 300, clientHeight: 50,
      getContext: () => ctx2d(),
      getBoundingClientRect: () => ({ width: 300, height: 50 })
    };
  }
  const readout = { textContent: '' };
  const doc = { body: { classList: ['theme-cyan'] }, defaultView: { devicePixelRatio: 1 } };
  const sandbox = { console, Math, Number, Object, Array, requestAnimationFrame() { return 0; }, cancelAnimationFrame() {}, document: doc, window: {} };
  vm.createContext(sandbox);
  vm.runInContext(read('filter-modes.js') + '\n' + read('physics-view.js') + '\nglobalThis.PhysicsView = PhysicsView;', sandbox, { filename: 'physics-view.js' });
  const view = new sandbox.PhysicsView({ liveCanvas: canvas(), bodeCanvas: canvas(), readoutEl: readout, doc });
  return {
    view,
    readout,
    texts,
    clear() { points.length = 0; texts.length = 0; },
    curveYs() { return points.filter((p) => p.w === 2).map((p) => p.y); },
    curve() { return points.filter((p) => p.w === 2); }
  };
}


test('BYP-01: true bypass draws a flat response even with non-neutral stages', () => {
  const phys = loadPhysics(); phys.clear();
  const params = { bass: 20, hpf: 180, mid: 12, high: -12, gain: 2, semitones: 3, autoBalance: true, bypass: true, stageBypass: {} };
  phys.view.updateState(params, true);
  assert.ok(Object.values(phys.view.bypassOf()).every(Boolean));
  const ys = phys.curveYs();
  assert.ok(ys.length > 100);
  assert.ok(ys.every(y => Math.abs(y - 23) < 1e-9), 'all frequencies at 0 dB');
  phys.clear(); phys.view.updateState({ ...params, bypass: false }, true);
  assert.ok(phys.curveYs().some(y => Math.abs(y - 23) > 4), 'enabled response still reflects edits');
});

test('TAB-01: content and page bridge agree on strict Tidal hosts', () => {
  const content = read('content.js');
  const guard = content.slice(content.indexOf('  const ', content.indexOf('__TIDAL_MINIPLAYER_INJECTED__ = true')), content.indexOf('  let currentTrackInfo'));
  for (const [hostname, expected] of [['tidal.com', true], ['listen.tidal.com', true], ['a.b.tidal.com', true],
    ['nottidal.com', false], ['tidal.com.evil.example', false], ['example.com', false]]) {
    const ctx = vm.createContext({ window: { location: { hostname } } });
    assert.equal(vm.runInContext(guard + ';isTidal', ctx), expected, hostname);
    const bridge = read('page-bridge.js');
    const condition = bridge.match(/if \(!\((.*?)\) \|\| window.__tmePageBridge/)[1];
    assert.equal(vm.runInNewContext(condition, { host: hostname }), expected, hostname + ' bridge');
  }
});

// 1.5.13: the curve is the engine's own filters (Web Audio's biquad formulas), not a sketch, and big boosts are drawn.
test('PHYS-02: the settings curve is the exact Web Audio response, and +56 dB is drawn instead of clipped flat', () => {
  const phys = loadPhysics();
  // 300 x 50 canvas: 0 dB at y = 23, 14 px from there to the scale's end; points every 2 px on the log axis.
  const dbAt = (f, range = 24) => {
    const px = Math.round(300 * Math.log10(f / 20) / 3 / 2) * 2;
    const pt = phys.curve().find((p) => p.x === px);
    return { f: 20 * Math.pow(1000, px / 300), db: (23 - pt.y) / 14 * range };
  };
  const base = { bass: 0, hpf: 30, mid: 0, high: 0, gain: 1, semitones: 0, autoBalance: false, stageBypass: { hpf: true } };
  // A cookbook shelf (S = 1) is at exactly half its gain at its corner: +6 dB at 120 Hz for Bass +12 (the sketch said 7.6).
  phys.clear(); phys.view.updateState({ ...base, bass: 12 }, true);
  let r = dbAt(120);
  assert.ok(Math.abs(r.db - 6) < 0.15, `low shelf at ${r.f.toFixed(1)} Hz: ${r.db.toFixed(2)} dB`);
  // High +12: +6 dB at 5 kHz (the sketch said 3.4).
  phys.clear(); phys.view.updateState({ ...base, high: 12 }, true);
  r = dbAt(5000);
  assert.ok(Math.abs(r.db - 6) < 0.15, `high shelf at ${r.f.toFixed(0)} Hz: ${r.db.toFixed(2)} dB`);
  // Mid +12 peaks at +12 at 1 kHz; Master Volume 200 % adds 6.02 dB everywhere.
  phys.clear(); phys.view.updateState({ ...base, mid: 12 }, true);
  assert.ok(Math.abs(dbAt(1000).db - 12) < 0.1);
  phys.clear(); phys.view.updateState({ ...base, gain: 2 }, true);
  assert.ok(Math.abs(dbAt(2000).db - 6.02) < 0.1);
  // The HPF reads its Q of 0.707 in dB, as Web Audio does: about +0.7 dB at its corner, not -3 dB.
  phys.clear(); phys.view.updateState({ ...base, hpf: 20 * Math.pow(1000, 60 / 300), stageBypass: {} }, true);
  r = dbAt(80);
  assert.ok(Math.abs(r.db - 0.707) < 0.1, `HPF corner: ${r.db.toFixed(2)} dB`);
  // Bass +56: the scale grows to +60 dB and the shelf is drawn, not stuck against the top.
  phys.clear(); phys.view.updateState({ ...base, bass: 56 }, true);
  assert.ok(phys.texts.includes('+60 dB'), `scale label: ${phys.texts.join(', ')}`);
  const ys = phys.curveYs();
  assert.ok(Math.min(...ys) > 4.5, 'the curve touches the top edge');
  r = dbAt(120, 60); // half the shelf's gain at its corner, plus the 20 Hz HPF's +0.14 dB there
  assert.ok(Math.abs(r.db - 28.14) < 0.3, `bass shelf at ${r.f.toFixed(1)} Hz: ${r.db.toFixed(2)} dB`);
  r = dbAt(21, 60); // near the shelf's full +56 dB, with the 20 Hz HPF's corner bump: drawn, not stuck at a flat top
  assert.ok(r.db > 54 && r.db < 56.5, `bass shelf at ${r.f.toFixed(1)} Hz: ${r.db.toFixed(2)} dB`);
  // Ordinary settings keep the old +/-24 dB scale and no label.
  phys.clear(); phys.view.updateState({ ...base, bass: 14, mid: 6, high: -6 }, true);
  assert.ok(!phys.texts.some((t) => /^\+\d+ dB$/.test(t)));
});

test('the response curve follows live device rate changes without redrawing on every spectrum frame', () => {
  const plot = loadPhysics();
  plot.view.updateState({ hpf: 75, hpfSlope: 24, bass: 18, bassShape: 'tight', high: 12 }, true);
  const send = sampleRate => plot.view.setFrame({ input: [], output: [], sampleRate });
  plot.clear();
  send(96000);
  assert.equal(plot.view.sampleRate, 96000);
  const at96 = plot.curveYs();
  assert.ok(at96.length > 100);
  plot.clear();
  send(96000);
  send(undefined);
  assert.equal(plot.curveYs().length, 0);
  send(48000);
  assert.equal(plot.view.sampleRate, 48000);
  assert.notDeepEqual(plot.curveYs(), at96);
});
