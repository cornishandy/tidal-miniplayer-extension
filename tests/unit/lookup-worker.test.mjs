import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../../lookup-worker.js', import.meta.url), 'utf8');
const track = { title: 'Evening', artist: 'The Chorus', album: 'Daylight', duration: 180 };
const event = () => ({ addListener(fn) { this.fn = fn; } });
function setup() {
  const access = {}, timing = {}, calls = [];
  const onConnect = event(), onChanged = event();
  const store = data => ({
    get: async key => ({ [key]: data[key] }),
    set: async updates => Object.assign(data, updates),
    remove: async key => { delete data[key]; }
  });
  const runtime = { id: 'test', onConnect, getURL: path => 'chrome-extension://test/' + path, getManifest: () => ({ version: 'test' }) };
  const session = store(timing);
  const ctx = vm.createContext({
    AbortController, AbortSignal, URL, URLSearchParams, setTimeout, Blob,
    chrome: { runtime, storage: { onChanged, local: store(access), session } },
    MusicBrainz: {
      album: async (data, request) => request('recording', { query: data.title }),
      career: async (_, request) => request('release-group', {})
    },
    fetch: async (url, opts) => {
      calls.push({ url, opts });
      return new Response(JSON.stringify({ title: 'Daylight', artists: [{ id: 'one' }] }));
    }
  });
  vm.runInContext(source, ctx);
  function connect(url = runtime.getURL('popup.html?panel=1')) {
    const replies = [];
    const port = { sender: { id: runtime.id, url }, name: 'releases', onMessage: event(), onDisconnect: event(),
      postMessage: reply => replies.push(reply) };
    onConnect.fn(port);
    return { send: port.onMessage.fn, close: port.onDisconnect.fn, replies };
  }
  function toggle(on) {
    access.musicBrainzEnabled = on;
    onChanged.fn({ musicBrainzEnabled: { newValue: on } }, 'local');
  }
  return { ctx, connect, toggle, calls, access, timing };
}

test('no opt-in, wrong sender, missing metadata and private page titles never fetch', async () => {
  const { connect, calls, toggle } = setup();
  const off = connect();
  await off.send({ track });
  assert.equal(off.replies[0].status, 'disabled');
  toggle(true);
  for (const url of ['https://tidal.com/', 'chrome-extension://test/popup.html', 'chrome-extension://other/popup.html?panel=1']) {
    assert.equal(connect(url).send, undefined);
  }
  for (const bad of [{}, { ...track, title: 'https://example.test/' }, { ...track, duration: 0 }, { ...track, artist: '' }]) {
    await connect().send({ track: bad });
  }
  assert.equal(calls.length, 0);
});

test('only verified artist credits can request careers, results cached locally then purged', async () => {
  const { calls, connect, toggle, access } = setup();
  toggle(true);
  await connect().send({ track });
  const again = connect();
  await again.send({ track });
  assert.equal(again.replies[0].release.title, 'Daylight');
  await connect().send({ track, artistId: 'unknown' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.origin, 'https://musicbrainz.org');
  assert.equal(calls[0].opts.credentials, 'omit');
  assert.equal(access.releaseCache.length, 1);
  toggle(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(access.releaseCache, undefined);
});

test('closing a panel or switching off aborts active work and discards late replies', async () => {
  for (const off of [false, true]) {
    const { connect, ctx, toggle, access } = setup();
    toggle(true);
    const port = connect();
    let signal, finish;
    ctx.fetch = (_, opts) => new Promise(resolve => { signal = opts.signal; finish = resolve; });
    const job = port.send({ track });
    await new Promise(resolve => setImmediate(resolve));
    if (off) toggle(false);
    else port.close();
    assert.equal(signal.aborted, true);
    finish(new Response('{}'));
    await job;
    assert.deepEqual(port.replies, []);
    assert.equal(access.releaseCache, undefined);
  }
});

test('server backoff applies across windows and never caches failed responses', async () => {
  const { connect, toggle, ctx, access } = setup();
  toggle(true);
  let tries = 0;
  ctx.fetch = async () => { tries++; return new Response('', { status: 503 }); };
  for (let i = 0; i < 2; i++) {
    const port = connect();
    await port.send({ track });
    assert.equal(port.replies[0].status, 'busy');
  }
  assert.equal(tries, 1);
  assert.equal(access.releaseCache, undefined);
});
