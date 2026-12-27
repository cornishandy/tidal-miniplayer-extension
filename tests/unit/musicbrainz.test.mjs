// musicbrainz.js unit tests: isolated VM sandbox, mocked MB JSON only, zero real calls or names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = readFileSync(join(root, 'musicbrainz.js'), 'utf8');

const ID = {
  artist1: '11111111-1111-4111-8111-111111111111',
  artist2: '22222222-2222-4222-8222-222222222222',
  artist3: '33333333-3333-4333-8333-333333333333',
  various: '89ad4ac3-39f7-470e-963a-56509c546377',
  rec1: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  rec2: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  rg1: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
  rg2: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
  rg3: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
  rel1: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
  rel2: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
  rel3: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
};

function makeUuid(n) {
  return `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, '0')}`;
}

const plain = (v) => structuredClone(v);

function loadLibrary() {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'musicbrainz.js' });
  return sandbox;
}

function makeMockRequest(handler) {
  const calls = [];
  const request = async (path, params) => {
    assert.equal(typeof path, 'string');
    assert.ok(!path.startsWith('/'), `path must not have leading slash: ${path}`);
    assert.ok(params && typeof params === 'object', 'params must be an object');
    assert.equal('fmt' in params, false, 'params must not include fmt');
    calls.push({ path, params: structuredClone(params) });
    return handler(path, params, calls.length - 1);
  };
  return { request, calls };
}

function credit(name, id, joinphrase = '', canonicalName = name) {
  return { name, joinphrase, artist: { id, name: canonicalName } };
}

