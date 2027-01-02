// tools/build.mjs - Copy the runtime extension files into an unpacked build directory
// and write BUILD_INFO.json (source commit, dirty flag, per-file SHA-256, fingerprint).
//
// Usage: node tools/build.mjs [outDir]   (default: build/unpacked)
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rootReal = realpathSync(root);
const outDir = resolve(root, process.argv[2] || 'build/unpacked');

// Refuse to wipe the repo root, any ancestor of the repo root (incl. ~ or /), or the system tmpdir itself.
const outReal = existsSync(outDir) ? realpathSync(outDir) : outDir;
const relToRoot = relative(outReal, rootReal);
const isRootOrAncestor = relToRoot === '' || (!relToRoot.startsWith('..') && !isAbsolute(relToRoot));
if (isRootOrAncestor || outReal === tmpdir() || outReal === realpathSync(tmpdir())) {
  console.error(`Refusing to write/remove unsafe outDir: ${outDir}`);
  process.exit(1);
}

// Runtime files only. Docs, tests and tooling are never shipped.
const RUNTIME = [
  'manifest.json',
  'background.js',
  'musicbrainz.js',
  'lookup-worker.js',
  'release-panel.js',
  'content.js',
  'page-bridge.js',
  'movie-sound-link.js',
  'offscreen.html',
  'offscreen.js',
  'filter-modes.js',
  'pitch-shifter.worklet.js',
  'dynamics.worklet.js',
  'popup.html',
  'popup.css',
  'popup.js',
  'physics-view.js',
  'themes.css',
  'icons'
];

function listFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    if (name === '.DS_Store') return [];
    const p = join(dir, name);
    return statSync(p).isDirectory() ? listFiles(p) : [p];
  });
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function git(cmd) {
  try { return execSync(`git ${cmd}`, { cwd: root, encoding: 'utf8' }).trim(); } catch { return null; }
}

