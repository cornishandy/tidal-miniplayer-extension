// physics-view.js - The two drawings on the main screen.
//   live:  the real spectrum of the audio while the EQ is on. Grey = what the tab sends (before the
//          chain), colour = what you hear (after the output ceiling). Still and flat when the EQ is off.
//   bode:  the combined magnitude response of HPF + Bass + Mid + High + Master Volume from the
//          current settings (a picture of the settings, not a measurement). Since 1.5.13 it is the exact response
//          of the engine's Web Audio filters (the spec's biquad formulas at 48 kHz), and the scale grows past
//          +/-24 dB when the settings do (Bass goes to +56), so a big boost is drawn instead of clipped flat.
// Both use the same log frequency axis, 20 Hz .. 20 kHz.

// One BiquadFilterNode as the Web Audio spec defines it (Audio EQ Cookbook; shelves with S = 1; Q in dB for the
// high-pass). Returns the normalised coefficients [b0, b1, b2, a1, a2].
function webAudioBiquad(type, f0, Q, gainDb, fs) {
  const A = Math.pow(10, gainDb / 40);
  const w0 = 2 * Math.PI * f0 / fs, cosw = Math.cos(w0), sinw = Math.sin(w0);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'highpass') {
    const alpha = sinw / (2 * Math.pow(10, Q / 20));
    b0 = (1 + cosw) / 2; b1 = -(1 + cosw); b2 = (1 + cosw) / 2;
    a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
  } else if (type === 'peaking') {
    const alpha = sinw / (2 * Q);
    b0 = 1 + alpha * A; b1 = -2 * cosw; b2 = 1 - alpha * A;
    a0 = 1 + alpha / A; a1 = -2 * cosw; a2 = 1 - alpha / A;
  } else {
    const k = 2 * Math.sqrt(A) * (sinw / Math.SQRT2); // 2 sqrt(A) alphaS, S = 1
    if (type === 'lowshelf') {
      b0 = A * ((A + 1) - (A - 1) * cosw + k); b1 = 2 * A * ((A - 1) - (A + 1) * cosw); b2 = A * ((A + 1) - (A - 1) * cosw - k);
      a0 = (A + 1) + (A - 1) * cosw + k; a1 = -2 * ((A - 1) + (A + 1) * cosw); a2 = (A + 1) + (A - 1) * cosw - k;
    } else { // highshelf
      b0 = A * ((A + 1) + (A - 1) * cosw + k); b1 = -2 * A * ((A - 1) + (A + 1) * cosw); b2 = A * ((A + 1) + (A - 1) * cosw - k);
      a0 = (A + 1) - (A - 1) * cosw + k; a1 = 2 * ((A - 1) - (A + 1) * cosw); a2 = (A + 1) - (A - 1) * cosw - k;
    }
  }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

// |H(f)| in dB of normalised biquad coefficients.
function biquadDb(c, f, fs) {
  const w = 2 * Math.PI * f / fs;
  const c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = c[0] + c[1] * c1 + c[2] * c2, ni = -(c[1] * s1 + c[2] * s2);
  const dr = 1 + c[3] * c1 + c[4] * c2, di = -(c[3] * s1 + c[4] * s2);
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di) + 1e-30);
}