test('purity: exposes only globalThis.MusicBrainz = { album, career } with no network/Chrome/console calls', () => {
  const sandbox = loadLibrary();
  assert.deepEqual(Object.keys(sandbox).sort(), ['MusicBrainz', 'globalThis']);
  assert.deepEqual(Object.keys(sandbox.MusicBrainz).sort(), ['album', 'career']);
  assert.equal(typeof sandbox.MusicBrainz.album, 'function');
  assert.equal(typeof sandbox.MusicBrainz.career, 'function');
  assert.doesNotMatch(SRC, /\bfetch\s*\(|XMLHttpRequest|\bchrome\b|\bconsole\b/);
});

test('non-function request throws generic TypeError with no source data', async () => {
  const { MusicBrainz } = loadLibrary();
  const secretTrack = { title: 'Private Song 99', artist: 'Secret Artist', album: 'Secret Album', duration: 200 };
  await assert.rejects(
    () => MusicBrainz.album(secretTrack, null),
    (err) => err && err.name === 'TypeError' && !err.message.includes('Private') && !err.message.includes('Secret')
  );
  await assert.rejects(
    () => MusicBrainz.career(ID.artist1, 'not-a-fn'),
    (err) => err && err.name === 'TypeError' && !err.message.includes(ID.artist1)
  );
});

test('album: matches without Tidal album, normalizes punctuation/diacritics, tolerates +/-3s, returns first-release year', async () => {
  const { MusicBrainz } = loadLibrary();
  const { request, calls } = makeMockRequest((path) => {
    if (path === 'recording') {
      return {
        count: 1,
        offset: 0,
        recordings: [{
          id: ID.rec1,
          title: 'Façade’s Echo – Part 1',
          length: 243300, // +3.000s from 240.3s (tests float boundary)
          'artist-credit': [credit('Mira Kestrel', ID.artist1)],
          releases: [{
            id: ID.rel1,
            title: 'Harbor Lights (2015 Reissue)',
            status: 'Official',
            date: '2015-06-01',
            'release-group': { id: ID.rg1.toUpperCase(), title: 'Harbor Lights', 'first-release-date': '1994-03-10' }
          }]
        }]
      };
    }
    if (path === `release/${ID.rel1}`) {
      return {
        id: ID.rel1,
        title: 'Harbor Lights (2015 Reissue)',
        status: 'Official',
        date: '2015-06-01',
        'release-group': { id: ID.rg1, title: 'Harbor Lights', 'first-release-date': '1994-03-10' },
        'artist-credit': [credit('Mira Kestrel', ID.artist1)],
        media: [{
          position: 1,
          'track-count': 3,
          tracks: [
            { position: 2, title: "Facade's Echo - Part 1", length: 243300, recording: { id: ID.rec1, length: 243300 } },
            { position: 1, title: 'Intro', length: 91600 },
            { position: 3, title: 'Outro', length: null }
          ]
        }]
      };
    }
    throw new Error(`Unexpected path: ${path}`);
  });

  const out = await MusicBrainz.album(
    { title: "Facade's Echo - Part 1", artist: 'mira kestrel', album: '', duration: 240.3 },
    request
  );

  assert.equal(calls.length, 2);
  assert.equal(calls[0].path, 'recording');
  assert.equal(calls[0].params.query, 'recording:"Facade\'s Echo - Part 1" AND artist:"mira kestrel"');
  assert.equal(calls[0].params.limit, 100);
  assert.equal(calls[1].path, `release/${ID.rel1}`);
  assert.equal(calls[1].params.inc, 'recordings+artist-credits+release-groups');

  assert.deepEqual(plain(out), {
    title: 'Harbor Lights',
    groupId: ID.rg1,
    year: 1994,
    artists: [{ id: ID.artist1, name: 'Mira Kestrel' }],
    tracks: [
      { title: 'Intro', seconds: 92 },
      { title: "Facade's Echo - Part 1", seconds: 243 },
      { title: 'Outro', seconds: null }
    ],
    index: 1
  });
});

test('album: uses known album in query and disambiguates competing official release groups', async () => {
  const { MusicBrainz } = loadLibrary();
  const { request, calls } = makeMockRequest((path) => {
    if (path === 'recording') {
      return {
        count: 1,
        offset: 0,
        recordings: [{
          id: ID.rec1,
          title: 'Say "Hello"',
          length: 195000,
          'artist-credit': [credit('Silver Lantern', ID.artist1)],
          releases: [
            {
              id: ID.rel1,
              title: 'Night Ferry',
              status: 'Official',
              date: '2004-05-01',
              'release-group': { id: ID.rg1, title: 'Night Ferry', 'first-release-date': '2004' }
            },
            {
              id: ID.rel2,
              title: 'Collected Works',
              status: 'Official',
              date: '2018-01-01',
              'release-group': { id: ID.rg2, title: 'Collected Works', 'first-release-date': '2018' }
            }
          ]
        }]
      };
    }
    if (path === `release/${ID.rel1}`) {
      return {
        id: ID.rel1,
        title: 'Night Ferry',
        status: 'Official',
        'release-group': { id: ID.rg1, title: 'Night Ferry', 'first-release-date': '2004' },
        media: [{
          position: 1,
          'track-count': 2,
          tracks: [
            { position: 1, title: 'Say "Hello"', length: 196000, 'artist-credit': [credit('Silver Lantern', ID.artist1)] },
            { position: 2, title: 'Harbor Bell', length: 210000, 'artist-credit': [credit('Silver Lantern', ID.artist1)] }
          ]
        }]
      };
    }
    throw new Error(`Unexpected path: ${path}`);
  });

  const out = await MusicBrainz.album(
    { title: 'Say "Hello"', artist: 'Silver Lantern', album: 'Night Ferry', duration: 195 },
    request
  );
  assert.equal(calls[0].params.query, 'recording:"Say \\"Hello\\"" AND artist:"Silver Lantern" AND release:"Night Ferry"');
  assert.equal(out.groupId, ID.rg1);
  assert.equal(out.index, 0);
  assert.equal(out.year, 2004);
});

test('album: rejects ambiguous official release groups when album is empty (no release lookup)', async () => {
  const { MusicBrainz } = loadLibrary();
  const { request, calls } = makeMockRequest(() => ({
    count: 1,
    offset: 0,
    recordings: [{
      id: ID.rec1,
      title: 'Drift',
      length: 220000,
      'artist-credit': [credit('Mira Kestrel', ID.artist1)],
      releases: [
        { id: ID.rel1, title: 'Album One', status: 'Official', 'release-group': { id: ID.rg1, title: 'Album One' } },
        { id: ID.rel2, title: 'Best Of', status: 'Official', 'release-group': { id: ID.rg2, title: 'Best Of' } }
      ]
    }]
  }));

  const out = await MusicBrainz.album({ title: 'Drift', artist: 'Mira Kestrel', album: '', duration: 220 }, request);
  assert.equal(out, null);
  assert.equal(calls.length, 1);
});

test('album: prefers official over bootleg/promotion/pseudo-release, but keeps unknown-status rival ambiguous', async () => {
  const { MusicBrainz } = loadLibrary();

  // Official + Bootleg/Promotion/Pseudo-Release -> picks Official RG
  const mock1 = makeMockRequest((path) => {
    if (path === 'recording') {
      return {
        count: 1,
        offset: 0,
        recordings: [{
          id: ID.rec1,
          title: 'Compass',
          length: 180000,
          'artist-credit': [credit('Mira Kestrel', ID.artist1)],
          releases: [
            { id: ID.rel1, title: 'North Star', status: 'Official', date: '2001', 'release-group': { id: ID.rg1, title: 'North Star' } },
            { id: ID.rel2, title: 'Live Tape', status: 'Bootleg', 'release-group': { id: ID.rg2, title: 'Live Tape' } },
            { id: ID.rel3, title: 'Radio Promo', status: 'Promotion', 'release-group': { id: ID.rg3, title: 'Radio Promo' } }
          ]
        }]
      };
    }
    return {
      id: ID.rel1,
      title: 'North Star',
      status: 'Official',
      date: '2001',
      'release-group': { id: ID.rg1, title: 'North Star', 'first-release-date': '2001' },
      'artist-credit': [credit('Mira Kestrel', ID.artist1)],
      media: [{ position: 1, 'track-count': 1, tracks: [{ position: 1, title: 'Compass', length: 180000 }] }]
    };
  });

  const ok = await MusicBrainz.album({ title: 'Compass', artist: 'Mira Kestrel', album: '', duration: 180 }, mock1.request);
  assert.equal(ok.groupId, ID.rg1);

  // Official + missing-status competing RG -> conservative null
  const mock2 = makeMockRequest(() => ({
    count: 1,
    offset: 0,
    recordings: [{
      id: ID.rec1,
      title: 'Compass',
      length: 180000,
      'artist-credit': [credit('Mira Kestrel', ID.artist1)],
      releases: [
        { id: ID.rel1, title: 'North Star', status: 'Official', 'release-group': { id: ID.rg1, title: 'North Star' } },
        { id: ID.rel2, title: 'Mystery Comp', 'release-group': { id: ID.rg2, title: 'Mystery Comp' } }
      ]
    }]
  }));
  assert.equal(await MusicBrainz.album({ title: 'Compass', artist: 'Mira Kestrel', album: '', duration: 180 }, mock2.request), null);

  // Bootleg-only -> null
  const mock3 = makeMockRequest(() => ({
    count: 1,
    offset: 0,
    recordings: [{
      id: ID.rec1,
      title: 'Compass',
      length: 180000,
      'artist-credit': [credit('Mira Kestrel', ID.artist1)],
      releases: [{ id: ID.rel2, title: 'Live Tape', status: 'Bootleg', 'release-group': { id: ID.rg2, title: 'Live Tape' } }]
    }]
  }));
  assert.equal(await MusicBrainz.album({ title: 'Compass', artist: 'Mira Kestrel', album: '', duration: 180 }, mock3.request), null);
});

test('album: multi-artist credits (comma/ampersand/feat/reordered), multi-disc index, and Various Artists exclusion', async () => {
  const { MusicBrainz } = loadLibrary();
  const multiCredit = [
    credit('Mira Kestrel', ID.artist1, ', '),
    credit('Harbor Ensemble', ID.artist2, ' & '),
    credit('Leo Vance', ID.artist3, '')
  ];

  const { request, calls } = makeMockRequest((path) => {
    if (path === 'recording') {
      return {
        count: 1,
        offset: 0,
        recordings: [{
          id: ID.rec1,
          title: 'Low Tide',
          length: 300000,
          'artist-credit': multiCredit,
          releases: [{
            id: ID.rel1,
            title: 'Coastal Suite',
            status: 'Official',
            date: '2010',
            'release-group': { id: ID.rg1, title: 'Coastal Suite', 'first-release-date': '2010' }
          }]
        }]
      };
    }
    return {
      id: ID.rel1,
      title: 'Coastal Suite',
      status: 'Official',
      'release-group': { id: ID.rg1, title: 'Coastal Suite', 'first-release-date': '2010' },
      'artist-credit': [credit('Various Artists', ID.various)],
      media: [
        {
          position: 2,
          'track-count': 2,
          tracks: [
            { position: 1, title: 'Bridge', length: 120000, 'artist-credit': [credit('Other Act', makeUuid(9))] },
            { position: 2, title: 'Low Tide', length: 301000, 'artist-credit': multiCredit }
          ]
        },
        {
          position: 1,
          'track-count': 2,
          tracks: [
            { position: 1, title: 'Dawn', length: 100000 },
            { position: 2, title: 'Fog', length: 110000 }
          ]
        }
      ]
    };
  });

  // Tidal comma-joined multi-artist
  const res1 = await MusicBrainz.album(
    { title: 'Low Tide', artist: 'Mira Kestrel, Harbor Ensemble, Leo Vance', album: '', duration: 300 },
    request
  );
  assert.equal(calls[0].params.query, 'recording:"Low Tide" AND artist:"Mira Kestrel" AND artist:"Harbor Ensemble" AND artist:"Leo Vance"');
  assert.equal(res1.index, 3);
  assert.deepEqual(plain(res1.artists), [
    { id: ID.artist1, name: 'Mira Kestrel' },
    { id: ID.artist2, name: 'Harbor Ensemble' },
    { id: ID.artist3, name: 'Leo Vance' }
  ]);

  // Reordered artist credit also matches
  const res2 = await MusicBrainz.album(
    { title: 'Low Tide', artist: 'Leo Vance, Mira Kestrel, Harbor Ensemble', album: '', duration: 300 },
    request
  );
  assert.equal(res2.index, 3);
  assert.equal(res2.artists.length, 3);

  // Partial artist must NOT match multi-artist recording
  const res3 = await MusicBrainz.album(
    { title: 'Low Tide', artist: 'Mira Kestrel', album: '', duration: 300 },
    request
  );
  assert.equal(res3, null);
});

test('album: single artist name cannot falsely match a two-artist credit split on whitespace', async () => {
  const { MusicBrainz } = loadLibrary();
  const { request } = makeMockRequest(() => ({
    count: 1,
    offset: 0,
    recordings: [{
      id: ID.rec1,
      title: 'Signal',
      length: 200000,
      'artist-credit': [credit('Mira', ID.artist1, ' & '), credit('Kestrel', ID.artist2)],
      releases: [{ id: ID.rel1, title: 'Split', status: 'Official', 'release-group': { id: ID.rg1, title: 'Split' } }]
    }]
  }));

  assert.equal(
    await MusicBrainz.album({ title: 'Signal', artist: 'Mira Kestrel', album: '', duration: 200 }, request),
    null
  );
});

test('album: search beyond page one, reject late ambiguity and repeated or unbounded pages', async () => {
  const { MusicBrainz } = loadLibrary();
  const track = { title: 'Drift', artist: 'Mira Kestrel', album: 'Drift', duration: 200 };
  const base = { title: track.title, length: 200000, 'artist-credit': [credit(track.artist, ID.artist1)] };
  const release = (id, group, type) => ({ id, title: track.album, status: 'Official',
    'release-group': { id: group, title: track.album, 'primary-type': type } });
  const lp = release(ID.rel1, ID.rg1, 'Album');
  const single = release(ID.rel2, ID.rg2, 'Single');
  const first = Array.from({ length: 100 }, (_, i) => ({ title: 'Alternative ' + i }));
  const last = { ...base, releases: [lp] };
  const setup = (count, secondOffset) => makeMockRequest((path, params) => {
    if (path === 'recording') return params.offset === undefined
      ? { count, offset: 0, recordings: first }
      : { count, offset: secondOffset, recordings: [last] };
    assert.equal(path, 'release/' + ID.rel1);
    return { ...lp, media: [{ tracks: [base] }] };
  });
  const complete = setup(101, 100);
  assert.equal((await MusicBrainz.album(track, complete.request)).groupId, ID.rg1);
  assert.equal(complete.calls[1].params.offset, 100);
  first[0] = { ...base, releases: [single] };
  for (const [mock, calls] of [[setup(101, 100), 2], [setup(101, 0), 2], [setup(301, 100), 1]]) {
    assert.equal(await MusicBrainz.album(track, mock.request), null);
    assert.equal(mock.calls.length, calls);
  }
});

test('album: rejects truncated search results, truncated recording releases, and truncated release tracklists', async () => {
  const { MusicBrainz } = loadLibrary();

  // Truncated search count > recordings.length
  const truncSearch = makeMockRequest(() => ({
    count: 105,
    offset: 0,
    recordings: [{
      id: ID.rec1,
      title: 'Drift',
      length: 200000,
      'artist-credit': [credit('Mira Kestrel', ID.artist1)],
      releases: [{ id: ID.rel1, title: 'Album', status: 'Official', 'release-group': { id: ID.rg1, title: 'Album' } }]
    }]
  }));
  assert.equal(await MusicBrainz.album({ title: 'Drift', artist: 'Mira Kestrel', album: '', duration: 200 }, truncSearch.request), null);
  assert.equal(truncSearch.calls.length, 1);

  // Truncated recording release-count
  const truncRecRel = makeMockRequest(() => ({
    count: 1,
    offset: 0,
    recordings: [{
      id: ID.rec1,
      title: 'Drift',
      length: 200000,
      'artist-credit': [credit('Mira Kestrel', ID.artist1)],
      'release-count': 4,
      releases: [{ id: ID.rel1, title: 'Album', status: 'Official', 'release-group': { id: ID.rg1, title: 'Album' } }]
    }]
  }));
  assert.equal(await MusicBrainz.album({ title: 'Drift', artist: 'Mira Kestrel', album: '', duration: 200 }, truncRecRel.request), null);
  assert.equal(truncRecRel.calls.length, 1);

  // Truncated release media tracklist
  const truncTracks = makeMockRequest((path) => {
    if (path === 'recording') {
      return {
        count: 1,
        offset: 0,
        recordings: [{
          id: ID.rec1,
          title: 'Drift',
          length: 200000,
          'artist-credit': [credit('Mira Kestrel', ID.artist1)],
          releases: [{ id: ID.rel1, title: 'Album', status: 'Official', 'release-group': { id: ID.rg1, title: 'Album' } }]
        }]
      };
    }
    return {
      id: ID.rel1,
      title: 'Album',
      status: 'Official',
      'release-group': { id: ID.rg1, title: 'Album' },
      'artist-credit': [credit('Mira Kestrel', ID.artist1)],
      media: [{ position: 1, 'track-count': 10, tracks: [{ position: 1, title: 'Drift', length: 200000 }] }]
    };
  });
  assert.equal(await MusicBrainz.album({ title: 'Drift', artist: 'Mira Kestrel', album: '', duration: 200 }, truncTracks.request), null);
});

test('album: verifies actual release track duration, falls back to second edition in same RG, rejects duplicate track matches', async () => {
  const { MusicBrainz } = loadLibrary();

  // First release (earlier date) has wrong track length; second release in same RG verifies
  const fallbackMock = makeMockRequest((path) => {
    if (path === 'recording') {
      return {
        count: 1,
        offset: 0,
        recordings: [{
          id: ID.rec1,
          title: 'Pulse',
          length: 210000,
          'artist-credit': [credit('Mira Kestrel', ID.artist1)],
          releases: [
            { id: ID.rel1, title: 'Orbit', status: 'Official', date: '1999', 'release-group': { id: ID.rg1, title: 'Orbit', 'first-release-date': '1999' } },
            { id: ID.rel2, title: 'Orbit', status: 'Official', date: '2000', 'release-group': { id: ID.rg1, title: 'Orbit', 'first-release-date': '1999' } }
          ]
        }]
      };
    }
    if (path === `release/${ID.rel1}`) {
      return {
        id: ID.rel1,
        title: 'Orbit',
        status: 'Official',
        'release-group': { id: ID.rg1, title: 'Orbit', 'first-release-date': '1999' },
        'artist-credit': [credit('Mira Kestrel', ID.artist1)],
        media: [{ position: 1, 'track-count': 1, tracks: [{ position: 1, title: 'Pulse', length: 225000, recording: { id: ID.rec1, length: 210000 } }] }]
      };
    }
    return {
      id: ID.rel2,
      title: 'Orbit',
      status: 'Official',
      'release-group': { id: ID.rg1, title: 'Orbit', 'first-release-date': '1999' },
      'artist-credit': [credit('Mira Kestrel', ID.artist1)],
      media: [{ position: 1, 'track-count': 2, tracks: [
        { position: 1, title: 'Intro', length: 60000 },
        { position: 2, title: 'Pulse', length: 209000 }
      ] }]
    };
  });

  const out = await MusicBrainz.album({ title: 'Pulse', artist: 'Mira Kestrel', album: '', duration: 210 }, fallbackMock.request);
  assert.equal(fallbackMock.calls.length, 3);
  assert.equal(out.index, 1);
  assert.equal(out.year, 1999);

  // Ambiguous duplicate track inside a single release -> null
  const dupTrackMock = makeMockRequest((path) => {
    if (path === 'recording') {
      return {
        count: 1,
        offset: 0,
        recordings: [{
          id: ID.rec1,
          title: 'Pulse',
          length: 210000,
          'artist-credit': [credit('Mira Kestrel', ID.artist1)],
          releases: [{ id: ID.rel1, title: 'Orbit', status: 'Official', 'release-group': { id: ID.rg1, title: 'Orbit' } }]
        }]
      };
    }
    return {
      id: ID.rel1,
      title: 'Orbit',
      status: 'Official',
      'release-group': { id: ID.rg1, title: 'Orbit' },
      'artist-credit': [credit('Mira Kestrel', ID.artist1)],
      media: [{ position: 1, 'track-count': 2, tracks: [
        { position: 1, title: 'Pulse', length: 210000 },
        { position: 2, title: 'Pulse', length: 211000 }
      ] }]
    };
  });
  assert.equal(await MusicBrainz.album({ title: 'Pulse', artist: 'Mira Kestrel', album: '', duration: 210 }, dupTrackMock.request), null);
});

test('album: invalid inputs and invalid upstream IDs never construct bad request paths', async () => {
  const { MusicBrainz } = loadLibrary();
  const { request: failIfCalled, calls: emptyCalls } = makeMockRequest(() => {
    throw new Error('should not be called');
  });

  for (const badTrack of [
    null,
    undefined,
    { title: '', artist: 'Mira Kestrel', album: '', duration: 200 },
    { title: 'Drift', artist: '   ', album: '', duration: 200 },
    { title: 'Drift', artist: 'Mira Kestrel', album: '', duration: 0 },
    { title: 'Drift', artist: 'Mira Kestrel', album: '', duration: -5 },
    { title: 'Drift', artist: 'Mira Kestrel', album: '', duration: Number.NaN }
  ]) {
    assert.equal(await MusicBrainz.album(badTrack, failIfCalled), null);
  }
  assert.equal(emptyCalls.length, 0);

  // Malicious/invalid release ID in recording search must never trigger release/<bad> request
  const badRelIdMock = makeMockRequest((path) => {
    assert.equal(path, 'recording');
    return {
      count: 1,
      offset: 0,
      recordings: [{
        id: ID.rec1,
        title: 'Drift',
        length: 200000,
        'artist-credit': [credit('Mira Kestrel', ID.artist1)],
        releases: [
          { id: '../artist/123', title: 'Orbit', status: 'Official', 'release-group': { id: ID.rg1, title: 'Orbit' } },
          { id: 'bad?inject=1', title: 'Orbit', status: 'Official', 'release-group': { id: ID.rg1, title: 'Orbit' } }
        ]
      }]
    };
  });
  assert.equal(await MusicBrainz.album({ title: 'Drift', artist: 'Mira Kestrel', album: '', duration: 200 }, badRelIdMock.request), null);
  assert.equal(badRelIdMock.calls.length, 1);

  // Malformed artist ID in verified release must never be returned in artists[]
  const badArtistMock = makeMockRequest((path) => {
    if (path === 'recording') {
      return {
        count: 1,
        offset: 0,
        recordings: [{
          id: ID.rec1,
          title: 'Drift',
          length: 200000,
          'artist-credit': [credit('Mira Kestrel', '../evil')],
          releases: [{ id: ID.rel1, title: 'Orbit', status: 'Official', 'release-group': { id: ID.rg1, title: 'Orbit' } }]
        }]
      };
    }
    return {
      id: ID.rel1,
      title: 'Orbit',
      status: 'Official',
      'release-group': { id: ID.rg1, title: 'Orbit' },
      media: [{ position: 1, 'track-count': 1, tracks: [{ position: 1, title: 'Drift', length: 200000, 'artist-credit': [credit('Mira Kestrel', '../evil')] }] }]
    };
  });
  assert.equal(await MusicBrainz.album({ title: 'Drift', artist: 'Mira Kestrel', album: '', duration: 200 }, badArtistMock.request), null);
});

test('career: paginates by 100, deduplicates across pages, includes undated, maps all 4 lanes, birthYear for Person only', async () => {
  const { MusicBrainz } = loadLibrary();

  // Build 205 raw items across 3 pages (100, 100, 5) including 1 duplicate across page boundary,
  // 1 invalid UUID to ignore, undated items, and all 4 lane categories.
  const page0 = [];
  for (let i = 1; i <= 100; i++) {
    page0.push({
      id: makeUuid(i),
      title: `Album ${i}`,
      'first-release-date': `${1970 + Math.floor(i / 4)}-01`,
      'primary-type': 'Album',
      'secondary-types': []
    });
  }
  const page1 = [
    // Duplicate of page0[0] with uppercase UUID
    { id: makeUuid(1).toUpperCase(), title: 'Album 1 Dup', 'first-release-date': '1970-01', 'primary-type': 'Album', 'secondary-types': [] },
    // Invalid UUID skipped
    { id: 'not-a-uuid', title: 'Bad Entry', 'first-release-date': '1999', 'primary-type': 'Album', 'secondary-types': [] },
    // Soundtracks (lane 1), including Soundtrack+Compilation precedence
    { id: makeUuid(201), title: 'Film Score A', 'first-release-date': '1988-05-12', 'primary-type': 'Album', 'secondary-types': ['Soundtrack'] },
    { id: makeUuid(202), title: 'Film Score Comp', 'first-release-date': '1992', 'primary-type': 'Album', 'secondary-types': ['Soundtrack', 'Compilation'] },
    // Live & compilations (lane 2)
    { id: makeUuid(203), title: 'Live at Pier', 'first-release-date': '1995-11', 'primary-type': 'Album', 'secondary-types': ['Live'] },
    { id: makeUuid(204), title: 'Anthology', 'first-release-date': '2001', 'primary-type': 'Album', 'secondary-types': ['Compilation'] },
    // Singles & EPs (lane 3), including Live EP
    { id: makeUuid(205), title: 'Beacon Single', 'first-release-date': '1990-02-01', 'primary-type': 'Single', 'secondary-types': [] },
    { id: makeUuid(206), title: 'Harbor EP', 'first-release-date': '', 'primary-type': 'EP', 'secondary-types': ['Live'] },
    // Undated album (missing first-release-date)
    { id: makeUuid(207), title: 'Undated Sketch', 'primary-type': 'Album', 'secondary-types': [] }
  ];
  while (page1.length < 100) {
    const idx = 300 + page1.length;
    page1.push({
      id: makeUuid(idx),
      title: `Release ${idx}`,
      'first-release-date': '2020',
      'primary-type': 'Album',
      'secondary-types': []
    });
  }
  const page2 = [
    { id: makeUuid(501), title: 'Late Single', 'first-release-date': '2025-07', 'primary-type': 'Single', 'secondary-types': [] },
    { id: makeUuid(502), title: 'Undated Live', 'first-release-date': null, 'primary-type': 'Album', 'secondary-types': ['Live'] },
    { id: makeUuid(503), title: 'Other Work', 'first-release-date': '2024', 'primary-type': 'Other', 'secondary-types': [] },
    { id: makeUuid(504), title: 'Late Score', 'first-release-date': '2026-01-01', 'primary-type': 'Album', 'secondary-types': ['Soundtrack'] },
    { id: makeUuid(505), title: 'Final EP', 'first-release-date': '2026-02', 'primary-type': 'EP', 'secondary-types': [] }
  ];

  const pages = [page0, page1, page2];
  const { request, calls } = makeMockRequest((path, params) => {
    if (path === `artist/${ID.artist1}`) {
      return { id: ID.artist1, type: 'Person', 'life-span': { begin: '1958-09-14', end: null, ended: false } };
    }
    if (path === 'release-group') {
      assert.equal(params.artist, ID.artist1);
      assert.equal(params.limit, 100);
      const idx = params.offset / 100;
      return { 'release-group-count': 205, 'release-group-offset': params.offset, 'release-groups': pages[idx] };
    }
    throw new Error(`Unexpected path: ${path}`);
  });

  const out = await MusicBrainz.career(ID.artist1.toUpperCase(), request);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map((c) => c.path), [`artist/${ID.artist1}`, 'release-group', 'release-group', 'release-group']);
  assert.deepEqual(calls.slice(1).map((c) => c.params.offset), [0, 100, 200]);

  assert.equal(out.birthYear, 1958);
  // 205 raw - 1 duplicate - 1 invalid UUID = 203 unique valid groups
  assert.equal(out.groups.length, 203);

  const byId = new Map(out.groups.map((g) => [g.id, g]));
  assert.equal(byId.get(makeUuid(1)).title, 'Album 1');
  assert.equal(byId.get(makeUuid(201)).lane, 1);
  assert.equal(byId.get(makeUuid(202)).lane, 1);
  assert.equal(byId.get(makeUuid(203)).lane, 2);
  assert.equal(byId.get(makeUuid(204)).lane, 2);
  assert.equal(byId.get(makeUuid(205)).lane, 3);
  assert.equal(byId.get(makeUuid(206)).lane, 3);
  assert.equal(byId.get(makeUuid(206)).date, '');
  assert.equal(byId.get(makeUuid(207)).lane, 0);
  assert.equal(byId.get(makeUuid(207)).date, '');
  assert.equal(byId.get(makeUuid(502)).lane, 2);
  assert.equal(byId.get(makeUuid(502)).date, '');
  assert.equal(byId.get(makeUuid(503)).lane, 0);

  // Undated entries appear after dated entries
  const lastThree = out.groups.slice(-3);
  assert.deepEqual(plain(lastThree.map((g) => g.date)), ['', '', '']);
});

