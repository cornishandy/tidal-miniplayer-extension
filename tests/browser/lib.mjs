// tests/browser/lib.mjs - Shared silent, isolated Chrome helpers for every browser check and screenshot tool.
//
// Safety properties (do not weaken):
//   * Fresh temporary profile (caller-supplied); never touches the everyday Chrome profile.
//   * --disable-audio-output is always passed AND verified in the process list via assertSilent(profile)
//     before launchSilentContext() returns; on failure the browser is killed immediately.
//   * --mute-audio is stripped via ignoreDefaultArgs (Playwright adds it by default, which silences tabCapture
//     input before the DSP graph hears it; --disable-audio-output opens no output device at all — see silent.mjs).
//   * --no-proxy-server and --host-resolver-rules=MAP * ~NOTFOUND are always enforced (an explicit override
//     in extraArgs is allowed only when it keeps MAP * ~NOTFOUND and maps/excludes localhost only).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { assertSilent } from './silent.mjs';

export { assertSilent };

const require = createRequire(import.meta.url);

export function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  try {
    const pw = require('playwright-core').chromium.executablePath();
    if (pw && existsSync(pw)) return pw;
  } catch {}
  const cache = join(homedir(), 'Library/Caches/ms-playwright');
  if (existsSync(cache)) {
    const revs = readdirSync(cache)
      .map((name) => {
        const m = /^chromium-(\d+)$/.exec(name);
        return m ? { name, rev: Number(m[1]) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.rev - a.rev);
    const suffixes = [
      'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-linux/chrome'
    ];
    for (const { name } of revs) {
      for (const s of suffixes) {
        const p = join(cache, name, s);
        if (existsSync(p)) return p;
      }
    }
  }
  throw new Error('No Chrome for Testing binary found (set CHROME_BIN or install Playwright chromium)');
}

// Chrome derives unpacked extension IDs from the SHA-256 of the canonical directory path.
export function unpackedId(extDir) {
  const canonical = existsSync(extDir) ? realpathSync(extDir) : resolve(extDir);
  const hex = createHash('sha256').update(canonical).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

export function defaultResultsDir(label = '') {
  const base = process.env.TME_RESULTS_DIR || join(homedir(), 'Library/Caches/tme-results');
  return label ? join(base, label) : base;
}

const LOCAL_TARGETS = new Set(['127.0.0.1', '::1', 'localhost']);
const HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;

function validateHostResolverRules(flag) {
  const value = flag.slice('--host-resolver-rules='.length);
  const rules = value.split(',').map((r) => r.trim()).filter(Boolean);
  let blocksAll = false;
  for (const rule of rules) {
    if (/^MAP\s+\*\s+~NOTFOUND$/i.test(rule)) {
      blocksAll = true;
      continue;
    }
    const mapLocal = /^MAP\s+(\S+)\s+(\S+)$/i.exec(rule);
    if (mapLocal && HOST_RE.test(mapLocal[1]) && LOCAL_TARGETS.has(mapLocal[2].toLowerCase())) {
      continue;
    }
    const excl = /^EXCLUDE\s+(\S+)$/i.exec(rule);
    if (excl && LOCAL_TARGETS.has(excl[1].toLowerCase())) {
      continue;
    }
    throw new Error(`unsafe --host-resolver-rules entry "${rule}": only localhost maps/excludes and MAP * ~NOTFOUND are permitted`);
  }
  if (!blocksAll) {
    throw new Error(`unsafe --host-resolver-rules "${value}": must include MAP * ~NOTFOUND`);
  }
  return flag;
}

export function silentLaunchArgs(extDir, extraArgs = []) {
  const dir = existsSync(extDir) ? realpathSync(extDir) : resolve(extDir);
  let hostRule = null;
  const filtered = [];
  for (const arg of extraArgs) {
    if (typeof arg !== 'string') continue;
    if (arg === '--mute-audio') continue;
    if (arg === '--disable-audio-output' || arg === '--no-proxy-server') continue;
    if (arg.startsWith('--disable-extensions-except=') || arg.startsWith('--load-extension=')) continue;
    if (arg.startsWith('--host-resolver-rules=')) {
      hostRule = validateHostResolverRules(arg);
      continue;
    }
    filtered.push(arg);
  }
  return [
    `--disable-extensions-except=${dir}`,
    `--load-extension=${dir}`,
    '--disable-audio-output',
    '--no-proxy-server',
    hostRule || '--host-resolver-rules=MAP * ~NOTFOUND',
    ...filtered
  ];
}

export async function launchSilentContext(profile, opts = {}) {
  const { extDir, extraArgs = [], args: rawArgs = [], ignoreDefaultArgs = [], executablePath, headless = true, ...rest } = opts;
  if (!extDir) throw new Error('launchSilentContext requires opts.extDir');
  const { chromium } = await import('playwright-core');
  const mergedIgnore = [...new Set(['--disable-extensions', '--mute-audio', ...ignoreDefaultArgs])];
  const args = silentLaunchArgs(extDir, [...extraArgs, ...rawArgs]);
  const context = await chromium.launchPersistentContext(profile, {
    ...rest,
    executablePath: executablePath || findChrome(),
    headless,
    ignoreDefaultArgs: mergedIgnore,
    args
  });
  try {
    assertSilent(profile);
    return context;
  } catch (err) {
    await context.close().catch(() => {});
    throw err;
  }
}

// Evaluate an expression inside one of the extension's documents (offscreen, side panel) over raw CDP.
export async function evalExtensionDoc(debugPort, extId, docPath, expression) {
  const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const target = list.find((x) => x.url === `chrome-extension://${extId}/${docPath}`);
  if (!target) return { missing: true };
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const reply = new Promise((r) => { ws.onmessage = (m) => r(JSON.parse(m.data)); });
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  const msg = await reply;
  ws.close();
  if (msg.result?.exceptionDetails) {
    return { error: msg.result.exceptionDetails.exception?.description || msg.result.exceptionDetails.text };
  }
  return { value: msg.result?.result?.value };
}