class PhysicsView {
  constructor({ liveCanvas, bodeCanvas, readoutEl, doc = document }) {
    this.doc = doc;
    this.liveCanvas = liveCanvas;
    this.bodeCanvas = bodeCanvas;
    this.readoutEl = readoutEl || null;
    this.liveCtx = liveCanvas ? liveCanvas.getContext('2d') : null;
    this.bodeCtx = bodeCanvas ? bodeCanvas.getContext('2d') : null;

    this.params = {
      bass: 5.0, hpf: 30, mid: 1.5, high: 2.0, gain: 1.0, semitones: 0, autoBalance: true,
      stageBypass: { hpf: false, bass: false, mid: false, high: false, gain: false, pitch: false }
    };
    this.isCapturing = false;
    this.sampleRate = 48000; // fallback until a live audio frame supplies the actual rate
    this.frame = null;      // latest { input: dB[72], output: dB[72] } or null when nothing is processed
    this.frames = 0;        // draws of a live frame (used by the test harness)
    this.animFrameId = null;
    this._bodeFreqW = 0;
    this._bodeFreqs = null;
    this._resizeObserver = null;

    // Colours follow the popup's visual theme (body.theme-*). No class = cyan.
    this.activeTheme = 'theme-cyan';
    this.themeColors = {
      'theme-cyan': { line: '#00e5ff', glow: 'rgba(0,229,255,0.4)' },
      'theme-amber': { line: '#ff9d00', glow: 'rgba(255,157,0,0.4)' },
      'theme-synthwave': { line: '#ff5ca8', glow: 'rgba(255,92,168,0.45)' },
      'theme-matrix': { line: '#00ff66', glow: 'rgba(0,255,102,0.4)' },
      'theme-oled': { line: '#b388ff', glow: 'rgba(179,136,255,0.35)' }
    };

    this.resize({ redraw: false });
    if (typeof ResizeObserver === 'function') {
      this._resizeObserver = new ResizeObserver((entries) => {
        const win = this.doc.defaultView;
        const dpr = (win && win.devicePixelRatio) || 1;
        let changed = false;
        for (const entry of entries) {
          const c = entry.target;
          const cr = entry.contentRect;
          if (!cr || cr.width <= 0 || cr.height <= 0) continue;
          const w = Math.max(1, Math.round(cr.width));
          const h = Math.max(1, Math.round(cr.height));
          if (this._applyCanvasSize(c, w, h, dpr)) changed = true;
        }
        if (changed) this._redrawAfterResize();
      });
      for (const c of [this.liveCanvas, this.bodeCanvas]) {
        if (c) this._resizeObserver.observe(c);
      }
    }
    this.drawIdle();
    this.drawBode();
  }

  destroy() {
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    if (this.animFrameId) {
      cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
    }
  }

  // Which bands are off. Accepts the legacy `eq` flag (whole 3-band EQ) from older saved presets.
  bypassOf(p = this.params) {
    const b = p.stageBypass || {};
    const all = p.bypass === true;
    return {
      hpf: all || !!b.hpf,
      bass: all || !!(b.bass || b.eq),
      mid: all || !!(b.mid || b.eq),
      high: all || !!(b.high || b.eq),
      comp: all || !p.autoBalance || !!b.comp,
      gain: all || !!b.gain,
      pitch: all || !!(b.pitch || b.speed)
    };
  }

  logicalSize(canvas) {
    return { w: canvas._logicalW || canvas.width, h: canvas._logicalH || canvas.height };
  }

  _applyCanvasSize(c, w, h, dpr) {
    if (c._logicalW === w && c._logicalH === h && c._dpr === dpr) return false;
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    c._logicalW = w;
    c._logicalH = h;
    c._dpr = dpr;
    const ctx = c === this.liveCanvas ? this.liveCtx : c === this.bodeCanvas ? this.bodeCtx : c.getContext('2d');
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return true;
  }

  _checkDpr() {
    const win = this.doc.defaultView;
    const dpr = (win && win.devicePixelRatio) || 1;
    let changed = false;
    for (const c of [this.liveCanvas, this.bodeCanvas]) {
      if (!c || !c._logicalW || !c._logicalH || c._dpr === dpr) continue;
      if (this._applyCanvasSize(c, c._logicalW, c._logicalH, dpr)) changed = true;
    }
    return changed;
  }

  _redrawAfterResize() {
    this.drawBode();
    if (this.frame) this.drawLive(this.frame);
    else this.drawIdle();
  }

  // Draw 1:1 at the canvas's CSS size (crisp on Retina).
  resize({ redraw = true } = {}) {
    const win = this.doc.defaultView;
    const dpr = (win && win.devicePixelRatio) || 1;
    let changed = false;
    for (const c of [this.liveCanvas, this.bodeCanvas]) {
      if (!c) continue;
      const rect = c.getBoundingClientRect();
      const w = Math.max(1, Math.round(rect.width || c.clientWidth || 300));
      const h = Math.max(1, Math.round(rect.height || c.clientHeight || 50));
      if (this._applyCanvasSize(c, w, h, dpr)) changed = true;
    }
    if (changed && redraw) this._redrawAfterResize();
    return changed;
  }