test('album: rejects >3s duration drift, album mismatch, variant title, and matches single artist with internal comma/ampersand', async () => {
  const { MusicBrainz } = loadLibrary();

  // +3.001s on recording -> null
  const overTol = makeMockRequest(() => ({
    count: 1,
    offset: 0,
    recordings: [{
      id: ID.rec1,
      title: 'Drift',
      length: 243001,
      'artist-credit': [credit('Mira Kestrel', ID.artist1)],
      releases: [{ id: ID.rel1, title: 'Orbit', status: 'Official', 'release-group': { id: ID.rg1, title: 'Orbit' } }]
    }]
  }));
  assert.equal(await MusicBrainz.album({ title: 'Drift', artist: 'Mira Kestrel', album: '', duration: 240 }, overTol.request), null);

  // Variant title "(Live)" does not match studio title
  const liveTitle = makeMockRequest(() => ({
    count: 1,
    offset: 0,
    recordings: [{
      id: ID.rec1,
      title: 'Drift (Live)',
      length: 240000,
      'artist-credit': [credit('Mira Kestrel', ID.artist1)],
      releases: [{ id: ID.rel1, title: 'Orbit', status: 'Official', 'release-group': { id: ID.rg1, title: 'Orbit' } }]
    }]
  }));
  assert.equal(await MusicBrainz.album({ title: 'Drift', artist: 'Mira Kestrel', album: '', duration: 240 }, liveTitle.request), null);

  // Known album mismatch -> null
  const albumMismatch = makeMockRequest(() => ({
    count: 1,
    offset: 0,
    recordings: [{
      id: ID.rec1,
      title: 'Drift',
      length: 240000,
      'artist-credit': [credit('Mira Kestrel', ID.artist1)],
      releases: [{ id: ID.rel1, title: 'Other Album', status: 'Official', 'release-group': { id: ID.rg1, title: 'Other Album' } }]
    }]
  }));
  assert.equal(await MusicBrainz.album({ title: 'Drift', artist: 'Mira Kestrel', album: 'Harbor Lights', duration: 240 }, albumMismatch.request), null);

  // Single artist containing comma and ampersand paired with a guest artist
  const punctuatedCredit = [
    credit('Salt, Ash & Pine', ID.artist1, ' feat. '),
    credit('Leo Vance', ID.artist2)
  ];
  const punctMock = makeMockRequest((path) => {
    if (path === 'recording') {
      return {
        count: 1,
        offset: 0,
        recordings: [{
          id: ID.rec1,
          title: 'Timber',
          length: 185000,
          'artist-credit': punctuatedCredit,
          releases: [{ id: ID.rel1, title: 'Cedar', status: 'Official', date: '2012', 'release-group': { id: ID.rg1, title: 'Cedar', 'first-release-date': '2012' } }]
        }]
      };
    }
    return {
      id: ID.rel1,
      title: 'Cedar',
      status: 'Official',
      'release-group': { id: ID.rg1, title: 'Cedar', 'first-release-date': '2012' },
      media: [{ position: 1, 'track-count': 1, tracks: [{ position: 1, title: 'Timber', length: 185000, 'artist-credit': punctuatedCredit }] }]
    };
  });
  const matched = await MusicBrainz.album({ title: 'Timber', artist: 'Salt, Ash & Pine, Leo Vance', album: '', duration: 185 }, punctMock.request);
  assert.deepEqual(plain(matched.artists), [
    { id: ID.artist1, name: 'Salt, Ash & Pine' },
    { id: ID.artist2, name: 'Leo Vance' }
  ]);
});

