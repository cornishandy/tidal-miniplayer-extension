// tests/unit/b1-engine-null.test.mjs - Strict sample-exact (0.0 diff / Object.is) null proofs and
// transition/parking/meter-gating verification for Engine B1 at 48 kHz and 96 kHz.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(join(root, f), 'utf8');
// Baseline: Release A / 1.5.15 frozen dynamics.worklet.js (commit f414163).
const baseline = (f) => execFileSync('git', ['show', `f414163:${f}`], { cwd: root, encoding: 'utf8' });

function loadWorklet(source, fs) {
  const registry = {};
  const posted = [];
  const ports = [];
  class AudioWorkletProcessor {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage: (m) => posted.push(m)
      };
      ports.push(this.port);
    }
  }
  const registerProcessor = (name, cls) => { registry[name] = cls; };
  new Function('sampleRate', 'AudioWorkletProcessor', 'registerProcessor', source)(fs, AudioWorkletProcessor, registerProcessor);
  return { registry, posted, ports };
}

function makeRichSignal(fs, seconds) {
  const blocks = Math.ceil(seconds * fs / 128);
  const total = blocks * 128;
  const L = new Float32Array(total);
  const R = new Float32Array(total);
  // Deterministic PRNG + multi-zone envelope covering quiet (-24 dBFS), Hölder boundary (-6.3 dBFS),
  // quarter-rate true-peak sine, loud bass/mid/high transients, and silence.
  let seed = 0x12345678;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed / 0xffffffff) * 2 - 1; };
  const q = [0.9, 0.9, -0.9, -0.9];
  for (let i = 0; i < total; i++) {
    const t = i / fs;
    if (t < 0.35) {
      // Quiet below Hölder skip threshold (~ -18 dBFS)
      L[i] = 0.12 * Math.sin(2 * Math.PI * 80 * t) + 0.05 * rand();
      R[i] = -0.12 * Math.sin(2 * Math.PI * 80 * t) + 0.05 * rand();
    } else if (t < 0.70) {
      // Hovering right around the -6.3 dBFS Hölder boundary (0.45..0.52) with rapid spikes
      const env = 0.46 + 0.08 * Math.sin(2 * Math.PI * 13 * t);
      L[i] = env * Math.sin(2 * Math.PI * 1000 * t) + 0.04 * rand();
      R[i] = env * Math.cos(2 * Math.PI * 733 * t) + 0.04 * rand();
    } else if (t < 1.05) {
      // Quarter-rate true-peak stress (reconstructs +2.1 dBTP above 0.9 sample peaks)
      L[i] = q[i % 4];
      R[i] = q[(i + 1) % 4];
    } else if (t < 1.40) {
      // Heavy clipped bass + vocal mixture (triggers BandLeveler, LoudnessMatch, Lookahead, BassGuard)
      L[i] = 0.95 * Math.sin(2 * Math.PI * 60 * t) + 0.45 * Math.sin(2 * Math.PI * 1100 * t) + 0.25 * Math.sin(2 * Math.PI * 7000 * t);
      R[i] = -0.85 * Math.sin(2 * Math.PI * 60 * t) + 0.55 * Math.sin(2 * Math.PI * 950 * t) + 0.20 * Math.sin(2 * Math.PI * 5200 * t);
    } else if (t < 1.65) {
      // Pure silence (tests hold & decay)
      L[i] = 0; R[i] = 0;
    } else {
      // Final loud burst
      L[i] = 1.25 * Math.sin(2 * Math.PI * 90 * t) + 0.4 * Math.sin(2 * Math.PI * 2400 * t);
      R[i] = 1.15 * Math.sin(2 * Math.PI * 90 * t + 0.7) + 0.35 * Math.sin(2 * Math.PI * 3100 * t);
    }
  }
  return { L, R, blocks };
}

