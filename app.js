/* ============================================================================
   FlightWall Web — Live ADS-B Glass Avionics Engine
   Browser companion to the FlightWall ESP32 Firmware
   ============================================================================ */
(() => {
  'use strict';

  // ---------------- Firmware-Matched Defaults ----------------
  const DEFAULTS = {
    lat: 39.4065,
    lon: -77.3458,
    radiusNm: 25,
    city: 'Frederick, MD',
    unit: 'mi',              // 'mi' (Statute Miles, firmware PFD default) or 'nm'
    brightness: 100,         // 25..100 (safe floor >= 25%)
    layout: 'responsive',    // 'responsive' | 'split' | 'landscape' | 'portrait'
    customRelay: '',
    watchTails: ['N1345G', 'N9616Q', 'N726JH', 'N7153W']
  };

  const MAX_WATCHLIST = 16;
  const TRAFFIC_POLL_MS = 10000;
  const TRAFFIC_POLL_RELAY_MS = 15000;
  const WATCH_POLL_MS = 15000;
  const WATCH_POLL_RELAY_MS = 30000;
  const MANUAL_HOLD_MS = 60000;
  const STORAGE_KEY = 'flightwall_web_cfg_v1';
  const META_CACHE_KEY = 'flightwall_hex_meta_v1';

  // ---------------- Runtime State ----------------
  const state = {
    cfg: loadConfig(),
    activeTab: 'pfd',
    flights: [],
    selectedHex: '',
    autoClosestMode: true,
    manualSelectMs: 0,
    inspectingWatchTail: '',
    dismissedWatchTails: new Set(),
    watchlist: [],          // [{ tail, icaoHex, activeOnAdsb, inFlight, matchedNonHex, lastSeenMs, data }]
    mfdZoomIdx: 0,          // 0 = 1x, 1 = 0.5x, 2 = 2x
    lastSource: 'opendata.adsb.fi',
    lastPollMs: 0,
    lastWatchPollMs: 0,
    watchPollCycle: 0,
    isWatchPolling: false,
    lastApiStatus: 'Initializing ADS-B airspace feed…',
    lastDetailStatus: 'Connecting to live transponder network',
    isOnline: true,
    isPolling: false,
    radarHitboxes: [],      // [{ hex, x, y }]
    currentModalPhoto: null
  };

  // Persistent caches (prevent disappearing aircraft age / owner / route flicker)
  const hexMetaCache = loadHexMetaCache();   // hex -> { year, desc, ownOp, mfg, model, icaoType, reg, photoUrl }
  const routeCache = new Map();              // callsign -> { valid, origin, originCity, originLat, originLon, dest, destCity, destLat, destLon, airline }
  const photoCache = new Map();              // key -> { url, credit, link }
  const inflightEnrich = new Set();
  const checkedYearHexes = new Set();      // avoid repeated adsb.fi /hex lookups per session

  // Initialize watchlist entries from saved tails
  syncWatchlistEntries();

  // ---------------- DOM References ----------------
  const $ = (id) => document.getElementById(id);

  // ---------------- Persistence ----------------
  function loadConfig() {
    try {
      const urlParams = new URLSearchParams(window.location.search);
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      const cfg = {
        lat: Number.isFinite(Number(parsed.lat)) ? Number(parsed.lat) : DEFAULTS.lat,
        lon: Number.isFinite(Number(parsed.lon)) ? Number(parsed.lon) : DEFAULTS.lon,
        radiusNm: clamp(parseInt(parsed.radiusNm || DEFAULTS.radiusNm, 10), 5, 150),
        city: typeof parsed.city === 'string' && parsed.city.trim() ? parsed.city.trim() : DEFAULTS.city,
        unit: parsed.unit === 'nm' ? 'nm' : 'mi',
        brightness: clamp(parseInt(parsed.brightness || DEFAULTS.brightness, 10), 25, 100),
        layout: ['responsive', 'split', 'landscape', 'portrait'].includes(parsed.layout) ? parsed.layout : 'responsive',
        customRelay: typeof parsed.customRelay === 'string' ? parsed.customRelay.trim() : '',
        watchTails: Array.isArray(parsed.watchTails) && parsed.watchTails.length
          ? parsed.watchTails.map(normalizeTail).filter(Boolean).slice(0, MAX_WATCHLIST)
          : [...DEFAULTS.watchTails]
      };
      if (urlParams.get('relay')) cfg.customRelay = urlParams.get('relay').trim();
      if (urlParams.get('lat') && urlParams.get('lon')) {
        const uLat = parseFloat(urlParams.get('lat'));
        const uLon = parseFloat(urlParams.get('lon'));
        if (Number.isFinite(uLat) && Number.isFinite(uLon)) {
          cfg.lat = uLat;
          cfg.lon = uLon;
          if (urlParams.get('city')) cfg.city = urlParams.get('city').trim();
        }
      }
      return cfg;
    } catch {
      return { ...DEFAULTS, watchTails: [...DEFAULTS.watchTails] };
    }
  }

  function saveConfig() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.cfg));
    } catch { /* ignore quota errors */ }
  }

  function loadHexMetaCache() {
    try {
      const raw = localStorage.getItem(META_CACHE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  function saveHexMetaCache() {
    try {
      const keys = Object.keys(hexMetaCache);
      if (keys.length > 350) {
        for (let i = 0; i < keys.length - 300; i++) delete hexMetaCache[keys[i]];
      }
      localStorage.setItem(META_CACHE_KEY, JSON.stringify(hexMetaCache));
    } catch { /* ignore */ }
  }

  function updateHexCache(hex, patch) {
    if (!hex) return;
    const k = hex.toUpperCase();
    const cur = hexMetaCache[k] || {};
    let changed = false;
    for (const [field, val] of Object.entries(patch)) {
      if (val !== undefined && val !== null && val !== '' && val !== 0 && cur[field] !== val) {
        cur[field] = val;
        changed = true;
      }
    }
    hexMetaCache[k] = cur;
    if (changed) saveHexMetaCache();
  }

  function syncWatchlistEntries() {
    const prevMap = new Map(state.watchlist.map((w) => [w.tail, w]));
    state.watchlist = state.cfg.watchTails.map((rawTail) => {
      const tail = normalizeTail(rawTail);
      const icaoHex = computeWatchHex(tail);
      const existing = prevMap.get(tail);
      if (existing) {
        existing.icaoHex = icaoHex;
        return existing;
      }
      return {
        tail,
        icaoHex,
        activeOnAdsb: false,
        inFlight: false,
        matchedNonHex: false,
        lastSeenMs: 0,
        data: null
      };
    });
  }

  // ---------------- Math & Aviation Helpers ----------------
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function normalizeTail(s) {
    const cleaned = String(s || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').trim();
    // Strip accidental hyphens on US N-numbers ("N-1345G" -> "N1345G") while keeping international hyphens ("C-FABC")
    if (/^N-[1-9]/.test(cleaned)) return cleaned.replace(/-/g, '');
    return cleaned;
  }

  function stripTailKey(s) {
    return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  function cleanHexCode(rawHex) {
    return String(rawHex || '').replace(/^[\s~]+/, '').trim().toUpperCase();
  }

  function isSixCharHex(s) {
    return /^[0-9A-F]{6}$/.test(String(s || '').trim().toUpperCase());
  }

  // Deterministic FAA Mode-S 24-bit ICAO hex encoder for US N-numbers (N1..N99999 -> A00001..ADF7C7).
  // Allows detecting broadcasting US watchlist aircraft even when tar1090-db lacks "r" or flight != tail.
  function usTailToIcaoHex(tail) {
    const t = stripTailKey(tail);
    if (t.length < 2 || t.length > 6 || t[0] !== 'N' || t[1] < '1' || t[1] > '9') return '';

    const FAA_ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // 24 valid letters (no I or O)
    let i = 1;
    while (i < t.length && t[i] >= '0' && t[i] <= '9') i++;
    const digits = t.slice(1, i);
    const suffix = t.slice(i);
    if (digits.length < 1 || digits.length > 5 || suffix.length > 2 || digits.length + suffix.length > 5) {
      return '';
    }
    const sIdx = [];
    for (const ch of suffix) {
      const idx = FAA_ALPHA.indexOf(ch);
      if (idx < 0) return '';
      sIdx.push(idx);
    }

    const WEIGHTS = [101711, 10111, 951, 35, 1];
    let offset = (Number(digits[0]) - 1) * WEIGHTS[0];
    for (let d = 1; d < digits.length; d++) {
      const suffixSpace = d <= 3 ? 601 : 25;
      offset += suffixSpace + Number(digits[d]) * WEIGHTS[d];
    }
    if (sIdx.length === 1) {
      const step = digits.length <= 3 ? 25 : 1;
      offset += 1 + sIdx[0] * step;
    } else if (sIdx.length === 2) {
      offset += 1 + sIdx[0] * 25 + 1 + sIdx[1];
    }
    return (0xA00001 + offset).toString(16).toUpperCase().padStart(6, '0');
  }

  function computeWatchHex(tail) {
    const usHex = usTailToIcaoHex(tail);
    if (usHex) return usHex;
    const stripped = stripTailKey(tail);
    return isSixCharHex(stripped) ? stripped : '';
  }

  function matchesWatchEntry(entry, rawHex, rawReg, rawCallsign) {
    const targetKey = stripTailKey(entry.tail);
    if (targetKey.length < 2) return { matched: false, byHex: false };

    const objHex = cleanHexCode(rawHex);
    if (entry.icaoHex && objHex && objHex === entry.icaoHex) {
      return { matched: true, byHex: true };
    }
    const regKey = stripTailKey(rawReg);
    const csKey = stripTailKey(rawCallsign);
    const hit = (regKey.length > 0 && regKey === targetKey) ||
                (csKey.length > 0 && csKey === targetKey);
    return { matched: hit, byHex: false };
  }

  function isWatchedAircraft(ac) {
    if (!ac) return false;
    return state.watchlist.some((w) => matchesWatchEntry(w, ac.hex, ac.reg, ac.callsign).matched);
  }

  function haversineMiles(lat1, lon1, lat2, lon2) {
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLon = (lon2 - lon1) * toRad;
    const a = Math.sin(dLat / 2) ** 2 +
              Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
    return 3958.7613 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function bearingDeg(lat1, lon1, lat2, lon2) {
    const toRad = Math.PI / 180;
    const dLon = (lon2 - lon1) * toRad;
    const y = Math.sin(dLon) * Math.cos(lat2 * toRad);
    const x = Math.cos(lat1 * toRad) * Math.sin(lat2 * toRad) -
              Math.sin(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.cos(dLon);
    return (Math.round((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360);
  }

  function cardinalDir(deg) {
    const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    return dirs[Math.round(((deg % 360) + 360) % 360 / 45) % 8];
  }

  function formatDist(miles) {
    if (!Number.isFinite(miles)) return 'LIVE';
    if (state.cfg.unit === 'nm') {
      const nm = miles / 1.15078;
      return nm >= 100 ? `${Math.round(nm)} NM` : `${nm.toFixed(1)} NM`;
    }
    return miles >= 100 ? `${Math.round(miles)} MI` : `${miles.toFixed(1)} MI`;
  }

  function isValidBuiltYear(yr) {
    const curYear = new Date().getUTCFullYear();
    return Number.isInteger(yr) && yr >= 1925 && yr <= curYear + 1;
  }

  function calcAircraftAge(yr) {
    const curYear = new Date().getUTCFullYear();
    return Math.max(0, curYear - yr);
  }

  function parseBuiltYear(raw) {
    if (!raw) return 0;
    const m = String(raw).match(/\b(19\d{2}|20\d{2})\b/);
    if (!m) return 0;
    const yr = parseInt(m[1], 10);
    return isValidBuiltYear(yr) ? yr : 0;
  }

  function isGeneralAviationCallsign(cs, reg) {
    if (!cs) return true;
    const u = cs.toUpperCase().trim();
    if (reg && u === reg.toUpperCase().trim()) return true;
    // US N-numbers (e.g. N172SP, N7153W) or Canadian C-F/C-G
    if (/^N[1-9]\d{0,4}[A-Z]{0,2}$/.test(u)) return true;
    if (/^C-[FG][A-Z]{3}$/.test(u)) return true;
    return false;
  }

  // ---------------- CORS-Safe Upstream JSON Fetcher + Rate-Limit Governor ----------------
  const relayState = {
    queue: Promise.resolve(),
    lastReqMs: 0,
    hostLastMs: new Map(),      // hostname -> timestamp
    cooldownUntil: new Map(),   // key ('r.jina.ai' or upstream hostname) -> timestamp
    strikes: new Map()          // key -> consecutive 429/503 count
  };

  function getCooldownRemainingSec(key) {
    const until = relayState.cooldownUntil.get(key) || 0;
    const diff = until - Date.now();
    return diff > 0 ? Math.ceil(diff / 1000) : 0;
  }

  function benchHost(key, retryAfterSec = 0) {
    const strikes = Math.min((relayState.strikes.get(key) || 0) + 1, 5);
    relayState.strikes.set(key, strikes);
    const expSec = Math.min(15 * Math.pow(2, strikes - 1), 180);
    const waitSec = Math.max(expSec, Number.isFinite(retryAfterSec) ? retryAfterSec : 0);
    relayState.cooldownUntil.set(key, Date.now() + waitSec * 1000);
    return waitSec;
  }

  function clearHostStrikes(key) {
    relayState.strikes.set(key, 0);
    relayState.cooldownUntil.delete(key);
  }

  function makeHttpError(msg, status, isRelayLimit = false, retryAfterSec = 0) {
    const err = new Error(msg);
    err.status = status;
    err.isRelayLimit = isRelayLimit;
    err.retryAfterSec = retryAfterSec;
    return err;
  }

  // Extracts JSON cleanly whether returned directly OR wrapped by r.jina.ai's text envelope
  function extractEmbeddedJson(text) {
    if (!text) throw new Error('Empty response');
    const trimmed = text.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      return JSON.parse(trimmed);
    }
    const marker = 'Markdown Content:';
    const idx = trimmed.indexOf(marker);
    const body = idx >= 0 ? trimmed.slice(idx + marker.length).trim() : trimmed;
    const firstBrace = body.search(/[\{\[]/);
    if (firstBrace < 0) throw new Error('No JSON payload found');
    const openCh = body[firstBrace];
    const closeCh = openCh === '{' ? '}' : ']';
    const lastBrace = body.lastIndexOf(closeCh);
    if (lastBrace <= firstBrace) throw new Error('Incomplete JSON payload');
    return JSON.parse(body.slice(firstBrace, lastBrace + 1));
  }

  function fetchViaRelay(targetUrl, timeoutMs = 10000) {
    const run = async () => {
      const relayBase = state.cfg.customRelay.replace(/\/+$/, '');
      const usingPublicRelay = !relayBase;
      const upstreamHost = (() => {
        try { return new URL(targetUrl).hostname; } catch { return 'upstream'; }
      })();

      if (usingPublicRelay) {
        const jinaWait = getCooldownRemainingSec('r.jina.ai');
        if (jinaWait > 0) {
          throw makeHttpError(`Relay rate-limited (${jinaWait}s cooldown)`, 429, true, jinaWait);
        }
      }
      const hostWait = getCooldownRemainingSec(upstreamHost);
      if (hostWait > 0) {
        throw makeHttpError(`${upstreamHost} rate-limited (${hostWait}s cooldown)`, 429, false, hostWait);
      }

      // Pace requests: keep keyless r.jina.ai < 18 req/min, and custom relay >= 1.2s per upstream host
      const minGapMs = usingPublicRelay ? 3300 : 1200;
      const lastMs = usingPublicRelay
        ? relayState.lastReqMs
        : (relayState.hostLastMs.get(upstreamHost) || 0);
      const elapsed = Date.now() - lastMs;
      if (elapsed < minGapMs) {
        await new Promise((r) => setTimeout(r, minGapMs - elapsed));
      }

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const fetchUrl = relayBase
          ? (relayBase.includes('?')
              ? `${relayBase}${encodeURIComponent(targetUrl)}`
              : `${relayBase}/?url=${encodeURIComponent(targetUrl)}`)
          : `https://r.jina.ai/${targetUrl}`;

        relayState.lastReqMs = Date.now();
        relayState.hostLastMs.set(upstreamHost, relayState.lastReqMs);

        const res = await fetch(fetchUrl, {
          method: 'GET',
          signal: ctrl.signal,
          cache: 'no-store'
        });

        if (!res.ok) {
          const retryAfter = parseInt(res.headers.get('Retry-After') || '0', 10) || 0;
          if (res.status === 429 || res.status === 503) {
            const key = usingPublicRelay ? 'r.jina.ai' : upstreamHost;
            const waitSec = benchHost(key, retryAfter);
            throw makeHttpError(`HTTP ${res.status} (${waitSec}s cooldown)`, res.status, usingPublicRelay, waitSec);
          }
          throw makeHttpError(`HTTP ${res.status}`, res.status, false, 0);
        }

        const txt = await res.text();
        if (txt.includes('Warning: Target URL returned error 429')) {
          const waitSec = benchHost(upstreamHost, 0);
          throw makeHttpError(`${upstreamHost} HTTP 429 (${waitSec}s cooldown)`, 429, false, waitSec);
        }
        if (txt.includes('Warning: Target URL returned error 403') || txt.includes('Warning: Target URL returned error 503')) {
          const waitSec = benchHost(upstreamHost, 0);
          throw makeHttpError(`${upstreamHost} blocked/busy (${waitSec}s cooldown)`, 503, false, waitSec);
        }

        if (usingPublicRelay) clearHostStrikes('r.jina.ai');
        clearHostStrikes(upstreamHost);
        return extractEmbeddedJson(txt);
      } finally {
        clearTimeout(timer);
      }
    };

    const next = relayState.queue.then(run, run);
    relayState.queue = next.catch(() => {});
    return next;
  }

  async function fetchDirectJson(url, timeoutMs = 7000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------- Normalize ADS-B v2/v3 Aircraft Object ----------------
  function normalizeAircraft(a) {
    const hex = String(a.hex || '').replace(/^~/, '').toUpperCase().trim();
    if (!hex) return null;

    const cached = hexMetaCache[hex] || {};
    const reg = normalizeTail(a.r || cached.reg || '');
    const rawCs = String(a.flight || '').trim().toUpperCase();
    const callsign = rawCs || reg || hex;
    const type = String(a.t || cached.icaoType || '').toUpperCase().trim();

    const hasPos = Number.isFinite(Number(a.lat)) && Number.isFinite(Number(a.lon));
    const lat = hasPos ? Number(a.lat) : NaN;
    const lon = hasPos ? Number(a.lon) : NaN;

    let onGround = false;
    let alt = 0;
    if (a.alt_baro === 'ground') {
      onGround = true;
      alt = 0;
    } else if (Number.isFinite(Number(a.alt_baro))) {
      alt = Math.round(Number(a.alt_baro));
    } else if (Number.isFinite(Number(a.alt_geom))) {
      alt = Math.round(Number(a.alt_geom));
    }

    const speed = Number.isFinite(Number(a.gs)) ? Math.round(Number(a.gs)) : 0;
    const track = a.track != null && a.track !== '' && Number.isFinite(Number(a.track))
      ? ((Math.round(Number(a.track)) % 360) + 360) % 360
      : (Number.isFinite(Number(a.true_heading)) ? Math.round(Number(a.true_heading)) % 360 : 0);
    const vrate = Number.isFinite(Number(a.baro_rate))
      ? Math.round(Number(a.baro_rate))
      : (Number.isFinite(Number(a.geom_rate)) ? Math.round(Number(a.geom_rate)) : 0);

    const squawk = String(a.squawk || '').trim();
    const category = String(a.category || '').trim();
    const emergency = a.emergency && a.emergency !== 'none' ? String(a.emergency).toUpperCase() : '';

    const yr = parseBuiltYear(a.year) || cached.year || 0;
    const desc = String(a.desc || cached.desc || '').trim();
    const ownOp = String(a.ownOp || cached.ownOp || '').trim();

    if (yr || desc || ownOp || reg || type) {
      updateHexCache(hex, { year: yr, desc, ownOp, reg, icaoType: type });
    }

    const distMiles = hasPos ? haversineMiles(state.cfg.lat, state.cfg.lon, lat, lon) : Infinity;
    const bearing = hasPos ? bearingDeg(state.cfg.lat, state.cfg.lon, lat, lon) : 0;

    return {
      hex,
      callsign,
      reg,
      type,
      desc,
      ownOp,
      builtYear: yr,
      lat,
      lon,
      hasPos,
      onGround,
      alt,
      speed,
      track,
      trackKnown: a.track != null && a.track !== '' && Number.isFinite(Number(a.track)),
      vrate,
      squawk,
      category,
      emergency,
      distMiles,
      bearing,
      seenMs: Date.now() - Math.round(Number(a.seen_pos || a.seen || 0) * 1000)
    };
  }

  // Ranks airborne/moving local aircraft ahead of stationary ground transponders (matching firmware)
  function compareLocalTargets(a, b) {
    if (a.onGround !== b.onGround) return a.onGround ? 1 : -1;
    return a.distMiles - b.distMiles;
  }

  function applyWatchlistMatch(entry, rawObj, normAc, byHex) {
    const wasActive = entry.activeOnAdsb;
    const wasAir = entry.inFlight;
    const prev = entry.data;

    const ac = normAc ? { ...normAc } : normalizeAircraft(rawObj);
    if (!ac) return { newlyActivated: false };

    const rawWasTisb = String((rawObj && rawObj.hex) || '').trim().startsWith('~');
    if ((rawWasTisb || !ac.hex) && entry.icaoHex) {
      ac.hex = entry.icaoHex;
    }
    if (!ac.reg || ac.reg === ac.hex) {
      ac.reg = entry.tail;
    }
    if (!ac.callsign || ac.callsign.startsWith('~')) {
      ac.callsign = entry.tail;
    }

    // Preserve enriched metadata across polls if a backup feed omitted optional fields
    if (prev) {
      if (!isValidBuiltYear(ac.builtYear) && isValidBuiltYear(prev.builtYear)) ac.builtYear = prev.builtYear;
      if (!ac.desc && prev.desc) ac.desc = prev.desc;
      if (!ac.ownOp && prev.ownOp) ac.ownOp = prev.ownOp;
      if (!ac.type && prev.type) ac.type = prev.type;
    }
    applyCachedMetaToObject(ac);

    const nowAir = !ac.onGround && (ac.alt > 100 || ac.speed > 35);
    entry.activeOnAdsb = true;
    entry.inFlight = nowAir;
    entry.matchedNonHex = !byHex;
    entry.lastSeenMs = Date.now();
    entry.data = ac;

    return { newlyActivated: !wasActive || (!wasAir && nowAir) };
  }

  function evaluateWatchlistAutoLock(newlyTriggeredEntry = null) {
    // Re-arm dismissed tails once their transponder powers off
    for (const dismissed of Array.from(state.dismissedWatchTails)) {
      const w = state.watchlist.find((x) => x.tail === dismissed);
      if (!w || !w.activeOnAdsb) state.dismissedWatchTails.delete(dismissed);
    }

    // Rising-edge priority: a watched aircraft that JUST turned on its transponder (or took off) claims lock!
    if (newlyTriggeredEntry && newlyTriggeredEntry.activeOnAdsb) {
      state.dismissedWatchTails.delete(newlyTriggeredEntry.tail);
      state.inspectingWatchTail = newlyTriggeredEntry.tail;
      if (newlyTriggeredEntry.data) enrichAircraft(newlyTriggeredEntry.data);
      return;
    }

    if (state.inspectingWatchTail) {
      const cur = state.watchlist.find((x) => x.tail === state.inspectingWatchTail);
      if (!cur || !cur.activeOnAdsb || !cur.data) {
        state.inspectingWatchTail = '';
      } else {
        return;
      }
    }

    if (!state.autoClosestMode) return;

    // Lock onto best active un-dismissed watchlist transponder (airborne first, then closest distance)
    let best = null;
    for (const w of state.watchlist) {
      if (!w.activeOnAdsb || !w.data || state.dismissedWatchTails.has(w.tail)) continue;
      if (!best ||
          (w.inFlight && !best.inFlight) ||
          (w.inFlight === best.inFlight && (w.data.distMiles || Infinity) < (best.data.distMiles || Infinity))) {
        best = w;
      }
    }
    if (best) {
      state.inspectingWatchTail = best.tail;
      if (best.data) enrichAircraft(best.data);
    }
  }

  // ---------------- Live ADS-B Sector Poll ----------------
  async function pollSectorTraffic() {
    if (state.isPolling) return;
    state.isPolling = true;
    updatePulseIndicator();

    const { lat, lon, radiusNm } = state.cfg;
    const fiUrl = `https://opendata.adsb.fi/api/v3/lat/${lat.toFixed(4)}/lon/${lon.toFixed(4)}/dist/${radiusNm}`;
    const lolUrl = `https://api.adsb.lol/v2/point/${lat.toFixed(4)}/${lon.toFixed(4)}/${radiusNm}`;

    try {
      state.lastApiStatus = `Polling opendata.adsb.fi (${radiusNm} NM)…`;
      let payload = null;
      try {
        payload = await fetchViaRelay(fiUrl, 10500);
        state.lastSource = 'opendata.adsb.fi';
      } catch (fiErr) {
        // If the shared relay itself is rate-limited, don't immediately hit backup through the same relay
        if (fiErr && fiErr.isRelayLimit) throw fiErr;

        state.lastApiStatus = 'Primary busy — polling backup api.adsb.lol…';
        payload = await fetchViaRelay(lolUrl, 10500);
        state.lastSource = 'api.adsb.lol';
      }

      const rawList = Array.isArray(payload.ac) ? payload.ac : (Array.isArray(payload.aircraft) ? payload.aircraft : []);
      const maxMiles = radiusNm * 1.15078 * 1.08;

      // 1) Immediately cross-match raw sector feed against Watchlist (by Mode-S ICAO hex, tail reg, or callsign),
      //    allowing up to 90s seen window & pre-GPS ramp transponders just like the 4x4 firmware!
      syncWatchlistEntries();
      let localWatchTrigger = null;
      if (state.watchlist.length > 0) {
        for (const raw of rawList) {
          const seenSec = Number(raw.seen ?? 0);
          if (seenSec > 90) continue;
          for (const entry of state.watchlist) {
            const hit = matchesWatchEntry(entry, raw.hex, raw.r, raw.flight);
            if (hit.matched) {
              const res = applyWatchlistMatch(entry, raw, null, hit.byHex);
              if (res.newlyActivated && !localWatchTrigger) localWatchTrigger = entry;
            }
          }
        }
      }

      // 2) Filter fresh airborne/ground local sector traffic (skip >30s ghost positions so landed planes don't hold #1)
      const parsed = [];
      for (const raw of rawList) {
        const seenSec = Number(raw.seen ?? 0);
        const seenPosSec = Number(raw.seen_pos ?? seenSec);
        if (seenSec > 28 || seenPosSec > 35) continue;
        const ac = normalizeAircraft(raw);
        if (ac && ac.hasPos && ac.distMiles <= maxMiles) {
          parsed.push(ac);
        }
      }
      parsed.sort(compareLocalTargets);
      const topSector = parsed.slice(0, 45);

      state.flights = topSector;
      state.isOnline = true;
      state.lastPollMs = Date.now();
      state.lastApiStatus = `${topSector.length} aircraft within ${radiusNm} NM`;
      state.lastDetailStatus = `Source: ${state.lastSource} · Updated ${new Date().toLocaleTimeString()}`;

      // Expire manual selection back to Auto Closest #1 after timeout
      if (!state.autoClosestMode && !state.inspectingWatchTail && Date.now() - state.manualSelectMs > MANUAL_HOLD_MS) {
        state.autoClosestMode = true;
      }

      if (state.autoClosestMode || !topSector.some((f) => f.hex === state.selectedHex)) {
        state.selectedHex = topSector.length ? topSector[0].hex : '';
      }

      evaluateWatchlistAutoLock(localWatchTrigger);

      renderAll();
      const active = getActiveAircraft();
      if (active) enrichAircraft(active);
    } catch (err) {
      const isLimit = err && (err.status === 429 || err.status === 503);
      state.isOnline = isLimit && state.flights.length > 0;
      if (isLimit) {
        const wait = err.retryAfterSec ? `${err.retryAfterSec}s` : 'soon';
        state.lastApiStatus = `ADS-B rate-limited — cooling down (${wait})`;
        state.lastDetailStatus = state.cfg.customRelay
          ? String(err.message || err)
          : 'Shared relay busy — add free Cloudflare Worker in SETUP for 10s polling';
      } else {
        state.lastApiStatus = 'ADS-B feed unreachable — retrying automatically';
        state.lastDetailStatus = String(err && err.message ? err.message : err);
      }
      renderAll();
    } finally {
      state.isPolling = false;
      updatePulseIndicator();
    }
  }

  // ---------------- Global Multi-Modal Watchlist Poll (ICAO Hex + Reg + Callsign) ----------------
  async function fetchWatchlistEndpoint(fiPath, lolPath) {
    const fiUrl = `https://opendata.adsb.fi/api/v2/${fiPath}`;
    const lolUrl = `https://api.adsb.lol/v2/${lolPath}`;
    try {
      return await fetchViaRelay(fiUrl, 10000);
    } catch (fiErr) {
      if (fiErr && fiErr.isRelayLimit) throw fiErr;
      return await fetchViaRelay(lolUrl, 10000);
    }
  }

  async function pollWatchlist(thorough = false) {
    if (state.isWatchPolling) return false;
    syncWatchlistEntries();
    if (!state.watchlist.length) {
      renderAll();
      return true;
    }

    state.isWatchPolling = true;
    state.watchPollCycle++;
    const seen = new Set();
    let newlyTriggered = null;
    let anyEndpointOk = false;

    const ingestPayload = (payload) => {
      const list = Array.isArray(payload?.ac) ? payload.ac : (Array.isArray(payload?.aircraft) ? payload.aircraft : []);
      for (const raw of list) {
        const seenSec = Number(raw.seen ?? 0);
        if (seenSec > 90) continue; // Allow low-rate ground/ramp Mode-S & UAT squitters up to 90s
        for (const entry of state.watchlist) {
          const hit = matchesWatchEntry(entry, raw.hex, raw.r, raw.flight);
          if (hit.matched) {
            const res = applyWatchlistMatch(entry, raw, null, hit.byHex);
            seen.add(entry.tail);
            if (res.newlyActivated && !newlyTriggered) newlyTriggered = entry;
          }
        }
      }
    };

    try {
      // 1) Primary multi-hex query for all US N-numbers & 6-char ICAO hex entries.
      //    Queries readsb's primary Mode-S index directly — catches aircraft even without "r" in tar1090-db
      //    or when flying under an airline/charter/CAP callsign, in a single relay call!
      const hexList = state.watchlist.map((w) => w.icaoHex.toLowerCase()).filter(Boolean);
      if (hexList.length > 0) {
        const hexCsv = encodeURIComponent(hexList.join(','));
        const payload = await fetchWatchlistEndpoint(`hex/${hexCsv}`, `hex/${hexCsv}`);
        anyEndpointOk = true;
        ingestPayload(payload);
      }

      // 2) FAA SWIM / 978 MHz UAT + Global Multi-Reg Fallback for any unseen tails!
      //    Catches low-altitude 978 MHz UAT GA aircraft (e.g. Cessna 172s tracked by FAA ground towers
      //    like F-BDWU1 / F-BDWY1) even when outside volunteer 1090ES / ADS-R receiver coverage!
      const unseenRegTargets = state.watchlist
        .filter((w) => !seen.has(w.tail))
        .map((w) => w.tail)
        .filter((t) => t.length >= 2);

      if (unseenRegTargets.length > 0) {
        const regCsv = encodeURIComponent(unseenRegTargets.join(','));
        const faaUrl = `https://data-cloud.flightradar24.com/zones/fcgi/feed.js?reg=${regCsv}&faa=1&satellite=1&mlat=1&flarm=1&adsb=1&gnd=1&air=1&vehicles=0&estimated=1&gliders=1&stats=0`;
        try {
          const faaData = await fetchViaRelay(faaUrl, 9500);
          if (faaData && typeof faaData === 'object') {
            anyEndpointOk = true;
            const nowSec = Date.now() / 1000;
            for (const [k, v] of Object.entries(faaData)) {
              if (k === 'full_count' || k === 'version' || !Array.isArray(v) || v.length < 15) continue;
              const tsSec = Number(v[10] || 0);
              if (tsSec > 0 && (nowSec - tsSec) > 120) continue; // Ignore powered-off / landed stale tracks
              const synthRaw = {
                hex: String(v[0] || ''),
                lat: Number(v[1]),
                lon: Number(v[2]),
                track: Number(v[3] || 0),
                alt_baro: Number(v[14]) === 1 ? 'ground' : Number(v[4] || 0),
                gs: Number(v[5] || 0),
                squawk: String(v[6] || ''),
                t: String(v[8] || ''),
                r: String(v[9] || ''),
                vrate: Number(v[15] || 0),
                baro_rate: Number(v[15] || 0),
                flight: String(v[16] || v[9] || ''),
                seen: tsSec > 0 ? Math.max(0, nowSec - tsSec) : 0
              };
              const origCode = String(v[11] || '').trim().toUpperCase();
              const destCode = String(v[12] || '').trim().toUpperCase();
              for (const entry of state.watchlist) {
                const hit = matchesWatchEntry(entry, synthRaw.hex, synthRaw.r, synthRaw.flight);
                if (hit.matched) {
                  const res = applyWatchlistMatch(entry, synthRaw, null, false);
                  seen.add(entry.tail);
                  if (origCode && destCode && entry.data && entry.data.callsign && !routeCache.has(entry.data.callsign)) {
                    routeCache.set(entry.data.callsign, {
                      valid: true,
                      origin: origCode,
                      originCity: 'FAA Departure',
                      dest: destCode,
                      destCity: 'FAA Destination',
                      airline: 'FAA SWIM / 978 UAT'
                    });
                  }
                  if (res.newlyActivated && !newlyTriggered) newlyTriggered = entry;
                }
              }
            }
          }
        } catch { /* fall through to registration/callsign check if needed */ }
      }

      // 3) Multi-registration & multi-callsign query for non-US tails, active non-hex/TIS-B targets, or thorough sweep
      const hasCustomRelay = Boolean(state.cfg.customRelay);
      const doPeriodicFallback = thorough ||
        (hasCustomRelay ? (state.watchPollCycle % 3 === 0) : (state.watchPollCycle % 4 === 0)) ||
        !anyEndpointOk;

      const regTargets = state.watchlist
        .filter((w) => !seen.has(w.tail) && (!w.icaoHex || w.matchedNonHex || doPeriodicFallback))
        .map((w) => w.tail);

      if (regTargets.length > 0) {
        const regCsv = encodeURIComponent(regTargets.join(','));
        const payload = await fetchWatchlistEndpoint(`registration/${regCsv}`, `reg/${regCsv}`);
        anyEndpointOk = true;
        ingestPayload(payload);
      }

      const doCsFallback = thorough || (hasCustomRelay && (state.watchPollCycle % 3 === 2));
      const csTargets = state.watchlist
        .filter((w) => !seen.has(w.tail) && (!w.icaoHex || w.matchedNonHex || doCsFallback))
        .map((w) => stripTailKey(w.tail))
        .filter((s) => s.length >= 2);

      if (csTargets.length > 0) {
        const csCsv = encodeURIComponent(csTargets.join(','));
        const payload = await fetchWatchlistEndpoint(`callsign/${csCsv}`, `callsign/${csCsv}`);
        anyEndpointOk = true;
        ingestPayload(payload);
      }

      if (!anyEndpointOk) return false;

      // 4) Graceful expiration (45s grace window on background polls prevents single-packet ramp dropouts)
      const nowMs = Date.now();
      for (const entry of state.watchlist) {
        if (!seen.has(entry.tail)) {
          const graceValid = !thorough && entry.activeOnAdsb && entry.lastSeenMs > 0 && (nowMs - entry.lastSeenMs < 45000);
          if (!graceValid) {
            entry.activeOnAdsb = false;
            entry.inFlight = false;
            entry.matchedNonHex = false;
            entry.data = null;
            state.dismissedWatchTails.delete(entry.tail);
            if (state.inspectingWatchTail === entry.tail) {
              state.inspectingWatchTail = '';
            }
          }
        }
      }

      state.lastWatchPollMs = Date.now();
      evaluateWatchlistAutoLock(newlyTriggered);
      renderAll();
      return true;
    } catch {
      // Preserve last known watchlist state quietly on transient rate-limit/network error
      return false;
    } finally {
      state.isWatchPolling = false;
    }
  }

  // ---------------- Route, Owner, Type, Year & Photo Enrichment ----------------
  async function enrichAircraft(ac) {
    if (!ac || !ac.hex) return;
    const hex = ac.hex.toUpperCase();
    const cs = (ac.callsign || '').toUpperCase().trim();

    // 1. Aircraft Metadata (Owner, Manufacturer, Model, Photo fallback) via native-CORS adsbdb
    const metaKey = `meta:${hex}`;
    if (!inflightEnrich.has(metaKey)) {
      const cached = hexMetaCache[hex] || {};
      if (!cached.mfg || !cached.ownOp) {
        inflightEnrich.add(metaKey);
        fetchDirectJson(`https://api.adsbdb.com/v0/aircraft/${encodeURIComponent(hex)}`)
          .then((res) => {
            const a = res && res.response && res.response.aircraft;
            if (a) {
              updateHexCache(hex, {
                mfg: a.manufacturer || '',
                model: a.type || '',
                icaoType: a.icao_type || ac.type || '',
                reg: normalizeTail(a.registration || ac.reg || ''),
                ownOp: cached.ownOp || a.registered_owner || '',
                adsbdbPhoto: a.url_photo || a.url_photo_thumbnail || ''
              });
              applyCachedMetaToFlight(hex);
              renderAll();
            }
          })
          .catch(() => {})
          .finally(() => inflightEnrich.delete(metaKey));
      }
    }

    // 2. On-demand Built-Year enrichment via single-hex opendata.adsb.fi if missing
    //    (Skip if already checked this session, or if using shared keyless relay while busy)
    const yearKey = `yr:${hex}`;
    const relayBusy = !state.cfg.customRelay &&
      (getCooldownRemainingSec('r.jina.ai') > 0 || getCooldownRemainingSec('opendata.adsb.fi') > 0);
    if (!isValidBuiltYear(ac.builtYear) && !checkedYearHexes.has(hex) && !relayBusy && !inflightEnrich.has(yearKey)) {
      const cached = hexMetaCache[hex] || {};
      if (isValidBuiltYear(cached.year)) {
        ac.builtYear = cached.year;
      } else {
        checkedYearHexes.add(hex);
        inflightEnrich.add(yearKey);
        fetchViaRelay(`https://opendata.adsb.fi/api/v2/hex/${hex.toLowerCase()}`, 8500)
          .then((data) => {
            const list = (data && (data.ac || data.aircraft)) || [];
            if (list.length) {
              const yr = parseBuiltYear(list[0].year);
              updateHexCache(hex, {
                year: yr || undefined,
                desc: list[0].desc || undefined,
                ownOp: list[0].ownOp || undefined
              });
              applyCachedMetaToFlight(hex);
              renderAll();
            }
          })
          .catch(() => {})
          .finally(() => inflightEnrich.delete(yearKey));
      }
    }

    // 3. Flight Route (Origin -> Destination + Airline) via native-CORS adsbdb + vrs-standing-data
    if (cs && !isGeneralAviationCallsign(cs, ac.reg) && !routeCache.has(cs)) {
      const routeKey = `rt:${cs}`;
      if (!inflightEnrich.has(routeKey)) {
        inflightEnrich.add(routeKey);
        (async () => {
          try {
            const data = await fetchDirectJson(`https://api.adsbdb.com/v0/callsign/${encodeURIComponent(cs)}`);
            const fr = data && data.response && data.response.flightroute;
            if (fr && fr.origin && fr.destination) {
              routeCache.set(cs, {
                valid: true,
                origin: fr.origin.iata_code || fr.origin.icao_code || '---',
                originIcao: fr.origin.icao_code || '',
                originCity: fr.origin.municipality || fr.origin.name || 'Origin',
                originLat: Number(fr.origin.latitude),
                originLon: Number(fr.origin.longitude),
                dest: fr.destination.iata_code || fr.destination.icao_code || '---',
                destIcao: fr.destination.icao_code || '',
                destCity: fr.destination.municipality || fr.destination.name || 'Destination',
                destLat: Number(fr.destination.latitude),
                destLon: Number(fr.destination.longitude),
                airline: (fr.airline && fr.airline.name) || ''
              });
              renderAll();
              return;
            }
          } catch { /* try standing-data fallback */ }

          try {
            const prefix = cs.slice(0, 2);
            const vrs = await fetchDirectJson(`https://vrs-standing-data.adsb.lol/routes/${encodeURIComponent(prefix)}/${encodeURIComponent(cs)}.json`);
            const codes = String(vrs._airport_codes_iata || vrs.airport_codes || '').split('-').filter(Boolean);
            if (codes.length >= 2) {
              routeCache.set(cs, {
                valid: true,
                origin: codes[0],
                originCity: 'Origin Airport',
                dest: codes[codes.length - 1],
                destCity: 'Destination Airport',
                airline: vrs.airline_code || ''
              });
              renderAll();
              return;
            }
          } catch { /* no scheduled route */ }

          routeCache.set(cs, { valid: false });
          renderAll();
        })().finally(() => inflightEnrich.delete(routeKey));
      }
    }

    // 4. Live Aircraft Photo (Planespotters native CORS -> adsbdb -> airport-data)
    const pKey = hex;
    if (!photoCache.has(pKey) && !inflightEnrich.has(`ph:${pKey}`)) {
      inflightEnrich.add(`ph:${pKey}`);
      const activeNow = getActiveAircraft();
      if (activeNow && activeNow.hex === hex) $('photoLoadingPill').classList.remove('hidden');

      (async () => {
        let found = null;
        // Tier 1: Planespotters by hex (then by registration)
        const psUrls = [`https://api.planespotters.net/pub/photos/hex/${encodeURIComponent(hex)}`];
        if (ac.reg) psUrls.push(`https://api.planespotters.net/pub/photos/reg/${encodeURIComponent(ac.reg)}`);
        for (const u of psUrls) {
          try {
            const ps = await fetchDirectJson(u, 6500);
            if (ps && Array.isArray(ps.photos) && ps.photos.length) {
              const ph = ps.photos[0];
              const src = (ph.thumbnail_large && ph.thumbnail_large.src) || (ph.thumbnail && ph.thumbnail.src);
              if (src) {
                found = {
                  url: ensureHttpsImage(src),
                  credit: ph.photographer ? `Photo © ${ph.photographer}` : 'Planespotters.net',
                  link: ph.link || ''
                };
                break;
              }
            }
          } catch { /* continue */ }
        }

        // Tier 2: adsbdb cached photo URL
        if (!found) {
          const cached = hexMetaCache[hex] || {};
          if (cached.adsbdbPhoto) {
            found = {
              url: ensureHttpsImage(cached.adsbdbPhoto),
              credit: 'Photo via Airport-Data / ADS-B DB',
              link: ''
            };
          }
        }

        // Tier 3: airport-data.com thumbnail lookup via relay
        if (!found) {
          try {
            const ad = await fetchViaRelay(`https://airport-data.com/api/ac_thumb.json?m=${encodeURIComponent(hex)}&n=1`, 7500);
            if (ad && Array.isArray(ad.data) && ad.data.length && ad.data[0].image) {
              found = {
                url: ensureHttpsImage(ad.data[0].image),
                credit: ad.data[0].photographer ? `Photo © ${ad.data[0].photographer}` : 'Airport-Data.com',
                link: ad.data[0].link || ''
              };
            }
          } catch { /* use vector blueprint */ }
        }

        if (found) {
          const ok = await preloadImage(found.url);
          photoCache.set(pKey, ok ? found : { url: '', credit: 'Vector Silhouette Profile', link: '' });
        } else {
          photoCache.set(pKey, { url: '', credit: 'Vector Silhouette Profile', link: '' });
        }
        renderAll();
      })().finally(() => {
        inflightEnrich.delete(`ph:${pKey}`);
        $('photoLoadingPill').classList.add('hidden');
      });
    }
  }

  function ensureHttpsImage(url) {
    if (!url) return '';
    if (url.startsWith('http://')) {
      return `https://wsrv.nl/?url=${encodeURIComponent(url)}`;
    }
    return url;
  }

  function preloadImage(url) {
    return new Promise((resolve) => {
      const img = new Image();
      const t = setTimeout(() => resolve(false), 7500);
      img.onload = () => { clearTimeout(t); resolve(true); };
      img.onerror = () => { clearTimeout(t); resolve(false); };
      img.src = url;
    });
  }

  function applyCachedMetaToObject(f) {
    if (!f || !f.hex) return;
    const cached = hexMetaCache[f.hex.toUpperCase()];
    if (!cached) return;
    if (!isValidBuiltYear(f.builtYear) && isValidBuiltYear(cached.year)) f.builtYear = cached.year;
    if (!f.desc && cached.desc) f.desc = cached.desc;
    if (!f.ownOp && cached.ownOp) f.ownOp = cached.ownOp;
    if (!f.reg && cached.reg) f.reg = cached.reg;
    if (!f.type && cached.icaoType) f.type = cached.icaoType;
  }

  function applyCachedMetaToFlight(hex) {
    const cached = hexMetaCache[hex];
    if (!cached) return;
    const apply = (f) => {
      if (!f || f.hex !== hex) return;
      applyCachedMetaToObject(f);
    };
    state.flights.forEach(apply);
    state.watchlist.forEach((w) => apply(w.data));
  }

  // ---------------- Active Aircraft Resolution ----------------
  function getActiveAircraft() {
    if (state.inspectingWatchTail) {
      const w = state.watchlist.find((x) => x.tail === state.inspectingWatchTail);
      if (w && w.activeOnAdsb && w.data) return w.data;
      state.inspectingWatchTail = '';
    }
    if (!state.flights.length) return null;
    if (state.autoClosestMode) return state.flights[0];
    return state.flights.find((f) => f.hex === state.selectedHex) || state.flights[0];
  }

  function buildAircraftTypeDisplay(ac) {
    const cached = hexMetaCache[ac.hex] || {};
    if (ac.desc) return ac.desc;
    if (cached.mfg && cached.model) {
      const mfgU = cached.mfg.toUpperCase();
      const modU = cached.model.toUpperCase();
      return modU.startsWith(mfgU) ? cached.model : `${cached.mfg} ${cached.model}`;
    }
    if (cached.desc) return cached.desc;
    if (ac.type) return `ICAO Type ${ac.type}`;
    return 'ADS-B Transponder Target';
  }

  function buildAircraftOwnerDisplay(ac) {
    const cached = hexMetaCache[ac.hex] || {};
    if (ac.ownOp) return ac.ownOp;
    if (cached.ownOp) return cached.ownOp;
    const rt = routeCache.get(ac.callsign);
    if (rt && rt.airline) return rt.airline;
    return isGeneralAviationCallsign(ac.callsign, ac.reg) ? 'Private / General Aviation' : 'Commercial / Operator Unlisted';
  }

  // ---------------- Vector Aircraft Blueprint Silhouettes ----------------
  function getBlueprintSvg(ac) {
    const t = (ac.type || '').toUpperCase();
    const cat = (ac.category || '').toUpperCase();
    const desc = (ac.desc || '').toUpperCase();
    const isHeli = cat === 'A7' || t.startsWith('EC') || t.startsWith('R44') || t.startsWith('UH') || t.startsWith('S76') || desc.includes('HELICOPTER') || desc.includes('BELL ');
    const isLightJet = /^C25|^C5\d\d|^C6\d\d|^C7\d\d|^E50P|^E55P|^SF50|^HDJT|^EA50|^LJ\d|^PRM1|^FA\d|^GLF|^CL\d/.test(t) ||
      desc.includes('CITATION') || desc.includes('PHENOM') || desc.includes('LEARJET') || desc.includes('GULFSTREAM') || desc.includes('FALCON') || desc.includes('JET');
    const isProp = !isHeli && !isLightJet && (
      cat === 'A1' || /^C1\d\d|^C20|^P28|^PA\d\d|^SR2|^BE\d\d|^DA4|^M20|^RV\d/.test(t) ||
      desc.includes('CESSNA 1') || desc.includes('SKYHAWK') || desc.includes('PIPER') || desc.includes('CIRRUS')
    );

    if (isHeli) {
      return `<svg viewBox="0 0 220 120" fill="none" xmlns="http://www.w3.org/2000/svg">
        <line x1="25" y1="24" x2="175" y2="24" stroke="#38BDF8" stroke-width="3" stroke-linecap="round"/>
        <line x1="100" y1="24" x2="100" y2="38" stroke="#7B8EA8" stroke-width="3"/>
        <path d="M62 56 C62 40 82 36 112 36 C136 36 146 48 146 60 C146 72 132 78 106 78 L80 78 L40 66 L26 52 L32 48 L44 58 Z" fill="#162844" stroke="#38BDF8" stroke-width="2.5"/>
        <path d="M114 40 C132 40 142 48 142 58 L114 58 Z" fill="#38BDF8" fill-opacity="0.25"/>
        <path d="M78 78 L72 92 M124 78 L130 92 M60 92 L144 92 C149 92 152 89 154 86" stroke="#CBD5E1" stroke-width="2.5" stroke-linecap="round"/>
      </svg>`;
    }
    if (isProp) {
      // High-wing Cessna Skyhawk-style blueprint
      return `<svg viewBox="0 0 220 120" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M110 14 C115 14 118 22 118 32 L118 44 L196 46 L196 58 L118 57 L115 88 L142 98 L142 106 L110 101 L78 106 L78 98 L105 88 L102 57 L24 58 L24 46 L102 44 L102 32 C102 22 105 14 110 14 Z" fill="#162844" stroke="#34D399" stroke-width="2.5" stroke-linejoin="round"/>
        <line x1="94" y1="12" x2="126" y2="12" stroke="#FBBF24" stroke-width="2.5" stroke-linecap="round"/>
      </svg>`;
    }
    // Modern swept-wing jet blueprint
    return `<svg viewBox="0 0 220 120" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M110 10 C115 10 118 22 118 35 L118 48 L194 74 L194 83 L118 67 L116 94 L142 106 L142 112 L110 104 L78 112 L78 106 L104 94 L102 67 L26 83 L26 74 L102 48 L102 35 C102 22 105 10 110 10 Z" fill="#162844" stroke="#38BDF8" stroke-width="2.5" stroke-linejoin="round"/>
    </svg>`;
  }

  // ---------------- Canvas 1: Cockpit Heading Tape ----------------
  function drawHeadingTape(headingDeg, tcasBearing) {
    const canvas = $('headingTapeCanvas');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    const w = rect.width;
    const h = rect.height;
    const midX = w / 2;
    const pxPerDeg = Math.max(4.5, Math.min(7.5, w / 110));
    const spanDeg = Math.ceil((w / 2) / pxPerDeg);

    ctx.fillStyle = '#111A2E';
    ctx.fillRect(0, 0, w, h);

    ctx.font = '700 11px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';

    for (let offset = -spanDeg; offset <= spanDeg; offset++) {
      const deg = ((Math.round(headingDeg) + offset) % 360 + 360) % 360;
      const px = midX + offset * pxPerDeg;
      if (px < 12 || px > w - 12) continue;

      if (deg % 30 === 0) {
        ctx.strokeStyle = '#CBD5E1';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(px, h - 11);
        ctx.lineTo(px, h - 1);
        ctx.stroke();

        const isCard = deg % 90 === 0;
        ctx.fillStyle = isCard ? '#38BDF8' : '#CBD5E1';
        const lbl = deg === 0 ? 'N' : deg === 90 ? 'E' : deg === 180 ? 'S' : deg === 270 ? 'W' : String(deg / 10).padStart(2, '0');
        ctx.fillText(lbl, px, 14);
      } else if (deg % 10 === 0) {
        ctx.strokeStyle = '#2D4263';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(px, h - 7);
        ctx.lineTo(px, h - 1);
        ctx.stroke();
      }
    }

    // Magenta bearing bug (bearing from home to aircraft relative to aircraft's heading)
    if (Number.isFinite(tcasBearing)) {
      const relBrg = ((tcasBearing - headingDeg + 540) % 360) - 180;
      const bugX = clamp(midX + relBrg * pxPerDeg, 14, w - 14);
      ctx.fillStyle = '#A78BFA';
      ctx.beginPath();
      ctx.moveTo(bugX, h - 14);
      ctx.lineTo(bugX - 5, h - 4);
      ctx.lineTo(bugX + 5, h - 4);
      ctx.closePath();
      ctx.fill();
    }

    // Center heading readout box
    const boxW = 64, boxH = 22;
    ctx.fillStyle = '#0B111E';
    ctx.strokeStyle = '#38BDF8';
    ctx.lineWidth = 1.5;
    roundRect(ctx, midX - boxW / 2, 4, boxW, boxH, 5, true, true);

    ctx.fillStyle = '#F1F5F9';
    ctx.font = '800 12px "JetBrains Mono", monospace';
    ctx.fillText(`${String(Math.round(headingDeg) % 360).padStart(3, '0')}°`, midX, 19);
  }

  // ---------------- Canvas 2: North-up geographic MFD ----------------
  const mfdView = { basemap: true, labels: true, vectors: true, tiles: new Map() };
  const NM_PER_RAD = 3440.065;
  const DEG = Math.PI / 180;
  const MAP_TILE = 256;
  const MAP_MAX_LAT = 85.05112878;

  function getMfdRangeNm() {
    if (state.mfdZoomIdx === 1) return Math.max(5, Math.round(state.cfg.radiusNm / 2));
    if (state.mfdZoomIdx === 2) return Math.min(150, state.cfg.radiusNm * 2);
    return state.cfg.radiusNm;
  }

  function mfdMercator(lat, lon) {
    const phi = clamp(lat, -MAP_MAX_LAT, MAP_MAX_LAT) * DEG;
    return { x: (lon + 180) / 360, y: (1 - Math.asinh(Math.tan(phi)) / Math.PI) / 2 };
  }

  function mfdDestination(lat, lon, bearing, nm) {
    const phi = lat * DEG, lambda = lon * DEG, az = bearing * DEG, d = nm / NM_PER_RAD;
    const nextPhi = Math.asin(clamp(Math.sin(phi) * Math.cos(d) + Math.cos(phi) * Math.sin(d) * Math.cos(az), -1, 1));
    const nextLambda = lambda + Math.atan2(Math.sin(az) * Math.sin(d) * Math.cos(phi), Math.cos(d) - Math.sin(phi) * Math.sin(nextPhi));
    return { lat: nextPhi / DEG, lon: ((nextLambda / DEG + 540) % 360) - 180 };
  }

  function mfdProjection(w, h, rangeNm) {
    const cx = w / 2, cy = h / 2;
    const outer = Math.max(20, Math.min(w, h) / 2 - 33);
    const pxPerNm = outer / rangeNm;
    const polar = Math.abs(state.cfg.lat) + rangeNm / 60 > 82;
    const center = mfdMercator(state.cfg.lat, state.cfg.lon);
    const worldPx = pxPerNm * 2 * Math.PI * NM_PER_RAD * Math.max(0.01, Math.cos(state.cfg.lat * DEG));
    const project = (lat, lon) => {
      if (polar) {
        const distance = haversineMiles(state.cfg.lat, state.cfg.lon, lat, lon) / 1.15078;
        const az = bearingDeg(state.cfg.lat, state.cfg.lon, lat, lon) * DEG;
        return { x: cx + Math.sin(az) * distance * pxPerNm, y: cy - Math.cos(az) * distance * pxPerNm };
      }
      const p = mfdMercator(lat, lon);
      const dx = p.x - center.x - Math.round(p.x - center.x);
      return { x: cx + dx * worldPx, y: cy + (p.y - center.y) * worldPx };
    };
    return { cx, cy, outer, pxPerNm, center, worldPx, project, polar };
  }

  function mfdGetTile(z, x, y) {
    const key = z + '/' + x + '/' + y;
    let entry = mfdView.tiles.get(key);
    if (entry && !(entry.status === 'error' && Date.now() - entry.failedAt > 120000)) {
      // Keep the recently used map tiles in memory so polling does not reload them.
      mfdView.tiles.delete(key);
      mfdView.tiles.set(key, entry);
      return entry;
    }
    entry = { img: new Image(), status: 'loading', failedAt: 0 };
    mfdView.tiles.set(key, entry);
    while (mfdView.tiles.size > 128) mfdView.tiles.delete(mfdView.tiles.keys().next().value);
    entry.img.onload = () => { entry.status = 'ready'; };
    entry.img.onerror = () => { entry.status = 'error'; entry.failedAt = Date.now(); };
    entry.img.src = 'https://tile.openstreetmap.org/' + key + '.png';
    return entry;
  }

  function drawMfdBasemap(ctx, w, h, p) {
    ctx.fillStyle = mfdView.basemap && !p.polar ? '#e3e7e5' : '#11191e';
    ctx.fillRect(0, 0, w, h);
    if (!mfdView.basemap || p.polar) {
      // Geographic traffic projection is retained if cartography is hidden or unavailable.
      ctx.strokeStyle = '#1c2b32';
      ctx.lineWidth = 1;
      const step = Math.max(30, p.outer / 3);
      ctx.beginPath();
      for (let x = p.cx % step; x < w; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x, h); }
      for (let y = p.cy % step; y < h; y += step) { ctx.moveTo(0, y); ctx.lineTo(w, y); }
      ctx.stroke();
      return p.polar && mfdView.basemap ? 'POLAR SCOPE' : 'SCOPE';
    }
    // Render the map and ADS-B traffic in the same Web Mercator coordinate system.
    const z = clamp(Math.round(Math.log2(p.worldPx / MAP_TILE)), 1, 17);
    const n = 2 ** z, tileSize = p.worldPx / n;
    const left = p.cx - p.center.x * p.worldPx;
    const top = p.cy - p.center.y * p.worldPx;
    let ready = 0, loading = 0, failed = 0;
    for (let tx = Math.floor(-left / tileSize); tx <= Math.floor((w - left) / tileSize); tx++) {
      for (let ty = Math.max(0, Math.floor(-top / tileSize)); ty <= Math.min(n - 1, Math.floor((h - top) / tileSize)); ty++) {
        const tile = mfdGetTile(z, ((tx % n) + n) % n, ty);
        if (tile.status === 'ready') {
          // Slight overlap avoids subpixel seams between tiles.
          ctx.drawImage(tile.img, left + tx * tileSize, top + ty * tileSize, tileSize + 0.5, tileSize + 0.5);
          ready++;
        } else if (tile.status === 'loading') loading++;
        else failed++;
      }
    }
    return loading ? 'MAP LOADING' : failed ? (ready ? 'MAP PARTIAL' : 'MAP UNAVAILABLE') : ready ? 'MAP' : 'SCOPE';
  }

  function mfdText(ctx, txt, x, y, color, size = 11, align = 'left', weight = 700) {
    ctx.font = weight + ' ' + size + 'px "JetBrains Mono", monospace';
    ctx.textAlign = align;
    ctx.textBaseline = 'alphabetic';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(5, 11, 16, .94)';
    ctx.strokeText(txt, x, y);
    ctx.fillStyle = color;
    ctx.fillText(txt, x, y);
  }

  function drawMfdAircraft(ctx, x, y, track, col, selected, onGround) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(track * DEG);
    ctx.strokeStyle = '#071116';
    ctx.lineWidth = 3;
    ctx.lineJoin = 'round';
    ctx.fillStyle = selected ? '#fff9e7' : col;
    ctx.beginPath();
    if (onGround) {
      ctx.rect(-4, -4, 8, 8);
    } else {
      // Original simplified top-down airframe symbol, aligned with reported track.
      ctx.moveTo(0, -11); ctx.lineTo(2, -5); ctx.lineTo(2, -2);
      ctx.lineTo(10, 4); ctx.lineTo(10, 6); ctx.lineTo(2, 3);
      ctx.lineTo(2, 7); ctx.lineTo(5, 10); ctx.lineTo(5, 11);
      ctx.lineTo(0, 9); ctx.lineTo(-5, 11); ctx.lineTo(-5, 10);
      ctx.lineTo(-2, 7); ctx.lineTo(-2, 3); ctx.lineTo(-10, 6);
      ctx.lineTo(-10, 4); ctx.lineTo(-2, -2); ctx.lineTo(-2, -5);
      ctx.closePath();
    }
    ctx.stroke();
    ctx.fill();
    ctx.restore();
    if (selected) {
      ctx.strokeStyle = '#FBBF24';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(x, y, 15, 0, Math.PI * 2); ctx.stroke();
    }
  }

  function drawRadarMap() {
    const canvas = $('radarCanvas');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = rect.width, h = rect.height;
    const bw = Math.round(w * dpr), bh = Math.round(h * dpr);
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const rangeNm = getMfdRangeNm();
    const p = mfdProjection(w, h, rangeNm);
    const { cx, cy, project } = p;
    const baseCanvas = $('mfdBaseCanvas');
    if (baseCanvas.width !== bw || baseCanvas.height !== bh) { baseCanvas.width = bw; baseCanvas.height = bh; }
    const baseCtx = baseCanvas.getContext('2d');
    baseCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    baseCanvas.classList.toggle('mfd-basemap-dark', mfdView.basemap && !p.polar);
    const layerStatus = drawMfdBasemap(baseCtx, w, h, p);
    ctx.clearRect(0, 0, w, h);
    const age = state.lastPollMs ? Math.round((Date.now() - state.lastPollMs) / 1000) : null;
    const feed = age == null ? 'FEED PENDING' : !state.isOnline || age > 45 ? 'FEED STALE · ' + age + 's' : 'ADS-B · ' + age + 's';
    const statusEl = $('mapDisplayStatus');
    statusEl.textContent = layerStatus + '  |  ' + feed;
    statusEl.classList.toggle('map-warning', layerStatus.includes('UNAVAILABLE') || layerStatus.includes('PARTIAL') || feed.includes('STALE'));
    $('mapAttribution').hidden = !mfdView.basemap || p.polar;

    // Geodesic rings keep their nautical-mile meaning even when the basemap is zoomed.
    const inner = rangeNm / 2;
    [inner, rangeNm].forEach((nm, i) => {
      ctx.strokeStyle = i ? 'rgba(135, 194, 192, .74)' : 'rgba(139, 185, 183, .52)';
      ctx.lineWidth = i ? 1.4 : 1;
      ctx.setLineDash(i ? [] : [4, 5]);
      ctx.beginPath();
      for (let angle = 0; angle <= 360; angle += 3) {
        const r = mfdDestination(state.cfg.lat, state.cfg.lon, angle, nm);
        const pt = project(r.lat, r.lon);
        if (angle === 0) ctx.moveTo(pt.x, pt.y); else ctx.lineTo(pt.x, pt.y);
      }
      ctx.closePath(); ctx.stroke();
      ctx.setLineDash([]);
      const r = mfdDestination(state.cfg.lat, state.cfg.lon, 135, nm);
      const pt = project(r.lat, r.lon);
      mfdText(ctx, (rangeNm > state.cfg.radiusNm && nm === state.cfg.radiusNm ? 'SCAN ' : '') + (Number.isInteger(nm) ? nm : nm.toFixed(1)) + ' NM', pt.x + 3, pt.y + 13, '#a9c7c7', 10, 'left', 600);
    });

    for (let d = 0; d < 360; d += 15) {
      const a = mfdDestination(state.cfg.lat, state.cfg.lon, d, rangeNm);
      const b = mfdDestination(state.cfg.lat, state.cfg.lon, d, rangeNm * (d % 30 === 0 ? .955 : .978));
      const q = project(a.lat, a.lon), r = project(b.lat, b.lon);
      ctx.strokeStyle = d % 90 === 0 ? '#c3e6e5' : 'rgba(159, 203, 201, .66)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(q.x, q.y); ctx.lineTo(r.x, r.y); ctx.stroke();
      if (d % 90 === 0) {
        const label = ['N', 'E', 'S', 'W'][d / 90];
        const offset = mfdDestination(state.cfg.lat, state.cfg.lon, d, rangeNm * 1.095);
        const l = project(offset.lat, offset.lon);
        mfdText(ctx, label, clamp(l.x, 12, w - 12), clamp(l.y + 4, 13, h - 5), '#d1f1ef', 12, 'center');
      }
    }

    // Fixed ground receiver, not an ownship aircraft.
    ctx.strokeStyle = '#e1f4f1';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(cx, cy, 6, 0, Math.PI * 2);
    ctx.moveTo(cx - 11, cy); ctx.lineTo(cx + 11, cy);
    ctx.moveTo(cx, cy - 11); ctx.lineTo(cx, cy + 11);
    ctx.stroke();
    mfdText(ctx, 'HOME', cx, cy + 23, '#d1f1ef', 9, 'center');

    const active = getActiveAircraft();
    const radarTargets = [...state.flights];
    const seen = new Set(radarTargets.map(f => f.hex));
    for (const watch of state.watchlist) {
      if (watch.activeOnAdsb && watch.data && watch.data.hasPos && !seen.has(watch.data.hex)) {
        radarTargets.push(watch.data);
        seen.add(watch.data.hex);
      }
    }

    const now = Date.now();
    const plotted = [];
    for (const f of radarTargets) {
      if (!f.hasPos || !Number.isFinite(f.lat) || !Number.isFinite(f.lon)) continue;
      const posAge = Math.max(0, (now - (f.seenMs || state.lastPollMs || now)) / 1000);
      const stale = posAge > 45;
      const trackKnown = f.trackKnown !== false && Number.isFinite(f.track);
      const pos = !f.onGround && !stale && trackKnown && f.speed > 25
        ? mfdDestination(f.lat, f.lon, f.track, f.speed * Math.min(posAge, 12) / 3600)
        : { lat: f.lat, lon: f.lon };
      if (haversineMiles(state.cfg.lat, state.cfg.lon, pos.lat, pos.lon) / 1.15078 > rangeNm) continue;
      const point = project(pos.lat, pos.lon);
      if (point.x < 12 || point.x > w - 12 || point.y < 12 || point.y > h - 12) continue;
      const selected = !!(active && active.hex === f.hex);
      const watched = isWatchedAircraft(f);
      const closest = state.flights[0]?.hex === f.hex;
      const priority = selected ? 3 : watched ? 2 : closest ? 1 : 0;
      const col = selected ? '#FBBF24' : watched ? '#C084FC' : closest ? '#34D399' : '#62D9F5';
      plotted.push({ f, pos, x: point.x, y: point.y, selected, priority, col, stale, trackKnown });
    }

    // Allocate target labels around markers, preserving selected/watchlisted priority.
    const reserved = [{ x0: cx - 28, y0: cy - 14, x1: cx + 28, y1: cy + 26 }];
    const byPriority = [...plotted].sort((a, b) => b.priority - a.priority);
    for (const target of byPriority) {
      if (!mfdView.labels && target.priority < 2) continue;
      const { f, x, y } = target;
      const altitude = f.onGround ? 'GND' : (f.alt >= 18000 ? 'FL' + Math.round(f.alt / 100) : f.alt + 'FT');
      const shift = f.onGround || Math.abs(f.vrate) < 300 ? '' : f.vrate > 0 ? ' ↑' : ' ↓';
      target.line1 = String(f.callsign || f.reg || f.hex).slice(0, 9);
      target.line2 = target.stale ? 'STALE' : altitude + shift;
      target.line3 = target.selected && !target.stale ? f.speed + ' KT' : '';
      ctx.font = '700 10.5px "JetBrains Mono", monospace';
      const width = Math.max(...[target.line1, target.line2, target.line3].map(t => ctx.measureText(t).width)) + 10;
      const height = target.line3 ? 37 : 25;
      const candidates = [[x + 16, y - 13], [x - width - 16, y - 13], [x + 9, y + 14], [x - width - 9, y + 14], [x + 9, y - height - 13], [x - width - 9, y - height - 13]];
      for (const [lx, ly] of candidates) {
        const box = { x0: lx, y0: ly, x1: lx + width, y1: ly + height };
        if (box.x0 < 3 || box.x1 > w - 3 || box.y0 < 3 || box.y1 > h - 3) continue;
        if (reserved.some(b => !(box.x1 < b.x0 || box.x0 > b.x1 || box.y1 < b.y0 || box.y0 > b.y1))) continue;
        if (plotted.some(q => q !== target && q.x > box.x0 - 11 && q.x < box.x1 + 11 && q.y > box.y0 - 11 && q.y < box.y1 + 11)) continue;
        target.label = { lx, ly, width, height };
        reserved.push(box);
        break;
      }
    }

    // Ground track vectors represent one minute at reported speed, not a flight plan.
    for (const target of [...plotted].sort((a, b) => a.priority - b.priority)) {
      const { f, pos, x, y, col, selected, stale, trackKnown, label } = target;
      ctx.save();
      ctx.globalAlpha = stale ? .45 : 1;
      if (mfdView.vectors && !stale && !f.onGround && trackKnown && f.speed > 25) {
        const predicted = mfdDestination(pos.lat, pos.lon, f.track, f.speed / 60);
        const end = project(predicted.lat, predicted.lon);
        ctx.strokeStyle = col; ctx.lineWidth = selected ? 1.7 : 1;
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(end.x, end.y); ctx.stroke();
        ctx.beginPath(); ctx.arc(end.x, end.y, 2, 0, Math.PI * 2); ctx.stroke();
      }
      if (selected) {
        ctx.strokeStyle = 'rgba(251,191,36,.65)'; ctx.lineWidth = 1;
        ctx.setLineDash([3, 5]); ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(x, y); ctx.stroke(); ctx.setLineDash([]);
      }
      if (trackKnown || f.onGround) drawMfdAircraft(ctx, x, y, f.track || 0, col, selected, f.onGround);
      else {
        ctx.strokeStyle = col; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(x, y - 6); ctx.lineTo(x + 6, y); ctx.lineTo(x, y + 6); ctx.lineTo(x - 6, y); ctx.closePath(); ctx.stroke();
        if (selected) { ctx.beginPath(); ctx.arc(x, y, 15, 0, Math.PI * 2); ctx.stroke(); }
      }
      ctx.restore();
      if (label) {
        const { lx, ly, width, height } = label;
        ctx.fillStyle = 'rgba(7, 15, 20, .87)';
        ctx.fillRect(lx, ly, width, height);
        if (selected) { ctx.strokeStyle = col; ctx.lineWidth = 1; ctx.strokeRect(lx, ly, width, height); }
        mfdText(ctx, target.line1, lx + 4, ly + 11, col, 10.5);
        mfdText(ctx, target.line2, lx + 4, ly + 22, stale ? '#f5c56d' : '#e0e9ea', 10, 'left', 500);
        if (target.line3) mfdText(ctx, target.line3, lx + 4, ly + 33, '#e0e9ea', 10, 'left', 500);
      }
    }
    state.radarHitboxes = plotted.map(t => ({ hex: t.f.hex, x: t.x, y: t.y, label: t.label }));
    $('mapPlottedCount').textContent = plotted.length + ' DISPLAYED';
    $('mapVectorLegend').textContent = mfdView.vectors ? 'TRUE N · 1 MIN VECTORS' : 'TRUE N · VECTORS OFF';
  }

  function roundRect(ctx, x, y, w, h, r, fill, stroke) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
    if (fill) ctx.fill();
    if (stroke) ctx.stroke();
  }

  // ---------------- UI Rendering ----------------
  function updatePulseIndicator() {
    const dot = $('livePulseDot');
    if (!dot) return;
    dot.classList.toggle('polling', state.isPolling);
    dot.classList.toggle('offline', !state.isOnline && !state.isPolling);
  }

  function applyLayoutAndBrightness() {
    const shell = $('appShell');
    shell.className = `app-shell layout-${state.cfg.layout}`;

    const stage = $('mainStage');
    const isSplit = state.cfg.layout === 'split' && (state.activeTab === 'pfd' || state.activeTab === 'map');
    stage.classList.toggle('split-active', isSplit);

    // Safe brightness overlay (100% -> 0 opacity; 25% -> 0.72 max dim opacity so controls are ALWAYS visible)
    const b = clamp(state.cfg.brightness, 25, 100);
    const dimAlpha = ((100 - b) / 75) * 0.72;
    $('brightnessOverlay').style.opacity = dimAlpha.toFixed(3);

    document.querySelectorAll('[data-layout]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.layout === state.cfg.layout);
    });
    $('unitMi').classList.toggle('active', state.cfg.unit === 'mi');
    $('unitNm').classList.toggle('active', state.cfg.unit === 'nm');
    $('inputBrightness').value = String(b);
    $('setupBrightVal').textContent = `${b}%`;
    $('btnDayNight').textContent = b <= 40 ? 'DAY' : 'NIGHT';
  }

  function renderTopBar() {
    $('topLocationChip').textContent = `${state.cfg.city} · ${state.cfg.radiusNm} NM`;
    $('mapNavLabel').textContent = `MAP (${String(state.flights.length).padStart(2, '0')})`;

    let activeWatch = 0;
    let airborneWatch = 0;
    for (const w of state.watchlist) {
      if (w.activeOnAdsb) activeWatch++;
      if (w.inFlight) airborneWatch++;
    }
    const tabWatch = $('tabWatch');
    tabWatch.classList.toggle('watch-airborne', airborneWatch > 0);
    tabWatch.classList.toggle('watch-ground', airborneWatch === 0 && activeWatch > 0);
    $('watchNavLabel').textContent = state.watchlist.length
      ? `WCH ${activeWatch}/${state.watchlist.length}`
      : 'WATCH';

    const modeBtn = $('btnModePill');
    const modeLbl = $('modePillLabel');
    modeBtn.classList.remove('mode-manual', 'mode-watch', 'mode-offline');
    if (!state.isOnline && !state.flights.length) {
      modeBtn.classList.add('mode-offline');
      modeLbl.textContent = 'FEED RETRY';
    } else if (state.inspectingWatchTail) {
      modeBtn.classList.add('mode-watch');
      modeLbl.textContent = 'WATCH LOCK';
    } else if (state.autoClosestMode) {
      modeLbl.textContent = 'CLOSEST #1';
    } else {
      modeBtn.classList.add('mode-manual');
      modeLbl.textContent = 'MANUAL SEL';
    }

    // Watchlist alert banner when an un-dismissed watched tail is active
    const liveAlert = state.watchlist.find((w) => w.activeOnAdsb && !state.dismissedWatchTails.has(w.tail));
    const banner = $('watchAlertBanner');
    if (liveAlert) {
      banner.classList.remove('hidden');
      banner.dataset.tail = liveAlert.tail;
      const badge = $('waBadge');
      badge.textContent = liveAlert.inFlight ? 'AIRBORNE' : 'XPDR ON';
      badge.classList.toggle('ground', !liveAlert.inFlight);
      const d = liveAlert.data;
      const posInfo = d && d.hasPos
        ? `${formatDist(d.distMiles)} ${cardinalDir(d.bearing)} · ${d.onGround ? 'GND' : `${d.alt.toLocaleString()} FT`} · ${d.speed} KT`
        : 'Transponder active (awaiting ADS-B GPS)';
      $('waText').textContent = `${liveAlert.tail} — ${posInfo}`;
    } else {
      banner.classList.add('hidden');
    }
  }

  function renderPfd() {
    const ac = getActiveAircraft();
    const emptyCard = $('pfdEmptyState');
    const bentoGrid = $('pfdBentoGrid');

    if (!ac) {
      emptyCard.classList.remove('hidden');
      bentoGrid.classList.add('hidden');
      drawHeadingTape(0, NaN);
      $('emptySectorText').textContent = `${state.cfg.city} (${state.cfg.radiusNm} NM)`;
      $('emptyGpsText').textContent = `${state.cfg.lat.toFixed(4)}, ${state.cfg.lon.toFixed(4)}`;
      $('emptyFeedText').textContent = `${state.lastSource}`;
      $('emptyApiStatus').textContent = state.lastApiStatus;
      $('emptyDetailStatus').textContent = state.lastDetailStatus;
      renderWatchStrip();
      renderPfdDock(null);
      return;
    }

    emptyCard.classList.add('hidden');
    bentoGrid.classList.remove('hidden');

    drawHeadingTape(ac.track, ac.hasPos ? ac.bearing : NaN);

    // Identity Card
    const isClosest = !state.inspectingWatchTail && state.flights[0] && state.flights[0].hex === ac.hex;
    const statusTag = $('pfdStatusTag');
    if (state.inspectingWatchTail) {
      statusTag.style.color = 'var(--c-magenta)';
      $('pfdStatusText').textContent = 'WATCHED';
    } else if (isClosest) {
      statusTag.style.color = 'var(--c-green)';
      $('pfdStatusText').textContent = 'CLOSEST #1';
    } else {
      statusTag.style.color = 'var(--c-cyan)';
      $('pfdStatusText').textContent = 'SELECTED';
    }

    const regLabel = ac.reg || ac.hex;
    if (isValidBuiltYear(ac.builtYear)) {
      $('pfdRegAge').textContent = `${regLabel} · ${ac.builtYear} (${calcAircraftAge(ac.builtYear)}Y)`;
    } else {
      $('pfdRegAge').textContent = `REG ${regLabel}`;
    }

    $('pfdCallsign').textContent = ac.callsign || 'UNKNOWN';
    $('pfdIcaoType').textContent = ac.type || 'ADS-B';
    const emergEl = $('pfdEmergencyBadge');
    if (ac.emergency) {
      emergEl.textContent = `SQK ${ac.emergency}`;
      emergEl.classList.remove('hidden');
    } else {
      emergEl.classList.add('hidden');
    }

    // Origin -> Destination + Aircraft Manufacturer/Type + Registered Owner Card
    const rt = routeCache.get(ac.callsign);
    const routeCard = $('routeCard');
    if (rt && rt.valid) {
      routeCard.classList.add('has-route');
      $('routeVectorRow').classList.remove('hidden');
      $('routeVfrRow').classList.add('hidden');
      $('pfdOriginCode').textContent = rt.origin;
      $('pfdOriginCity').textContent = rt.originCity || 'Origin';
      $('pfdDestCode').textContent = rt.dest;
      $('pfdDestCity').textContent = rt.destCity || 'Destination';
      $('pfdAirlineMicro').textContent = rt.airline || 'SCHEDULED ROUTE';

      let pct = 50;
      if (ac.hasPos && Number.isFinite(rt.originLat) && Number.isFinite(rt.destLat)) {
        const total = haversineMiles(rt.originLat, rt.originLon, rt.destLat, rt.destLon);
        const flown = haversineMiles(rt.originLat, rt.originLon, ac.lat, ac.lon);
        if (total > 25) pct = clamp(Math.round((flown / total) * 100), 6, 96);
      }
      $('pfdRouteProgress').style.width = `${pct}%`;
    } else {
      routeCard.classList.remove('has-route');
      $('routeVectorRow').classList.add('hidden');
      $('routeVfrRow').classList.remove('hidden');
      const isGa = isGeneralAviationCallsign(ac.callsign, ac.reg);
      $('pfdVfrTitle').textContent = isGa ? 'VFR / PRIVATE' : 'DIRECT / IFR';
      $('pfdVfrSub').textContent = isGa ? 'General Aviation Flight' : (rt ? 'Unlisted Flight Plan' : 'Resolving route…');
    }

    $('pfdFullType').textContent = buildAircraftTypeDisplay(ac);
    $('pfdOwner').textContent = buildAircraftOwnerDisplay(ac);

    // Photo Card
    const ph = photoCache.get(ac.hex);
    const imgEl = $('pfdPhotoImg');
    const bpEl = $('pfdPhotoBlueprint');
    const linkEl = $('photoSourceLink');

    if (ph && ph.url) {
      if (imgEl.dataset.src !== ph.url) {
        imgEl.src = ph.url;
        imgEl.dataset.src = ph.url;
      }
      imgEl.classList.remove('hidden');
      bpEl.classList.add('hidden');
      $('photoCreditText').textContent = ph.credit || 'Aircraft Photo';
      if (ph.link) {
        linkEl.href = ph.link;
        linkEl.classList.remove('hidden');
      } else {
        linkEl.classList.add('hidden');
      }
      state.currentModalPhoto = { url: ph.url, caption: `${ac.callsign} (${ac.reg || ac.hex}) — ${ph.credit}` };
    } else {
      imgEl.classList.add('hidden');
      bpEl.classList.remove('hidden');
      $('blueprintSvgWrap').innerHTML = getBlueprintSvg(ac);
      $('blueprintCaption').textContent = `${ac.type || 'ADS-B'} · ${(ac.reg || ac.hex)}`;
      $('photoCreditText').textContent = ph ? 'Vector Avionics Silhouette' : 'Searching photo archives…';
      linkEl.classList.add('hidden');
      state.currentModalPhoto = null;
    }

    // Telemetry Trio Cards
    $('pfdSpeed').textContent = `${String(ac.speed).padStart(3, '0')} KT`;
    $('pfdSquawk').textContent = `SQUAWK ${ac.squawk || '----'}`;

    $('pfdRange').textContent = ac.hasPos ? formatDist(ac.distMiles) : 'XPDR ON';
    $('pfdBearing').textContent = ac.hasPos
      ? `BRG ${String(ac.bearing).padStart(3, '0')}° ${cardinalDir(ac.bearing)}`
      : 'AWAITING ADS-B GPS';

    $('pfdAltLabel').textContent = ac.alt >= 18000 ? `ALTITUDE (FL${Math.round(ac.alt / 100)})` : 'ALTITUDE MSL';
    $('pfdAltitude').textContent = (!ac.onGround && ac.alt > 0) ? `${ac.alt.toLocaleString()} FT` : 'GROUND';

    const vrateEl = $('pfdVrate');
    const altBar = $('altAccentBar');
    vrateEl.classList.remove('val-green', 'val-cyan', 'val-amber');
    altBar.classList.remove('accent-green', 'accent-cyan', 'accent-amber');
    if (ac.vrate > 150) {
      vrateEl.textContent = `+${ac.vrate} FPM CLIMB`;
      vrateEl.classList.add('val-cyan');
      altBar.classList.add('accent-cyan');
    } else if (ac.vrate < -150) {
      vrateEl.textContent = `${ac.vrate} FPM DESC`;
      vrateEl.classList.add('val-amber');
      altBar.classList.add('accent-amber');
    } else {
      vrateEl.textContent = ac.onGround ? 'SURFACE' : 'LEVEL FLIGHT';
      vrateEl.classList.add('val-green');
      altBar.classList.add('accent-green');
    }

    renderWatchStrip();
    renderPfdDock(ac);
  }

  function renderWatchStrip() {
    const strip = $('pfdWatchStrip');
    strip.classList.remove('strip-airborne', 'strip-ground');
    const airborne = state.watchlist.find((w) => w.inFlight);
    const active = airborne || state.watchlist.find((w) => w.activeOnAdsb);

    if (active) {
      strip.classList.add(active.inFlight ? 'strip-airborne' : 'strip-ground');
      const d = active.data;
      if (d && d.hasPos) {
        $('wsText').textContent = `WATCH ${active.inFlight ? 'AIR' : 'GND'}: ${active.tail} · ${d.onGround ? 'GND' : `${d.alt.toLocaleString()} FT`} · ${d.speed} KT · ${formatDist(d.distMiles)} ${cardinalDir(d.bearing)}`;
      } else {
        $('wsText').textContent = `WATCH XPDR ON: ${active.tail} (${d && d.onGround ? 'GND' : 'ACTIVE'} — AWAITING GPS)`;
      }
      $('wsAction').textContent = 'VIEW >';
    } else {
      $('wsText').textContent = `WATCHLIST (${state.watchlist.length} SAVED) — NO ACTIVE TRANSPONDERS`;
      $('wsAction').textContent = 'MANAGE >';
    }
  }

  function renderPfdDock(ac) {
    const topEl = $('dockMidTop');
    const botEl = $('dockMidBot');
    const total = state.flights.length;
    if (state.inspectingWatchTail && ac) {
      topEl.style.color = 'var(--c-magenta)';
      topEl.textContent = `WATCHING ${ac.reg || state.inspectingWatchTail}`;
      botEl.textContent = 'CLICK HERE FOR LOCAL CLOSEST';
    } else if (state.autoClosestMode) {
      topEl.style.color = 'var(--c-green)';
      topEl.textContent = `AUTO #${total ? 1 : 0}/${total}`;
      botEl.textContent = 'TRACKING NEAREST AIRCRAFT';
    } else {
      const idx = Math.max(0, state.flights.findIndex((f) => f.hex === state.selectedHex));
      topEl.style.color = 'var(--c-cyan)';
      topEl.textContent = `TARGET ${total ? idx + 1 : 0}/${total}`;
      botEl.textContent = 'CLICK HERE FOR AUTO CLOSEST';
    }
  }

  function renderMfd() {
    const rangeNm = getMfdRangeNm();
    $('btnMapZoom').textContent = `RNG: ${rangeNm} NM`;
    $('mapSectorSummary').textContent = `${state.cfg.city} · SCAN ${state.cfg.radiusNm} NM`;

    drawRadarMap();

    const active = getActiveAircraft();
    const listEl = $('mfdTrafficList');
    $('trafficListCount').textContent = `${state.flights.length} IN SECTOR`;

    if (!state.flights.length) {
      listEl.innerHTML = `<div style="padding:20px;text-align:center;color:var(--c-gray);font-size:0.84rem;">No aircraft currently inside ${state.cfg.radiusNm} NM.</div>`;
      $('mfdSelTop').textContent = 'No local targets in range';
      $('mfdSelBot').textContent = 'Tap POLL or increase scan radius in SETUP';
      return;
    }

    listEl.innerHTML = state.flights.map((f, idx) => {
      const isSel = active && active.hex === f.hex;
      const isWatched = isWatchedAircraft(f);
      const col = isSel ? 'var(--c-amber)' : isWatched ? 'var(--c-magenta)' : idx === 0 ? 'var(--c-green)' : 'var(--c-cyan)';
      const altTxt = f.onGround ? 'GND' : f.alt >= 18000 ? `FL${Math.round(f.alt / 100)}` : `${f.alt.toLocaleString()} FT`;
      const typeDesc = buildAircraftTypeDisplay(f);
      return `<div class="traffic-row ${isSel ? 'selected' : ''}" data-hex="${escapeHtml(f.hex)}">
        <span class="tr-pill" style="background:${col}"></span>
        <div class="tr-main">
          <div class="tr-cs">${escapeHtml(f.callsign)} <span style="color:var(--c-gray);font-weight:500;font-size:0.75rem">${escapeHtml(f.reg || '')}</span></div>
          <div class="tr-sub">${escapeHtml(typeDesc)}</div>
        </div>
        <div class="tr-right">
          <div class="tr-dist" style="color:${col}">${escapeHtml(formatDist(f.distMiles))} ${cardinalDir(f.bearing)}</div>
          <div class="tr-alt">${altTxt} · ${f.speed} KT</div>
        </div>
      </div>`;
    }).join('');

    const sel = active || state.flights[0];
    $('mfdSelTop').textContent = `${sel.callsign} (${sel.type || 'ADS-B'}) · ${formatDist(sel.distMiles)} ${cardinalDir(sel.bearing)}`;
    $('mfdSelBot').textContent = `${sel.onGround ? 'GROUND' : `${sel.alt.toLocaleString()} FT`} | ${sel.speed} KT | REG ${sel.reg || sel.hex}`;
  }

  function renderWatchlist() {
    const grid = $('watchlistGrid');
    $('watchlistFooterCount').textContent = `${state.watchlist.length} / ${MAX_WATCHLIST} SAVED`;

    if (!state.watchlist.length) {
      grid.innerHTML = `<div class="bento-card" style="padding:24px;text-align:center;color:var(--c-subtext);grid-column:1/-1;">No tails saved. Click <strong>+ ADD</strong> to watch an aircraft registration.</div>`;
      return;
    }

    grid.innerHTML = state.watchlist.map((w) => {
      const cls = w.inFlight ? 'wc-airborne' : w.activeOnAdsb ? 'wc-ground' : '';
      const badgeCls = w.inFlight ? 'air' : w.activeOnAdsb ? 'gnd' : 'off';
      const badgeTxt = w.inFlight ? 'AIRBORNE' : w.activeOnAdsb ? 'ON GROUND' : 'OFFLINE';
      let detailTxt = w.icaoHex
        ? `Awaiting ADS-B transponder (ICAO ${w.icaoHex})…`
        : 'Awaiting ADS-B transponder…';
      if (w.activeOnAdsb && w.data) {
        const d = w.data;
        if (d.hasPos) {
          detailTxt = `${formatDist(d.distMiles)} ${cardinalDir(d.bearing)} · ${d.onGround ? 'GND' : `${d.alt.toLocaleString()} FT`} · ${d.speed} KT · Click to lock PFD`;
        } else {
          detailTxt = `XPDR ON (${d.type || 'ADS-B'}) · Click to lock PFD`;
        }
      }
      return `<div class="watch-card">
        <div class="watch-card-body ${cls}" data-watch-tail="${escapeHtml(w.tail)}">
          <div class="wc-top">
            <span class="wc-tail">${escapeHtml(w.tail)}</span>
            <span class="wc-badge ${badgeCls}">${badgeTxt}</span>
          </div>
          <div class="wc-details ${w.activeOnAdsb ? '' : 'off'}">${escapeHtml(detailTxt)}</div>
        </div>
        <button class="watch-del-btn" data-del-tail="${escapeHtml(w.tail)}" title="Remove ${escapeHtml(w.tail)}">DEL</button>
      </div>`;
    }).join('');
  }

  function renderSetup() {
    $('setupCityDisplay').textContent = state.cfg.city;
    $('setupCoordsDisplay').textContent = `${state.cfg.lat.toFixed(4)}, ${state.cfg.lon.toFixed(4)}`;
    $('setupRadiusVal').textContent = `${state.cfg.radiusNm} NM`;

    document.querySelectorAll('.rad-preset').forEach((btn) => {
      btn.classList.toggle('active', parseInt(btn.dataset.rad, 10) === state.cfg.radiusNm);
    });

    if (document.activeElement !== $('inputLat')) $('inputLat').value = state.cfg.lat.toFixed(4);
    if (document.activeElement !== $('inputLon')) $('inputLon').value = state.cfg.lon.toFixed(4);
    if (document.activeElement !== $('inputCityLabel')) $('inputCityLabel').value = state.cfg.city;
    if (document.activeElement !== $('inputCustomRelay')) $('inputCustomRelay').value = state.cfg.customRelay;

    $('diagSource').textContent = state.cfg.customRelay ? 'Custom Worker' : state.lastSource;
    $('diagLastPoll').textContent = state.lastPollMs ? `${Math.round((Date.now() - state.lastPollMs) / 1000)}s ago` : 'Pending';
    $('diagCount').textContent = String(state.flights.length);
    $('diagYearCache').textContent = `${Object.keys(hexMetaCache).length} HEX`;
  }

  function renderAll() {
    applyLayoutAndBrightness();
    renderTopBar();
    renderPfd();
    if (state.activeTab === 'map' || state.cfg.layout === 'split') renderMfd();
    if (state.activeTab === 'watchlist') renderWatchlist();
    if (state.activeTab === 'setup') renderSetup();
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  // ---------------- Navigation & Interactive Handlers ----------------
  function formatWatchStatusSummary(ok) {
    const activeCnt = state.watchlist.filter((w) => w.activeOnAdsb).length;
    if (!ok) {
      return 'ADS-B Watchlist poll cooling down or offline — preserving last known transponder state.';
    }
    return `Live ADS-B Watchlist: ${activeCnt} active / ${state.watchlist.length} watched · Mode-S ICAO Hex + Reg + Callsign (${new Date().toLocaleTimeString()})`;
  }

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll('.softkey[data-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    document.querySelectorAll('.screen-panel').forEach((p) => p.classList.remove('active'));
    const map = { pfd: 'screenPfd', map: 'screenMap', watchlist: 'screenWatchlist', setup: 'screenSetup' };
    $(map[tab] || 'screenPfd').classList.add('active');
    renderAll();

    if (tab === 'watchlist' && state.watchlist.length > 0 && Date.now() - state.lastWatchPollMs > 8000) {
      $('watchlistBanner').textContent = 'Checking live global ADS-B transponders (Mode-S Hex + Reg + Callsign)…';
      pollWatchlist(true).then((ok) => {
        $('watchlistBanner').textContent = formatWatchStatusSummary(ok);
      });
    }
  }

  function selectFlightByHex(hex, openPfd = false) {
    const wHit = state.watchlist.find((w) => w.activeOnAdsb && w.data && w.data.hex === hex);
    if (wHit && !state.flights.some((x) => x.hex === hex)) {
      state.inspectingWatchTail = wHit.tail;
      state.dismissedWatchTails.delete(wHit.tail);
      enrichAircraft(wHit.data);
      if (openPfd) switchTab('pfd');
      else renderAll();
      return;
    }
    const f = state.flights.find((x) => x.hex === hex);
    if (!f) return;
    if (state.inspectingWatchTail) {
      state.dismissedWatchTails.add(state.inspectingWatchTail);
    }
    state.inspectingWatchTail = '';
    state.autoClosestMode = false;
    state.manualSelectMs = Date.now();
    state.selectedHex = f.hex;
    enrichAircraft(f);
    if (openPfd) switchTab('pfd');
    else renderAll();
  }

  function stepAircraft(delta) {
    if (!state.flights.length) return;
    if (state.inspectingWatchTail) {
      state.dismissedWatchTails.add(state.inspectingWatchTail);
    }
    state.inspectingWatchTail = '';
    state.autoClosestMode = false;
    state.manualSelectMs = Date.now();
    const curIdx = Math.max(0, state.flights.findIndex((f) => f.hex === state.selectedHex));
    const nextIdx = (curIdx + delta + state.flights.length) % state.flights.length;
    state.selectedHex = state.flights[nextIdx].hex;
    enrichAircraft(state.flights[nextIdx]);
    renderAll();
  }

  function resetAutoClosest() {
    if (state.inspectingWatchTail) {
      state.dismissedWatchTails.add(state.inspectingWatchTail);
    }
    state.inspectingWatchTail = '';
    state.autoClosestMode = true;
    if (state.flights.length) {
      state.selectedHex = state.flights[0].hex;
      enrichAircraft(state.flights[0]);
    }
    renderAll();
  }

  function showSetupToast(msg) {
    const t = $('setupStatusToast');
    t.textContent = msg;
    t.classList.remove('hidden');
    setTimeout(() => t.classList.add('hidden'), 3500);
  }

  // ---------------- Event Bindings ----------------
  function bindEvents() {
    $('btnPfdHome').addEventListener('click', () => switchTab('pfd'));
    document.querySelectorAll('.softkey[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
    document.querySelectorAll('[data-goto]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.goto));
    });

    $('btnModePill').addEventListener('click', () => {
      resetAutoClosest();
      if (state.activeTab !== 'pfd') switchTab('pfd');
    });

    $('btnPrevPlane').addEventListener('click', () => stepAircraft(-1));
    $('btnNextPlane').addEventListener('click', () => stepAircraft(1));
    $('btnAutoCenter').addEventListener('click', resetAutoClosest);
    $('btnEmptyPoll').addEventListener('click', () => { pollSectorTraffic(); pollWatchlist(); });

    // Watchlist banner & strip
    $('btnWaInspect').addEventListener('click', () => {
      const tail = $('watchAlertBanner').dataset.tail;
      if (!tail) return;
      const w = state.watchlist.find((x) => x.tail === tail);
      if (w && w.activeOnAdsb && w.data) {
        state.inspectingWatchTail = tail;
        enrichAircraft(w.data);
        switchTab('pfd');
      }
    });
    $('btnWaDismiss').addEventListener('click', () => {
      const tail = $('watchAlertBanner').dataset.tail;
      if (tail) state.dismissedWatchTails.add(tail);
      if (state.inspectingWatchTail === tail) state.inspectingWatchTail = '';
      renderAll();
    });
    $('pfdWatchStrip').addEventListener('click', () => {
      const active = state.watchlist.find((w) => w.inFlight) || state.watchlist.find((w) => w.activeOnAdsb);
      if (active && active.data && state.inspectingWatchTail !== active.tail) {
        state.inspectingWatchTail = active.tail;
        enrichAircraft(active.data);
        renderAll();
      } else {
        switchTab('watchlist');
      }
    });

    // Photo lightbox
    $('photoCard').addEventListener('click', () => {
      if (!state.currentModalPhoto) return;
      $('modalPhotoImg').src = state.currentModalPhoto.url;
      $('modalPhotoCaption').textContent = state.currentModalPhoto.caption;
      $('photoModal').classList.remove('hidden');
    });
    $('btnCloseModal').addEventListener('click', () => $('photoModal').classList.add('hidden'));
    $('photoModal').addEventListener('click', (e) => {
      if (e.target === $('photoModal')) $('photoModal').classList.add('hidden');
    });

    // MFD Radar Map interactions
    $('btnMapZoom').addEventListener('click', () => {
      state.mfdZoomIdx = (state.mfdZoomIdx + 1) % 3;
      renderMfd();
    });
    for (const [id, property] of [['btnMapLayer', 'basemap'], ['btnMapLabels', 'labels'], ['btnMapVectors', 'vectors']]) {
      const btn = $(id);
      btn.addEventListener('click', () => {
        mfdView[property] = !mfdView[property];
        btn.setAttribute('aria-pressed', String(mfdView[property]));
        if (property === 'basemap') btn.textContent = mfdView.basemap ? 'GEO' : 'SCOPE';
        drawRadarMap();
      });
    }
    $('btnMapPoll').addEventListener('click', () => pollSectorTraffic());
    $('btnMfdOpenPfd').addEventListener('click', () => switchTab('pfd'));

    $('radarCanvas').addEventListener('click', (e) => {
      const rect = $('radarCanvas').getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      let best = null;
      let bestD = 24 * 24;
      for (const hb of state.radarHitboxes) {
        const l = hb.label;
        const inLabel = l && x >= l.lx && x <= l.lx + l.width && y >= l.ly && y <= l.ly + l.height;
        const d = inLabel ? 0 : (hb.x - x) ** 2 + (hb.y - y) ** 2;
        if (d < bestD) { bestD = d; best = hb; }
      }
      if (best) selectFlightByHex(best.hex, false);
    });

    $('mfdTrafficList').addEventListener('click', (e) => {
      const row = e.target.closest('[data-hex]');
      if (row) selectFlightByHex(row.dataset.hex, false);
    });

    // Watchlist management
    $('btnShowAddTail').addEventListener('click', () => {
      $('addTailForm').classList.toggle('hidden');
      if (!$('addTailForm').classList.contains('hidden')) $('inputNewTail').focus();
    });
    $('btnCancelAddTail').addEventListener('click', () => $('addTailForm').classList.add('hidden'));
    $('btnWatchPoll').addEventListener('click', async () => {
      $('watchlistBanner').textContent = 'Polling global ADS-B transponders (Mode-S Hex + Reg + Callsign)…';
      const ok = await pollWatchlist(true);
      $('watchlistBanner').textContent = formatWatchStatusSummary(ok);
    });

    $('addTailForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const tail = normalizeTail($('inputNewTail').value);
      const minLen = /^N[1-9]/.test(tail) ? 2 : 3;
      if (tail.length < minLen) return;
      if (state.cfg.watchTails.some((t) => stripTailKey(t) === stripTailKey(tail))) {
        $('watchlistBanner').textContent = `${tail} is already in your Watchlist.`;
        return;
      }
      if (state.cfg.watchTails.length >= MAX_WATCHLIST) {
        $('watchlistBanner').textContent = `Watchlist full (${MAX_WATCHLIST} tails max).`;
        return;
      }
      state.cfg.watchTails.push(tail);
      saveConfig();
      syncWatchlistEntries();
      $('inputNewTail').value = '';
      $('addTailForm').classList.add('hidden');
      const hexNote = computeWatchHex(tail);
      $('watchlistBanner').textContent = `Added ${tail}${hexNote ? ` (ICAO ${hexNote})` : ''} — polling global ADS-B transponders…`;
      renderWatchlist();
      const ok = await pollWatchlist(true);
      const added = state.watchlist.find((w) => w.tail === tail);
      if (added && added.activeOnAdsb) {
        $('watchlistBanner').textContent = `${tail} added — LIVE ON ADS-B!`;
      } else {
        $('watchlistBanner').textContent = formatWatchStatusSummary(ok);
      }
    });

    $('watchlistGrid').addEventListener('click', (e) => {
      const delBtn = e.target.closest('[data-del-tail]');
      if (delBtn) {
        const tail = delBtn.dataset.delTail;
        state.cfg.watchTails = state.cfg.watchTails.filter((t) => t !== tail);
        if (state.inspectingWatchTail === tail) state.inspectingWatchTail = '';
        saveConfig();
        syncWatchlistEntries();
        renderAll();
        return;
      }
      const card = e.target.closest('[data-watch-tail]');
      if (card) {
        const tail = card.dataset.watchTail;
        const w = state.watchlist.find((x) => x.tail === tail);
        if (w && w.activeOnAdsb && w.data) {
          state.dismissedWatchTails.delete(tail);
          state.inspectingWatchTail = tail;
          enrichAircraft(w.data);
          switchTab('pfd');
        } else {
          $('watchlistBanner').textContent = `${tail}${w && w.icaoHex ? ` (ICAO ${w.icaoHex})` : ''} is currently offline (transponder not transmitting).`;
        }
      }
    });

    $('btnResetDefaultWatch').addEventListener('click', () => {
      state.cfg.watchTails = [...DEFAULTS.watchTails];
      saveConfig();
      syncWatchlistEntries();
      renderAll();
      pollWatchlist();
    });

    // Setup screen controls
    $('btnBrowserGps').addEventListener('click', () => {
      if (!navigator.geolocation) {
        showSetupToast('Browser GPS unavailable on this device.');
        return;
      }
      showSetupToast('Acquiring browser GPS fix…');
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          state.cfg.lat = Number(pos.coords.latitude.toFixed(4));
          state.cfg.lon = Number(pos.coords.longitude.toFixed(4));
          state.cfg.city = 'GPS Location';
          saveConfig();
          renderAll();
          showSetupToast(`GPS locked: ${state.cfg.lat}, ${state.cfg.lon}`);
          pollSectorTraffic();
        },
        (err) => showSetupToast(`GPS denied/unavailable: ${err.message}`),
        { enableHighAccuracy: true, timeout: 8000 }
      );
    });

    $('btnAutoIp').addEventListener('click', async () => {
      showSetupToast('Locating via IP network…');
      try {
        const geo = await fetchDirectJson('https://get.geojs.io/v1/ip/geo.json', 6000);
        const lat = parseFloat(geo.latitude);
        const lon = parseFloat(geo.longitude);
        if (Number.isFinite(lat) && Number.isFinite(lon)) {
          state.cfg.lat = Number(lat.toFixed(4));
          state.cfg.lon = Number(lon.toFixed(4));
          state.cfg.city = [geo.city, geo.region].filter(Boolean).join(', ') || 'Auto IP Sector';
          saveConfig();
          renderAll();
          showSetupToast(`Located: ${state.cfg.city}`);
          pollSectorTraffic();
        }
      } catch {
        showSetupToast('Auto-IP lookup failed — enter city or coordinates below.');
      }
    });

    const runCitySearch = async () => {
      const q = $('inputCitySearch').value.trim();
      if (q.length < 2) return;
      const box = $('citySearchResults');
      box.classList.remove('hidden');
      box.innerHTML = `<div style="padding:10px;color:var(--c-cyan);font-size:0.82rem;">Searching "${escapeHtml(q)}"…</div>`;
      try {
        // Strip state suffix after comma for Open-Meteo name matching while keeping context for display
        const cleanName = q.split(',')[0].trim();
        const data = await fetchDirectJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cleanName)}&count=6&language=en&format=json`);
        if (!data.results || !data.results.length) {
          box.innerHTML = `<div style="padding:10px;color:var(--c-gray);font-size:0.82rem;">No matching locations found.</div>`;
          return;
        }
        box.innerHTML = data.results.map((r) => {
          const label = [r.name, r.admin1, r.country_code].filter(Boolean).join(', ');
          return `<button type="button" class="city-result-item" data-lat="${r.latitude}" data-lon="${r.longitude}" data-label="${escapeHtml(r.name + (r.admin1 ? ', ' + r.admin1 : ''))}">
            <span>${escapeHtml(label)}</span>
            <span class="mono" style="color:var(--c-cyan);font-size:0.76rem">${r.latitude.toFixed(3)}, ${r.longitude.toFixed(3)}</span>
          </button>`;
        }).join('');
      } catch {
        box.innerHTML = `<div style="padding:10px;color:var(--c-red);font-size:0.82rem;">Geocoder error — enter Lat/Lon directly.</div>`;
      }
    };

    $('btnSearchCity').addEventListener('click', runCitySearch);
    $('inputCitySearch').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); runCitySearch(); }
    });
    $('citySearchResults').addEventListener('click', (e) => {
      const item = e.target.closest('[data-lat]');
      if (!item) return;
      state.cfg.lat = Number(parseFloat(item.dataset.lat).toFixed(4));
      state.cfg.lon = Number(parseFloat(item.dataset.lon).toFixed(4));
      state.cfg.city = item.dataset.label;
      $('citySearchResults').classList.add('hidden');
      $('inputCitySearch').value = '';
      saveConfig();
      renderAll();
      showSetupToast(`Home set to ${state.cfg.city}`);
      pollSectorTraffic();
    });

    $('btnRadMinus').addEventListener('click', () => {
      state.cfg.radiusNm = clamp(state.cfg.radiusNm - 5, 5, 150);
      saveConfig(); renderAll();
    });
    $('btnRadPlus').addEventListener('click', () => {
      state.cfg.radiusNm = clamp(state.cfg.radiusNm + 5, 5, 150);
      saveConfig(); renderAll();
    });
    document.querySelectorAll('.rad-preset').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.cfg.radiusNm = parseInt(btn.dataset.rad, 10);
        saveConfig(); renderAll(); pollSectorTraffic();
      });
    });

    document.querySelectorAll('[data-unit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.cfg.unit = btn.dataset.unit;
        saveConfig(); renderAll();
      });
    });

    document.querySelectorAll('[data-layout]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.cfg.layout = btn.dataset.layout;
        saveConfig(); renderAll();
      });
    });

    $('inputBrightness').addEventListener('input', (e) => {
      state.cfg.brightness = clamp(parseInt(e.target.value, 10), 25, 100);
      saveConfig(); applyLayoutAndBrightness();
    });
    $('btnDayNight').addEventListener('click', () => {
      state.cfg.brightness = state.cfg.brightness <= 40 ? 100 : 32;
      saveConfig(); applyLayoutAndBrightness();
    });
    $('btnFullscreen').addEventListener('click', () => {
      if (!document.fullscreenElement) document.documentElement.requestFullscreen?.();
      else document.exitFullscreen?.();
    });

    $('btnSaveSetup').addEventListener('click', () => {
      const lat = parseFloat($('inputLat').value);
      const lon = parseFloat($('inputLon').value);
      if (Number.isFinite(lat) && lat >= -90 && lat <= 90) state.cfg.lat = Number(lat.toFixed(4));
      if (Number.isFinite(lon) && lon >= -180 && lon <= 180) state.cfg.lon = Number(lon.toFixed(4));
      const lbl = $('inputCityLabel').value.trim();
      if (lbl) state.cfg.city = lbl;
      state.cfg.customRelay = $('inputCustomRelay').value.trim();
      saveConfig();
      renderAll();
      showSetupToast('Configuration saved — refreshing live airspace…');
      pollSectorTraffic();
      setTimeout(pollWatchlist, 1500);
    });

    // Keyboard shortcuts for desktop cockpit control
    window.addEventListener('keydown', (e) => {
      if (['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
      if (e.key === 'Escape') $('photoModal').classList.add('hidden');
      else if (e.key === 'ArrowLeft') stepAircraft(-1);
      else if (e.key === 'ArrowRight') stepAircraft(1);
      else if (e.key === 'a' || e.key === 'A') resetAutoClosest();
      else if (e.key === 'p' || e.key === 'P') switchTab('pfd');
      else if (e.key === 'm' || e.key === 'M') switchTab('map');
      else if (e.key === 'w' || e.key === 'W') switchTab('watchlist');
      else if (e.key === 's' || e.key === 'S') switchTab('setup');
      else if (e.key === 'r' || e.key === 'R') pollSectorTraffic();
    });

    window.addEventListener('resize', () => {
      const ac = getActiveAircraft();
      drawHeadingTape(ac ? ac.track : 0, ac && ac.hasPos ? ac.bearing : NaN);
      if (state.activeTab === 'map' || state.cfg.layout === 'split') drawRadarMap();
    });
  }

  // ---------------- Boot & Timers ----------------
  function init() {
    bindEvents();
    renderAll();

    // Immediate live airspace poll, followed by staggered Watchlist poll (avoids 1 req/s IP overlap)
    pollSectorTraffic();
    setTimeout(pollWatchlist, 3800);

    // Self-scheduling loops adapt cadence automatically between custom Worker (10s/15s)
    // and shared keyless relay (15s/30s) so we stay well below rate limits.
    const scheduleTraffic = () => {
      const interval = state.cfg.customRelay ? TRAFFIC_POLL_MS : TRAFFIC_POLL_RELAY_MS;
      setTimeout(async () => {
        if (!document.hidden) await pollSectorTraffic();
        scheduleTraffic();
      }, interval);
    };
    const scheduleWatch = () => {
      const interval = state.cfg.customRelay ? WATCH_POLL_MS : WATCH_POLL_RELAY_MS;
      setTimeout(async () => {
        if (!document.hidden) await pollWatchlist();
        scheduleWatch();
      }, interval);
    };
    scheduleTraffic();
    scheduleWatch();

    // Smooth 1 Hz radar dead-reckoning & diagnostic clock tick
    setInterval(() => {
      if (document.hidden) return;
      if (state.activeTab === 'map' || state.cfg.layout === 'split') drawRadarMap();
      if (state.activeTab === 'setup') renderSetup();
    }, 1000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