test('career: bound ages by lifespan, suppress them if a death date is unknown', async () => {
  const { MusicBrainz } = loadLibrary();
  for (const [life, birthYear, deathYear] of [
    [{ ended: false, end: null }, 1958, null],
    [{ ended: true, end: '2008-03-18' }, 1958, 2008],
    [{ end: '2014' }, 1958, 2014],
    [{ ended: true }, null, null],
    [{ end: 'unknown' }, null, null]
  ]) {
    const result = await MusicBrainz.career(ID.artist1, async path => path.startsWith('artist/')
      ? { type: 'Person', 'life-span': { begin: '1958', ...life } }
      : { 'release-group-count': 0, 'release-groups': [] });
    assert.deepEqual(plain(result), { birthYear, deathYear, groups: [] });
  }
});

test('career: empty discography, Person without life-span, and null artist/malformed page handling', async () => {
  const { MusicBrainz } = loadLibrary();

  const emptyMock = makeMockRequest((path) => {
    if (path === `artist/${ID.artist1}`) return { id: ID.artist1, type: 'Person' };
    return { 'release-group-count': 0, 'release-group-offset': 0, 'release-groups': [] };
  });
  assert.deepEqual(plain(await MusicBrainz.career(ID.artist1, emptyMock.request)), { birthYear: null, deathYear: null, groups: [] });

  const nullArtist = makeMockRequest(() => null);
  assert.equal(await MusicBrainz.career(ID.artist1, nullArtist.request), null);
  assert.equal(nullArtist.calls.length, 1);

  const badPage = makeMockRequest((path) => {
    if (path === `artist/${ID.artist1}`) return { id: ID.artist1, type: 'Person', 'life-span': { begin: '1970' } };
    return { 'release-group-count': 1 };
  });
  assert.equal(await MusicBrainz.career(ID.artist1, badPage.request), null);
});