function runProc(proc, sig, { twoInputs = false, activeFn = null } = {}) {
  const { L, R, blocks } = sig;
  const outL = new Float32Array(blocks * 128);
  const outR = new Float32Array(blocks * 128);
  const in0 = [new Float32Array(128), new Float32Array(128)];
  const in1 = [new Float32Array(128), new Float32Array(128)];
  const inputs = twoInputs ? [in0, in1] : [in0];
  const outputs = [[new Float32Array(128), new Float32Array(128)]];
  const activeArr = new Float32Array(1);
  for (let b = 0; b < blocks; b++) {
    const off = b * 128;
    in0[0].set(L.subarray(off, off + 128));
    in0[1].set(R.subarray(off, off + 128));
    if (twoInputs) {
      for (let i = 0; i < 128; i++) { in1[0][i] = in0[0][i] * 0.5; in1[1][i] = in0[1][i] * 0.5; }
    }
    outputs[0][0].fill(0);
    outputs[0][1].fill(0);
    const params = activeFn ? { active: (activeArr[0] = activeFn(b), activeArr) } : undefined;
    proc.process(inputs, outputs, params);
    outL.set(outputs[0][0], off);
    outR.set(outputs[0][1], off);
  }
  return { L: outL, R: outR };
}

function assertBitExact(a, b, label) {
  assert.equal(a.L.length, b.L.length, `${label}: length`);
  let maxDiff = 0;
  let firstBad = -1;
  for (let i = 0; i < a.L.length; i++) {
    if (!Object.is(a.L[i], b.L[i]) || !Object.is(a.R[i], b.R[i])) {
      const d = Math.max(Math.abs(a.L[i] - b.L[i]), Math.abs(a.R[i] - b.R[i]));
      if (d > maxDiff) maxDiff = d;
      if (firstBad < 0) firstBad = i;
    }
  }
  assert.equal(firstBad, -1, `${label}: diverged at sample ${firstBad} (maxAbsDiff=${maxDiff})`);
}

