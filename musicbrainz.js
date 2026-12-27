// musicbrainz.js — Pure MusicBrainz matching and normalization helpers (R-08 / R-27).
// No network calls, no Chrome APIs, no side effects outside globalThis.MusicBrainz.
(() => {
  'use strict';

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const YEAR_RE = /^(\d{4})(?:-\d{2}(?:-\d{2})?)?$/;
  const DIACRITICS_RE = /[\u0300-\u036f]/g;
  const SPECIAL_FOLD = { æ: 'ae', œ: 'oe', ß: 'ss', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th' };
  const SPECIAL_FOLD_RE = /[æœßøłđðþ]/g;
  const ARTIST_SEP_RE = /[,;&\u00d7]|\s+[/+]\s+|\s+(?:and|feat\.?|featuring|ft\.?|with|vs\.?)\s+/i;

  const SEARCH_LIMIT = 100;
  const MAX_SEARCH_PAGES = 3;
  const PAGE_LIMIT = 100;
  const MAX_RELEASE_CHECKS = 3;
  const MAX_CAREER_PAGES = 50;
  const DURATION_TOL_MS = 3000 + 1e-6;

  // MusicBrainz special-purpose placeholder artist IDs (not real individual/group discographies).
  const PLACEHOLDER_ARTIST_IDS = new Set([
    '89ad4ac3-39f7-470e-963a-56509c546377', // Various Artists
    '125ec42a-7229-4250-abc5-e0ad61174087', // [unknown]
    'eec63d3c-3b81-4ad4-b1e4-7c147d4d2b61', // [no artist]
    'f731ccc4-e22a-43af-a747-64213329e088', // [anonymous]
    '9be7f096-97ec-4615-8957-8d40b5dcbc41'  // [traditional]
  ]);

  const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

  function norm(s) {
    if (typeof s !== 'string') return '';
    return s
      .normalize('NFKD')
      .replace(DIACRITICS_RE, '')
      .toLowerCase()
      .replace(SPECIAL_FOLD_RE, (ch) => SPECIAL_FOLD[ch])
      .replace(/[\u2018\u2019\u02bc\u2032']/g, '')
      .replace(/&/g, ' and ')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  }

  function parseYear(s) {
    if (typeof s !== 'string') return null;
    const m = YEAR_RE.exec(s.trim());
    if (!m) return null;
    const y = Number(m[1]);
    return y > 0 ? y : null;
  }

  function isDurationMatch(ms, targetSeconds) {
    return typeof ms === 'number' && Number.isFinite(ms) && ms > 0
      && Math.abs(ms - targetSeconds * 1000) <= DURATION_TOL_MS;
  }

  function quoteLucene(s) {
    const clean = String(s)
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"');
    return `"${clean}"`;
  }

  function splitArtistRaw(s) {
    if (typeof s !== 'string') return [];
    const cleaned = s.replace(/[()]/g, ' ');
    return cleaned.split(ARTIST_SEP_RE).map((p) => p.trim()).filter(Boolean);
  }

  function splitArtistSegments(s) {
    return splitArtistRaw(s).map(norm).filter(Boolean);
  }

  function joinCredit(credit, canonical) {
    let out = '';
    for (const c of credit) {
      if (!c || typeof c !== 'object') return '';
      const name = canonical
        ? ((c.artist && c.artist.name) || c.name || '')
        : (c.name || (c.artist && c.artist.name) || '');
      out += name + (typeof c.joinphrase === 'string' ? c.joinphrase : '');
    }
    return out;
  }

  function creditNameOptions(entry) {
    const out = [];
    const a = norm(entry && entry.name);
    const b = norm(entry && entry.artist && entry.artist.name);
    if (a) out.push(a);
    if (b && b !== a) out.push(b);
    return out;
  }

  function creditSegmentOptions(entry) {
    const seen = new Set();
    const out = [];
    for (const raw of [entry && entry.name, entry && entry.artist && entry.artist.name]) {
      if (typeof raw !== 'string') continue;
      const segs = splitArtistSegments(raw);
      if (!segs.length) continue;
      const key = segs.join('\0');
      if (!seen.has(key)) {
        seen.add(key);
        out.push(segs);
      }
    }
    return out;
  }

  function segsEqualAt(haystack, offset, needle) {
    if (offset + needle.length > haystack.length) return false;
    for (let i = 0; i < needle.length; i++) {
      if (haystack[offset + i] !== needle[i]) return false;
    }
    return true;
  }

  function matchOrderedSegments(inputSegs, entrySegOpts) {
    const failed = new Set();
    function dfs(ci, si) {
      if (ci === entrySegOpts.length) return si === inputSegs.length;
      if (si >= inputSegs.length) return false;
      const key = `${ci}:${si}`;
      if (failed.has(key)) return false;
      for (const opt of entrySegOpts[ci]) {
        if (segsEqualAt(inputSegs, si, opt) && dfs(ci + 1, si + opt.length)) return true;
      }
      failed.add(key);
      return false;
    }
    return dfs(0, 0);
  }

  function matchUnorderedParts(parts, entryNameOpts) {
    if (parts.length !== entryNameOpts.length || parts.length > 16) return false;
    // Bipartite matching keeps repeated credits polynomial, even for aliases.
    const matched = new Map();
    function place(pi, seen) {
      for (let ci = 0; ci < entryNameOpts.length; ci++) {
        if (seen.has(ci) || !entryNameOpts[ci].includes(parts[pi])) continue;
        seen.add(ci);
        if (!matched.has(ci) || place(matched.get(ci), seen)) {
          matched.set(ci, pi);
          return true;
        }
      }
      return false;
    }
    return parts.every((_, pi) => place(pi, new Set()));
  }

  function matchArtistCredit(credit, inputArtist) {
    if (!Array.isArray(credit) || credit.length === 0) return false;
    const target = norm(inputArtist);
    if (!target) return false;

    const nameOpts = [];
    for (const c of credit) {
      const opts = creditNameOptions(c);
      if (!opts.length) return false;
      nameOpts.push(opts);
    }

    if (target === norm(joinCredit(credit, false)) || target === norm(joinCredit(credit, true))) {
      return true;
    }

    const inputSegs = splitArtistSegments(inputArtist);
    if (!inputSegs.length) return false;

    const segOpts = credit.map(creditSegmentOptions);
    if (segOpts.some((o) => !o.length)) return false;

    if (matchOrderedSegments(inputSegs, segOpts)) return true;
    if (credit.length > 1 && matchUnorderedParts(inputSegs, nameOpts)) return true;
    return false;
  }

  function extractArtists(credit) {
    if (!Array.isArray(credit)) return [];
    const seen = new Set();
    const artists = [];
    for (const c of credit) {
      const a = c && c.artist;
      if (!a || !isUuid(a.id)) continue;
      const id = a.id.toLowerCase();
      if (PLACEHOLDER_ARTIST_IDS.has(id) || seen.has(id)) continue;
      const name = typeof a.name === 'string' && a.name.trim()
        ? a.name.trim()
        : (typeof c.name === 'string' ? c.name.trim() : '');
      if (!name) continue;
      seen.add(id);
      artists.push({ id, name });
    }
    return artists;
  }

  function buildRecordingQuery(title, artist, albumTitle) {
    const parts = [`recording:${quoteLucene(title)}`];
    const seenArtists = new Set();
    const rawArtists = splitArtistRaw(artist);
    const artistTerms = rawArtists.length ? rawArtists : [artist.trim()];
    for (const part of artistTerms) {
      const key = norm(part);
      if (!key || seenArtists.has(key)) continue;
      seenArtists.add(key);
      parts.push(`artist:${quoteLucene(part)}`);
    }
    if (norm(albumTitle)) {
      parts.push(`release:${quoteLucene(albumTitle)}`);
    }
    return parts.join(' AND ');
  }

  function statusKind(rel) {
    if (!rel || rel.status == null) return 'unknown';
    const s = String(rel.status).trim().toLowerCase();
    if (!s) return 'unknown';
    return s === 'official' ? 'official' : 'nonofficial';
  }

  function nonEmptyArray(v) {
    return Array.isArray(v) && v.length > 0 ? v : null;
  }

  function compareAscii(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  function compareDate(a, b) {
    if (a && b) return compareAscii(a, b);
    if (a) return -1;
    if (b) return 1;
    return 0;
  }

  function verifyRelease(rel, expectedRelId, expectedGroupId, rgMeta, targetTitle, targetArtist, targetAlbum, targetSeconds) {
    if (!rel || typeof rel !== 'object') return null;
    if (rel.id != null && (!isUuid(rel.id) || rel.id.toLowerCase() !== expectedRelId)) return null;
    if (statusKind(rel) === 'nonofficial') return null;

    const rg = rel['release-group'];
    if (rg != null) {
      if (typeof rg !== 'object' || !isUuid(rg.id) || rg.id.toLowerCase() !== expectedGroupId) return null;
    }

    const relTitle = typeof rel.title === 'string' ? rel.title.trim() : '';
    const rgTitle = (rg && typeof rg.title === 'string' ? rg.title.trim() : '') || rgMeta.title;
    if (targetAlbum && norm(relTitle) !== targetAlbum && norm(rgTitle) !== targetAlbum) return null;

    const media = nonEmptyArray(rel.media);
    if (!media) return null;

    const sortedMedia = [...media].sort((a, b) => (Number(a && a.position) || 0) - (Number(b && b.position) || 0));
    const tracks = [];
    const matched = [];

    for (const m of sortedMedia) {
      if (!m || !Array.isArray(m.tracks) || m.tracks.length === 0) return null;
      if (typeof m['track-count'] === 'number' && Number.isFinite(m['track-count']) && m.tracks.length < m['track-count']) {
        return null;
      }
      const sortedTracks = [...m.tracks].sort((a, b) => (Number(a && a.position) || 0) - (Number(b && b.position) || 0));
      for (const t of sortedTracks) {
        if (!t || typeof t !== 'object') return null;
        const rec = t.recording && typeof t.recording === 'object' ? t.recording : null;
        const rawTitle = typeof t.title === 'string' && t.title.trim()
          ? t.title.trim()
          : (rec && typeof rec.title === 'string' ? rec.title.trim() : '');
        const rawMs = t.length !== null && t.length !== undefined ? t.length : (rec ? rec.length : null);
        const seconds = typeof rawMs === 'number' && Number.isFinite(rawMs) && rawMs > 0
          ? Math.round(rawMs / 1000)
          : null;
        const idx = tracks.length;
        tracks.push({ title: rawTitle, seconds });

        if (norm(rawTitle) !== targetTitle) continue;
        if (!isDurationMatch(rawMs, targetSeconds)) continue;
        const credit = nonEmptyArray(t['artist-credit'])
          || nonEmptyArray(rec && rec['artist-credit'])
          || nonEmptyArray(rel['artist-credit']);
        if (!matchArtistCredit(credit, targetArtist)) continue;
        matched.push({ idx, credit });
      }
    }

    if (matched.length !== 1) return null;
    const artists = extractArtists(matched[0].credit);
    if (!artists.length) return null;

    const title = rgTitle || relTitle;
    if (!title) return null;

    const year = parseYear(rg && rg['first-release-date'])
      ?? parseYear(rgMeta.firstReleaseDate)
      ?? parseYear(rel.date)
      ?? parseYear(rgMeta.earliestDate);

    return {
      title,
      groupId: expectedGroupId,
      year,
      artists,
      tracks,
      index: matched[0].idx
    };
  }

  // A broad search can fill a page with unrelated recordings. Check the
  // remaining pages before inferring uniqueness. Never match a partial set.
  async function searchRecordings(query, request) {
    const hits = [];
    let total;
    do {
      const params = { query, limit: SEARCH_LIMIT };
      if (hits.length) params.offset = hits.length;
      const page = await request('recording', params);
      if (!Array.isArray(page?.recordings) || Number(page.offset ?? 0) !== hits.length) return null;
      const count = page.count ?? page.recordings.length;
      if (!Number.isInteger(count) || count < 0 || count > SEARCH_LIMIT * MAX_SEARCH_PAGES) return null;
      if (total !== undefined && count !== total) return null;
      total = count;
      if (page.recordings.length !== Math.min(SEARCH_LIMIT, total - hits.length)) return null;
      hits.push(...page.recordings);
    } while (hits.length < total);
    return hits;
  }

  async function album(track, request) {
    if (typeof request !== 'function') throw new TypeError('request must be a function');
    if (!track || typeof track !== 'object') return null;

    const rawTitle = typeof track.title === 'string' ? track.title.trim() : '';
    const rawArtist = typeof track.artist === 'string' ? track.artist.trim() : '';
    const rawAlbum = typeof track.album === 'string' ? track.album.trim() : '';
    const duration = track.duration;

    const targetTitle = norm(rawTitle);
    const targetArtist = norm(rawArtist);
    const targetAlbum = norm(rawAlbum);

    if (!targetTitle || !targetArtist) return null;
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) return null;

    const query = buildRecordingQuery(rawTitle, rawArtist, rawAlbum);
    const recordings = await searchRecordings(query, request);
    if (!recordings) return null;

    const groupIds = new Set();
    const candidates = new Map();
    const rgMeta = { title: '', firstReleaseDate: '', earliestDate: '' };

    for (const rec of recordings) {
      if (!rec || typeof rec !== 'object' || rec.video === true) continue;
      if (norm(rec.title) !== targetTitle) continue;
      if (!isDurationMatch(rec.length, duration)) continue;
      if (!matchArtistCredit(rec['artist-credit'], rawArtist)) continue;

      const releases = Array.isArray(rec.releases) ? rec.releases : [];
      if (typeof rec['release-count'] === 'number' && Number.isFinite(rec['release-count']) && rec['release-count'] > releases.length) {
        return null;
      }

      for (const rel of releases) {
        if (!rel || typeof rel !== 'object') continue;
        const kind = statusKind(rel);
        if (kind === 'nonofficial') continue;

        const rg = rel['release-group'] && typeof rel['release-group'] === 'object' ? rel['release-group'] : null;
        const relTitle = typeof rel.title === 'string' ? rel.title.trim() : '';
        const rgTitle = rg && typeof rg.title === 'string' ? rg.title.trim() : '';

        if (targetAlbum && norm(relTitle) !== targetAlbum && norm(rgTitle) !== targetAlbum) continue;
        if (!rg || !isUuid(rg.id)) return null;

        const gid = rg.id.toLowerCase();
        groupIds.add(gid);
        // Even with identical names, an album and its title single have
        // different tracklists. The player doesn't identify the edition.
        if (groupIds.size > 1) return null;

        if (!rgMeta.title && rgTitle) rgMeta.title = rgTitle;
        const frd = typeof rg['first-release-date'] === 'string' ? rg['first-release-date'].trim() : '';
        if (!rgMeta.firstReleaseDate && frd) rgMeta.firstReleaseDate = frd;
        const relDate = typeof rel.date === 'string' ? rel.date.trim() : '';
        if (relDate && (!rgMeta.earliestDate || relDate < rgMeta.earliestDate)) rgMeta.earliestDate = relDate;

        if (!isUuid(rel.id)) continue;
        const rid = rel.id.toLowerCase();
        const exactAlbum = Boolean(targetAlbum && norm(relTitle) === targetAlbum);
        const existing = candidates.get(rid);
        if (!existing || (kind === 'official' && existing.kind !== 'official')) {
          candidates.set(rid, { id: rid, kind, exactAlbum, date: relDate });
        }
      }
    }

    if (groupIds.size !== 1 || candidates.size === 0) return null;
    const [groupId] = groupIds;

    const ranked = [...candidates.values()].sort((a, b) => {
      if ((a.kind === 'official') !== (b.kind === 'official')) return a.kind === 'official' ? -1 : 1;
      if (a.exactAlbum !== b.exactAlbum) return a.exactAlbum ? -1 : 1;
      return compareDate(a.date, b.date) || compareAscii(a.id, b.id);
    });

    const tries = Math.min(ranked.length, MAX_RELEASE_CHECKS);
    for (let i = 0; i < tries; i++) {
      const cand = ranked[i];
      const fullRel = await request(`release/${cand.id}`, { inc: 'recordings+artist-credits+release-groups' });
      const verified = verifyRelease(fullRel, cand.id, groupId, rgMeta, targetTitle, rawArtist, targetAlbum, duration);
      if (verified) return verified;
    }

    return null;
  }

  function laneForGroup(rg) {
    const prim = typeof rg['primary-type'] === 'string' ? rg['primary-type'].trim().toLowerCase() : '';
    if (prim === 'single' || prim === 'ep') return 3;
    const secs = new Set(
      (Array.isArray(rg['secondary-types']) ? rg['secondary-types'] : [])
        .map((s) => (typeof s === 'string' ? s.trim().toLowerCase() : ''))
    );
    if (secs.has('soundtrack')) return 1;
    if (secs.has('live') || secs.has('compilation')) return 2;
    return 0;
  }

  async function career(artistId, request) {
    if (typeof request !== 'function') throw new TypeError('request must be a function');
    if (!isUuid(artistId)) return null;
    const id = artistId.toLowerCase();

    const artist = await request(`artist/${id}`, {});
    if (!artist || typeof artist !== 'object') return null;

    const life = artist.type === 'Person' ? artist['life-span'] : null;
    const deathYear = parseYear(life?.end);
    // A known death without a usable date gives no safe upper bound for ages.
    const birthYear = (life?.ended || life?.end) && !deathYear ? null : parseYear(life?.begin);

    const seen = new Map();
    let offset = 0;
    for (let p = 0; p < MAX_CAREER_PAGES; p++) {
      const page = await request('release-group', { artist: id, limit: PAGE_LIMIT, offset });
      if (!page || typeof page !== 'object' || !Array.isArray(page['release-groups'])) return null;

      const list = page['release-groups'];
      for (const rg of list) {
        if (!rg || !isUuid(rg.id)) continue;
        const gid = rg.id.toLowerCase();
        if (seen.has(gid)) continue;
        seen.set(gid, {
          id: gid,
          title: typeof rg.title === 'string' ? rg.title.trim() : '',
          date: parseYear(rg['first-release-date']) ? rg['first-release-date'].trim() : '',
          lane: laneForGroup(rg)
        });
      }

      offset += list.length;
      const total = page['release-group-count'];
      if (list.length === 0) {
        if (offset < total) return null;
        break;
      }
      if (typeof total === 'number' && Number.isFinite(total)) {
        if (offset >= total) break;
      } else if (list.length < PAGE_LIMIT) {
        break;
      }
      if (p === MAX_CAREER_PAGES - 1) return null; // never advertise partial totals
    }

    const groups = [...seen.values()].sort((a, b) => compareDate(a.date, b.date) || compareAscii(a.id, b.id));
    return { birthYear, deathYear, groups };
  }

  globalThis.MusicBrainz = { album, career };
})();
