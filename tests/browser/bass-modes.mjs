// Run with a scratch build and, optionally, the previous build for a sample-for-sample comparison.
// No server, real media, output device or user profile. Only the source and clock of buildAudioGraph
// are replaced, so the filters, worklets, routing and final ceiling are the shipped ones.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { assertSilent } from './silent.mjs';

const results = fileURLToPath(new URL('../results/bass-modes/', import.meta.url));
mkdirSync(results, { recursive: true });
const chrome = process.env.CHROME_BIN || join(process.env.HOME,
  'Library/Caches/ms-playwright/chromium-1208/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');

async function render(dir, baseline) {
  const ext = realpathSync(dir);
  const temp = mkdtempSync(join(tmpdir(), 'bass-modes-'));
  let browser;
  try {
    browser = await chromium.launchPersistentContext(temp, {
      executablePath: chrome, headless: true, ignoreDefaultArgs: ['--disable-extensions'],
      args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`,
        '--mute-audio', '--disable-audio-output', '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server']
    });
    assertSilent(temp);
    const sw = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker', { timeout: 15000 });
    const url = name => new URL(name, sw.url()).href;
    const page = await browser.newPage();
    await page.goto(url('offscreen.html'));
    const hashes = {};
    for (const rate of [48000, 96000]) {
      for (const bass of baseline ? [18] : [12, 18, 24, 56]) {
        for (const enabled of baseline ? [false] : [false, true]) {
          const data = await page.evaluate(async ({ rate, bass, enabled }) => {
            const ctx = new OfflineAudioContext(2, rate * 4, rate);
            const source = ctx.createBufferSource(), buf = ctx.createBuffer(2, ctx.length, rate);
            const input = buf.getChannelData(0);
            const rad = 2 * Math.PI / rate;
            let phase = 0;
            for (let i = 0; i < input.length; i++) {
              const t = (i % (rate / 2)) / rate;
              if (t === 0) phase = 0;
              phase += rad * (48 + 62 * Math.exp(-t / 0.03));
              const kick = 0.5 * Math.sin(phase) * Math.exp(-t / 0.14) * Math.min(1, t * 1000);
              input[i] = kick + 0.06 * Math.sin(rad * 1009 * i) + 0.04 * Math.sin(rad * 263 * i) + 0.03 * Math.sin(rad * 3001 * i);
            }
            buf.copyToChannel(input, 1);
            source.buffer = buf;
            makeAudioContext = () => ctx;
            resumeContext = async () => {};
            ctx.createMediaStreamSource = () => source;
            currentParams = { bass, hpf: 30, gain: 1, autoBalance: true, stageBypass: {}, mid: 0, high: 0, semitones: 0 };
            currentDynamics = normaliseDynamics({ bassGuard: enabled });
            const graph = await buildAudioGraph(currentStream, true, captureGen);
            if (graph.error || graph.dynError) throw Error(graph.error || graph.dynError);
            if (enabled && graph.guard.wet.gain.value !== 1) throw Error('Guard was not routed');
            graph.outputSum.connect(ctx.destination);
            source.start();
            const output = (await ctx.startRendering()).getChannelData(0);
            const amplitude = (signal, from) => {
              let re = 0, im = 0;
              const n = rate / 50;
              for (let k = 0; k < n; k++) {
                const x = signal[from + k] * (1 - Math.cos(2 * Math.PI * k / n));
                re += x * Math.cos(rad * 1009 * k);
                im += x * Math.sin(rad * 1009 * k);
              }
              return Math.hypot(re, im);
            };
            const values = [];
            for (let i = rate; i + rate / 50 <= output.length; i += rate / 200) {
              values.push(20 * Math.log10(amplitude(output, i) / amplitude(input, i)));
            }
            values.sort((a,b) => a - b);
            const swing = values[Math.floor(values.length * 0.95)] - values[Math.floor(values.length * 0.02)];
            let peak = 0;
            for (const x of output) peak = Math.max(peak, Math.abs(x));
            const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', output)));
            return { peak, swing, digest };
          }, { rate, bass, enabled });
          console.log(rate, bass, enabled ? 'guard' : 'default', 'peak', data.peak.toFixed(4), 'swing', data.swing.toFixed(2));
          assert.ok(data.peak > 0.1 && data.peak <= 0.9661 && Number.isFinite(data.swing));
          if (bass === 18 && !enabled) hashes[rate] = data.digest;
          if (bass <= 24 && enabled) assert.ok(data.swing < 1.5, 'voice-band pumping');
          if (bass === 18 && !enabled) assert.ok(data.swing > 10);
        }
      }
    }
    await page.close();
    if (!baseline) {
      for (const width of [440, 300, 360]) {
        const popup = await browser.newPage();
        await popup.setViewportSize({ width, height: 900 });
        await popup.goto(url(width === 440 ? 'popup.html' : 'popup.html?panel=1'));
        await popup.waitForFunction(() => document.getElementById('preset-select').options.length > 0);
        const height = () => popup.evaluate(() => document.body.getBoundingClientRect().height);
        const initial = await height();
        for (const [id, value] of [['hpf', '24'], ['bass', 'deep'], ['bass', 'tight'], ['leveler', 'slow'], ['leveler', 'guard']]) {
          const el = popup.locator('#mode-' + id);
          await el.focus();
          await el.selectOption(value);
          await popup.waitForFunction(([id, value]) => document.getElementById('mode-' + id).value === value, [id, value]);
          assert.equal(await height(), initial);
        }
        await popup.waitForFunction(async () => (await chrome.storage.local.get('dynamics')).dynamics?.bassGuard === true);
        await popup.reload();
        await popup.waitForFunction(() => document.getElementById('mode-leveler').value === 'guard');
        assert.equal(await popup.locator('#mode-hpf').inputValue(), '24');
        assert.equal(await popup.locator('#mode-bass').inputValue(), 'tight');
        const size = await popup.evaluate(() => [document.documentElement.scrollWidth, document.body.getBoundingClientRect().height]);
        console.log('layout', width, size);
        assert.ok(size[0] <= width && (width !== 440 || size[1] < 600));
        await popup.locator('body').screenshot({ path: join(results, 'modes-' + width + '.png') });
        await popup.close();
      }
    }
    return hashes;
  } finally {
    if (browser) await browser.close();
    rmSync(temp, { recursive: true, force: true });
  }
}
const after = await render(process.argv[2], false);
if (process.argv[3]) {
  assert.deepEqual(after, await render(process.argv[3], true));
  console.log('Default output matches the previous build sample for sample at both rates.');
}