for (const fs of [48000, 96000]) {
  test(`B1 bit-exact null vs 1.5.15 (${fs} Hz): BandLeveler, LoudnessMatch, LookaheadLimiter (plain & truePeak), BassGuard`, () => {
    const oldW = loadWorklet(baseline('dynamics.worklet.js'), fs);
    const newW = loadWorklet(read('dynamics.worklet.js'), fs);
    const sig = makeRichSignal(fs, 2.0);

    // 1. BandLeveler
    assertBitExact(
      runProc(new oldW.registry['band-leveler'](), sig),
      runProc(new newW.registry['band-leveler'](), sig),
      `band-leveler @ ${fs}`
    );

    // 2. LoudnessMatch (hoisted gT)
    assertBitExact(
      runProc(new oldW.registry['loudness-match'](), sig, { twoInputs: true }),
      runProc(new newW.registry['loudness-match'](), sig, { twoInputs: true }),
      `loudness-match @ ${fs}`
    );

    // 3. LookaheadLimiter plain (modulo removal)
    assertBitExact(
      runProc(new oldW.registry['lookahead-limiter'](), sig),
      runProc(new newW.registry['lookahead-limiter'](), sig),
      `lookahead-limiter plain @ ${fs}`
    );

    // 4. LookaheadLimiter truePeak (Hölder skip guard + modulo removal)
    assertBitExact(
      runProc(new oldW.registry['lookahead-limiter']({ processorOptions: { truePeak: true } }), sig),
      runProc(new newW.registry['lookahead-limiter']({ processorOptions: { truePeak: true } }), sig),
      `lookahead-limiter truePeak @ ${fs}`
    );

    // 5. BassGuard (modulo removal)
    assertBitExact(
      runProc(new oldW.registry['bass-guard'](), sig, { activeFn: () => 1 }),
      runProc(new newW.registry['bass-guard'](), sig, { activeFn: () => 1 }),
      `bass-guard @ ${fs}`
    );
  });

  test(`B1 parking, state reset, repeated switches, and 6 ms Look-ahead pre-prime (${fs} Hz)`, () => {
    const { registry } = loadWorklet(read('dynamics.worklet.js'), fs);
    const sig = makeRichSignal(fs, 1.5);

    // LoudnessMatch MUST NOT define an active parking parameter (needs ~3 s history).
    assert.equal(registry['loudness-match'].parameterDescriptors, undefined, 'loudness-match must never be parked');

    // BandLeveler: active -> park (zero output, clean reset) -> reactivate matches fresh start bit-for-bit.
    const band = new registry['band-leveler']();
    const bandFresh = new registry['band-leveler']();
    const splitBlock = Math.floor(sig.blocks / 2);
    const tailSig = { L: sig.L.subarray(splitBlock * 128), R: sig.R.subarray(splitBlock * 128), blocks: sig.blocks - splitBlock };
    // Run first half active, then 4 parked blocks (must output exact zeros), then second half active.
    runProc(band, { L: sig.L.subarray(0, splitBlock * 128), R: sig.R.subarray(0, splitBlock * 128), blocks: splitBlock }, { activeFn: () => 1 });
    const parkedOut = runProc(band, { L: sig.L.subarray(0, 512), R: sig.R.subarray(0, 512), blocks: 4 }, { activeFn: () => 0 });
    assert.ok(parkedOut.L.every((v) => v === 0) && parkedOut.R.every((v) => v === 0), 'parked BandLeveler outputs silence');
    const reactivated = runProc(band, tailSig, { activeFn: () => 1 });
    const freshOut = runProc(bandFresh, tailSig, { activeFn: () => 1 });
    assertBitExact(reactivated, freshOut, `band-leveler reactivation @ ${fs}`);

    // LookaheadLimiter (truePeak): active -> park -> reactivate matches fresh start AND stays <= 0.93 ceiling with no silent dip after 6 ms pre-prime!
    const la = new registry['lookahead-limiter']({ processorOptions: { truePeak: true } });
    const laFresh = new registry['lookahead-limiter']({ processorOptions: { truePeak: true } });
    runProc(la, { L: sig.L.subarray(0, splitBlock * 128), R: sig.R.subarray(0, splitBlock * 128), blocks: splitBlock }, { activeFn: () => 1 });
    const laParked = runProc(la, { L: sig.L.subarray(0, 512), R: sig.R.subarray(0, 512), blocks: 4 }, { activeFn: () => 0 });
    assert.ok(laParked.L.every((v) => v === 0) && laParked.R.every((v) => v === 0), 'parked LookaheadLimiter outputs silence');
    const laReact = runProc(la, tailSig, { activeFn: () => 1 });
    const laFreshOut = runProc(laFresh, tailSig, { activeFn: () => 1 });
    assertBitExact(laReact, laFreshOut, `lookahead-limiter reactivation @ ${fs}`);

    // Verify 6 ms pre-prime on loud steady sine: after 6 ms, output is non-zero (no silent dip) and peak <= 0.93.
    const sineN = Math.ceil(0.05 * fs / 128) * 128;
    const sL = new Float32Array(sineN), sR = new Float32Array(sineN);
    for (let i = 0; i < sineN; i++) {
      sL[i] = 1.4 * Math.sin(2 * Math.PI * 440 * i / fs);
      sR[i] = 1.4 * Math.cos(2 * Math.PI * 440 * i / fs);
    }
    const laPrime = new registry['lookahead-limiter']({ processorOptions: { truePeak: true } });
    // Park first, then wake up on loud sine.
    runProc(laPrime, { L: sL.subarray(0, 256), R: sR.subarray(0, 256), blocks: 2 }, { activeFn: () => 0 });
    const woken = runProc(laPrime, { L: sL, R: sR, blocks: sineN / 128 }, { activeFn: () => 1 });
    const prePrimeSample = Math.ceil(0.006 * fs);
    let postPrimeEnergy = 0, maxPeak = 0;
    for (let i = prePrimeSample; i < woken.L.length; i++) {
      postPrimeEnergy += woken.L[i] * woken.L[i] + woken.R[i] * woken.R[i];
      maxPeak = Math.max(maxPeak, Math.abs(woken.L[i]), Math.abs(woken.R[i]));
    }
    assert.ok(postPrimeEnergy > 1, `${fs}: lookahead output is live immediately at 6 ms pre-prime`);
    assert.ok(maxPeak <= 0.93 + 1e-5, `${fs}: peak stayed under 0.93 ceiling on cold switch-in (${maxPeak})`);
  });
}

