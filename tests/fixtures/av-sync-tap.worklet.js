// Test-only onset tap for tests/browser/av-sync-check.mjs (scratch builds only, never build/review-unpacked).
// It listens to one point of the engine's graph and never changes a sample: its own output is silence.
// When the level rises above `trig` after at least `quietMs` of quiet, it keeps the |x| envelope from `preMs` before to
// `postMs` after that sample (max per `hop` frames) and posts it with the context frame of the first kept sample.
// currentFrame is the audio clock itself, so an onset is located to one hop (about 0.08 ms).
// With `stamp` it also posts, for every render quantum, [currentFrame, Date.now()]: when the graph actually rendered
// that frame on the computer's clock (1 ms steps), which is the only direct reading of render time a worklet can take.
// A { stallMs } message makes it hold the audio thread once for that long (the `stall` plan of av-sync-check.mjs).
class AvSyncTap extends AudioWorkletProcessor {
  constructor(o) {
    super();
    const p = (o && o.processorOptions) || {};
    this.tag = p.tag || 'tap';
    this.trig = p.trig || 0.03;
    this.quiet = Math.round((p.quietMs || 60) * sampleRate / 1000);
    this.pre = Math.round((p.preMs || 20) * sampleRate / 1000);
    this.post = Math.round((p.postMs || 40) * sampleRate / 1000);
    this.hop = p.hop || Math.max(1, Math.round(sampleRate / 12000));
    this.size = 1; while (this.size < this.pre + 256) this.size <<= 1;
    this.ring = new Float32Array(this.size); // the last |x| values, for the pre-roll
    this.w = 0;
    this.below = 0; // quiet frames seen in a row (starts unarmed, so a tap added mid-burst waits for the next one)
    this.snip = null; this.fill = 0; this.f0 = 0;
    this.stamp = !!p.stamp;
    this.q = new Float64Array(2 * 128); this.qn = 0;
    this.alive = true;
    this.stallMs = 0; // test-only: hold the audio thread once for this long, like the system pausing it (stress.worklet.js does the same on a schedule)
    this.port.onmessage = (e) => { if (e.data === 'stop') this.alive = false; else if (e.data && e.data.stallMs > 0) this.stallMs = e.data.stallMs; };
    this.port.postMessage({ hello: this.tag, rate: sampleRate, hop: this.hop, perf: typeof performance });
  }
  begin(frame) {
    this.snip = new Float32Array(this.pre + this.post);
    for (let k = 0; k < this.pre; k++) this.snip[k] = this.ring[(this.w - this.pre + k) & (this.size - 1)];
    this.fill = this.pre;
    this.f0 = frame - this.pre;
    this.wall = Date.now();
  }
  finish() {
    const hop = this.hop, n = Math.floor(this.snip.length / hop), env = new Float32Array(n);
    let peak = 0;
    for (let h = 0; h < n; h++) {
      let m = 0;
      for (let k = h * hop; k < (h + 1) * hop; k++) if (this.snip[k] > m) m = this.snip[k];
      env[h] = m; if (m > peak) peak = m;
    }
    this.port.postMessage({ tag: this.tag, f0: this.f0, hop, pre: this.pre, rate: sampleRate, peak, wall: this.wall, env }, [env.buffer]);
    this.snip = null; this.below = 0;
  }
  process(inputs) {
    if (this.stallMs) { const t = Date.now(), ms = this.stallMs; this.stallMs = 0; while (Date.now() - t < ms) {} }
    if (this.stamp) {
      this.q[this.qn++] = currentFrame; this.q[this.qn++] = Date.now();
      if (this.qn === this.q.length) { this.port.postMessage({ tag: this.tag, quanta: this.q.slice() }); this.qn = 0; }
    }
    const ch = inputs[0], a = ch && ch[0], b = ch && ch[1];
    const n = a ? a.length : 128;
    for (let i = 0; i < n; i++) {
      let v = a ? Math.abs(a[i]) : 0;
      if (b) { const u = Math.abs(b[i]); if (u > v) v = u; }
      if (this.snip) {
        this.snip[this.fill++] = v;
        if (this.fill === this.snip.length) this.finish();
      } else if (v >= this.trig) {
        if (this.below >= this.quiet) { this.begin(currentFrame + i); this.snip[this.fill++] = v; }
        this.below = 0;
      } else if (this.below < this.quiet) this.below++;
      this.ring[this.w & (this.size - 1)] = v;
      this.w++;
    }
    return this.alive;
  }
}
registerProcessor('av-sync-tap', AvSyncTap);
