// Exercise the two shipped processors together. No browser or output device.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../dynamics.worklet.js', import.meta.url), 'utf8');
function guard(rate) {
  const classes = {}, reductions = [];
  vm.runInNewContext(source, {
    sampleRate: rate,
    AudioWorkletProcessor: class {
      constructor() { this.port = { postMessage: m => reductions.push(m.red) }; }
    },
    registerProcessor: (name, ctor) => { classes[name] = ctor; }
  });
  const stages = [new classes['voice-leveler'](), new classes['bass-guard']()];
  const run = (channels, active = 1) => {
    for (const stage of stages) {
      const out = [new Float32Array(128), new Float32Array(128)];
      assert.equal(stage.process([channels], [out], { active: [active] }), true);
      channels = out;
    }
    return channels;
  };
  return { run, reductions };
}

for (const rate of [48000, 96000]) {
  test(`Bass guard at ${rate}: linked stereo gain, including opposite polarity and a louder right channel`, () => {
    const g = guard(rate);
    let peak = 0;
    for (let block = 0; block < 200; block++) {
      const right = Float32Array.from({ length: 128 }, (_, k) => 4 * Math.sin(2 * Math.PI * 55 * (128 * block + k) / rate));
      const left = right.map(x => -x / 2);
      const [a, b] = g.run([left, right]);
      for (let i = 0; i < b.length; i++) {
        assert.equal(a[i] + b[i] / 2, 0, 'the image stays centred on the original stereo ratio');
        if (block > 100) peak = Math.max(peak, Math.abs(b[i]));
      }
    }
    assert.ok(peak > 0.5 && peak < 1.1, `louder side peak ${peak}`);
    assert.ok(g.reductions.length > 0 && g.reductions.every(Number.isFinite));
    assert.ok(Math.max(...g.reductions) > 10);
  });

  test(`Bass guard at ${rate}: mono input, silence and reactivation never leak old audio`, () => {
    const g = guard(rate);
    const mono = new Float32Array(128).fill(0.5);
    const silent = channels => channels.every(c => c.every(x => x === 0));
    assert.ok(silent(g.run([mono], 0)));
    for (let i = 0; i < 4; i++) {
      const [a, b] = g.run([mono]);
      assert.deepEqual(a, b);
      if (i === 3) assert.ok(a.some(x => Math.abs(x) > 0.01));
    }
    assert.ok(silent(g.run([], 0)));
    for (let i = 0; i < 4; i++) assert.ok(silent(g.run([])));
  });
}