const stripQuery = (p) => (typeof p === 'string' ? p.split(/[?#]/)[0] : p);
const inRuntime = (f) => {
  const norm = f.replace(/^\.\//, '');
  return RUNTIME.includes(norm) || RUNTIME.some((entry) => norm.startsWith(entry + '/'));
};

// Validate that every file the manifest references exists and ships.
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
const required = [
  manifest.background?.service_worker,
  stripQuery(manifest.action?.default_popup),
  stripQuery(manifest.side_panel?.default_path),
  ...Object.values(manifest.icons || {}),
  ...Object.values(manifest.action?.default_icon || {}),
  ...(manifest.content_scripts || []).flatMap((c) => [...(c.js || []), ...(c.css || [])])
].filter(Boolean);
const exposed = (manifest.web_accessible_resources || []).flatMap((w) => w.resources).filter((r) => !r.includes('*'));
const missing = required.filter((f) => !existsSync(join(root, f)));
if (missing.length) {
  console.error(`Manifest references missing files: ${missing.join(', ')}`);
  process.exit(1);
}
const missingFromRuntime = required.filter((f) => !inRuntime(f));
if (missingFromRuntime.length) {
  console.error(`Manifest references files not in RUNTIME: ${missingFromRuntime.join(', ')}`);
  process.exit(1);
}
const missingExposed = exposed.filter((f) => !existsSync(join(root, f)));
if (missingExposed.length) console.warn(`WARNING: web_accessible_resources lists missing files: ${missingExposed.join(', ')}`);

// Validate every local <script src> and <link href> in popup.html and offscreen.html exists and is in RUNTIME.
for (const htmlFile of ['popup.html', 'offscreen.html']) {
  const html = readFileSync(join(root, htmlFile), 'utf8');
  const refs = [
    ...[...html.matchAll(/<script\b[^>]*\bsrc=['"]([^'"]+)['"]/gi)].map((m) => m[1]),
    ...[...html.matchAll(/<link\b[^>]*\bhref=['"]([^'"]+)['"]/gi)].map((m) => m[1])
  ]
    .filter((ref) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref))
    .map((ref) => stripQuery(ref).replace(/^\.\//, ''))
    .filter(Boolean);
  for (const ref of refs) {
    if (!existsSync(join(root, ref))) {
      console.error(`${htmlFile} references missing asset: ${ref}`);
      process.exit(1);
    }
    if (!inRuntime(ref)) {
      console.error(`${htmlFile} references local asset not in RUNTIME: ${ref}`);
      process.exit(1);
    }
  }
}

// Keep target directories (and review-unpacked's Chrome extension ID inode) intact across builds.
// Prune any stale files, stale dirs, or iCloud numbered copies inside outDir without removing outDir itself.
const isNoise = (name) => name === '.DS_Store' || / \d+(?:\.[^.]+)?$/.test(name);
mkdirSync(outDir, { recursive: true });

const expectedFiles = new Set(['BUILD_INFO.json']);
const expectedDirs = new Set();
function addExpectedParents(rel) {
  let parent = dirname(rel);
  while (parent && parent !== '.' && !expectedDirs.has(parent)) {
    expectedDirs.add(parent);
    parent = dirname(parent);
  }
}
function recordExpected(srcDir, relDir) {
  expectedDirs.add(relDir);
  addExpectedParents(relDir);
  for (const name of readdirSync(srcDir)) {
    if (isNoise(name)) continue;
    const srcPath = join(srcDir, name);
    const relPath = join(relDir, name);
    if (statSync(srcPath).isDirectory()) recordExpected(srcPath, relPath);
    else { expectedFiles.add(relPath); addExpectedParents(relPath); }
  }
}

for (const entry of RUNTIME) {
  const src = join(root, entry);
  const dest = join(outDir, entry);
  const srcIsDir = statSync(src).isDirectory();
  if (existsSync(dest)) {
    const destStat = lstatSync(dest);
    if (destStat.isSymbolicLink() || destStat.isDirectory() !== srcIsDir) {
      rmSync(dest, { recursive: true, force: true });
    }
  }
  if (srcIsDir) recordExpected(src, entry);
  else { expectedFiles.add(entry); addExpectedParents(entry); }
  cpSync(src, dest, {
    recursive: true,
    force: true,
    filter: (p) => p === src || !isNoise(basename(p))
  });
}

function pruneStale(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const rel = relative(outDir, p);
    const st = lstatSync(p);
    if (st.isDirectory()) {
      if (!expectedDirs.has(rel)) rmSync(p, { recursive: true, force: true });
      else pruneStale(p);
    } else if (!expectedFiles.has(rel)) {
      rmSync(p, { force: true });
    }
  }
}
pruneStale(outDir);

const files = {};
for (const f of listFiles(outDir).sort()) {
  const name = relative(outDir, f);
  if (inRuntime(name) && !/ \d+\.[^.]+$/.test(name)) files[name] = sha256(f);
}
const fingerprint = createHash('sha256')
  .update(Object.entries(files).map(([f, h]) => `${h}  ${f}`).join('\n'))
  .digest('hex');

const info = {
  name: manifest.name,
  version: manifest.version,
  sourceCommit: git('rev-parse HEAD'),
  sourceBranch: git('rev-parse --abbrev-ref HEAD'),
  sourceDirty: (git('status --porcelain -- ' + RUNTIME.join(' ')) || '') !== '',
  builtAt: new Date().toISOString(),
  fingerprint,
  files
};
writeFileSync(join(outDir, 'BUILD_INFO.json'), JSON.stringify(info, null, 2) + '\n');
console.log(`Built ${Object.keys(files).length} files -> ${outDir}`);
console.log(`version ${info.version}  commit ${info.sourceCommit?.slice(0, 7)}${info.sourceDirty ? ' (dirty)' : ''}  fingerprint ${fingerprint.slice(0, 16)}`);
