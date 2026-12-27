// Docked side panel only. Selecting Signal, hiding the panel, changing track or
// turning off the switch disconnects the port and invalidates its pending reply.
(() => {
  if (location.search !== '?panel=1') return;
  const byId = id => document.getElementById(id);
  const switcher = byId('lookup-enabled');
  const bar = byId('release-tabs');
  const tabs = [...bar.children];
  const views = tabs.map(t => byId(t.getAttribute('aria-controls')));
  const [signal, album, artist] = views;
  const status = byId('lookup-status');
  const preference = 'musicBrainzEnabled';
  let view = signal, port = null, key = '', track = null, progress = 0;
  let release = null, selectedArtist = null, activeLine = null;

  function elem(tag, text, className) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (className) el.className = className;
    return el;
  }

  function stop() {
    port?.disconnect();
    port = null;
    status.replaceChildren();
  }

  function failure(reason) {
    const messages = {
      missing: 'Play a TIDAL track with an artist and duration to see releases.',
      uncertain: 'No sure match. The artist, track and duration must agree.',
      disabled: 'Turn on MusicBrainz in Signal to see releases.',
      busy: 'MusicBrainz is busy. Try again in a minute.',
      unavailable: 'MusicBrainz is unavailable.'
    };
    status.textContent = messages[reason] || messages.unavailable;
    if (reason === 'unavailable' || reason === 'busy') {
      const retry = elem('button', 'Retry', 'link');
      retry.onclick = () => { tabs[views.indexOf(view)].focus(); load(); };
      status.append(' ', retry);
    }
  }

  function ask(artistId, done) {
    const pending = chrome.runtime.connect({ name: 'releases' });
    port = pending;
    status.textContent = artistId ? 'Loading releases…' : 'Checking the album…';
    pending.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (pending !== port) return;
      port = null;
      failure('unavailable');
    });
    pending.onMessage.addListener(reply => {
      if (pending !== port) return;
      stop();
      if (reply.status !== 'ok') return failure(reply.status);
      done(reply);
    });
    pending.postMessage({ track, artistId });
  }

  function load() {
    stop();
    if (view === signal || !switcher.checked || document.hidden) return;
    if (!track) return failure('missing');
    if (!release) {
      ask(null, reply => {
        release = reply.release;
        selectedArtist = release.artists[0]?.id;
        load();
      });
    } else if (view === album) {
      showAlbum();
    } else if (selectedArtist) {
      showArtists();
      ask(selectedArtist, reply => reply.career ? drawGauge(reply.career) : failure('unavailable'));
    } else failure('uncertain');
  }

  function update(info) {
    const next = document.hidden ? null : info?.lookupTrack || null;
    const nextKey = JSON.stringify(next);
    progress = next ? Math.max(0, Math.min(1, (info.currentTime || 0) / next.duration)) : 0;
    if (nextKey === key) {
      if (activeLine) activeLine.style.transform = 'scaleX(' + progress + ')';
      return;
    }
    if (album.contains(document.activeElement) || artist.contains(document.activeElement)) tabs[views.indexOf(view)].focus();
    key = nextKey;
    track = next;
    release = selectedArtist = activeLine = null;
    album.replaceChildren();
    artist.replaceChildren();
    load();
  }
  globalThis.releasePanel = { update };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { stop(); update(null); }
    // The first fresh player poll resumes the lookup.
  });
  window.addEventListener('pagehide', stop);

  function choose(i) {
    view = views[i];
    for (const [index, tab] of tabs.entries()) {
      tab.setAttribute('aria-selected', String(index === i));
      tab.tabIndex = index === i ? 0 : -1;
      views[index].hidden = index !== i;
    }
    load();
  }
  for (const [i, tab] of tabs.entries()) {
    tab.onclick = () => choose(i);
    tab.onkeydown = e => {
      const next = { ArrowLeft: (i + 2) % 3, ArrowRight: (i + 1) % 3, Home: 0, End: 2 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      tabs[next].focus();
      choose(next);
    };
  }

  function enable(on) {
    const restore = !on && (bar.contains(document.activeElement) || view.contains(document.activeElement));
    switcher.checked = on;
    bar.hidden = !on;
    if (on) {
      signal.setAttribute('role', 'tabpanel');
      signal.setAttribute('aria-labelledby', 'tab-signal');
    } else {
      signal.removeAttribute('role');
      signal.removeAttribute('aria-labelledby');
      choose(0);
      release = selectedArtist = activeLine = null;
      album.replaceChildren();
      artist.replaceChildren();
    }
    switcher.disabled = false;
    if (restore) switcher.focus();
  }
  switcher.onchange = async () => {
    const on = switcher.checked;
    try {
      await chrome.storage.local.set({ [preference]: on });
    } catch {
      enable(!on);
      status.textContent = 'Could not save the lookup setting. Try again.';
    }
  };
  let changed = false;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[preference]) {
      changed = true;
      enable(changes[preference].newValue === true);
    }
  });
  chrome.storage.local.get(preference).then(data => {
    if (!changed) enable(data[preference] === true);
  }).catch(() => { status.textContent = 'Lookup settings unavailable.'; });

  function showAlbum() {
    if (album.childElementCount) return;
    const list = elem('ol', null, 'release-tracks');
    release.tracks.forEach(({ title, seconds }, i) => {
      const row = elem('li');
      const current = i === release.index;
      row.append(elem('span', current ? '▸' : i + 1), elem('span', title),
        elem('span', seconds > 0 ? formatTime(Math.round(seconds)) : '—'));
      if (current) {
        row.setAttribute('aria-current', 'true');
        activeLine = elem('i');
        activeLine.style.transform = 'scaleX(' + progress + ')';
        row.append(activeLine);
      }
      list.append(row);
    });
    const credit = release.artists.map(a => a.name).join(', ');
    album.append(elem('h2', release.title), elem('p', [credit, release.year].filter(Boolean).join(' · ')),
      list, elem('p', 'Track ' + (release.index + 1) + ' of ' + release.tracks.length + ' · MusicBrainz'));
    const row = list.children[release.index];
    if (row) list.scrollTop = row.offsetTop - list.clientHeight / 2 + row.offsetHeight / 2;
  }

  function showArtists() {
    if (!artist.firstChild) {
      const chips = elem('div', null, 'release-credits');
      for (const { name, id } of release.artists) {
        const chip = elem('button', name);
        chip.onclick = () => {
          if (selectedArtist === id) return;
          selectedArtist = id;
          load();
        };
        chips.append(chip);
      }
      artist.append(chips, elem('div'));
    }
    release.artists.forEach(({ id }, i) => artist.firstChild.children[i].setAttribute('aria-pressed', String(id === selectedArtist)));
    artist.lastChild.replaceChildren();
  }

  // A single keyboard stop walks every credit, even coincident dots and
  // undated releases. Only dated releases get a position on the timeline.
  function drawGauge({ groups, birthYear, deathYear }) {
    const mount = artist.lastChild;
    if (!groups.length) { mount.textContent = 'No credited releases found.'; return; }
    const lanes = ['Albums', 'Soundtracks', 'Live & compilations', 'Singles & EPs'];
    const marks = groups.map(group => {
      const [year, month, day] = group.date.split('-').map(Number);
      const time = year ? year + ((month || 7) - 1 + ((day || 1) - 1) / 31) / 12 : Infinity;
      return { ...group, year, time };
    }).sort((a, b) => a.time - b.time);
    const dated = marks.filter(m => m.year);
    const first = dated[0]?.year;
    const last = Math.max(new Date().getFullYear(), dated.at(-1)?.year || 0);
    const position = t => 100 * (t - first) / (last + 1 - first);
    // Year precision can't order a death and a release within the same year.
    const age = year => birthYear && year >= birthYear && (!deathYear || year < deathYear)
      ? 'age ~' + (year - birthYear) : '';
    const graph = elem('div', null, 'career-graph');
    graph.tabIndex = 0;
    graph.setAttribute('role', 'slider');
    graph.setAttribute('aria-label', 'Artist releases by date');
    graph.setAttribute('aria-valuemin', '1');
    graph.setAttribute('aria-valuemax', String(marks.length));
    const readout = elem('div', null, 'release-readout');
    const current = marks.find(m => m.id === release.groupId);
    const rows = lanes.map((label, lane) => {
      const row = elem('div', null, 'career-lane');
      const items = marks.filter(m => m.lane === lane);
      row.append(elem('span', label), elem('b', items.length));
      const line = elem('div', null, 'career-line');
      for (const mark of items) {
        if (!mark.year) continue;
        const dot = elem('i');
        dot.style.left = position(mark.time) + '%';
        mark.dot = dot;
        if (mark === current) {
          dot.className = 'is-current';
          dot.style.setProperty('--guide', (3 - lane) * 29 + 12 + 'px');
        }
        line.append(dot);
      }
      row.append(line);
      graph.append(row);
      return row;
    });
    if (first) {
      const axis = elem('div', null, 'career-axis');
      const step = Math.max(10, Math.ceil((last + 1 - first) / 60) * 10);
      for (let yr = Math.ceil(first / step) * step; yr <= last; yr += step) {
        const pct = position(yr);
        if (pct < 8 || pct > 92) continue;
        const tick = elem('span', yr);
        if (age(yr)) tick.append(elem('small', age(yr)));
        tick.style.left = pct + '%';
        axis.append(tick);
      }
      if (axis.childElementCount) graph.append(axis);
      const ends = elem('div', null, 'career-ends');
      for (const yr of [first, last]) ends.append(elem('span', [yr, age(yr)].filter(Boolean).join(' · ')));
      graph.append(ends);
    }
    const missing = marks.length - dated.length;
    const note = [marks.length + (marks.length === 1 ? ' release' : ' releases'), missing ? missing + ' undated' : '', 'MusicBrainz'];
    mount.append(graph, readout, elem('p', note.filter(Boolean).join(' · ')));
    let selection;
    function inspect(mark) {
      if (!mark || selection === mark) return;
      selection?.dot?.classList.remove('inspected');
      selection = mark;
      mark.dot?.classList.add('inspected');
      const label = [mark.title, mark.year || 'Undated', age(mark.year), mark === current ? 'On now' : ''].filter(Boolean);
      readout.textContent = label.join(' · ');
      readout.title = mark.date || 'Undated';
      graph.setAttribute('aria-valuenow', String(marks.indexOf(mark) + 1));
      graph.setAttribute('aria-valuetext', [readout.textContent, lanes[mark.lane]].join(' · '));
    }
    inspect(current || marks[0]);
    graph.onkeydown = e => {
      const i = marks.indexOf(selection);
      const next = { ArrowLeft: i - 1, ArrowDown: i - 1, ArrowRight: i + 1, ArrowUp: i + 1,
        Home: 0, End: marks.length - 1, PageUp: i + 10, PageDown: i - 10 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      inspect(marks[Math.max(0, Math.min(marks.length - 1, next))]);
    };
    function point(e) {
      const lane = rows.findIndex(row => {
        const box = row.getBoundingClientRect();
        return e.clientY >= box.top && e.clientY < box.bottom;
      });
      if (lane < 0) return;
      const box = rows[lane].lastChild.getBoundingClientRect();
      const t = first + (e.clientX - box.left) / box.width * (last + 1 - first);
      const candidates = dated.filter(m => m.lane === lane);
      const nearest = candidates.reduce((a, b) => !a || Math.abs(b.time - t) < Math.abs(a.time - t) ? b : a, null);
      if (!nearest) return;
      const ties = candidates.filter(m => m.time === nearest.time);
      inspect(ties[(ties.indexOf(selection) + (e.type === 'pointerdown' ? 1 : 0)) % ties.length] || nearest);
    }
    graph.onpointerdown = e => { graph.setPointerCapture(e.pointerId); point(e); };
    graph.onpointermove = e => { if (graph.hasPointerCapture(e.pointerId)) point(e); };
  }
})();
