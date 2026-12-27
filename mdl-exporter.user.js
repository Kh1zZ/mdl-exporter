// ==UserScript==
// @name         MDL Exporter for MyDramaList
// @namespace    https://github.com/Kh1zZ/mdl-exporter
// @version      1.2.1
// @description  Export your MyDramaList drama & movie list (with watch dates, rewatches, runtime, genres, tags, networks, directors, screenwriters, and cast) to a clean JSON file. 100% local in your browser.
// @author       Kh1zZ
// @homepageURL  https://github.com/Kh1zZ/mdl-exporter
// @match        https://mydramalist.com/dramalist/*
// @match        https://*.mydramalist.com/dramalist/*
// @icon         https://mydramalist.com/favicon.ico
// @grant        none
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';

  // Prevent double injection
  if (window.__MDL_EXPORTER_LOADED__) return;
  window.__MDL_EXPORTER_LOADED__ = true;

  /* -------------------------------------------------------------------------- */
  /*                               Configuration                                */
  /* -------------------------------------------------------------------------- */

  const SCHEMA_VERSION = '1.0.0';
  const EXPORTER_VERSION = '1.2.1';
  const ORIGIN = window.location.origin;

  const DB_NAME = 'mdl_exporter_cache';
  const DB_VERSION = 1;
  const STORE_META = 'drama_meta';

  // Cache TTLs
  const TTL_COMPLETE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days for older/finished titles
  const TTL_RECENT_MS = 3 * 24 * 60 * 60 * 1000; // 3 days for current/upcoming year titles

  // Concurrent request presets (adaptive throttle shrinks limit on HTTP 429/503)
  const SPEED_PRESETS = {
    safe: { label: 'Safe', concurrency: 3, gapMs: 120 },
    normal: { label: 'Normal', concurrency: 6, gapMs: 40 },
    fast: { label: 'Fast', concurrency: 10, gapMs: 0 },
  };
  const MAX_RETRIES = 3;

  // Language-independent MDL list table IDs
  const LIST_ID_TO_STATUS = {
    list_1: 'watching',
    list_2: 'completed',
    list_3: 'plan_to_watch',
    list_4: 'on_hold',
    list_5: 'dropped',
    list_6: 'not_interested',
  };

  const STATUS_ORDER = [
    'watching',
    'completed',
    'on_hold',
    'dropped',
    'plan_to_watch',
    'not_interested',
  ];

  // Fallback runtime per episode (minutes) if MDL doesn't specify one
  // Stored separately as `duration_source: 'mdl' | null` — we do NOT fake duration in JSON,
  // leaving it null so the MDLWrap app can apply/display its own fallback clearly.

  /* -------------------------------------------------------------------------- */
  /*                                   Helpers                                  */
  /* -------------------------------------------------------------------------- */

  function getCookie(name) {
    const value = `; ${document.cookie}`;
    const parts = value.split(`; ${name}=`);
    if (parts.length === 2) return parts.pop().split(';').shift() || null;
    return null;
  }

  function getLoggedInUsername() {
    const el = document.querySelector('div.mdl-dropdown-content a[href^="/profile/"]');
    if (!el) return null;
    const href = el.getAttribute('href') || '';
    const match = href.match(/\/profile\/([^/?#]+)/);
    return match ? decodeURIComponent(match[1]) : null;
  }

  function getViewedListUsername() {
    const match = window.location.pathname.match(/^\/dramalist\/([^/?#]+)/);
    return match ? decodeURIComponent(match[1]) : null;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function jitter(baseMs) {
    return baseMs + Math.floor(Math.random() * 140);
  }

  function cleanText(el) {
    return el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }

  function normalizeKey(str) {
    return (str || '')
      .toLowerCase()
      .replace(/&/g, 'and')
      .replace(/\W+/g, '_')
      .replace(/^_+|_+$/g, '');
  }

  function toAbsUrl(href) {
    if (!href) return null;
    try {
      return new URL(href, ORIGIN).href;
    } catch {
      return null;
    }
  }

  function extractSlug(href) {
    if (!href) return null;
    try {
      const path = new URL(href, ORIGIN).pathname.replace(/\/+$/, '');
      const parts = path.split('/').filter(Boolean);
      return parts.length ? parts[parts.length - 1] : null;
    } catch {
      return null;
    }
  }

  function parseIntSafe(str) {
    const m = String(str || '').match(/\d[\d,]*/);
    return m ? parseInt(m[0].replace(/,/g, ''), 10) : null;
  }

  function parseFloatSafe(str) {
    const m = String(str || '').match(/\d+(?:\.\d+)?/);
    return m ? parseFloat(m[0]) : null;
  }

  function parseYear(str) {
    const m = String(str || '').match(/\b(19\d{2}|20\d{2}|21\d{2})\b/);
    return m ? parseInt(m[1], 10) : null;
  }

  function normalizeDate(raw) {
    if (!raw) return null;
    const s = String(raw).trim();
    if (!s || s === '0000-00-00' || s === '-' || /^n\/a$/i.test(s)) return null;
    // MDL's watchaction API returns 1970-01-01 (Unix epoch 0) when a date was
    // never recorded, so treat epoch placeholder dates as missing.
    if (/^1970-01-01(?:$|[T\s])/.test(s)) return null;
    // Already YYYY-MM-DD (or ISO datetime)
    const iso = s.match(/^(\d{4}-\d{2}-\d{2})/);
    if (iso) {
      const year = parseInt(iso[1].slice(0, 4), 10);
      return year <= 1970 ? null : iso[1];
    }
    // Try JS Date parse for formats like "Jan 12, 2026"
    const dt = new Date(s);
    if (!Number.isNaN(dt.getTime())) {
      if (dt.getFullYear() <= 1970) return null;
      const y = dt.getFullYear();
      const m = String(dt.getMonth() + 1).padStart(2, '0');
      const d = String(dt.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    return null;
  }

  /**
   * Parse MDL duration strings into total minutes.
   * Examples:
   *   "1 hr. 10 min." -> 70
   *   "45 min."       -> 45
   *   "2 hr."         -> 120
   *   "1 hr 5 min"    -> 65
   *   "90"            -> 90 (if numeric only)
   */
  function parseDurationMinutes(raw) {
    if (!raw) return null;
    const s = String(raw).toLowerCase();
    let total = 0;
    let found = false;

    const hrMatch = s.match(/(\d+)\s*(?:hr|hour|h)\b/);
    if (hrMatch) {
      total += parseInt(hrMatch[1], 10) * 60;
      found = true;
    }

    const minMatch = s.match(/(\d+)\s*(?:min|minute|m)\b/);
    if (minMatch) {
      total += parseInt(minMatch[1], 10);
      found = true;
    }

    if (found) return total > 0 ? total : null;

    // Plain integer fallback
    const plain = s.match(/^\s*(\d+)\s*$/);
    if (plain) {
      const n = parseInt(plain[1], 10);
      return n > 0 ? n : null;
    }
    return null;
  }

  function extractImageUrl(container) {
    if (!container) return null;
    const img = container.tagName === 'IMG' ? container : container.querySelector('img');
    if (!img) return null;
    const src =
      img.getAttribute('data-src') ||
      img.getAttribute('data-cfsrc') ||
      img.getAttribute('src') ||
      '';
    return src ? toAbsUrl(src) : null;
  }

  function getMetaContent(doc, property) {
    const meta = doc.querySelector(`meta[property="${property}"]`);
    return meta ? (meta.getAttribute('content') || '').trim() || null : null;
  }

  function splitListText(raw) {
    if (!raw) return [];
    const sep = raw.includes(' ,') ? /\s+,/ : /,/;
    return raw
      .split(sep)
      .map((s) => s.trim())
      .filter((s) => s && !/vote tags/i.test(s));
  }

  function normalizeRoleGroup(heading) {
    const h = (heading || '').trim();
    if (!h) return 'Unknown';
    if (/main\s*role/i.test(h)) return 'Main Role';
    if (/support\s*role/i.test(h)) return 'Support Role';
    if (/guest\s*role/i.test(h)) return 'Guest Role';
    if (/bit\s*role/i.test(h)) return 'Bit Role';
    if (/cameo/i.test(h)) return 'Cameo';
    if (/director/i.test(h) && /screenwriter|writer/i.test(h)) return 'Screenwriter & Director';
    if (/director/i.test(h)) return 'Director';
    if (/screenwriter|writer/i.test(h)) return 'Screenwriter';
    if (/producer/i.test(h)) return 'Producer';
    if (/composer|music/i.test(h)) return 'Composer';
    return h;
  }

  function dedupePeople(list) {
    const seen = new Set();
    const out = [];
    for (const p of list || []) {
      if (!p || !p.name) continue;
      const key = p.slug || p.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(p);
    }
    return out;
  }

  /* -------------------------------------------------------------------------- */
  /*                               IndexedDB Cache                              */
  /* -------------------------------------------------------------------------- */

  function openCacheDB() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        resolve(null);
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function cacheGet(db, id) {
    return new Promise((resolve) => {
      if (!db) return resolve(null);
      try {
        const tx = db.transaction(STORE_META, 'readonly');
        const req = tx.objectStore(STORE_META).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  function cacheGetAll(db) {
    return new Promise((resolve) => {
      if (!db) return resolve(new Map());
      try {
        const tx = db.transaction(STORE_META, 'readonly');
        const req = tx.objectStore(STORE_META).getAll();
        req.onsuccess = () => {
          const map = new Map();
          for (const rec of req.result || []) {
            if (rec && rec.id) map.set(rec.id, rec);
          }
          resolve(map);
        };
        req.onerror = () => resolve(new Map());
      } catch {
        resolve(new Map());
      }
    });
  }

  function cachePut(db, record) {
    return new Promise((resolve) => {
      if (!db) return resolve();
      try {
        const tx = db.transaction(STORE_META, 'readwrite');
        tx.objectStore(STORE_META).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  function cacheClear(db) {
    return new Promise((resolve) => {
      if (!db) return resolve();
      try {
        const tx = db.transaction(STORE_META, 'readwrite');
        tx.objectStore(STORE_META).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  function isCacheFresh(record, requireFullCast) {
    if (!record || !record.cached_at) return false;
    if (requireFullCast && !record.has_full_cast) return false;
    const currentYear = new Date().getFullYear();
    const isRecent = !record.year || record.year >= currentYear;
    const ttl = isRecent ? TTL_RECENT_MS : TTL_COMPLETE_MS;
    return Date.now() - record.cached_at < ttl;
  }

  /* -------------------------------------------------------------------------- */
  /*                        Adaptive Concurrent Scheduler                       */
  /* -------------------------------------------------------------------------- */

  function createRequestScheduler(maxConcurrency = 6, gapMs = 40, onThrottle = null) {
    const initialLimit = Math.max(2, maxConcurrency);
    let currentLimit = initialLimit;
    let active = 0;
    let consecutiveOk = 0;
    let cooldownUntil = 0;
    const queue = [];

    function drain() {
      while (active < currentLimit && queue.length > 0) {
        const task = queue.shift();
        active++;
        task();
      }
    }

    function acquire(signal) {
      if (signal && signal.aborted) {
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      }
      if (active < currentLimit && queue.length === 0) {
        active++;
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        const start = () => {
          if (signal && signal.aborted) {
            active--;
            drain();
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          resolve();
        };
        queue.push(start);
      });
    }

    function release() {
      active = Math.max(0, active - 1);
      drain();
    }

    function reportSuccess() {
      consecutiveOk++;
      if (currentLimit < initialLimit && consecutiveOk >= 14) {
        currentLimit = Math.min(initialLimit, currentLimit + 1);
        consecutiveOk = 0;
      }
    }

    function reportThrottle(waitMs) {
      consecutiveOk = 0;
      const newLimit = Math.max(2, Math.floor(currentLimit / 2));
      currentLimit = newLimit;
      cooldownUntil = Math.max(cooldownUntil, Date.now() + waitMs);
      if (onThrottle) onThrottle(currentLimit, waitMs);
    }

    async function run(fn, signal) {
      await acquire(signal);
      try {
        const now = Date.now();
        if (cooldownUntil > now) {
          await sleep(cooldownUntil - now);
        }
        if (gapMs > 0) {
          await sleep(Math.floor(gapMs * (0.5 + Math.random())));
        }
        if (signal && signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        return await fn();
      } finally {
        release();
      }
    }

    return {
      run,
      reportSuccess,
      reportThrottle,
      getLimit: () => currentLimit,
      isCoolingDown: () => Date.now() < cooldownUntil,
    };
  }

  /* -------------------------------------------------------------------------- */
  /*                              Network Fetching                              */
  /* -------------------------------------------------------------------------- */

  async function fetchWithRetry(url, { asJson = false, headers = {}, signal, scheduler = null } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (signal && signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      try {
        const exec = async () => {
          const res = await fetch(url, {
            method: 'GET',
            credentials: 'same-origin',
            headers: {
              Accept: asJson ? 'application/json, text/plain, */*' : 'text/html,application/xhtml+xml',
              ...headers,
            },
            signal,
          });

          if (res.status === 429 || res.status === 503 || res.status === 502) {
            const retryAfter = parseInt(res.headers.get('Retry-After') || '', 10);
            const waitMs = Number.isFinite(retryAfter)
              ? retryAfter * 1000
              : 1500 * Math.pow(2, attempt);
            if (scheduler) scheduler.reportThrottle(waitMs);
            const err = new Error(`HTTP ${res.status} for ${url}`);
            err.retryAfterMs = waitMs;
            err.isThrottle = true;
            throw err;
          }

          if (!res.ok) {
            throw new Error(`HTTP ${res.status} for ${url}`);
          }

          if (scheduler) scheduler.reportSuccess();
          return asJson ? await res.json() : await res.text();
        };

        return scheduler ? await scheduler.run(exec, signal) : await exec();
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        lastError = err;
        if (attempt < MAX_RETRIES) {
          const waitMs = err && err.isThrottle ? err.retryAfterMs : 800 * Math.pow(2, attempt);
          await sleep(waitMs);
        }
      }
    }
    throw lastError || new Error(`Failed to fetch ${url}`);
  }

  function parseHtml(html) {
    return new DOMParser().parseFromString(html, 'text/html');
  }

  /* -------------------------------------------------------------------------- */
  /*                        Level 1: Dramalist Table Parser                     */
  /* -------------------------------------------------------------------------- */

  function parseDramalistDoc(doc, intoMap) {
    const tables = doc.querySelectorAll('div[id^="list_"], table[id^="list_"], div.mdl-style-list');
    let parsedCount = 0;

    for (const container of tables) {
      // Determine status via id="list_1..list_6" first (language-independent)
      let status = null;
      if (container.id && LIST_ID_TO_STATUS[container.id]) {
        status = LIST_ID_TO_STATUS[container.id];
      } else {
        const inner = container.querySelector('[id^="list_"]');
        if (inner && LIST_ID_TO_STATUS[inner.id]) {
          status = LIST_ID_TO_STATUS[inner.id];
        }
      }

      // Fallback from section heading text
      if (!status) {
        const heading = cleanText(container.querySelector('h3.mdl-style-list-label')).toLowerCase();
        if (heading.includes('watch') && !heading.includes('plan')) status = 'watching';
        else if (heading.includes('complet')) status = 'completed';
        else if (heading.includes('plan')) status = 'plan_to_watch';
        else if (heading.includes('hold')) status = 'on_hold';
        else if (heading.includes('drop')) status = 'dropped';
        else if (heading.includes('not interest')) status = 'not_interested';
      }

      if (!status) continue;

      const rows = container.querySelectorAll('tbody tr');
      for (const tr of rows) {
        if (tr.querySelector('.mdl-style-col-empty')) continue;
        const a = tr.querySelector('a.title');
        if (!a) continue;

        const rawId = (tr.id || '').replace(/^ml/, '');
        const href = a.getAttribute('href') || '';
        const slug = extractSlug(href);
        const slugIdMatch = slug ? slug.match(/^(\d+)/) : null;
        const id = parseIntSafe(rawId) || (slugIdMatch ? parseInt(slugIdMatch[1], 10) : null);
        if (!id) continue;

        // Avoid duplicates across overlapping sections
        if (intoMap.has(id)) continue;

        const titleSpan = a.querySelector('span');
        const title = cleanText(titleSpan || a);
        const country = cleanText(tr.querySelector('td.mdl-style-col-country')) || null;
        const year = parseYear(cleanText(tr.querySelector('td.mdl-style-col-year')));
        const type = cleanText(tr.querySelector('td.mdl-style-col-type')) || null;

        const rawScore = parseFloatSafe(cleanText(tr.querySelector('span.score')));
        // MDL displays 0.0 when unrated -> store null so averages aren't skewed
        const score = rawScore && rawScore > 0 ? rawScore : null;

        const epSeen = parseIntSafe(cleanText(tr.querySelector('span.episode-seen')));
        const epTotal = parseIntSafe(cleanText(tr.querySelector('span.episode-total')));

        // Opportunistic read of optional columns if user enabled them in MDL list settings
        const optDateStart = normalizeDate(
          cleanText(tr.querySelector('td[class*="date_start"], td[class*="started"]'))
        );
        const optDateFinish = normalizeDate(
          cleanText(tr.querySelector('td[class*="date_finish"], td[class*="finished"]'))
        );
        const optRuntime = parseDurationMinutes(
          cleanText(tr.querySelector('td[class*="runtime"], td[class*="duration"]'))
        );
        const optRewatched = parseIntSafe(
          cleanText(tr.querySelector('td[class*="rewatch"]'))
        );
        const optMdlScore = parseFloatSafe(
          cleanText(tr.querySelector('td[class*="mdl_score"], td[class*="rating"]'))
        );
        const optDateAdded = normalizeDate(
          cleanText(tr.querySelector('td[class*="date_added"], td[class*="added"]'))
        );
        const optUpdated = normalizeDate(
          cleanText(tr.querySelector('td[class*="updated"]'))
        );

        intoMap.set(id, {
          id,
          slug,
          url: toAbsUrl(href),
          title,
          status,
          country,
          year,
          type,
          score,
          episodes_seen: epSeen ?? 0,
          episodes_total: epTotal,
          date_start: optDateStart,
          date_finish: optDateFinish,
          date_added: optDateAdded,
          updated_at: optUpdated,
          times_rewatched: optRewatched ?? 0,
          // Will be enriched by Level 3 metadata
          duration_min: optRuntime,
          global_score: optMdlScore && optMdlScore > 0 ? optMdlScore : null,
          poster: null,
          genres: [],
          tags: [],
          networks: [],
          directors: [],
          screenwriters: [],
          cast: [],
          aired_start: null,
          aired_end: null,
          watch_action_fetched: false,
          meta_fetched: false,
        });
        parsedCount++;
      }
    }

    return parsedCount;
  }

  async function collectFullDramalist(viewedUsername, onStatus, signal) {
    const map = new Map();
    const baseUrl = `${ORIGIN}/dramalist/${encodeURIComponent(viewedUsername)}`;

    // 1. Always fetch the root dramalist page (or parse current DOM if already on root)
    const onRoot = /^\/dramalist\/[^/]+\/?$/.test(window.location.pathname);
    if (onRoot) {
      onStatus(`Reading current page for @${viewedUsername}...`);
      parseDramalistDoc(document, map);
    } else {
      onStatus(`Fetching full dramalist for @${viewedUsername}...`);
      const html = await fetchWithRetry(baseUrl, { signal });
      parseDramalistDoc(parseHtml(html), map);
    }

    // 2. Fetch /not_interested separately because MDL often omits list_6 from the main page
    const hasNotInterested = Array.from(map.values()).some((x) => x.status === 'not_interested');
    if (!hasNotInterested) {
      try {
        onStatus('Checking "Not Interested" list...');
        const niHtml = await fetchWithRetry(`${baseUrl}/not_interested`, { signal });
        parseDramalistDoc(parseHtml(niHtml), map);
      } catch {
        // Ignore if private / empty / unavailable
      }
    }

    return Array.from(map.values());
  }

  /* -------------------------------------------------------------------------- */
  /*                   Level 2: Personal Watchaction API Fetch                  */
  /* -------------------------------------------------------------------------- */

  async function fetchWatchAction(id, token, signal, scheduler = null) {
    const params = new URLSearchParams({ lang: 'en-US' });
    if (token) params.set('token', token);

    const headers = {
      Referer: window.location.href,
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const url = `${ORIGIN}/v1/users/watchaction/${id}?${params.toString()}`;
    const json = await fetchWithRetry(url, { asJson: true, headers, signal, scheduler });
    const d = json && json.data ? json.data : null;
    if (!d || typeof d !== 'object') return null;

    const rawScore = parseFloatSafe(d.rating ?? d.score);
    return {
      date_start: normalizeDate(d.date_start),
      date_finish: normalizeDate(d.date_finish),
      times_rewatched: parseIntSafe(d.times_rewatched) ?? 0,
      score: rawScore && rawScore > 0 ? rawScore : null,
      episodes_seen: parseIntSafe(d.episode_seen ?? d.episodes_seen),
      updated_at: normalizeDate(d.updated_at || d.date_updated),
      date_added: normalizeDate(d.created_at || d.date_added),
    };
  }

  /* -------------------------------------------------------------------------- */
  /*                  Level 3: Drama Detail & /cast HTML Parsers                */
  /* -------------------------------------------------------------------------- */

  function parseDetailsList(doc) {
    const out = {};
    const items = doc.querySelectorAll(
      'div.show-detailsxss li.list-item, div.box-body.light-b li.list-item'
    );

    const LIST_KEYS = new Set([
      'genres',
      'tags',
      'director',
      'screenwriter',
      'screenwriter_and_director',
      'original_network',
      'aired_on',
    ]);

    for (const li of items) {
      const style = (li.getAttribute('style') || '').replace(/\s+/g, '');
      if (style.includes('display:none')) continue;

      const b = li.querySelector('b');
      if (!b) continue;

      const key = normalizeKey(cleanText(b).replace(':', ''));
      if (!key || key in out) continue;

      // Clone so we don't mutate original DOM unexpectedly
      const clone = li.cloneNode(true);
      const cloneB = clone.querySelector('b');
      if (cloneB) cloneB.remove();

      const raw = cleanText(clone);

      if (LIST_KEYS.has(key)) {
        const anchors = Array.from(clone.querySelectorAll('a'))
          .map((a) => ({
            text: cleanText(a),
            href: a.getAttribute('href') || '',
          }))
          .filter((a) => a.text && !/vote tags/i.test(a.text));

        if (key === 'director' || key === 'screenwriter' || key === 'screenwriter_and_director') {
          out[key] = anchors.length
            ? anchors.map((a) => ({
                name: a.text,
                slug: extractSlug(a.href),
                url: toAbsUrl(a.href),
                image: null,
              }))
            : splitListText(raw).map((name) => ({
                name,
                slug: null,
                url: null,
                image: null,
              }));
        } else {
          out[key] = anchors.length ? anchors.map((a) => a.text) : splitListText(raw);
        }
      } else {
        out[key] = raw;
      }
    }

    return out;
  }

  function parsePersonCard(li) {
    const a = li.querySelector('a.text-primary');
    if (!a) return null;
    const href = a.getAttribute('href') || '';
    const nameEl = a.querySelector('b') || a;
    const charEl = li.querySelector('small a, div.text-ellipsis small');
    const imgUrl = extractImageUrl(li);

    return {
      name: cleanText(nameEl),
      slug: extractSlug(href),
      url: toAbsUrl(href),
      // Upgrade thumbnail _5s.jpg -> _5m.jpg for sharper avatars
      image: imgUrl ? imgUrl.replace(/_5s(\.\w+)$/, '_5m$1').replace(/s\.jpg$/, 'm.jpg') : null,
      character: cleanText(charEl) || null,
    };
  }

  function parseDramaDetailDoc(doc) {
    const body = doc.querySelector('div.app-body') || doc;
    const details = parseDetailsList(body);

    const ratingEl = body.querySelector('div.col-film-rating');
    const globalScore = parseFloatSafe(cleanText(ratingEl)) || parseFloatSafe(details.score);
    const subtitle = cleanText(body.querySelector('div.film-subtitle'));
    const year = parseYear(subtitle.split('‧').pop());

    // Parse "Aired: Jan 1, 2026 - Feb 15, 2026" or "Release Date: ..."
    let airedStart = null;
    let airedEnd = null;
    const airedRaw = details.aired || details.release_date || '';
    if (airedRaw) {
      const parts = airedRaw.split(/\s*-\s*/);
      airedStart = normalizeDate(parts[0]);
      airedEnd = parts[1] ? normalizeDate(parts[1]) : airedStart;
    }

    // Directors & screenwriters from sidebar
    const directors = [
      ...(details.director || []),
      ...(details.screenwriter_and_director || []),
    ];
    const screenwriters = [
      ...(details.screenwriter || []),
      ...(details.screenwriter_and_director || []),
    ];

    // Preview cast from main drama page (used if user skips /cast)
    const previewCast = [];
    for (const li of body.querySelectorAll('li.list-item.col-sm-4')) {
      const p = parsePersonCard(li);
      if (!p) continue;
      const roleEl = li.querySelector('small.text-muted');
      p.role_group = normalizeRoleGroup(cleanText(roleEl));
      previewCast.push(p);
    }

    const poster = extractImageUrl(body.querySelector('div.film-cover')) || getMetaContent(doc, 'og:image');

    return {
      year,
      duration_min: parseDurationMinutes(details.duration || details.runtime),
      episodes_total: parseIntSafe(details.episodes),
      global_score: globalScore && globalScore > 0 ? globalScore : null,
      ranked: parseIntSafe(details.ranked),
      popularity: parseIntSafe(details.popularity),
      country: details.country || null,
      content_rating: details.content_rating || null,
      poster,
      genres: details.genres || [],
      tags: details.tags || [],
      networks: details.original_network || [],
      aired_start: airedStart,
      aired_end: airedEnd,
      directors: dedupePeople(directors),
      screenwriters: dedupePeople(screenwriters),
      cast: previewCast,
    };
  }

  function parseCastPageDoc(doc) {
    const box = doc.querySelector('div.box.cast-credits div.box-body');
    if (!box) return { cast: [], directors: [], screenwriters: [] };

    const cast = [];
    const directors = [];
    const screenwriters = [];

    for (const h3 of box.querySelectorAll('h3')) {
      const group = normalizeRoleGroup(cleanText(h3));
      const ul = h3.nextElementSibling;
      if (!ul || ul.tagName !== 'UL') continue;

      for (const li of ul.querySelectorAll('li')) {
        const p = parsePersonCard(li);
        if (!p) continue;

        if (group === 'Director' || group === 'Screenwriter & Director') {
          directors.push({ name: p.name, slug: p.slug, url: p.url, image: p.image });
        }
        if (group === 'Screenwriter' || group === 'Screenwriter & Director') {
          screenwriters.push({ name: p.name, slug: p.slug, url: p.url, image: p.image });
        }
        if (
          group === 'Main Role' ||
          group === 'Support Role' ||
          group === 'Guest Role' ||
          group === 'Bit Role' ||
          group === 'Cameo'
        ) {
          cast.push({ ...p, role_group: group });
        }
      }
    }

    return {
      cast,
      directors: dedupePeople(directors),
      screenwriters: dedupePeople(screenwriters),
    };
  }

  async function fetchDramaMetadata(item, includeFullCast, signal, scheduler = null) {
    if (!item.slug) return null;
    const detailUrl = `${ORIGIN}/${item.slug}`;
    const castUrl = `${ORIGIN}/${item.slug}/cast`;

    const detailPromise = fetchWithRetry(detailUrl, { signal, scheduler });
    const castPromise = includeFullCast
      ? fetchWithRetry(castUrl, { signal, scheduler }).catch((err) => {
          if (err && err.name === 'AbortError') throw err;
          return null;
        })
      : Promise.resolve(null);

    const [detailHtml, castHtml] = await Promise.all([detailPromise, castPromise]);
    const meta = parseDramaDetailDoc(parseHtml(detailHtml));

    let hasFullCast = false;
    if (includeFullCast && castHtml) {
      const castData = parseCastPageDoc(parseHtml(castHtml));
      if (castData.cast.length > 0) {
        meta.cast = castData.cast;
      }
      meta.directors = dedupePeople([...meta.directors, ...castData.directors]);
      meta.screenwriters = dedupePeople([...meta.screenwriters, ...castData.screenwriters]);
      hasFullCast = true;
    }

    return {
      id: item.id,
      slug: item.slug,
      ...meta,
      has_full_cast: hasFullCast,
      cached_at: Date.now(),
    };
  }

  function applyMetaToItem(item, meta) {
    if (!meta) return;
    if (meta.duration_min) item.duration_min = meta.duration_min;
    if (!item.episodes_total && meta.episodes_total) item.episodes_total = meta.episodes_total;
    if (!item.year && meta.year) item.year = meta.year;
    if (!item.country && meta.country) item.country = meta.country;
    if (meta.global_score) item.global_score = meta.global_score;
    if (meta.poster) item.poster = meta.poster;
    item.genres = meta.genres || [];
    item.tags = meta.tags || [];
    item.networks = meta.networks || [];
    item.directors = meta.directors || [];
    item.screenwriters = meta.screenwriters || [];
    item.cast = meta.cast || [];
    item.aired_start = meta.aired_start || null;
    item.aired_end = meta.aired_end || null;
    item.ranked = meta.ranked ?? null;
    item.popularity = meta.popularity ?? null;
    item.content_rating = meta.content_rating || null;
    item.meta_fetched = true;
  }

  /* -------------------------------------------------------------------------- */
  /*                               File Download                                */
  /* -------------------------------------------------------------------------- */

  function downloadJson(obj, filename) {
    const jsonStr = JSON.stringify(obj, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 1000);
  }

  function buildSummary(items) {
    const byStatus = {};
    for (const s of STATUS_ORDER) byStatus[s] = 0;

    let ratedCount = 0;
    let datedCount = 0;
    let metaCount = 0;

    for (const it of items) {
      byStatus[it.status] = (byStatus[it.status] || 0) + 1;
      if (it.score && it.score > 0) ratedCount++;
      if (it.date_finish || it.date_start) datedCount++;
      if (it.meta_fetched) metaCount++;
    }

    return {
      total_titles: items.length,
      by_status: byStatus,
      rated_count: ratedCount,
      dated_count: datedCount,
      with_metadata_count: metaCount,
    };
  }

  /* -------------------------------------------------------------------------- */
  /*                             UI (Shadow DOM Modal)                          */
  /* -------------------------------------------------------------------------- */

  function createUI() {
    const host = document.createElement('div');
    host.id = 'mdl-exporter-host';
    document.body.appendChild(host);

    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      }
      .fab {
        position: fixed;
        right: 20px;
        bottom: 20px;
        z-index: 2147483640;
        display: inline-flex;
        align-items: center;
        gap: 8px;
        padding: 11px 16px;
        border: none;
        border-radius: 999px;
        background: linear-gradient(135deg, #1675b6 0%, #6d28d9 100%);
        color: #fff;
        font-size: 13px;
        font-weight: 700;
        letter-spacing: 0.2px;
        cursor: pointer;
        box-shadow: 0 8px 24px rgba(22, 117, 182, 0.35);
        transition: transform 0.15s ease, box-shadow 0.15s ease;
      }
      .fab:hover {
        transform: translateY(-2px);
        box-shadow: 0 12px 28px rgba(109, 40, 217, 0.42);
      }
      .backdrop {
        position: fixed;
        inset: 0;
        z-index: 2147483641;
        background: rgba(9, 13, 24, 0.68);
        backdrop-filter: blur(4px);
        display: none;
        align-items: center;
        justify-content: center;
        padding: 16px;
      }
      .backdrop.open { display: flex; }
      .modal {
        width: 100%;
        max-width: 460px;
        background: #0f172a;
        color: #e2e8f0;
        border: 1px solid #334155;
        border-radius: 16px;
        box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
        overflow: hidden;
      }
      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 16px 20px;
        border-bottom: 1px solid #1e293b;
        background: linear-gradient(135deg, rgba(22, 117, 182, 0.2), rgba(109, 40, 217, 0.2));
      }
      .title {
        font-size: 16px;
        font-weight: 800;
        color: #fff;
        margin: 0;
      }
      .subtitle {
        font-size: 11px;
        color: #94a3b8;
        margin-top: 2px;
      }
      .close-btn {
        background: transparent;
        border: none;
        color: #94a3b8;
        font-size: 20px;
        line-height: 1;
        cursor: pointer;
        padding: 4px 8px;
        border-radius: 8px;
      }
      .close-btn:hover { background: #1e293b; color: #fff; }
      .body { padding: 18px 20px; display: flex; flex-direction: column; gap: 14px; }
      .badge-row {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        font-size: 12px;
      }
      .badge {
        padding: 4px 10px;
        border-radius: 999px;
        background: #1e293b;
        border: 1px solid #334155;
        color: #cbd5e1;
      }
      .badge.ok { border-color: #10b981; color: #6ee7b7; background: rgba(16, 185, 129, 0.1); }
      .badge.warn { border-color: #f59e0b; color: #fcd34d; background: rgba(245, 158, 11, 0.1); }
      .options { display: flex; flex-direction: column; gap: 10px; }
      .opt {
        display: flex;
        align-items: flex-start;
        gap: 10px;
        padding: 10px 12px;
        border-radius: 10px;
        background: #1e293b;
        border: 1px solid #334155;
        cursor: pointer;
        font-size: 12.5px;
      }
      .opt input { margin-top: 2px; accent-color: #6366f1; }
      .opt small { display: block; color: #94a3b8; font-size: 11px; margin-top: 2px; }
      .opt.disabled { opacity: 0.55; cursor: not-allowed; }
      .speed-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 9px 12px;
        border-radius: 10px;
        background: #1e293b;
        border: 1px solid #334155;
        font-size: 12px;
      }
      .speed-label { color: #cbd5e1; font-weight: 600; }
      .speed-pills { display: flex; gap: 6px; }
      .speed-pill {
        border: 1px solid #475569;
        background: #0f172a;
        color: #cbd5e1;
        border-radius: 999px;
        padding: 4px 10px;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.15s ease;
      }
      .speed-pill:hover:not(:disabled) { border-color: #818cf8; color: #fff; }
      .speed-pill.active {
        border-color: #6366f1;
        background: linear-gradient(135deg, #2563eb 0%, #7c3aed 100%);
        color: #fff;
      }
      .speed-pill:disabled { opacity: 0.45; cursor: not-allowed; }
      .throttle-note {
        display: none;
        font-size: 11px;
        color: #fcd34d;
      }
      .throttle-note.show { display: block; }
      .progress-box {
        display: none;
        flex-direction: column;
        gap: 8px;
        padding: 12px;
        border-radius: 10px;
        background: #020617;
        border: 1px solid #1e293b;
      }
      .progress-box.active { display: flex; }
      .progress-top {
        display: flex;
        justify-content: space-between;
        font-size: 12px;
        color: #cbd5e1;
      }
      .bar-bg {
        width: 100%;
        height: 8px;
        border-radius: 999px;
        background: #1e293b;
        overflow: hidden;
      }
      .bar-fill {
        width: 0%;
        height: 100%;
        background: linear-gradient(90deg, #38bdf8, #818cf8, #c084fc);
        transition: width 0.2s ease;
      }
      .stats-line {
        display: flex;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 8px;
        font-size: 11px;
        color: #94a3b8;
      }
      .note {
        font-size: 11px;
        color: #94a3b8;
        line-height: 1.45;
      }
      .footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 14px 20px;
        border-top: 1px solid #1e293b;
        background: #0b1120;
      }
      .btn-group { display: flex; gap: 8px; }
      button.btn {
        border: 1px solid #334155;
        border-radius: 10px;
        padding: 8px 14px;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
        color: #e2e8f0;
        background: #1e293b;
        transition: opacity 0.15s ease, background 0.15s ease;
      }
      button.btn:hover:not(:disabled) { background: #334155; }
      button.btn:disabled { opacity: 0.45; cursor: not-allowed; }
      button.btn-primary {
        border: none;
        background: linear-gradient(135deg, #2563eb 0%, #7c3aed 100%);
        color: #fff;
      }
      button.btn-primary:hover:not(:disabled) { opacity: 0.92; background: linear-gradient(135deg, #2563eb 0%, #7c3aed 100%); }
      button.btn-danger {
        border-color: #7f1d1d;
        color: #fca5a5;
        background: rgba(127, 29, 29, 0.25);
      }
      button.btn-ghost {
        background: transparent;
        border-color: transparent;
        color: #94a3b8;
        padding: 6px 8px;
        font-size: 11.5px;
      }
      button.btn-ghost:hover { color: #e2e8f0; background: #1e293b; }
      .done-msg {
        display: none;
        padding: 10px 12px;
        border-radius: 10px;
        font-size: 12px;
        border: 1px solid #10b981;
        background: rgba(16, 185, 129, 0.12);
        color: #6ee7b7;
      }
      .done-msg.error {
        border-color: #ef4444;
        background: rgba(239, 68, 68, 0.12);
        color: #fca5a5;
      }
      .done-msg.show { display: block; }
    `;

    const viewedUser = getViewedListUsername() || 'unknown';
    const loggedInUser = getLoggedInUsername();
    const isOwnList = Boolean(
      loggedInUser && viewedUser && loggedInUser.toLowerCase() === viewedUser.toLowerCase()
    );
    const hasSessionToken = Boolean(getCookie('jl_sess'));

    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <button class="fab" id="fabBtn" title="Export MyDramaList drama list to JSON">
        <span>✨</span><span>MDL Exporter</span>
      </button>

      <div class="backdrop" id="backdrop">
        <div class="modal" role="dialog" aria-modal="true" aria-labelledby="mdlwTitle">
          <div class="header">
            <div>
              <h2 class="title" id="mdlwTitle">MDL Exporter</h2>
              <div class="subtitle">v${EXPORTER_VERSION} • 100% local in your browser</div>
            </div>
            <button class="close-btn" id="closeBtn" title="Close">&times;</button>
          </div>

          <div class="body">
            <div class="badge-row">
              <span class="badge">List: <b>@${escapeHtml(viewedUser)}</b></span>
              ${
                isOwnList && hasSessionToken
                  ? '<span class="badge ok">✓ Your list (watch dates available)</span>'
                  : isOwnList
                  ? '<span class="badge warn">⚠ Session token not found</span>'
                  : '<span class="badge warn">ℹ Public list (no personal watch dates)</span>'
              }
            </div>

            <div class="options" id="optionsBox">
              <label class="opt ${isOwnList && hasSessionToken ? '' : 'disabled'}">
                <input type="checkbox" id="optDates" ${isOwnList && hasSessionToken ? 'checked' : 'disabled'} />
                <span>
                  <b>Fetch Watch Dates & Rewatches</b>
                  <small>Level 2 (<code>watchaction</code>): start date, finish date, and times rewatched. Required for yearly filtering & Monthly Activity.</small>
                </span>
              </label>

              <label class="opt">
                <input type="checkbox" id="optMeta" checked />
                <span>
                  <b>Fetch Drama Metadata (Genres, Runtime, Director, Tags)</b>
                  <small>Level 3: automatically cached in your browser (IndexedDB), making future exports much faster.</small>
                </span>
              </label>

              <label class="opt">
                <input type="checkbox" id="optFullCast" checked />
                <span>
                  <b>Fetch Full /cast Page</b>
                  <small>More accurate for Favorite Actor & Supporting MVP. Turn off for faster exports (director & top cast are still included).</small>
                </span>
              </label>

              <label class="opt">
                <input type="checkbox" id="optIncludePlanned" />
                <span>
                  <b>Include Metadata for Plan to Watch & Not Interested</b>
                  <small>Off by default for speed (counts and titles are still exported for watchlist stats).</small>
                </span>
              </label>

              <div class="speed-row">
                <span class="speed-label">⚡ Speed</span>
                <div class="speed-pills" id="speedPills">
                  <button type="button" class="speed-pill" data-speed="safe">Safe (3×)</button>
                  <button type="button" class="speed-pill active" data-speed="normal">Normal (6×)</button>
                  <button type="button" class="speed-pill" data-speed="fast">Fast (10×)</button>
                </div>
              </div>
            </div>

            <div class="progress-box" id="progressBox">
              <div class="progress-top">
                <span id="phaseLabel">Preparing...</span>
                <span id="pctLabel">0%</span>
              </div>
              <div class="bar-bg"><div class="bar-fill" id="barFill"></div></div>
              <div class="stats-line">
                <span id="countLabel">0 / 0</span>
                <span id="etaLabel">ETA: —</span>
                <span id="cacheLabel">Cache: 0</span>
                <span id="errLabel">Error: 0</span>
              </div>
              <div class="throttle-note" id="throttleNote"></div>
            </div>

            <div class="done-msg" id="doneMsg"></div>

            <div class="note">
              No data is sent to any external server. Requests run in parallel with auto-throttle to stay friendly to MyDramaList.
              Please keep this tab open until the export finishes.
            </div>
          </div>

          <div class="footer">
            <button class="btn btn-ghost" id="clearCacheBtn" title="Clear cached drama metadata in your browser">Reset Cache</button>
            <div class="btn-group">
              <button class="btn" id="pauseBtn" style="display:none;">Pause</button>
              <button class="btn btn-danger" id="cancelBtn" style="display:none;">Cancel</button>
              <button class="btn btn-primary" id="startBtn">Export JSON</button>
            </div>
          </div>
        </div>
      </div>
    `;

    shadow.appendChild(style);
    shadow.appendChild(wrap);

    const els = {
      fabBtn: shadow.getElementById('fabBtn'),
      backdrop: shadow.getElementById('backdrop'),
      closeBtn: shadow.getElementById('closeBtn'),
      optionsBox: shadow.getElementById('optionsBox'),
      optDates: shadow.getElementById('optDates'),
      optMeta: shadow.getElementById('optMeta'),
      optFullCast: shadow.getElementById('optFullCast'),
      optIncludePlanned: shadow.getElementById('optIncludePlanned'),
      speedPills: Array.from(shadow.querySelectorAll('.speed-pill')),
      progressBox: shadow.getElementById('progressBox'),
      phaseLabel: shadow.getElementById('phaseLabel'),
      pctLabel: shadow.getElementById('pctLabel'),
      barFill: shadow.getElementById('barFill'),
      countLabel: shadow.getElementById('countLabel'),
      etaLabel: shadow.getElementById('etaLabel'),
      cacheLabel: shadow.getElementById('cacheLabel'),
      errLabel: shadow.getElementById('errLabel'),
      throttleNote: shadow.getElementById('throttleNote'),
      doneMsg: shadow.getElementById('doneMsg'),
      clearCacheBtn: shadow.getElementById('clearCacheBtn'),
      pauseBtn: shadow.getElementById('pauseBtn'),
      cancelBtn: shadow.getElementById('cancelBtn'),
      startBtn: shadow.getElementById('startBtn'),
    };

    let selectedSpeed = 'normal';
    els.speedPills.forEach((pill) => {
      pill.addEventListener('click', () => {
        if (running) return;
        selectedSpeed = pill.dataset.speed || 'normal';
        els.speedPills.forEach((p) => p.classList.toggle('active', p === pill));
      });
    });

    // Sync Full Cast checkbox with Meta checkbox
    els.optMeta.addEventListener('change', () => {
      els.optFullCast.disabled = !els.optMeta.checked;
      els.optIncludePlanned.disabled = !els.optMeta.checked;
      if (!els.optMeta.checked) els.optFullCast.checked = false;
    });

    let running = false;
    let paused = false;
    let abortController = null;
    let pauseResolvers = [];

    function waitIfPaused() {
      if (!paused) return Promise.resolve();
      return new Promise((resolve) => pauseResolvers.push(resolve));
    }

    function setRunningState(active) {
      running = active;
      els.startBtn.disabled = active;
      els.startBtn.style.display = active ? 'none' : 'inline-block';
      els.pauseBtn.style.display = active ? 'inline-block' : 'none';
      els.cancelBtn.style.display = active ? 'inline-block' : 'none';
      els.clearCacheBtn.disabled = active;
      els.optDates.disabled = active || !(isOwnList && hasSessionToken);
      els.optMeta.disabled = active;
      els.optFullCast.disabled = active || !els.optMeta.checked;
      els.optIncludePlanned.disabled = active || !els.optMeta.checked;
      els.speedPills.forEach((p) => {
        p.disabled = active;
      });
    }

    function formatEta(seconds) {
      if (!Number.isFinite(seconds) || seconds < 0) return '—';
      const s = Math.ceil(seconds);
      if (s < 60) return `~${s}s`;
      const m = Math.floor(s / 60);
      const rem = s % 60;
      return `~${m}m ${rem}s`;
    }

    function setProgress(phase, current, total, cacheHits, errors, etaText = '—') {
      const pct = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
      els.phaseLabel.textContent = phase;
      els.pctLabel.textContent = `${pct}%`;
      els.barFill.style.width = `${pct}%`;
      els.countLabel.textContent = `${current} / ${total}`;
      els.etaLabel.textContent = `ETA: ${etaText}`;
      els.cacheLabel.textContent = `Cache: ${cacheHits}`;
      els.errLabel.textContent = `Error: ${errors}`;
    }

    function showMessage(text, isError = false) {
      els.doneMsg.textContent = text;
      els.doneMsg.classList.toggle('error', isError);
      els.doneMsg.classList.add('show');
    }

    els.fabBtn.addEventListener('click', () => els.backdrop.classList.add('open'));
    els.closeBtn.addEventListener('click', () => {
      if (running) {
        const ok = window.confirm('Export is currently running. Close anyway? (This will cancel the export.)');
        if (!ok) return;
        if (abortController) abortController.abort();
      }
      els.backdrop.classList.remove('open');
    });

    els.pauseBtn.addEventListener('click', () => {
      paused = !paused;
      els.pauseBtn.textContent = paused ? 'Resume' : 'Pause';
      if (!paused) {
        const list = pauseResolvers.splice(0);
        list.forEach((fn) => fn());
      }
    });

    els.cancelBtn.addEventListener('click', () => {
      if (abortController) abortController.abort();
      paused = false;
      const list = pauseResolvers.splice(0);
      list.forEach((fn) => fn());
    });

    els.clearCacheBtn.addEventListener('click', async () => {
      const db = await openCacheDB().catch(() => null);
      await cacheClear(db);
      showMessage('Cached drama metadata cleared from your browser.');
    });

    els.startBtn.addEventListener('click', async () => {
      els.doneMsg.classList.remove('show');
      els.throttleNote.classList.remove('show');
      els.throttleNote.textContent = '';
      els.progressBox.classList.add('active');
      paused = false;
      els.pauseBtn.textContent = 'Pause';
      abortController = new AbortController();
      const { signal } = abortController;

      const doDates = els.optDates.checked && isOwnList && hasSessionToken;
      const doMeta = els.optMeta.checked;
      const doFullCast = doMeta && els.optFullCast.checked;
      const includePlanned = els.optIncludePlanned.checked;
      const preset = SPEED_PRESETS[selectedSpeed] || SPEED_PRESETS.normal;
      const token = getCookie('jl_sess');

      const startedAt = Date.now();
      let cacheHits = 0;
      let errors = 0;
      const failedItems = [];
      let throttleTimer = null;

      const scheduler = createRequestScheduler(
        preset.concurrency,
        preset.gapMs,
        (newLimit) => {
          els.throttleNote.textContent = `⚠ MyDramaList is busy — auto-throttling to ${newLimit}× for safety.`;
          els.throttleNote.classList.add('show');
          if (throttleTimer) clearTimeout(throttleTimer);
          throttleTimer = setTimeout(() => {
            els.throttleNote.classList.remove('show');
          }, 8000);
        }
      );

      setRunningState(true);

      try {
        const db = await openCacheDB().catch(() => null);

        // STEP 1: Collect full dramalist
        setProgress('Reading dramalist...', 0, 1, cacheHits, errors);
        const items = await collectFullDramalist(
          viewedUser,
          (msg) => setProgress(msg, 0, 1, cacheHits, errors),
          signal
        );

        if (!items.length) {
          throw new Error(
            'No titles found. Make sure you are on /dramalist/<username> and the list is accessible.'
          );
        }

        // Determine targets for Level 2 & Level 3
        const targets = items.filter((it) => {
          if (includePlanned) return true;
          return it.status !== 'plan_to_watch' && it.status !== 'not_interested';
        });

        // STEP 2: Single bulk cache preload (1 IndexedDB transaction)
        const cacheMap = doMeta ? await cacheGetAll(db) : new Map();
        const jobs = [];
        let completed = 0;

        for (const item of targets) {
          const cached = doMeta ? cacheMap.get(item.id) || null : null;
          let needsMeta = doMeta;

          if (doMeta && isCacheFresh(cached, doFullCast)) {
            applyMetaToItem(item, cached);
            cacheHits++;
            needsMeta = false;
          }

          if (doDates || needsMeta) {
            jobs.push({ item, cached, needsDates: doDates, needsMeta });
          } else {
            completed++;
          }
        }

        const totalJobs = jobs.length;
        const netStartedAt = Date.now();
        let netCompleted = 0;
        let nextIndex = 0;

        function computeEta() {
          if (netCompleted < 2) return 'calculating...';
          const elapsedSec = (Date.now() - netStartedAt) / 1000;
          if (elapsedSec <= 0) return '—';
          const rate = netCompleted / elapsedSec;
          const remaining = Math.max(0, totalJobs - netCompleted);
          return `${formatEta(remaining / rate)} (${rate.toFixed(1)}/s)`;
        }

        function shortTitle(t) {
          return t.length > 24 ? `${t.slice(0, 24)}…` : t;
        }

        setProgress(
          totalJobs > 0
            ? `Fetching in parallel (${preset.concurrency}×)...`
            : 'All metadata loaded from cache!',
          completed,
          targets.length,
          cacheHits,
          errors,
          totalJobs > 0 ? 'calculating...' : '0s'
        );

        // STEP 3: Unified concurrent worker pool (Level 2 + Level 3 overlapped per title)
        const workerCount = Math.min(totalJobs, Math.max(2, preset.concurrency));
        const workers = Array.from({ length: workerCount }, async () => {
          while (true) {
            await waitIfPaused();
            if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

            const idx = nextIndex++;
            if (idx >= totalJobs) break;

            const { item, cached, needsDates, needsMeta } = jobs[idx];
            const tasks = [];

            if (needsDates) {
              tasks.push(
                fetchWatchAction(item.id, token, signal, scheduler)
                  .then((wa) => {
                    if (wa) {
                      if (wa.date_start) item.date_start = wa.date_start;
                      if (wa.date_finish) item.date_finish = wa.date_finish;
                      item.times_rewatched = wa.times_rewatched;
                      if (!item.score && wa.score) item.score = wa.score;
                      if (wa.episodes_seen !== null && wa.episodes_seen !== undefined) {
                        item.episodes_seen = Math.max(item.episodes_seen, wa.episodes_seen);
                      }
                      if (wa.updated_at) item.updated_at = wa.updated_at;
                      if (wa.date_added) item.date_added = wa.date_added;
                      item.watch_action_fetched = true;
                    }
                  })
                  .catch((err) => {
                    if (err && err.name === 'AbortError') throw err;
                    errors++;
                    failedItems.push({
                      id: item.id,
                      title: item.title,
                      stage: 'watchaction',
                      error: String(err.message || err),
                    });
                  })
              );
            }

            if (needsMeta) {
              tasks.push(
                fetchDramaMetadata(item, doFullCast, signal, scheduler)
                  .then(async (meta) => {
                    if (meta) {
                      applyMetaToItem(item, meta);
                      await cachePut(db, meta);
                    }
                  })
                  .catch((err) => {
                    if (err && err.name === 'AbortError') throw err;
                    if (cached) {
                      applyMetaToItem(item, cached);
                      cacheHits++;
                    }
                    errors++;
                    failedItems.push({
                      id: item.id,
                      title: item.title,
                      stage: 'metadata',
                      error: String(err.message || err),
                    });
                  })
              );
            }

            await Promise.all(tasks);
            if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

            completed++;
            netCompleted++;
            setProgress(
              `(${scheduler.getLimit()}×) ${shortTitle(item.title)}`,
              completed,
              targets.length,
              cacheHits,
              errors,
              computeEta()
            );
          }
        });

        await Promise.all(workers);

        // STEP 4: Build payload & download
        const payload = {
          schema_version: SCHEMA_VERSION,
          exported_at: new Date().toISOString(),
          exporter: 'mdl-exporter-userscript',
          profile: {
            username: viewedUser,
            url: `${ORIGIN}/profile/${encodeURIComponent(viewedUser)}`,
            dramalist_url: `${ORIGIN}/dramalist/${encodeURIComponent(viewedUser)}`,
            is_own_list: isOwnList,
          },
          options: {
            exporter_version: EXPORTER_VERSION,
            speed_preset: selectedSpeed,
            fetched_dates: doDates,
            fetched_metadata: doMeta,
            fetched_full_cast: doFullCast,
            included_planned_metadata: includePlanned,
            duration_seconds: Math.round((Date.now() - startedAt) / 1000),
            cache_hits: cacheHits,
            error_count: errors,
          },
          summary: buildSummary(items),
          items,
          errors: failedItems,
        };

        const dateStamp = new Date().toISOString().slice(0, 10);
        const safeUser = viewedUser.replace(/[^a-zA-Z0-9_-]/g, '_');
        const filename = `mdl-export-${safeUser}-${dateStamp}.json`;

        downloadJson(payload, filename);
        setProgress('Done! JSON file downloaded.', targets.length, targets.length, cacheHits, errors, '0s');

        const extraNote = errors > 0 ? ` (${errors} minor error(s) — logged in "errors").` : '';
        showMessage(
          `Exported ${items.length} titles to ${filename} in ${payload.options.duration_seconds}s.${extraNote}`
        );
      } catch (err) {
        if (err && err.name === 'AbortError') {
          showMessage('Export cancelled by user.', true);
          els.phaseLabel.textContent = 'Cancelled';
        } else {
          showMessage(`Export failed: ${err.message || err}`, true);
          els.phaseLabel.textContent = 'Error';
        }
      } finally {
        if (throttleTimer) clearTimeout(throttleTimer);
        setRunningState(false);
        abortController = null;
      }
    });
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, (ch) => {
      switch (ch) {
        case '&': return '&amp;';
        case '<': return '&lt;';
        case '>': return '&gt;';
        case '"': return '&quot;';
        case "'": return '&#39;';
        default: return ch;
      }
    });
  }

  createUI();
})();
