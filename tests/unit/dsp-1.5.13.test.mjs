// tests/unit/dsp-1.5.13.test.mjs - The worklet fixes of 1.5.13: stereo bass detection, true-peak limiting, the paced
// join search and the anti-alias pre-filter. Shipped worklet files in a small shim: no browser, no audio device.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(join(root, f), 'utf8');
// 1.5.1 (febabc2, see clicks.test.mjs); the bass-only leveler and the shifter's sound did not change from there to 1.5.12.
const before = (f) => execFileSync('git', ['show', `febabc2:${f}`], { cwd: root, encoding: 'utf8' });

function load(source, fs) {
  const registry = {};
  const posted = [];
  const AudioWorkletProcessor = class { constructor() { this.port = { postMessage: (m) => posted.push(m) }; } };
  const registerProcessor = (name, cls) => { registry[name] = cls; };
  new Function('sampleRate', 'AudioWorkletProcessor', 'registerProcessor', source)(fs, AudioWorkletProcessor, registerProcessor);
  return { registry, posted };
}

// Feed `gen(frame) -> [left, right]` through a processor for `seconds`; returns both output channels.
function render(proc, fs, seconds, gen, st = 0) {
  const blocks = Math.ceil(seconds * fs / 128);
  const inp = [[new Float32Array(128), new Float32Array(128)]];
  const o = [[new Float32Array(128), new Float32Array(128)]];
  const params = { semitones: new Float32Array([st]) };
  const L = new Float32Array(blocks * 128), R = new Float32Array(blocks * 128);
  for (let b = 0; b < blocks; b++) {
    for (let n = 0; n < 128; n++) { const [l, r] = gen(b * 128 + n); inp[0][0][n] = l; inp[0][1][n] = r; }
    proc.process(inp, o, params);
    L.set(o[0][0], b * 128); R.set(o[0][1], b * 128);
  }
  return { L, R };
}

// Level of one frequency (Hann-windowed single-bin DFT), dB re a full-scale sine.
function levelDb(x, f, fs) {
  let re = 0, im = 0;
  for (let i = 0; i < x.length; i++) {
    const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (x.length - 1));
    re += w * x[i] * Math.cos(2 * Math.PI * f * i / fs);
    im += w * x[i] * Math.sin(2 * Math.PI * f * i / fs);
  }
  return 20 * Math.log10(4 * Math.hypot(re, im) / x.length + 1e-12);
}

// The reconstructed (true) peak: 32x band-limited interpolation, 64-tap Blackman-windowed sinc per point.
// Kernel is constant across every sample/channel, so precompute the 32x64 polyphase table once.
const TP_OS = 32, TP_HALF = 32, TP_TAPS = 2 * TP_HALF;
const TP_KERNEL = (() => {
  const ker = new Float64Array(TP_OS * TP_TAPS);
  for (let p = 0; p < TP_OS; p++) {
    const phi = p / TP_OS;
    const off = p * TP_TAPS;
    for (let i = 0; i < TP_TAPS; i++) {
      const k = i - TP_HALF + 1;
      const t = k - phi;
      const s = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
      const r = (t + TP_HALF) / TP_TAPS;
      const w = 0.42 - 0.5 * Math.cos(2 * Math.PI * r) + 0.08 * Math.cos(4 * Math.PI * r);
      ker[off + i] = s * w;
    }
  }
  return ker;
})();

function truePeak(x) {
  let peak = 0;
  for (let n = TP_HALF; n < x.length - TP_HALF; n++) {
    const base = n - TP_HALF + 1;
    for (let p = 0; p < TP_OS; p++) {
      const off = p * TP_TAPS;
      let y = 0;
      for (let i = 0; i < TP_TAPS; i++) y += x[base + i] * TP_KERNEL[off + i];
      if (y < 0) y = -y;
      if (y > peak) peak = y;
    }
  }
  return peak;
}
const dB = (v) => 20 * Math.log10(v);