test('career: Group/Orchestra birthYear is null, exact-100 pagination stops cleanly, invalid artistId never calls request', async () => {
  const { MusicBrainz } = loadLibrary();

  // Group artist with life-span.begin still gets birthYear: null; 100/100 stops after 1 page
  const page = Array.from({ length: 100 }, (_, i) => ({
    id: makeUuid(i + 1),
    title: `Work ${i + 1}`,
    'first-release-date': '2005',
    'primary-type': 'Album',
    'secondary-types': []
  }));
  const groupMock = makeMockRequest((path) => {
    if (path === `artist/${ID.artist2}`) {
      return { id: ID.artist2, type: 'Group', 'life-span': { begin: '1984-01-01' } };
    }
    return { 'release-group-count': 100, 'release-group-offset': 0, 'release-groups': page };
  });
  const groupOut = await MusicBrainz.career(ID.artist2, groupMock.request);
  assert.equal(groupOut.birthYear, null);
  assert.equal(groupOut.groups.length, 100);
  assert.equal(groupMock.calls.length, 2);

  // Invalid artistIds must never call request
  const { request: neverCall, calls } = makeMockRequest(() => {
    throw new Error('must not be called');
  });
  for (const badId of [
    '',
    null,
    undefined,
    42,
    '../recording',
    '11111111-1111-4111-8111-111111111111/extra',
    '11111111-1111-4111-8111-111111111111?x=1',
    '11111111-1111-4111-8111-11111111111g',
    ` ${ID.artist1} `
  ]) {
    assert.equal(await MusicBrainz.career(badId, neverCall), null);
  }
  assert.equal(calls.length, 0);
});

