// content.js - Reads Tidal's bottom player bar (or any tab's media element) and runs the
// transport commands the popup sends. No UI is injected into the page.

(function() {
  if (window.__TIDAL_MINIPLAYER_INJECTED__) return;
  window.__TIDAL_MINIPLAYER_INJECTED__ = true;

  const host = window.location.hostname;
  const isTidal = host === 'tidal.com' || host.endsWith('.tidal.com');
  let currentTrackInfo = null;

  // The speed control went away in 1.4.0 (pitch is shifted in the DSP graph now). A Tidal tab left at
  // another rate by an older copy of this script goes back to normal speed.
  if (isTidal) document.querySelectorAll('audio, video').forEach((m) => { if (m.playbackRate !== 1) m.playbackRate = 1; });

  // 1. Track info
  function getTrackInfo() {
    if (!isTidal) {
      const media = pickMedia();
      return {
        title: document.title || 'Web Audio',
        artist: window.location.hostname,
        artwork: '',
        isPlaying: media ? !media.paused : true,
        currentTime: media ? media.currentTime : 0,
        duration: media ? media.duration : 0,
        playbackRate: media ? media.playbackRate : 1,
        mediaSrc: media ? media.currentSrc || media.src || '' : '',
        favoriteFound: false,
        isFavorite: false
      };
    }

    // Strictly scoped to the bottom footer / transport controls
    const footer = getFooterPlayerElement() || document;
    const titleEl = footer.querySelector('[data-test="footer-track-title"], [data-test="track-title"], .track-title, a[href^="/album/"][class*="title"]') || document.querySelector('[data-test="footer-track-title"]');
    const artistEl = footer.querySelector('[data-test="track-artist"], .artist-link, a[href^="/artist/"]') || document.querySelector('#footerPlayer .artist-link');
    const playBtn = getPlayPauseButton();

    let title = titleEl ? titleEl.textContent.trim() : 'No Track Playing';
    let artist = artistEl ? artistEl.textContent.trim() : 'Tidal';
    let artwork = bestArtwork(footer);
    let isPlaying = playBtn ? (playBtn.getAttribute('data-test') === 'pause' || (playBtn.getAttribute('aria-label') || '').toLowerCase().includes('pause')) : false;

    if (navigator.mediaSession && navigator.mediaSession.metadata) {
      const meta = navigator.mediaSession.metadata;
      if (meta.title && (title === 'No Track Playing' || !title)) title = meta.title;
      if (meta.artist && (artist === 'Tidal' || !artist)) artist = meta.artist;
    }
    if (navigator.mediaSession && navigator.mediaSession.playbackState) {
      if (navigator.mediaSession.playbackState === 'playing') isPlaying = true;
      else if (navigator.mediaSession.playbackState === 'paused' && !playBtn) isPlaying = false;
    }

    let currentTime = 0;
    let duration = 0;

    // The media element gives accurate time; the footer's time labels are the fallback.
    const media = pickMedia();
    if (media && !isNaN(media.duration) && media.duration > 0) {
      currentTime = media.currentTime || 0;
      duration = media.duration || 0;
    }
    const allTimes = footer.querySelectorAll('time, [data-test="current-time"], [data-test="duration"], .current-time, .duration');
    if (allTimes.length >= 2) {
      const curVal = parseTimeToSeconds(allTimes[0].textContent.trim());
      const durVal = parseTimeToSeconds(allTimes[allTimes.length - 1].textContent.trim());
      if (durVal > 0 && (!duration || duration <= 0)) duration = durVal;
      if (curVal >= 0 && (!media || Math.abs(currentTime - curVal) > 2)) currentTime = curVal;
    } else if (allTimes.length === 1 && (!duration || duration <= 0)) {
      duration = parseTimeToSeconds(allTimes[0].textContent.trim());
    }
    // A narrow Tidal page drops its time labels: ask the page itself (page-bridge.js).
    if (!(duration > 0) || allTimes.length < 2) {
      const s = bridge('state');
      if (s && s.duration > 0) { duration = s.duration; currentTime = s.currentTime; }
    }

    const favBtn = getFavoriteButton();
    currentTrackInfo = {
      title, artist, artwork, isPlaying, currentTime, duration,
      lookupTrack: lookupMetadata(footer, titleEl, artistEl, duration),
      trackUrl: titleEl ? titleEl.href || titleEl.closest('a[href]')?.href || '' : '',
      mediaSrc: media ? media.currentSrc || media.src || '' : '',
      favoriteFound: !!favBtn,
      isFavorite: isTrackFavorited(favBtn)
    };
    return currentTrackInfo;
  }

  // Never search generic page fallbacks. Require a player-scoped title and
  // credits or a complete Media Session record, without mixing the two.
  function lookupMetadata(footer, titleEl, artistEl, duration) {
    if (!Number.isFinite(duration) || duration <= 0) return null;
    const meta = navigator.mediaSession?.metadata;
    const player = footer !== document && (footer.matches('#footerPlayer, [data-test="footer-player"]')
      || footer.querySelector('[data-test="playback-controls"]'));
    let title = meta?.title?.trim(), artist = meta?.artist?.trim(), album = meta?.album?.trim();
    if (player && titleEl && artistEl && footer.contains(titleEl) && footer.contains(artistEl)) {
      title = titleEl.textContent.trim();
      artist = artistEl.textContent.trim();
      const names = [...footer.querySelectorAll('a[href^="/artist/"]')]
        .map(link => link.textContent.trim()).filter(Boolean);
      const same = meta?.title === title && meta.artist?.includes(artist);
      if (names.length > 1) artist = [...new Set(names)].join(', ');
      else if (same) artist = meta.artist;
      album = footer.querySelector('[data-test="track-album"], [data-test="footer-album-title"]')?.textContent.trim()
        || (same ? meta.album : '');
    }
    if (!title || !artist || title === 'No Track Playing' || artist === 'Tidal') return null;
    return { title, artist, album: album || '', duration: Math.round(duration) };
  }

  // The largest cover available: the biggest mediaSession artwork, else the biggest srcset candidate,
  // else the player bar's image. Tidal's image URLs carry the size, so the thumbnail is upgraded to 1280.
  function upgradeTidalImage(url) {
    return url.replace(/\/(\d{2,4})x(\d{2,4})(\.[a-z]+)(\?.*)?$/i, (m, w, h, ext, q) => `/1280x1280${ext}${q || ''}`);
  }

  function bestArtwork(footer) {
    const ms = navigator.mediaSession && navigator.mediaSession.metadata && navigator.mediaSession.metadata.artwork;
    if (ms && ms.length) {
      let best = null, bestPx = -1;
      for (const a of ms) {
        const m = /(\d+)x(\d+)/.exec(a.sizes || '');
        const px = m ? parseInt(m[1], 10) : 0;
        if (a.src && px > bestPx) { best = a; bestPx = px; }
      }
      if (best) return upgradeTidalImage(best.src);
    }
    const img = footer && footer.querySelector('img[data-test="current-media-imagery"], .media-imagery img, figure[data-test="imagery"] img, img');
    if (!img) return '';
    const srcset = img.getAttribute('srcset');
    if (srcset) {
      let best = '', bw = -1;
      for (const cand of srcset.split(',')) {
        const [u, d] = cand.trim().split(/\s+/);
        const w = parseFloat(d) || 0;
        if (u && w > bw) { best = u; bw = w; }
      }
      if (best) return upgradeTidalImage(best);
    }
    return upgradeTidalImage(img.currentSrc || img.src || '');
  }

  function parseTimeToSeconds(tStr) {
    if (!tStr) return 0;
    const parts = tStr.split(':').map(Number);
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return 0;
  }

  // 2. Scoped transport queries
  function getFooterPlayerElement() {
    return document.querySelector('#footerPlayer, [data-test="footer-player"], footer');
  }

  function getPlaybackControlsElement() {
    return document.querySelector('[data-test="playback-controls"], #footerPlayer [data-test="playback-controls"], footer [data-test="playback-controls"]');
  }

  function getPlayPauseButton() {
    const sel = 'button[data-test="play"], button[data-test="pause"], button[aria-label="Play"], button[aria-label="Pause"], button[data-type="button__play"]';
    const controls = getPlaybackControlsElement();
    if (controls) {
      const btn = controls.querySelector(sel);
      if (btn) return btn;
    }
    const footer = getFooterPlayerElement();
    if (footer) {
      const btn = footer.querySelector(sel);
      if (btn) return btn;
    }
    return document.querySelector('#footerPlayer button, [data-test="footer-player"] button');
  }

  function getPrevButton() {
    const controls = getPlaybackControlsElement() || getFooterPlayerElement() || document;
    return controls.querySelector('button[data-test="previous"], button[aria-label="Previous"], button[aria-label="Previous track"]');
  }

  function getNextButton() {
    const controls = getPlaybackControlsElement() || getFooterPlayerElement() || document;
    return controls.querySelector('button[data-test="next"], button[aria-label="Next"], button[aria-label="Next track"]');
  }

  // Tidal's "My Collection" heart in the footer. Only the footer is searched, never playlist cards.
  function getFavoriteButton() {
    const footer = getFooterPlayerElement();
    if (!footer) return null;
    return footer.querySelector(
      'button[data-test*="favorite" i], button[data-test*="favourite" i], button[data-test="heart"], ' +
      'button[aria-label*="collection" i], button[aria-label*="favorite" i], button[aria-label*="favourite" i], button[aria-label*="like" i]'
    );
  }

  function isTrackFavorited(favBtn) {
    if (!favBtn) return false;
    if (favBtn.getAttribute('aria-checked') === 'true' || favBtn.getAttribute('aria-pressed') === 'true') return true;
    if (favBtn.classList.contains('active')) return true;
    const label = (favBtn.getAttribute('aria-label') || favBtn.getAttribute('title') || '').toLowerCase();
    if (label.includes('remove from') || label.includes('unfavorite') || label.includes('unlike')) return true;
    const svg = favBtn.querySelector('svg');
    if (svg) {
      const fill = svg.getAttribute('fill') || window.getComputedStyle(svg).fill;
      if (fill && fill !== 'none' && fill !== 'transparent' && !fill.includes('rgba(0, 0, 0, 0)')) return true;
      const path = svg.querySelector('path');
      if (path) {
        const pFill = path.getAttribute('fill');
        if (pFill && pFill !== 'none' && pFill !== 'transparent') return true;
      }
    }
    return false;
  }

  // 3. Commands
  function togglePlayPause() {
    const playBtn = getPlayPauseButton();
    if (playBtn) {
      playBtn.click();
    } else {
      const media = pickMedia();
      if (media) {
        if (media.paused) media.play();
        else media.pause();
      }
    }
    setTimeout(getTrackInfo, 100);
  }

  function prevTrack() {
    const btn = getPrevButton();
    if (btn) btn.click();
    setTimeout(getTrackInfo, 250);
  }

  // `orEnd` (a forward jump that reaches the end): if no Next takes, play the track out to its end.
  // A disabled Next is the end of the queue: then Tidal's next-track handler is not tried either.
  async function nextTrack(orEnd = false) {
    const btn = getNextButton();
    const disabled = !!btn && (btn.disabled || btn.getAttribute('aria-disabled') === 'true');
    const course = startCourse();
    const advanced = (now) => trackChanged(course, now)
      || now.currentTime < Math.min(3, course.from); // an observed restart, even near the start
    let route = false;
    if (btn && !disabled) { btn.click(); route = 'button'; }
    else if (!btn && isTidal) route = (bridge('next') || {}).next || false; // a narrow page without the button
    // Never follow a clicked Next button with another attempt: a slow Next could otherwise skip twice.
    // Keep the existing no-button session -> track-end fallback, but only after a confirmed timeout.
    if (route) {
      const outcome = await watch(advanced, course, 15);
      if (outcome === 'done') return { status: 'confirmed', next: route };
      if (outcome !== 'timeout') return { status: 'cancelled', next: false };
      if (route === 'button' || !orEnd) return { status: 'exhausted', next: false, reason: 'next' };
    }
    if (orEnd && course.seq === transportSeq) {
      const info = getTrackInfo();
      // Playing: land just before the end and let it play out. Paused: the very end, so the track ends now.
      if (info.duration > 0) {
        const result = await seekAudio(info.isPlaying ? info.duration - 0.25 : info.duration, course);
        return { ...result, next: result.status === 'confirmed' ? 'end' : false };
      }
    }
    return { status: 'exhausted', next: false, reason: 'next' };
  }

  // Tidal moves playback a moment after it is asked, if at all. `watch` checks every 200 ms (6 times: 1.2 s),
  // whether `done` has happened. It stops early, leaving everything as it is, when a newer command came in,
  // the track changed, or the time left its old course without reaching the goal (someone else moved it,
  // for instance in Tidal itself). Only 'timeout' means the request demonstrably did nothing.
  function trackChanged(course, now) {
    return now.title !== course.title || now.artist !== course.artist
      || (course.trackUrl && now.trackUrl && now.trackUrl !== course.trackUrl)
      || (course.mediaSrc && now.mediaSrc && now.mediaSrc !== course.mediaSrc);
  }

  function startCourse() {
    const now = getTrackInfo();
    return { from: now.currentTime || 0, playing: !!now.isPlaying, title: now.title, artist: now.artist, rate: now.playbackRate || 1,
      trackUrl: now.trackUrl, mediaSrc: now.mediaSrc, seq: transportSeq, t0: performance.now() };
  }

  async function watch(done, course, steps = 6, read = getTrackInfo) {
    for (let i = 0; i < steps; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (course.seq !== transportSeq) return 'stale';
      const now = read();
      if (done(now)) return 'done';
      if (trackChanged(course, now)) return 'stale';
      const expected = course.from + (course.playing ? course.rate * (performance.now() - course.t0) / 1000 : 0);
      if (Math.abs(now.currentTime - expected) > 3) return 'moved';
    }
    return 'timeout';
  }

  // Tidal's page-world helper (page-bridge.js) answers synchronously while the request event is dispatched.
  // Only strings cross between the worlds; only the reply carrying this request's id counts. null when the
  // helper is not there (other sites, or a Tidal tab opened before 1.5.3).
  let bridgeSeq = 0;
  let transportSeq = 0; // counts the commands that move playback, so a pending seek check never acts on a newer one
  function bridge(op, args = {}) {
    const id = `${Date.now()}-${++bridgeSeq}`;
    let reply = null;
    const onReply = (e) => {
      try { const m = JSON.parse(e.detail); if (m && m.id === id) reply = m.reply; } catch (_) { /* not ours */ }
    };
    document.addEventListener('tme-bridge-reply', onReply);
    try {
      document.dispatchEvent(new CustomEvent('tme-bridge-request', { detail: JSON.stringify({ id, op, ...args }) }));
    } finally {
      document.removeEventListener('tme-bridge-reply', onReply);
    }
    return reply;
  }

  // Clicks Tidal's own heart. Reports honestly when it cannot be found.
  function toggleFavorite() {
    const favBtn = getFavoriteButton();
    if (!favBtn) return Promise.resolve({ found: false, isFavorite: false });
    favBtn.click();
    return new Promise((resolve) => {
      setTimeout(() => {
        const again = getFavoriteButton();
        resolve({ found: true, isFavorite: isTrackFavorited(again || favBtn) });
      }, 250);
    });
  }

  // Seek: a reachable media element first; otherwise, on Tidal, one route after another until one takes:
  // the page's own seek bar in the footer (verified on real Tidal), then through page-bridge.js Tidal's own
  // seek handler, then its player element. A route is left for the next only when `watch` shows it did
  // nothing; anything else (done, a newer command, another change) ends the attempt. The target is
  // absolute, so a later route never jumps twice. Only a confirmed route reports a seek; cancellation
  // leaves the user's newer action alone, while exhaustion explains which capability was missing.
  async function seekAudio(targetSecs, course = null) {
    if (!Number.isFinite(targetSecs)) return { status: 'exhausted', seeked: false, reason: 'seek' };
    course = course || startCourse();
    const media = pickMedia();
    const reachable = media && isFinite(media.duration) && media.duration > 0;
    const duration = reachable ? media.duration : getTrackInfo().duration;
    if (duration > 0) targetSecs = Math.max(0, Math.min(duration, targetSecs));
    const goal = seekGoal = { target: targetSecs, course, media };
    try {
      return await seekByRoutes(targetSecs, course, media, reachable);
    } finally {
      if (seekGoal === goal) seekGoal = null;
    }
  }

  async function seekByRoutes(targetSecs, course, media, reachable) {
    const distance = Math.abs(targetSecs - course.from);
    let drivenAt = course.t0;
    const reached = (now) => {
      const expected = course.from + (course.playing ? course.rate * (performance.now() - course.t0) / 1000 : 0);
      // A successful seek can resume playing before the first sample; allow only time since this route.
      const played = course.playing ? course.rate * (performance.now() - drivenAt) / 1000 : 0;
      const tolerance = Math.min(3, Math.max(0.05, distance / 2));
      return !trackChanged(course, now) && now.currentTime > targetSecs - tolerance
        && now.currentTime < targetSecs + played + tolerance
        && (course.from - targetSecs < 1 || now.currentTime < course.from)
        && Math.abs(now.currentTime - expected) >= Math.min(0.5, distance / 2);
    };
    let helper = false;
    for (const route of ['media', 'bar', ...(isTidal ? ['session', 'element'] : [])]) {
      drivenAt = performance.now();
      let took = false;
      if (route === 'media') {
        if (!reachable) continue;
        try { media.currentTime = targetSecs; took = 'media'; } catch (_) { /* try the existing fallback routes */ }
      } else if (route === 'bar') took = seekWithBar(targetSecs);
      else {
        const reply = bridge('seek', { time: targetSecs, route });
        if (!reply) break; // no helper in this tab
        helper = helper || 'empty';
        took = reply.seeked;
      }
      if (!took) continue;
      if (route === 'session' || route === 'element') helper = 'used';
      // Read the reachable element itself: footer labels can lag its seek.
      const read = route === 'media' ? () => ({ ...getTrackInfo(), currentTime: media.currentTime }) : getTrackInfo;
      const outcome = await watch(reached, course, 6, read);
      if (outcome === 'done') return { status: 'confirmed', seeked: took, bridge: helper };
      if (outcome !== 'timeout') return { status: 'cancelled', seeked: false, bridge: helper };
    }
    return { status: 'exhausted', seeked: false, bridge: helper,
      reason: isTidal && !reachable && helper !== 'used' ? 'helper' : 'seek' };
  }

  // Where a jump of `delta` seconds goes (1.5.14): from where playback is at this moment. The screen knows only the position
  // of its last look, up to a second old: at 2x that is up to 2 s of film, so "+30 s" landed 28 to 30 s ahead. While an
  // earlier jump has not landed yet, its goal is the start, so two quick +30 s taps move 60 s. A jump never lands past the
  // end: just before it, so the track or film plays out.
  let seekGoal = null;
  function jumpTarget(delta) {
    const media = pickMedia();
    const reachable = media && isFinite(media.duration) && media.duration > 0;
    const info = getTrackInfo();
    const duration = reachable ? media.duration : info.duration;
    const now = (reachable ? media.currentTime : info.currentTime) || 0;
    if (seekGoal && (seekGoal.media !== media || trackChanged(seekGoal.course, info))) seekGoal = null;
    const from = seekGoal && Math.abs(now - seekGoal.target) > 3 ? seekGoal.target : now;
    return Math.max(0, Math.min(duration > 0 ? duration - 0.25 : Infinity, from + delta));
  }

  // The page's media element that is really playing (1.5.13). A page can hold several: a muted, paused preview or ad
  // video placed before the real player used to take the seek, and its own clock then "confirmed" a jump the music
  // never made. Playing beats paused, audible beats muted, then one with a source and a length, then one already
  // under way; ties keep page order.
  function pickMedia() {
    let all = document.querySelectorAll ? Array.from(document.querySelectorAll('audio, video')) : [];
    if (!all.length && !isTidal) all = shadowMedia();
    if (all.length < 2) return all[0] || document.querySelector('audio, video');
    let best = null, bestScore = -1;
    for (const m of all) {
      const playing = !m.paused && !m.ended;
      const audible = !m.muted && m.volume > 0;
      const score = (playing && audible ? 16 : audible ? 8 : playing ? 4 : 0)
        + (isFinite(m.duration) && m.duration > 0 && (m.currentSrc || m.src) ? 2 : 0) + (m.currentTime > 0 ? 1 : 0);
      if (score > bestScore) { best = m; bestScore = score; }
    }
    return best;
  }

  // A player built as a web component keeps its <video> in an open shadow root, where querySelectorAll does not look
  // (1.5.14): the film was seen as a film, but Play and the jumps did nothing there.
  function shadowMedia(root = document, out = []) {
    if (!root.querySelectorAll) return out;
    for (const el of root.querySelectorAll('*')) {
      if (!el.shadowRoot) continue;
      out.push(...el.shadowRoot.querySelectorAll('audio, video'));
      shadowMedia(el.shadowRoot, out);
    }
    return out;
  }

  // Which of the footer's sliders is the timeline (1.5.13). Tidal's footer also has a volume slider; moving that one
  // would change the loudness and leave the position where it was. A slider whose own names (or its two nearest
  // ancestors') say volume is never used; one that says progress, seek, scrub or time is preferred; otherwise the first.
  const VOLUME_WORDS = /volume|\bvol\b|loudness|mute/i;
  const PROGRESS_WORDS = /progress|seek|scrub|timeline|position|elapsed|duration|\btime\b/i;
  function sliderWords(el, levels) {
    let words = '';
    for (let e = el, i = 0; e && e.getAttribute && i <= levels; e = e.parentElement, i++) {
      for (const a of ['id', 'class', 'data-test', 'aria-label', 'name', 'title']) words += ' ' + (e.getAttribute(a) || '');
      const lby = e.getAttribute('aria-labelledby');
      if (lby && document.getElementById) {
        for (const id of lby.trim().split(/\s+/)) {
          const ref = id && document.getElementById(id);
          if (ref && ref.textContent) words += ' ' + ref.textContent;
        }
      }
    }
    return words;
  }
  function pickTimeline(list, requireProgress = false) {
    let first = null;
    for (const el of list) {
      if (VOLUME_WORDS.test(sliderWords(el, 2))) continue;
      if (PROGRESS_WORDS.test(sliderWords(el, 1))) return el;
      if (!first) first = el;
    }
    return requireProgress ? null : first;
  }

  function seekWithBar(targetSecs) {
    const footer = getFooterPlayerElement();
    const duration = (currentTrackInfo || getTrackInfo()).duration;
    if (!footer || !(duration > 0)) return false;
    const frac = Math.max(0, Math.min(1, targetSecs / duration));

    const ranges = footer.querySelectorAll('input[type="range"]');
    const customs = footer.querySelectorAll('[data-test*="progress" i], [role="slider"], [class*="progress" i], [class*="seek" i]');
    const applyRange = (range) => {
      const min = parseFloat(range.min || '0'), max = parseFloat(range.max || '100');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(range, String(min + frac * (max - min)));
      range.dispatchEvent(new Event('input', { bubbles: true }));
      range.dispatchEvent(new Event('change', { bubbles: true }));
      return 'range';
    };

    // Prefer an explicitly progress-labelled native range, then an explicitly labelled custom bar, then unlabelled range.
    const namedRange = pickTimeline(ranges, true);
    if (namedRange) return applyRange(namedRange);
    const namedBar = pickTimeline(customs, true);
    const fallbackRange = !namedBar ? pickTimeline(ranges, false) : null;
    if (fallbackRange) return applyRange(fallbackRange);

    // A custom slider: click it at the right spot
    const bar = namedBar || pickTimeline(customs, false);
    if (bar) {
      const r = bar.getBoundingClientRect();
      if (r.width > 0) {
        const x = r.left + frac * r.width, y = r.top + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        const el = hit && bar.contains(hit) ? hit : bar;
        const init = (down) => ({ bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, buttons: down ? 1 : 0, pointerId: 1, isPrimary: true, pointerType: 'mouse' });
        el.dispatchEvent(new PointerEvent('pointerdown', init(true)));
        el.dispatchEvent(new MouseEvent('mousedown', init(true)));
        el.dispatchEvent(new PointerEvent('pointerup', init(false)));
        el.dispatchEvent(new MouseEvent('mouseup', init(false)));
        el.dispatchEvent(new MouseEvent('click', init(false)));
        return 'bar';
      }
    }
    return false;
  }

  function setMediaVolume(vol) {
    const clamped = Math.max(0, Math.min(1, vol));
    document.querySelectorAll('audio, video').forEach(m => { m.volume = clamped; });
  }

  // Movie mode (1.5.5): is this tab showing a real picture? Audio-only pages, including a <video> whose
  // stream has no frames, stay on the large device buffer. document.hidden is ignored so a background tab
  // that is actually showing video still counts.
  //
  // The page is watched only while the worker asks about it, which it does every 1.5 s for the one tab the EQ is on
  // (1.5.14). This script runs on every site, and it used to walk the whole document on every change of every one of them,
  // EQ on or off: about a fifth of a second of work per second on a page of 10,000 elements that keeps changing (measured).
  const WATCH_MS = 5000; // without a question for this long, the watch ends
  const SHADOW_RESCAN_MS = 10000; // throttled fallback for late attachShadow() without DOM insertion
  let watchUntil = 0;
  let observedShadowRoots = new WeakSet();
  let trackedShadowRoots = new Set();
  let lastShadowScanAt = 0;
  let videoMutationObserver = null;

  function watchVideoRoot(root) {
    if (!videoMutationObserver || !root) return;
    try {
      videoMutationObserver.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'hidden', 'src']
      });
    } catch (_) {}
  }

  function watchShadowRoot(root) {
    if (!root) return false;
    const isNew = !trackedShadowRoots.has(root);
    if (isNew) trackedShadowRoots.add(root);
    if (videoMutationObserver && !observedShadowRoots.has(root)) {
      observedShadowRoots.add(root);
      watchVideoRoot(root);
    }
    return isNew;
  }

  function scanShadowRoots(root, visited = new Set()) {
    if (!root || visited.has(root)) return false;
    visited.add(root);
    let foundNew = false;
    if (root.nodeType === 1 && root.shadowRoot) {
      if (watchShadowRoot(root.shadowRoot)) foundNew = true;
      if (scanShadowRoots(root.shadowRoot, visited)) foundNew = true;
    }
    const start = root === document ? document.documentElement : root;
    if (!start) return foundNew;
    if (typeof document.createTreeWalker === 'function' && typeof NodeFilter !== 'undefined') {
      try {
        const walker = document.createTreeWalker(start, NodeFilter.SHOW_ELEMENT);
        let el = walker.currentNode;
        while (el) {
          if (el.shadowRoot) {
            if (watchShadowRoot(el.shadowRoot)) foundNew = true;
            if (scanShadowRoots(el.shadowRoot, visited)) foundNew = true;
          }
          el = walker.nextNode();
        }
        return foundNew;
      } catch (_) {}
    }
    if (root.querySelectorAll) {
      root.querySelectorAll('*').forEach((el) => {
        if (el.shadowRoot) {
          if (watchShadowRoot(el.shadowRoot)) foundNew = true;
          if (scanShadowRoots(el.shadowRoot, visited)) foundNew = true;
        }
      });
    }
    return foundNew;
  }

  function pruneShadowRoots() {
    for (const sr of trackedShadowRoots) {
      if (!sr || !sr.host || sr.host.isConnected === false) {
        trackedShadowRoots.delete(sr);
      } else {
        watchShadowRoot(sr);
      }
    }
  }

  function shadowHasVideo() {
    for (const sr of trackedShadowRoots) {
      if (sr && sr.host && sr.host.isConnected !== false && sr.querySelector && sr.querySelector('video')) return true;
    }
    return false;
  }

  function watchPage() {
    watchUntil = Date.now() + WATCH_MS;
    if (videoMutationObserver || typeof MutationObserver !== 'function' || !document.documentElement) return;
    videoMutationObserver = new MutationObserver(onPageChange);
    watchVideoRoot(document.documentElement);
    for (const sr of trackedShadowRoots) watchShadowRoot(sr);
  }

  function unwatchPage() {
    if (videoMutationObserver) videoMutationObserver.disconnect();
    videoMutationObserver = null;
    observedShadowRoots = new WeakSet();
    trackedShadowRoots.clear();
    lastShadowScanAt = 0;
  }

  function onPageChange(records) {
    if (Date.now() >= watchUntil) { unwatchPage(); return; }
    if (records) {
      for (const rec of records) {
        if (rec.type === 'childList' && rec.addedNodes) {
          for (const node of rec.addedNodes) {
            if (node && node.nodeType === 1) scanShadowRoots(node);
          }
        }
      }
    }
    // The changed element need not be the <video> itself: hiding any ancestor hides the picture, and a shadow root is a
    // separate tree. So any change counts while the worker believes there is a picture, or while the page holds a <video>.
    if (lastToldVideoState !== 'audio' || document.getElementsByTagName('video').length || shadowHasVideo()) scheduleVideoHintCheck();
  }

  function isInsideRoot(el, root) {
    if (root === document) return true;
    let cur = el;
    while (cur) {
      if (cur === root) return true;
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
    }
    return false;
  }

  // Every <video> of the page, open shadow roots included, using cached shadow-root tracking
  // instead of walking querySelectorAll('*') on every 250 ms mutation check or 1.5 s poll.
  function collectVideos(root = document, out = [], frames = null, { scanShadows = false } = {}) {
    if (!root || !root.querySelectorAll) return out;
    if (scanShadows) {
      scanShadowRoots(root);
      if (root === document) lastShadowScanAt = Date.now();
    }
    pruneShadowRoots();
    const seenV = new Set(out);
    const seenF = frames ? new Set(frames) : null;
    const collectFrom = (node) => {
      if (!node || !node.querySelectorAll) return;
      node.querySelectorAll('video').forEach((v) => { if (!seenV.has(v)) { seenV.add(v); out.push(v); } });
      if (frames) node.querySelectorAll('iframe').forEach((f) => { if (!seenF.has(f)) { seenF.add(f); frames.push(f); } });
    };
    collectFrom(root);
    if (root.nodeType === 1 && root.shadowRoot) {
      watchShadowRoot(root.shadowRoot);
      collectFrom(root.shadowRoot);
    }
    for (const sr of trackedShadowRoots) {
      if (root === document || isInsideRoot(sr.host, root)) collectFrom(sr);
    }
    return out;
  }

  function collectFrames(root = document) {
    const out = [];
    if (!root || !root.querySelectorAll) return out;
    const seen = new Set();
    const addFrom = (node) => {
      if (!node || !node.querySelectorAll) return;
      node.querySelectorAll('iframe').forEach((f) => { if (!seen.has(f)) { seen.add(f); out.push(f); } });
    };
    addFrom(root);
    for (const sr of trackedShadowRoots) {
      if (root === document || isInsideRoot(sr.host, root)) addFrom(sr);
    }
    return out;
  }

  function hasSourceCandidate(v) {
    return !!(v.currentSrc || v.src || v.srcObject || (v.querySelector && v.querySelector('source[src]')));
  }

  function isElementVisiblyRendered(v) {
    if (!v || !v.isConnected) return false;
    let cur = v;
    while (cur && cur.nodeType === 1) {
      const cs = window.getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || parseFloat(cs.opacity || '1') <= 0.05) {
        return false;
      }
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
    }
    const r = v.getBoundingClientRect();
    return r.width >= 120 && r.height >= 68;
  }

  function hiddenInside(v, root) {
    let cur = v;
    while (cur && cur.nodeType === 1) {
      const cs = window.getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || parseFloat(cs.opacity || '1') <= 0.05) return true;
      if (cur === root) break;
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
    }
    return false;
  }

  function detectVideoState() {
    let sawLoadingVideo = false;
    const noteLoading = (v) => {
      if (v && v.readyState === 0 && hasSourceCandidate(v)) sawLoadingVideo = true;
    };

    const pip = document.pictureInPictureElement;
    if (pip && pip.tagName === 'VIDEO') {
      if (pip.videoWidth > 0 && pip.videoHeight > 0) return { state: 'video', videoWidth: pip.videoWidth, videoHeight: pip.videoHeight };
      noteLoading(pip);
    }

    const fs = document.fullscreenElement;
    if (fs) {
      let fsVideos = fs.tagName === 'VIDEO' ? [fs] : collectVideos(fs);
      for (const v of fsVideos) {
        if (hiddenInside(v, fs)) continue;
        if (v.videoWidth > 0 && v.videoHeight > 0) return { state: 'video', videoWidth: v.videoWidth, videoHeight: v.videoHeight };
        noteLoading(v);
      }
      if (fs.tagName !== 'VIDEO' && Date.now() - lastShadowScanAt >= SHADOW_RESCAN_MS && scanShadowRoots(fs)) {
        fsVideos = collectVideos(fs);
        for (const v of fsVideos) {
          if (hiddenInside(v, fs)) continue;
          if (v.videoWidth > 0 && v.videoHeight > 0) return { state: 'video', videoWidth: v.videoWidth, videoHeight: v.videoHeight };
          noteLoading(v);
        }
      }
    }

    const audioPlaying = () => {
      const list = document.querySelectorAll ? document.querySelectorAll('audio') : [];
      for (const a of list) if (!a.paused && !a.ended) return true;
      return false;
    };

    // A video nobody has started, or that has run out, is not the film while something else on the page is being heard
    // (1.5.14): music beside a loaded trailer stays on the music buffer. On its own a film waiting at 0:00 still counts, so
    // the switch happens before it starts.
    const checkVideos = (videos) => {
      const waiting = (v) => v.ended || (v.paused && !(v.currentTime > 0));
      const heardElsewhere = (v) => [...(document.querySelectorAll ? document.querySelectorAll('audio') : []), ...videos]
        .some((m) => m !== v && !m.paused && !m.ended && !m.muted && m.volume > 0);
      for (const v of videos) {
        if (!isElementVisiblyRendered(v)) continue;
        if (v.videoWidth > 0 && v.videoHeight > 0) {
          const r = v.getBoundingClientRect();
          const decorative = v.muted && v.loop && !v.controls && v.duration > 0 && v.duration <= 20;
          if (decorative && !(r.width >= 320 && r.height >= 180 && !audioPlaying())) continue;
          if (waiting(v) && heardElsewhere(v)) continue;
          return { state: 'video', videoWidth: v.videoWidth, videoHeight: v.videoHeight };
        }
        noteLoading(v);
      }
      return null;
    };

    const initialScan = lastShadowScanAt === 0;
    const videos = collectVideos(document, [], null, { scanShadows: initialScan });
    const hit = checkVideos(videos);
    if (hit) return hit;

    if (!initialScan && Date.now() - lastShadowScanAt >= SHADOW_RESCAN_MS) {
      const foundNew = scanShadowRoots(document);
      lastShadowScanAt = Date.now();
      if (foundNew) {
        const lateHit = checkVideos(collectVideos(document, []));
        if (lateHit) return lateHit;
      }
    }

    // No picture in the page itself. If it holds frames big enough for a player, the worker looks inside them (1.5.14).
    // Tidal has no such player, so its tab never pays for that.
    const players = isTidal ? 0 : collectFrames(document).filter((f) => {
      const r = f.getBoundingClientRect();
      return r.width >= 320 && r.height >= 180 && isElementVisiblyRendered(f);
    }).length;
    return { state: sawLoadingVideo ? 'unknown' : 'audio', videoWidth: 0, videoHeight: 0, ...(players ? { frames: players } : {}) };
  }

  // A change is looked at once, 250 ms after the first sign of it, however many more follow (1.5.14). The wait used to
  // start again with every change, so a page that changes more than four times a second (a player's progress bar) never
  // got to it. The worker is told only what it does not know from its last question.
  let lastToldVideoState = null;
  let videoHintTimer = null;
  function scheduleVideoHintCheck() {
    if (videoHintTimer || Date.now() >= watchUntil) return;
    videoHintTimer = setTimeout(() => {
      videoHintTimer = null;
      let det;
      try { det = detectVideoState(); } catch (_) { return; }
      if (!det || det.state === lastToldVideoState) return;
      lastToldVideoState = det.state;
      try {
        const p = chrome.runtime.sendMessage({ type: 'VIDEO_STATE_HINT', state: det.state, videoWidth: det.videoWidth, videoHeight: det.videoHeight });
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) {}
    }, 250);
  }

  for (const type of ['loadedmetadata', 'loadeddata', 'play', 'emptied', 'resize', 'enterpictureinpicture', 'leavepictureinpicture', 'fullscreenchange']) {
    document.addEventListener(type, scheduleVideoHintCheck, { capture: true, passive: true });
  }

  // 4. Message dispatcher
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (['TOGGLE_PLAY_PAUSE', 'PREV_TRACK', 'NEXT_TRACK', 'SEEK_AUDIO'].includes(message.type)) transportSeq++;
    switch (message.type) {
      case 'GET_TRACK_INFO':
        sendResponse(getTrackInfo());
        return true;
      case 'TOGGLE_PLAY_PAUSE':
        togglePlayPause();
        sendResponse(getTrackInfo());
        return true;
      case 'PREV_TRACK':
        prevTrack();
        sendResponse(getTrackInfo());
        return true;
      case 'NEXT_TRACK':
        nextTrack(!!message.orEnd).then((r) => sendResponse({ ...getTrackInfo(), success: r.status === 'confirmed', ...r }))
          .catch(() => sendResponse({ success: false, status: 'exhausted', next: false, reason: 'next' }));
        return true;
      case 'TOGGLE_FAVORITE':
        toggleFavorite().then(sendResponse);
        return true;
      case 'SEEK_AUDIO':
        // `delta` is the button that was pressed; `time` is where the screen thought that leads (an older screen sends only this).
        seekAudio(Number.isFinite(message.delta) ? jumpTarget(message.delta) : message.time).then((r) => sendResponse({ ...getTrackInfo(), success: r.status === 'confirmed', ...r }))
          .catch(() => sendResponse({ success: false, status: 'exhausted', seeked: false, reason: 'seek' }));
        return true;
      case 'SET_VOLUME':
        setMediaVolume(message.volume);
        sendResponse({ success: true, volume: message.volume });
        return true;
      case 'GET_VIDEO_STATE': {
        watchPage();
        const det = detectVideoState();
        lastToldVideoState = det.state;
        sendResponse(det);
        return true;
      }
    }
  });
})();