test('bass-only leveler (1.5.13): opposite-polarity 60 Hz bass is levelled; bass the same on both sides is untouched', () => {
  const fs = 48000;
  const now = load(read('dynamics.worklet.js'), fs);
  const old = load(before('dynamics.worklet.js'), fs);
  const bass = (i) => 0.5 * Math.sin(2 * Math.PI * 60 * i / fs);
  // L = +bass, R = -bass: the mono sum is silent, the stereo energy is -9 dBFS RMS, 11 dB over the -20 dB threshold.
  const anti = (i) => [bass(i), -bass(i)];
  const a = render(new now.registry['band-leveler'](), fs, 2, anti);
  const b = render(new old.registry['band-leveler'](), fs, 2, anti);
  const tail = (x) => x.subarray(x.length - fs / 2);
  const nowDb = levelDb(tail(a.L), 60, fs), oldDb = levelDb(tail(b.L), 60, fs);
  assert.ok(oldDb > -6.3, `1.5.12 left it alone (${oldDb.toFixed(2)} dB)`);
  assert.ok(nowDb < -12, `turned down by 6 dB or more: ${nowDb.toFixed(2)} dB`);
  assert.ok(Math.abs(levelDb(tail(a.R), 60, fs) - nowDb) < 0.01, 'both sides alike');
  assert.ok(Math.max(...now.posted.slice(-5).map((m) => m.red)) > 6, 'the meter reports the reduction');
  // The same bass on both sides: sample for sample what 1.5.12 did.
  const mono = (i) => [bass(i) + 0.1 * Math.sin(2 * Math.PI * 1000 * i / fs), bass(i) + 0.1 * Math.sin(2 * Math.PI * 1000 * i / fs)];
  const c = render(new now.registry['band-leveler'](), fs, 1, mono);
  const d = render(new old.registry['band-leveler'](), fs, 1, mono);
  assert.ok(c.L.every((v, i) => Object.is(v, d.L[i])) && c.R.every((v, i) => Object.is(v, d.R[i])), 'mono bass changed');
});

test('look-ahead limiter (1.5.13): with truePeak a 0.9 quarter-rate sine stays at or under -0.3 dBTP; samples never go higher', () => {
  for (const fs of [48000, 96000]) {
    const { registry } = load(read('dynamics.worklet.js'), fs);
    const LA = registry['lookahead-limiter'];
    const q = [0.9, 0.9, -0.9, -0.9]; // samples of a sine at fs/4 whose waveform peaks at 0.9 * sqrt(2) = 1.273 (+2.1 dBTP)
    const gen = (i) => [q[i % 4], q[(i + 1) % 4]];
    const plain = render(new LA(), fs, 1, gen);
    const tp = render(new LA({ processorOptions: { truePeak: true } }), fs, 1, gen);
    const steady = (x) => x.subarray(fs / 2, fs / 2 + 4096);
    const plainTp = Math.max(truePeak(steady(plain.L)), truePeak(steady(plain.R)));
    const tpTp = Math.max(truePeak(steady(tp.L)), truePeak(steady(tp.R)));
    assert.ok(dB(plainTp) > 1.5, `${fs}: without the option the samples pass and reconstruct at ${dB(plainTp).toFixed(2)} dBTP`);
    assert.ok(dB(tpTp) <= -0.3, `${fs}: true peak ${dB(tpTp).toFixed(2)} dBTP`);
    for (const ch of ['L', 'R']) {
      assert.ok(tp[ch].every((v, i) => Math.abs(v) <= Math.abs(plain[ch][i])), `${fs}: a sample went higher with truePeak`);
    }
  }
  // Music-like material: sample peaks still under the 0.93 ceiling, and never above the plain limiter's.
  const fs = 96000;
  const { registry } = load(read('dynamics.worklet.js'), fs);
  const chordN = Math.ceil(fs / 128) * 128;
  const cL = new Float32Array(chordN), cR = new Float32Array(chordN);
  const chordFreqs = [130.81, 164.81, 196, 261.63, 523.25, 7040, 11025];
  for (let i = 0; i < chordN; i++) {
    let l = 0, r = 0;
    for (const f of chordFreqs) { const ph = 2 * Math.PI * f * i / fs; l += 0.2 * Math.sin(ph); r += 0.2 * Math.sin(ph + 1); }
    cL[i] = l; cR[i] = r;
  }
  const chord = (i) => [cL[i], cR[i]];
  const plain = render(new registry['lookahead-limiter'](), fs, 1, chord);
  const tp = render(new registry['lookahead-limiter']({ processorOptions: { truePeak: true } }), fs, 1, chord);
  for (const ch of ['L', 'R']) {
    assert.ok(tp[ch].every((v, i) => Math.abs(v) <= 0.93 + 1e-6 && Math.abs(v) <= Math.abs(plain[ch][i])), `chord ${ch}`);
  }
});