test('errors thrown/rejected by request are never swallowed in album or career', async () => {
  const { MusicBrainz } = loadLibrary();
  const netErr = new Error('upstream-503');
  const syncErr = new Error('sync-abort');

  // album: recording search rejects
  await assert.rejects(
    () => MusicBrainz.album({ title: 'Drift', artist: 'Mira Kestrel', album: '', duration: 200 }, async () => { throw netErr; }),
    (e) => e === netErr
  );

  // album: recording search throws synchronously
  await assert.rejects(
    () => MusicBrainz.album({ title: 'Drift', artist: 'Mira Kestrel', album: '', duration: 200 }, () => { throw syncErr; }),
    (e) => e === syncErr
  );

  // album: release lookup rejects
  await assert.rejects(
    () => MusicBrainz.album({ title: 'Drift', artist: 'Mira Kestrel', album: '', duration: 200 }, async (path) => {
      if (path === 'recording') {
        return {
          count: 1,
          offset: 0,
          recordings: [{
            id: ID.rec1,
            title: 'Drift',
            length: 200000,
            'artist-credit': [credit('Mira Kestrel', ID.artist1)],
            releases: [{ id: ID.rel1, title: 'Orbit', status: 'Official', 'release-group': { id: ID.rg1, title: 'Orbit' } }]
          }]
        };
      }
      throw netErr;
    }),
    (e) => e === netErr
  );

  // career: artist lookup rejects
  await assert.rejects(
    () => MusicBrainz.career(ID.artist1, async () => { throw netErr; }),
    (e) => e === netErr
  );

  // career: page 2 browse rejects
  await assert.rejects(
    () => MusicBrainz.career(ID.artist1, async (path, params) => {
      if (path === `artist/${ID.artist1}`) return { id: ID.artist1, type: 'Person', 'life-span': { begin: '1980' } };
      if (params.offset === 0) {
        return {
          'release-group-count': 150,
          'release-group-offset': 0,
          'release-groups': Array.from({ length: 100 }, (_, i) => ({ id: makeUuid(i + 1), title: `A${i}`, 'primary-type': 'Album' }))
        };
      }
      throw netErr;
    }),
    (e) => e === netErr
  );
});