test('B1 demand-gated meters: zero postMessage when off, bit-exact audio, resumes immediately when on', () => {
  const { registry, posted } = loadWorklet(read('dynamics.worklet.js'), 96000);
  const { registry: refReg } = loadWorklet(read('dynamics.worklet.js'), 96000);
  const sig = makeRichSignal(96000, 0.25);

  const procs = [
    { name: 'band-leveler', p: new registry['band-leveler'](), ref: new refReg['band-leveler'](), opts: {} },
    { name: 'loudness-match', p: new registry['loudness-match'](), ref: new refReg['loudness-match'](), opts: { twoInputs: true } },
    { name: 'lookahead-limiter', p: new registry['lookahead-limiter']({ processorOptions: { truePeak: true } }), ref: new refReg['lookahead-limiter']({ processorOptions: { truePeak: true } }), opts: {} },
    { name: 'bass-guard', p: new registry['bass-guard'](), ref: new refReg['bass-guard'](), opts: { activeFn: () => 1 } }
  ];

  // Turn meters OFF on every worklet -> 0 messages posted, audio remains bit-exact.
  posted.length = 0;
  for (const item of procs) {
    item.p.port.onmessage({ data: { type: 'meters', on: false } });
    const muted = runProc(item.p, sig, item.opts);
    const refOut = runProc(item.ref, sig, item.opts);
    assertBitExact(muted, refOut, `${item.name} meters-off audio`);
  }
  assert.equal(posted.length, 0, 'zero meter messages posted while UI is closed');

  // Turn meters ON -> all 4 worklets post again.
  for (const item of procs) {
    const beforeCount = posted.length;
    item.p.port.onmessage({ data: { type: 'meters', on: true } });
    runProc(item.p, sig, item.opts);
    assert.ok(posted.length > beforeCount, `${item.name} resumed meter posts`);
  }
});

test('B1 offscreen.js wiring: 96 kHz fftSize=16384, warmShaper lazy connect + 15 ms pre-prime, 6 ms lookahead pre-prime, bypass analyser tap, demand-gated meters', () => {
  const off = read('offscreen.js');
  assert.match(off, /const analyserFft = ctx\.sampleRate > 48000 \? 16384 : 8192;/, '96 kHz uses 16384-point FFT');
  assert.match(off, /const prePrimeAt = now \+ 0\.006;/, 'Look-ahead switch-in pre-primes 6 ms');
  assert.match(off, /g\.warmReadyAt = now \+ 0\.015;/, 'Warm ceiling cold connect pre-primes 15 ms before crossfade');
  assert.match(off, /if \(currentDynamics\.ceiling === 'warm'\)\s*\{\s*warmPreGain\.connect\(warmShaper\);/, 'warmShaper stays disconnected in Clean default');
  assert.match(off, /directPassThroughGain\.connect\(outputAnalyser\);/, 'Flat (Bypass) audio feeds outputAnalyser honestly');
  assert.match(off, /touchMeterDemand\(\);/, 'GET_AUDIO_FRAME drives demand-gated worklet meters');
  assert.doesNotMatch(off, /scheduleWorkletActive\(\s*g\.matchNode/, 'LoudnessMatch is never parked');
});