test('pitch (1.5.13): the join search is paced across blocks, so no block does a whole search', () => {
  const src = read('pitch-shifter.worklet.js');
  const loaded = new Map();
  const signals = new Map();
  const getPitch = (fs) => {
    if (!loaded.has(fs)) loaded.set(fs, load(src, fs).registry['pitch-shifter']);
    return loaded.get(fs);
  };
  const getSignal = (fs) => {
    if (!signals.has(fs)) {
      const blocks = Math.ceil(10 * fs / 128), total = blocks * 128;
      const L = new Float32Array(total), R = new Float32Array(total);
      const w1 = 2 * Math.PI * 220 / fs, w2 = 2 * Math.PI * 1500 / fs;
      for (let i = 0; i < total; i++) {
        L[i] = 0.1 * Math.sin(w1 * i) + 0.05 * Math.sin(w2 * i);
        R[i] = 0.1 * Math.sin(w1 * i + 1) + 0.05 * Math.sin(w2 * i + 1);
      }
      signals.set(fs, [L, R, blocks]);
    }
    return signals.get(fs);
  };
  for (const [fs, st] of [[96000, 2], [96000, 12], [96000, -12], [48000, 2]]) {
    const P = getPitch(fs);
    const [sigL, sigR, blocks] = getSignal(fs);
    const ovl = Math.round(8 * fs / 1000), maxSeek = Math.round(25 * fs / 1000);
    let scored = 0, worst = 0, searches = 0;
    const orig = P.prototype.searchSome;
    const origOffset = P.prototype.bestOffset;
    P.prototype.searchSome = function (upTo, limit) { const d0 = this.srchDone; orig.call(this, upTo, limit); scored += this.srchDone - d0; };
    P.prototype.bestOffset = function (seek) { searches++; return origOffset.call(this, seek); };
    try {
      const p = new P();
      const inp = [[new Float32Array(128), new Float32Array(128)]];
      const o = [[new Float32Array(128), new Float32Array(128)]];
      const params = { semitones: new Float32Array([st]) };
      for (let b = 0; b < blocks; b++) {
        const off = b * 128;
        inp[0][0].set(sigL.subarray(off, off + 128));
        inp[0][1].set(sigR.subarray(off, off + 128));
        scored = 0;
        p.process(inp, o, params);
        if (scored > worst) worst = scored;
      }
    } finally {
      P.prototype.searchSome = orig;
      P.prototype.bestOffset = origOffset;
    }
    assert.ok(searches > 50, `${fs} ${st}: segments were made (${searches})`);
    // 1.5.12 scored all maxSeek offsets (2400 at 96 kHz, ovl products each) in the one block that made a segment.
    assert.ok(worst <= maxSeek / 16, `${fs} ${st}: ${worst} of ${maxSeek} offsets (${worst * ovl} products) in one block`);
  }
});

test('pitch (1.5.13): shifts up that would fold the top octave into the audible band are low-passed first', () => {
  const fs = 48000;
  const now = load(read('pitch-shifter.worklet.js'), fs).registry['pitch-shifter'];
  const old = load(before('pitch-shifter.worklet.js'), fs).registry['pitch-shifter'];
  const tone = (f) => (i) => { const v = 0.5 * Math.sin(2 * Math.PI * f * i / fs); return [v, v]; };
  const after = (x) => x.subarray(fs / 2);
  // 15 kHz up an octave reads out at 30 kHz, past the 24 kHz Nyquist: it folds to 48 - 30 = 18 kHz.
  const aliasNow = levelDb(after(render(new now(), fs, 1.5, tone(15000), 12).L), 18000, fs);
  const aliasOld = levelDb(after(render(new old(), fs, 1.5, tone(15000), 12).L), 18000, fs);
  assert.ok(aliasOld > -10, `1.5.12 folded it back at ${aliasOld.toFixed(1)} dBFS`);
  assert.ok(aliasNow < -40, `fold-back at ${aliasNow.toFixed(1)} dBFS`);
  // The music itself: 1 kHz up an octave lands at 2 kHz at the same level as before.
  const keyNow = levelDb(after(render(new now(), fs, 1.5, tone(1000), 12).L), 2000, fs);
  const keyOld = levelDb(after(render(new old(), fs, 1.5, tone(1000), 12).L), 2000, fs);
  assert.ok(Math.abs(keyNow - keyOld) < 0.1, `2 kHz at ${keyNow.toFixed(2)} vs ${keyOld.toFixed(2)} dB`);
  // Small shifts fold only above 20 kHz and stay unfiltered: the 1.5.1 samples, bit for bit (+2 st at 48 kHz).
  const a = render(new now(), fs, 1, tone(15000), 2), b = render(new old(), fs, 1, tone(15000), 2);
  assert.ok(a.L.every((v, i) => Object.is(v, b.L[i])), '+2 st at 48 kHz changed');
});