  updateState(params, isCapturing) {
    if (params) this.params = { ...this.params, bassShape: undefined, hpfSlope: undefined, ...params, stageBypass: { ...(params.stageBypass || this.params.stageBypass) } };
    if (typeof isCapturing === 'boolean') this.isCapturing = isCapturing;
    this.syncTheme();
    this._checkDpr();
    this.updateReadout();
    this.drawBode();
    if (!this.frame) this.drawIdle();
  }

  // A new live frame (or null when nothing is being processed). Frames arrive ~15 times a second.
  setFrame(frame) {
    const had = !!this.frame;
    this.frame = frame && frame.input && frame.output ? frame : null;
    if (this.frame) {
      if (Number.isFinite(frame.sampleRate) && frame.sampleRate > 0 && frame.sampleRate !== this.sampleRate) {
        this.sampleRate = frame.sampleRate;
        this.drawBode();
      }
      this.updateReadout();
      if (!this.animFrameId) this.animFrameId = requestAnimationFrame(() => this.renderLive());
    } else if (had || this.animFrameId) {
      if (this.animFrameId) cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
      this.updateReadout();
      this.drawIdle();
    }
  }

  renderLive() {
    this.animFrameId = null;
    if (!this.frame) { this.drawIdle(); return; }
    this.syncTheme();
    if (this._checkDpr()) this.drawBode();
    this.drawLive(this.frame);
    this.frames++;
  }

  spectrumSummary(frame = this.frame) {
    if (!frame || !frame.input || !frame.output) return null;
    let inMax = -Infinity;
    let outMax = -Infinity;
    for (let i = 0; i < frame.input.length; i++) {
      const a = frame.input[i];
      if (Number.isFinite(a) && a > inMax) inMax = a;
    }
    for (let i = 0; i < frame.output.length; i++) {
      const b = frame.output[i];
      if (Number.isFinite(b) && b > outMax) outMax = b;
    }
    const rate = Number.isFinite(frame.sampleRate) && frame.sampleRate > 0 ? frame.sampleRate : this.sampleRate;
    const rateLabel = rate >= 1000 ? `${+(rate / 1000).toFixed(1)} kHz` : `${Math.round(rate)} Hz`;
    if (inMax <= -90 && outMax <= -90) return { rate, rateLabel, silent: true, inDb: null, outDb: null };
    return { rate, rateLabel, silent: false, inDb: inMax, outDb: outMax };
  }

  updateReadout() {
    if (!this.readoutEl) return;
    const fmtDb = (v) => `${v < -0.05 ? '−' : ''}${Math.abs(v).toFixed(1)}`;
    let next;
    if (!this.isCapturing) {
      next = 'EQ off · ready';
    } else if (!this.frame) {
      next = 'waiting for audio…';
    } else {
      const s = this.spectrumSummary(this.frame);
      const bypassed = (this.frame && typeof this.frame.bypass === 'boolean')
        ? this.frame.bypass
        : !!(this.params && this.params.bypass);
      if (!s) {
        next = 'waiting for audio…';
      } else if (bypassed) {
        next = s.silent ? `${s.rateLabel} · bypass · silent`
          : `${s.rateLabel} · bypass · ${fmtDb(s.outDb)} dB`;
      } else {
        next = s.silent ? `${s.rateLabel} · silent`
          : `${s.rateLabel} · spec ${fmtDb(s.inDb)} → ${fmtDb(s.outDb)} dB`;
      }
    }
    if (this._lastReadout !== next) {
      this._lastReadout = next;
      this.readoutEl.textContent = next;
    }
  }

  syncTheme() {
    const body = this.doc.body;
    if (!body) return;
    let found = 'theme-cyan';
    for (const cls of body.classList) if (this.themeColors[cls]) { found = cls; break; }
    this.activeTheme = found;
  }

