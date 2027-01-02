// MusicBrainz is strictly on demand. Only our visible panel initiates a lookup.
// The worker owns the queue across windows and a small cache of confirmed results.
(() => {
  const local = chrome.storage.local;
  const session = chrome.storage.session;
  const enabledKey = 'musicBrainzEnabled';
  const cacheKey = 'releaseCache';
  const clients = new Set();
  let queue = Promise.resolve();
  let writes = Promise.resolve();
  let generation = 0;
  const serializeWrite = fn => (writes = writes.catch(() => {}).then(fn));
  const enabled = async () => (await local.get(enabledKey))[enabledKey] === true;
  const wait = (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const onAbort = () => {
      if (typeof clearTimeout === 'function') clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[enabledKey] || changes[enabledKey].newValue === true) return;
    generation++;
    for (const controller of clients) controller.abort();
    serializeWrite(() => local.remove(cacheKey)).catch(() => {});
  });

  function request(signal, path, params) {
    const work = queue.then(async () => {
      signal.throwIfAborted();
      const after = (await session.get('mbAfter')).mbAfter || 0;
      if (after - Date.now() > 1500) throw new Error('busy');
      if (after > Date.now()) await wait(after - Date.now(), signal);
      if (!await enabled()) throw new Error('disabled');
      signal.throwIfAborted();
      if (!/^(recording|release-group|(?:release|artist)\/[a-f0-9-]{36})$/i.test(path)) throw new Error('path');
      const url = new URL('https://musicbrainz.org/ws/2/' + path);
      // Includes are separated by spaces (serialized as '+'), not literal plus signs.
      const fields = new URLSearchParams({ ...params, fmt: 'json' });
      if (params.inc) fields.set('inc', params.inc.replaceAll('+', ' '));
      url.search = fields;
      const client = 'UniversalMiniPlayer/' + chrome.runtime.getManifest().version +
        ' ( https://github.com/cornishandy/tidal-miniplayer-extension )';
      // The browser owns User-Agent. Send application identification separately.
      const [response] = await Promise.all([fetch(url, {
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
        headers: { Accept: 'application/json', 'X-User-Agent': client },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])
      }), session.set({ mbAfter: Date.now() + 1100 })]);
      if (response.status === 429 || response.status === 503) {
        const seconds = Number(response.headers.get('Retry-After'));
        await session.set({ mbAfter: Date.now() + 1000 * Math.max(60, seconds || 0) });
        throw new Error('busy');
      }
      if (!response.ok) throw new Error('unavailable');
      return response.json();
    });
    queue = work.catch(() => {});
    return work;
  }

  async function cached(key, resolve, signal) {
    const getCache = async () => (await local.get(cacheKey))[cacheKey] || [];
    const hit = (await getCache()).find(item => item.key === key && item.until > Date.now());
    if (hit) return hit.value;
    const value = await resolve();
    if (!value) return null;
    // Keep the most recent results within a fixed budget. A full disk must
    // never turn a successful lookup into an error or touch the user's presets.
    await serializeWrite(async () => {
      const entries = (await getCache()).filter(item => item.key !== key && item.until > Date.now());
      entries.unshift({ key, value, until: Date.now() + 7 * 86400000 });
      let budget = 1500000;
      const kept = entries.slice(0, 40).filter(item => (budget -= new Blob([JSON.stringify(item)]).size) >= 0);
      if (await enabled() && !signal.aborted) await local.set({ [cacheKey]: kept });
    }).catch(() => {});
    return value;
  }

  async function lookup({ track, artistId }, signal, epoch) {
    if (!await enabled() || epoch !== generation) return { status: 'disabled' };
    const { title, artist, album, duration } = track || {};
    if (![title, artist, album].every(s => typeof s === 'string' && s.length <= 300 && !/https?:\/\//i.test(s))
      || !title.trim() || !artist.trim() || !Number.isFinite(duration) || duration <= 0) return { status: 'missing' };
    const source = { title, artist, album, duration };
    const query = (path, params) => request(signal, path, params);
    const release = await cached(JSON.stringify(source), () => MusicBrainz.album(source, query), signal);
    if (!release) return { status: 'uncertain' };
    if (!artistId) return { status: 'ok', release };
    if (!release.artists.some(a => a.id === artistId)) return { status: 'uncertain' };
    const career = await cached(artistId, () => MusicBrainz.career(artistId, query), signal);
    return { status: 'ok', career };
  }

  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'releases' || port.sender?.id !== chrome.runtime.id
      || port.sender.url !== chrome.runtime.getURL('popup.html?panel=1')) return;
    const controller = new AbortController();
    const epoch = generation;
    port.onDisconnect.addListener(() => controller.abort());
    port.onMessage.addListener(async message => {
      if (clients.has(controller)) return;
      clients.add(controller);
      let result;
      try {
        result = await lookup(message, controller.signal, epoch);
      } catch (error) {
        result = { status: error?.message === 'busy' ? 'busy' : 'unavailable' };
      } finally {
        clients.delete(controller);
      }
      if (!controller.signal.aborted && epoch === generation) {
        try { port.postMessage(result); } catch (_) {}
      }
    });
  });
})();