  theme() {
    return this.themeColors[this.activeTheme] || this.themeColors['theme-cyan'];
  }

  // x position of a frequency on the shared log axis
  xOf(f, w) {
    return (Math.log10(f / 20) / 3) * w;
  }

  drawAxis(ctx, w, h, withLabels) {
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const f of [20, 60, 200, 1000, 5000, 20000]) {
      const x = this.xOf(f, w);
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    ctx.stroke();
    if (withLabels) {
      ctx.font = '8px sans-serif';
      ctx.fillStyle = '#8e8e9c';
      ctx.textAlign = 'center';
      for (const f of [20, 60, 200, 1000, 5000, 20000]) {
        const x = this.xOf(f, w);
        ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}Hz`, Math.min(w - 12, Math.max(14, x)), h - 3);
      }
    }
  }

  bodeFreqTable(w) {
    if (this._bodeFreqW === w && this._bodeFreqs) return this._bodeFreqs;
    const freqs = [];
    for (let px = 0; px <= w; px += 2) {
      freqs.push(20 * Math.pow(1000, px / w));
    }
    this._bodeFreqW = w;
    this._bodeFreqs = freqs;
    return freqs;
  }

  // ---- live spectrum ----
  drawIdle() {
    if (!this.liveCtx || !this.liveCanvas) return;
    const ctx = this.liveCtx;
    const { w, h } = this.logicalSize(this.liveCanvas);
    ctx.clearRect(0, 0, w, h);
    this.drawAxis(ctx, w, h, false);
    ctx.strokeStyle = 'rgba(255,255,255,0.18)';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, h - 8); ctx.lineTo(w, h - 8); ctx.stroke();
    ctx.font = '9px sans-serif';
    ctx.fillStyle = '#8e8e9c';
    ctx.textAlign = 'center';
    ctx.fillText(this.isCapturing ? 'waiting for audio…' : 'LIVE · EQ is off, nothing is being processed', w / 2, h / 2 + 3);
  }

  drawLive(frame) {
    if (!this.liveCtx || !this.liveCanvas) return;
    const ctx = this.liveCtx;
    const { w, h } = this.logicalSize(this.liveCanvas);
    const theme = this.theme();
    const n = frame.input.length;
    const top = 4, bottom = h - 8;
    const DB_MIN = -95, DB_MAX = -10; // 0 dB = full-scale sine
    const yOf = (db) => bottom - (Math.max(DB_MIN, Math.min(DB_MAX, db)) - DB_MIN) / (DB_MAX - DB_MIN) * (bottom - top);
    const xOfIdx = (i) => (i + 0.5) / n * w;

    ctx.clearRect(0, 0, w, h);
    this.drawAxis(ctx, w, h, false);

    const area = (arr, fill, line, width) => {
      ctx.beginPath();
      ctx.moveTo(0, bottom);
      for (let i = 0; i < n; i++) ctx.lineTo(xOfIdx(i), yOf(arr[i]));
      ctx.lineTo(w, bottom);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.beginPath();
      for (let i = 0; i < n; i++) (i === 0 ? ctx.moveTo : ctx.lineTo).call(ctx, xOfIdx(i), yOf(arr[i]));
      ctx.strokeStyle = line;
      ctx.lineWidth = width;
      ctx.stroke();
    };

    // What the tab sends (grey), then what you hear (theme colour)
    area(frame.input, 'rgba(255,255,255,0.10)', 'rgba(255,255,255,0.35)', 1);
    ctx.shadowColor = theme.glow;
    ctx.shadowBlur = 6;
    area(frame.output, theme.glow.replace(/[\d.]+\)$/, '0.18)'), theme.line, 1.6);
    ctx.shadowBlur = 0;

    // Legend
    ctx.font = '8px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#8a8a96';
    ctx.fillText('LIVE  in', 4, 10);
    ctx.fillStyle = theme.line;
    ctx.fillText('out', 42, 10);
  }

  // ---- settings response ----
  drawBode() {
    if (!this.bodeCtx || !this.bodeCanvas) return;
    const ctx = this.bodeCtx;
    const { w, h } = this.logicalSize(this.bodeCanvas);
    const theme = this.theme();
    const p = this.params;
    const off = this.bypassOf(p);
    const zeroY = h / 2 - 2;
    const topPad = 4, bottomPad = 11;

    ctx.clearRect(0, 0, w, h);
    this.drawAxis(ctx, w, h, true);

    // 0 dB line
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    ctx.beginPath(); ctx.moveTo(0, zeroY); ctx.lineTo(w, zeroY); ctx.stroke();
    ctx.font = '8px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#8e8e9c';
    ctx.fillText('0 dB', 3, zeroY - 3);

    // |H(f)| in dB of the stages as offscreen.js builds them: HPF (Q 0.707, which Web Audio reads in dB), low shelf
    // 120 Hz, peaking 1 kHz Q 0.8, high shelf 5 kHz, then Master Volume. A switched-off band is 0 dB there and a
    // switched-off HPF sits at 20 Hz; the whole-chain bypass routes around everything (flat).
    const fs = this.sampleRate;
    const flat = p.bypass === true;
    const spec = filterSettings(p, off);
    const hp = flat ? [] : (spec.steep ? STEEP_Q : [0.707]).map(q => webAudioBiquad('highpass', spec.hpf, q, 0, fs));
    const stages = flat ? [] : [
      ...[spec.first, spec.second].filter(Boolean).map(gain => webAudioBiquad('lowshelf', spec.shelf, 1, gain, fs)),
      ...(off.mid || !p.mid ? [] : [webAudioBiquad('peaking', 1000, 0.8, p.mid, fs)]),
      ...(off.high || !p.high ? [] : [webAudioBiquad('highshelf', 5000, 1, p.high, fs)])
    ];
    const volDb = flat || off.gain ? 0 : 20 * Math.log10(Math.max(1e-3, p.gain || 1.0));
    const freqs = this.bodeFreqTable(w);
    const curve = [];
    let most = 0;
    for (let i = 0; i < freqs.length; i++) {
      const px = i * 2;
      const f = freqs[i];
      let eqDb = volDb;
      for (const c of stages) eqDb += biquadDb(c, f, fs);
      let totalDb = eqDb;
      for (const c of hp) totalDb += biquadDb(c, f, fs);
      // The scale follows boosts and the EQ's own cuts; the HPF's roll-off is left to run off the bottom.
      most = Math.max(most, totalDb, -eqDb);
      curve.push([px, totalDb]);
    }
    // +/-24 dB as before; beyond that the next 12 dB step that holds the whole curve.
    const range = most > 24 ? Math.ceil(most / 12) * 12 : 24;
    const pts = curve.map(([px, db]) => {
      const y = zeroY - (db / range) * (h / 2 - bottomPad);
      return [px, Math.max(topPad, Math.min(h - bottomPad, y))];
    });

    ctx.beginPath();
    ctx.moveTo(pts[0][0], zeroY);
    for (const [x, y] of pts) ctx.lineTo(x, y);
    ctx.lineTo(pts[pts.length - 1][0], zeroY);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, theme.glow);
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    ctx.lineWidth = 2;
    ctx.strokeStyle = theme.line;
    ctx.shadowColor = theme.glow;
    ctx.shadowBlur = 6;
    pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
    ctx.stroke();
    ctx.shadowBlur = 0;

    if (range > 24) {
      const label = `+${range} dB`;
      ctx.font = '600 9px -apple-system, sans-serif';
      const tw = typeof ctx.measureText === 'function' ? ctx.measureText(label).width : label.length * 5.5;
      const lx = Math.max(3, w - tw - 8);
      ctx.fillStyle = 'rgba(10, 10, 14, 0.78)';
      if (typeof ctx.fillRect === 'function') ctx.fillRect(lx - 3, 2, tw + 6, 12);
      ctx.fillStyle = '#c8c8d4';
      ctx.fillText(label, lx, 11);
    }
  }
}

if (typeof window !== 'undefined') window.PhysicsView = PhysicsView;
