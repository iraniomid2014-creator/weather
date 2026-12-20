/* Skyview — network layer (Open-Meteo forecast, air quality and geocoding; Nominatim for names and world search).
   Every call is abortable and time-limited. When a data relay is configured (js/config.js) each call has two routes —
   straight to the public service, and through the relay on the app's own site — and the first one to answer wins. */
import { pkey, STORAGE_PREFIX } from './store.js';
import { ls, isNum } from './util.js';
import { RELAY } from './config.js';

const DIRECT = {
  forecast: 'https://api.open-meteo.com/v1/forecast',
  air: 'https://air-quality-api.open-meteo.com/v1/air-quality',
  geocode: 'https://geocoding-api.open-meteo.com/v1/search',
  reverse: 'https://nominatim.openstreetmap.org/reverse',
  world: 'https://nominatim.openstreetmap.org/search',
};

export class ApiError extends Error {
  /** kind: network | timeout | abort | rate | bad | server | http | data */
  constructor(kind, message, status = 0, retryAfterMs = 0) {
    super(message || kind);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs; // from a 429's Retry-After header, when the service sent one
  }
}

/* ------------------------------------------------------------------- routes */

/* Set for the rest of the session when the relay address plainly cannot run (404, or a static host serving the
   relay file itself instead of executing it): asking again on every call would only waste a hop. */
let relayDead = false;

/** Absolute address of the relay, or '' when none is configured / usable here. GitHub Pages serves only static
 *  files, so a PHP relay can never run there — it is not even tried; the direct route is used. */
function relayBase() {
  if (!RELAY || relayDead) return '';
  try {
    const u = new URL(RELAY, document.baseURI);
    if (!/^https?:$/.test(u.protocol)) return '';
    if (/(^|\.)github\.io$/i.test(u.hostname) && /(^|\.)github\.io$/i.test(location.hostname)) return '';
    return u.href;
  } catch {
    return '';
  }
}
export const relayConfigured = () => !!relayBase();

/* Which route worked last, per service, is remembered on this device: a line that cannot reach the public services
   then starts with the relay at once, and a line that can never waits for it. */
const PREF_KEY = `${STORAGE_PREFIX}route`;
let prefs = null;
let lastRoute = null;
function loadPrefs() {
  if (!prefs) {
    prefs = {};
    const saved = ls.get(PREF_KEY, null);
    if (saved && typeof saved === 'object') {
      for (const k of [...Object.keys(DIRECT), 'last']) if (saved[k] === 'relay' || saved[k] === 'direct') prefs[k] = saved[k];
    }
  }
  return prefs;
}
const pref = (service) => {
  const p = loadPrefs();
  return p[service] || p.last || 'direct';
};
function remember(service, route) {
  lastRoute = route;
  if (!relayBase()) return;
  const p = loadPrefs();
  if (p[service] === route && p.last === route) return;
  p[service] = route;
  p.last = route;
  ls.set(PREF_KEY, p);
}
/** 'direct' or 'relay': the route of the last successful call (null until there was one). */
export const getRoute = () => lastRoute;

function urlFor(route, service, query, relay) {
  if (route === 'direct') return `${DIRECT[service]}?${query}`;
  return `${relay}${relay.includes('?') ? '&' : '?'}s=${service}&${query}`;
}

/* ------------------------------------------------------------------ requests */

/** One attempt on one address. Resolves { json, age } (age: how old the answer is when a relay served it from its copy, in ms). */
async function fetchOnce(url, { signal, timeout, init } = {}) {
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeout);
  const onAbort = () => ctl.abort();
  if (signal?.aborted) ctl.abort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, { ...init, signal: ctl.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) {
      let reason = '';
      try {
        reason = (await res.json())?.reason || '';
      } catch {
        /* body is not JSON */
      }
      const kind = res.status === 429 ? 'rate' : res.status >= 500 ? 'server' : res.status === 400 ? 'bad' : 'http';
      throw new ApiError(kind, reason || `HTTP ${res.status}`, res.status, retryAfterMs(res.headers.get('Retry-After')));
    }
    let json;
    try {
      json = await res.json();
    } catch {
      throw new ApiError('data', 'Answer was not JSON', res.status);
    }
    const age = Number(res.headers.get('Age'));
    return { json, age: Number.isFinite(age) && age > 0 ? Math.min(age, 7 * 86400) * 1000 : 0 };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (signal?.aborted) throw new ApiError('abort');
    if (timedOut) throw new ApiError('timeout', 'Request timed out');
    throw new ApiError('network', err?.message || 'Network error');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Retry-After (seconds or an HTTP date) → ms to wait, capped at 30 minutes; 0 when absent/unusable. */
function retryAfterMs(v) {
  if (!v) return 0;
  const secs = Number(v);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(v) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 30 * 60 * 1000) : 0;
}

const HEDGE_MS = 700; // second route joins sooner — filtered/slow lines often hang on the first hop
const HEDGE_AFTER_FAIL_MS = 120; // after a known-bad route, almost immediately try the other
const FAST_FAIL_MS = 5000; // a quick failure is worth another round; a slow one is left to the caller
const ROUND_PAUSE_MS = 400;
// timeout also retries: on Iranian mobile lines the first attempt often dies mid-way
const AGAIN = new Set(['network', 'server', 'timeout', 'data']);
/* when every route failed, the error that says the most is the one reported */
const RANK = { bad: 6, rate: 5, server: 4, http: 3, data: 3, timeout: 2, network: 1, abort: 0 };
const worst = (errors) => [...errors.values()].reduce((a, b) => ((RANK[b.kind] ?? 0) > (RANK[a.kind] ?? 0) ? b : a));

/* consecutive direct failures → prefer relay next time without waiting for a success */
const failStreak = Object.create(null);
function noteRouteResult(service, route, err) {
  if (route === 'direct' && err && (err.kind === 'network' || err.kind === 'timeout' || err.kind === 'server')) {
    failStreak[service] = (failStreak[service] || 0) + 1;
    if (failStreak[service] >= 2 && relayBase()) remember(service, 'relay');
  } else if (!err) {
    failStreak[service] = 0;
  }
}

const pause = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ApiError('abort'));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ApiError('abort'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** All routes for one call, started one after the other (never more than two): the first success ends it, the rest are cancelled. */
function oneRound(service, query, { signal, timeout }) {
  const relay = relayBase();
  // if direct has been failing on this device, lead with the relay
  const preferRelay = relay && (pref(service) === 'relay' || (failStreak[service] || 0) >= 2);
  const order = !relay ? ['direct'] : preferRelay ? ['relay', 'direct'] : ['direct', 'relay'];
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ApiError('abort'));
    const live = new Map();
    const errors = new Map();
    let next = 0;
    let done = false;
    let hedge = 0;
    const onAbort = () => end(reject, new ApiError('abort'));
    function end(settle, value) {
      if (done) return;
      done = true;
      clearTimeout(hedge);
      signal?.removeEventListener('abort', onAbort);
      for (const c of live.values()) c.abort();
      settle(value);
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    function launch(delayHint) {
      if (done || next >= order.length) return;
      const route = order[next++];
      const ctl = new AbortController();
      live.set(route, ctl);
      fetchOnce(urlFor(route, service, query, relay), { signal: ctl.signal, timeout })
        .then((res) => {
          noteRouteResult(service, route, null);
          remember(service, route);
          end(resolve, { ...res, route });
        })
        .catch((err) => {
          if (done) return;
          live.delete(route);
          errors.set(route, err);
          // a relay that 404s, or answers 200 with non-JSON (static host serving the file), will never work here
          if (route === 'relay' && (err.status === 404 || err.kind === 'data')) relayDead = true;
          noteRouteResult(service, route, err);
          // the public service saying "this request is invalid" is final; any other failure moves on to the next route at once
          if (route === 'direct' && err.kind === 'bad') return end(reject, err);
          if (next < order.length) launch(HEDGE_AFTER_FAIL_MS);
          else if (errors.size === order.length) end(reject, worst(errors));
        });
      clearTimeout(hedge);
      // race the second path while the first is still pending (hedged request)
      if (next < order.length) {
        const wait = delayHint != null ? delayHint : HEDGE_MS;
        hedge = setTimeout(() => launch(), wait);
      }
    }
    launch();
  });
}

/**
 * One call to a service ('forecast' | 'air' | 'geocode' | 'reverse' | 'world'). `rounds` > 1 allows extra
 * rounds after network/timeout/server failures so a flaky line can recover without a full page reload.
 */
async function request(service, params, { signal, timeout = 12000, rounds = 1 } = {}) {
  const query = String(params);
  const t0 = performance.now();
  for (let round = 1; ; round++) {
    try {
      return await oneRound(service, query, { signal, timeout });
    } catch (err) {
      if (!AGAIN.has(err.kind) || round >= rounds || performance.now() - t0 > FAST_FAIL_MS) throw err;
      await pause(ROUND_PAUSE_MS * round, signal);
    }
  }
}

/* ----------------------------------------------------------------- forecast */
const CURRENT = [
  'temperature_2m',
  'relative_humidity_2m',
  'apparent_temperature',
  'is_day',
  'precipitation',
  'weather_code',
  'cloud_cover',
  'pressure_msl',
  'wind_speed_10m',
  'wind_direction_10m',
  'wind_gusts_10m',
];
const HOURLY = [
  'temperature_2m',
  'apparent_temperature',
  'relative_humidity_2m',
  'dew_point_2m',
  'precipitation_probability',
  'precipitation',
  'weather_code',
  'cloud_cover',
  'pressure_msl',
  'visibility',
  'wind_speed_10m',
  'wind_direction_10m',
  'wind_gusts_10m',
  'uv_index',
  'is_day',
];
const DAILY = [
  'weather_code',
  'temperature_2m_max',
  'temperature_2m_min',
  'apparent_temperature_max',
  'apparent_temperature_min',
  'sunrise',
  'sunset',
  'daylight_duration',
  'sunshine_duration',
  'uv_index_max',
  'precipitation_sum',
  'precipitation_hours',
  'precipitation_probability_max',
  'wind_speed_10m_max',
  'wind_gusts_10m_max',
  'wind_direction_10m_dominant',
];

/**
 * Forecast for one place: 14 days, 72 hours. Times come back as the location's local wall-clock (timezone=auto).
 * `sunshine_duration` is what lets the UI tell a sunny day from a cloudy one (see insights.dayCode). If the server ever
 * rejects that variable (HTTP 400), the request is repeated once without it, so the forecast never fails because of it.
 * `fetchedAt` is when the data was current: a relay that answers from its own copy says how old that copy is.
 *
 * Multi-model consensus (default on): the primary forecast is Open-Meteo's best_match, exactly as before. In parallel
 * three more models are fetched — gem_global (Canada's GDPS/GEM), ecmwf_ifs025 (ECMWF IFS) and icon_seamless (DWD ICON) —
 * and each hourly/daily value is combined across the models that answered (median for most numbers, mean for rain
 * probability, mode for weather code, circular mean for wind direction). A secondary model failing, or answering with
 * missing values, never fails the forecast: it is simply left out of the merge. gfs_seamless is deliberately not
 * included: for this region it was a clear outlier in live tests.
 */
export const CONSENSUS_MODELS = ['best_match', 'gem_global', 'ecmwf_ifs025', 'icon_seamless'];

/** Median of the finite numbers, or null when there are none. */
function medianOf(vals) {
  const xs = vals.filter(isNum).sort((a, b) => a - b);
  if (!xs.length) return null;
  const m = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[m] : (xs[m - 1] + xs[m]) / 2;
}
/** Mean of the finite numbers, rounded, or null when there are none. */
function meanOf(vals) {
  const xs = vals.filter(isNum);
  if (!xs.length) return null;
  return Math.round(xs.reduce((a, b) => a + b, 0) / xs.length);
}
/** Most frequent value; on a tie the primary (first) value wins. */
function modeOf(vals) {
  const counts = new Map();
  for (const v of vals) {
    if (!isNum(v)) continue;
    counts.set(v, (counts.get(v) || 0) + 1);
  }
  if (!counts.size) return null;
  let best = vals.find(isNum);
  let bestN = 0;
  for (const [v, n] of counts) {
    if (n > bestN) {
      best = v;
      bestN = n;
    }
  }
  return best;
}
/** Circular mean of directions in degrees; falls back to `fallback` when the directions cancel each other out. */
function circMeanOf(vals, fallback) {
  let sx = 0;
  let sy = 0;
  let n = 0;
  for (const v of vals) {
    if (!isNum(v)) continue;
    const rad = (v * Math.PI) / 180;
    sx += Math.sin(rad);
    sy += Math.cos(rad);
    n++;
  }
  if (!n) return null;
  if (Math.hypot(sx, sy) / n < 0.05) return isNum(fallback) ? fallback : null;
  return ((Math.atan2(sx, sy) * 180) / Math.PI + 360) % 360;
}

const validForecastJson = (j) => !!j && !!j.hourly && Array.isArray(j.hourly.time) && !!j.daily && Array.isArray(j.daily.time);

/* Which merge each variable gets. Anything not listed here (is_day, sunrise, sunset, daylight_duration) stays primary. */
const MEDIAN_HOURLY = ['temperature_2m', 'apparent_temperature', 'relative_humidity_2m', 'dew_point_2m', 'precipitation', 'cloud_cover', 'pressure_msl', 'visibility', 'wind_speed_10m', 'wind_gusts_10m', 'uv_index'];
const MEDIAN_DAILY = ['temperature_2m_max', 'temperature_2m_min', 'apparent_temperature_max', 'apparent_temperature_min', 'sunshine_duration', 'uv_index_max', 'precipitation_sum', 'precipitation_hours', 'wind_speed_10m_max', 'wind_gusts_10m_max'];

/* Secondary models only feed the merge, so they ask for less: no `current` block (never merged), no is_day /
   sunrise / sunset / daylight_duration (kept from the primary), and no days past the model's own horizon
   (GEM/GDPS runs 10 days, ICON global about 7.5). Open-Meteo weights a call by variables, time span and
   models, so the lighter secondaries spend noticeably less of the free per-IP quota on every refresh. */
const SECONDARY_HOURLY = HOURLY.filter((k) => k !== 'is_day');
const SECONDARY_DAILY = DAILY.filter((k) => !['sunrise', 'sunset', 'daylight_duration'].includes(k));
const MODEL_DAYS = { gem_global: 10, icon_seamless: 8, ecmwf_ifs025: 14 };

export async function getForecast(place, { days = 14, signal, consensus = true, onPrimary } = {}) {
  const build = (daily, modelId) => {
    const secondary = modelId !== 'best_match';
    const p = new URLSearchParams({
      latitude: place.lat.toFixed(4),
      longitude: place.lon.toFixed(4),
      hourly: (secondary ? SECONDARY_HOURLY : HOURLY).join(','),
      daily: daily.join(','),
      timezone: 'auto',
      forecast_days: String(secondary ? Math.min(days, MODEL_DAYS[modelId] ?? days) : days),
      forecast_hours: '72',
    });
    if (!secondary) p.set('current', CURRENT.join(','));
    return p;
  };
  /* One model, with the sunshine_duration 400 fallback. best_match is the default: no `models` parameter is sent for it. */
  const callModel = async (modelId, daily, { timeout, rounds }) => {
    const buildModel = (d) => {
      const p = build(d, modelId);
      if (modelId !== 'best_match') p.set('models', modelId);
      return p;
    };
    try {
      return await request('forecast', buildModel(daily), { signal, timeout, rounds });
    } catch (err) {
      if (err.kind !== 'bad') throw err;
      return request('forecast', buildModel(daily.filter((k) => k !== 'sunshine_duration')), { signal, timeout, rounds });
    }
  };
  const r = await callModel('best_match', DAILY, { timeout: 14000, rounds: 3 });
  const j = r.json;
  if (!validForecastJson(j)) {
    throw new ApiError('data', 'Unexpected forecast response');
  }
  const base = {
    fetchedAt: Date.now() - r.age,
    days,
    lat: j.latitude,
    lon: j.longitude,
    elevation: j.elevation,
    tz: j.timezone || place.tz || null,
    utcOffset: j.utc_offset_seconds,
    current: j.current || null,
    hourly: j.hourly,
    daily: j.daily,
  };
  const total = consensus ? CONSENSUS_MODELS.length : 1;
  const single = { ...base, consensus: { on: false, models: ['best_match'], n: 1, total }, modelsDaily: {} };
  if (!consensus) return single;
  /* Show the primary model at once; the merged forecast replaces it when the secondaries answer.
     (Rendering order only — the merge below is unchanged.) */
  onPrimary?.({ ...single, consensus: { ...single.consensus, pending: true } });

  /* Secondaries run in parallel and may all fail: the primary forecast still stands. */
  const settled = await Promise.allSettled(CONSENSUS_MODELS.slice(1).map((id) => callModel(id, SECONDARY_DAILY, { timeout: 12000, rounds: 2 }).then((res) => ({ id, json: res.json }))));
  const good = [];
  for (const s of settled) {
    if (s.status === 'fulfilled' && validForecastJson(s.value.json)) good.push(s.value);
  }
  if (!good.length) return single;

  /* Align each secondary to the primary by time string, never by blind index (models cover different horizons). */
  const align = (other, section) => {
    const idx = new Map((other[section]?.time || []).map((t, i) => [t, i]));
    return (time) => (idx.has(time) ? idx.get(time) : -1);
  };
  const pick = (arr, i) => (Array.isArray(arr) && i >= 0 ? arr[i] : undefined);
  const mergeSection = (primary, others, medianKeys, meanKeys, modeKeys, circKeys) => {
    const out = { ...primary };
    const times = primary.time || [];
    for (const key of [...medianKeys, ...meanKeys, ...modeKeys, ...circKeys]) {
      if (!Array.isArray(primary[key])) continue;
      out[key] = times.map((time, i) => {
        const vals = [primary[key][i]];
        for (const { json, at } of others) vals.push(pick(json[key], at(time)));
        if (medianKeys.includes(key)) return medianOf(vals);
        if (meanKeys.includes(key)) return meanOf(vals);
        if (modeKeys.includes(key)) return modeOf(vals);
        return circMeanOf(vals, primary[key][i]);
      });
    }
    return out;
  };
  const othersH = good.map(({ json }) => ({ json: json.hourly, at: align(json, 'hourly') }));
  const othersD = good.map(({ json }) => ({ json: json.daily, at: align(json, 'daily') }));
  const hourly = mergeSection(j.hourly, othersH, MEDIAN_HOURLY, ['precipitation_probability'], ['weather_code'], ['wind_direction_10m']);
  const daily = mergeSection(j.daily, othersD, MEDIAN_DAILY, ['precipitation_probability_max'], ['weather_code'], ['wind_direction_10m_dominant']);

  /* Daily max/min per contributing model, for the spread hint and the day detail. Hourly values are not stored: the cache must stay small. */
  const modelsDaily = {};
  for (const { id, json } of [{ id: 'best_match', json: j }, ...good]) {
    const at = align(json, 'daily');
    modelsDaily[id] = {
      max: j.daily.time.map((time) => {
        const v = pick(json.daily.temperature_2m_max, at(time));
        return isNum(v) ? v : null;
      }),
      min: j.daily.time.map((time) => {
        const v = pick(json.daily.temperature_2m_min, at(time));
        return isNum(v) ? v : null;
      }),
    };
  }
  return {
    ...base,
    hourly,
    daily,
    consensus: { on: true, models: ['best_match', ...good.map((g) => g.id)], n: 1 + good.length, total },
    modelsDaily,
  };
}

/* ------------------------------------------------------------------ air quality */
export async function getAir(place, { signal } = {}) {
  const q = new URLSearchParams({
    latitude: place.lat.toFixed(4),
    longitude: place.lon.toFixed(4),
    hourly: 'us_aqi,european_aqi,pm2_5,pm10,ozone,nitrogen_dioxide,sulphur_dioxide,carbon_monoxide',
    timezone: 'auto',
    forecast_days: '2',
  });
  const r = await request('air', q, { signal, timeout: 12000, rounds: 3 });
  const j = r.json;
  if (!j || !j.hourly || !Array.isArray(j.hourly.time)) throw new ApiError('data', 'Unexpected air-quality response');
  return { fetchedAt: Date.now() - r.age, tz: j.timezone || null, hourly: j.hourly };
}

/* ------------------------------------------------------------------ geocoding */
const validLatLon = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

/** City search. Open-Meteo needs >= 2 characters ("2 characters match exactly, 3+ fuzzy"). Fast enough to run while typing. */
export async function searchPlaces(query, lang, { signal, count = 10 } = {}) {
  const q = new URLSearchParams({ name: query, count: String(count), language: lang, format: 'json' });
  const { json: j } = await request('geocode', q, { signal, timeout: 9000 });
  const sep = lang === 'fa' ? '، ' : ', ';
  const seen = new Set();
  const out = [];
  for (const r of j?.results || []) {
    if (!validLatLon(r.latitude, r.longitude)) continue;
    const key = pkey(r.latitude, r.longitude);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      name: { [lang]: r.name },
      sub: { [lang]: [r.admin1, r.country].filter(Boolean).join(sep) },
      lat: r.latitude,
      lon: r.longitude,
      tz: r.timezone || null,
    });
  }
  return out;
}

/* Nominatim (OpenStreetMap) is free but strict: at most one request per second, and no search-as-you-type.
   Every call to it goes through this gate, and the search itself runs only when the person asks for it. */
let nominatimTail = Promise.resolve();
let nominatimLast = -Infinity;
function nominatimGate(signal) {
  const turn = nominatimTail.then(async () => {
    const wait = nominatimLast + 1100 - performance.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (signal?.aborted) throw new ApiError('abort');
    nominatimLast = performance.now();
  });
  nominatimTail = turn.catch(() => {});
  return turn;
}

/* Things that are not "a place to get the weather for": shops, roads, offices… (a mountain, island, airport or park all stay). */
const NOT_PLACES = new Set(['shop', 'amenity', 'highway', 'office', 'craft', 'emergency', 'healthcare', 'club', 'power', 'barrier', 'public_transport', 'railway', 'telecom', 'military']);

/** Anything on the map — villages, islands, peaks, stations, parks, ocean features — by name. Explicit searches only. */
export async function searchWorld(query, lang, { signal } = {}) {
  await nominatimGate(signal);
  const q = new URLSearchParams({
    q: query,
    format: 'jsonv2',
    limit: '10',
    addressdetails: '1',
    dedupe: '1',
    'accept-language': lang === 'fa' ? 'fa,en' : 'en',
  });
  const { json: j } = await request('world', q, { signal, timeout: 10000 });
  const sep = lang === 'fa' ? '، ' : ', ';
  const seen = new Set();
  const out = [];
  for (const r of Array.isArray(j) ? j : []) {
    const lat = Number(r.lat);
    const lon = Number(r.lon);
    if (!validLatLon(lat, lon) || NOT_PLACES.has(r.category || r.class)) continue;
    const a = r.address || {};
    const name = r.name || a.city || a.town || a.village || a.municipality || a.county || a.state || a.country;
    if (!name) continue;
    const key = pkey(lat, lon);
    if (seen.has(key)) continue;
    seen.add(key);
    const region = [a.city || a.town || a.village, a.county, a.state, a.region].find((x) => x && x !== name);
    out.push({
      key,
      name: { [lang]: name },
      sub: { [lang]: [region, a.country].filter(Boolean).join(sep) },
      lat: +lat.toFixed(2),
      lon: +lon.toFixed(2),
      tz: null, // not part of the answer; the forecast service works the zone out from the coordinates
    });
    if (out.length >= 8) break;
  }
  return out;
}

/** Name for a coordinate (Nominatim). Returns null when nothing usable comes back. */
export async function reversePlace(lat, lon, lang, { signal } = {}) {
  await nominatimGate(signal);
  const q = new URLSearchParams({
    format: 'jsonv2',
    lat: lat.toFixed(2), // ~1 km: more precision would only reveal the exact position and buys nothing at zoom 10 (city level)
    lon: lon.toFixed(2),
    zoom: '10',
    addressdetails: '1',
    'accept-language': lang === 'fa' ? 'fa,en' : 'en',
  });
  const { json: j } = await request('reverse', q, { signal, timeout: 8000 });
  const a = j?.address || {};
  const name = a.city || a.town || a.village || a.municipality || a.county || a.suburb || a.state || j?.name;
  if (!name) return null;
  const sep = lang === 'fa' ? '، ' : ', ';
  const subParts = [a.state && a.state !== name ? a.state : '', a.country].filter(Boolean);
  return { name: { [lang]: name }, sub: { [lang]: subParts.join(sep) } };
}

/* ------------------------------------------------------------ connection test */

/**
 * "Test connection": one tiny request to each thing the app depends on, all at once, measured separately —
 * the app's own site, the three public services, and the relay when there is one (which also reports whether it can
 * reach the services from where it stands). Nominatim is left out on purpose: its rules forbid automatic pings.
 * Resolves a list of { id, ok, ms, kind?, up? }; `onResult` hears each one as it arrives. A relay that answers where
 * the direct route does not becomes the preferred route straight away.
 */
export async function testConnection({ signal, onResult } = {}) {
  const relay = relayBase();
  const probes = [
    { id: 'site', url: new URL(`manifest.webmanifest?nc=${Date.now()}`, document.baseURI).href, ok: (j) => typeof j?.name === 'string' },
    {
      id: 'forecast',
      url: `${DIRECT.forecast}?latitude=35.69&longitude=51.39&current=temperature_2m&timezone=auto&forecast_days=1`,
      ok: (j) => !!j?.current,
    },
    {
      id: 'air',
      url: `${DIRECT.air}?latitude=35.69&longitude=51.39&hourly=us_aqi&timezone=auto&forecast_days=1`,
      ok: (j) => Array.isArray(j?.hourly?.time),
    },
    { id: 'geocode', url: `${DIRECT.geocode}?name=Tehran&count=1&language=en&format=json`, ok: (j) => Array.isArray(j?.results) },
  ];
  if (relay) probes.push({ id: 'relay', url: `${relay}${relay.includes('?') ? '&' : '?'}s=check`, timeout: 15000, ok: (j) => j?.ok === true });

  const results = await Promise.all(
    probes.map(async (p) => {
      const t0 = performance.now();
      let r;
      try {
        const { json } = await fetchOnce(p.url, { signal, timeout: p.timeout || 8000, init: { cache: 'no-store' } });
        r = { id: p.id, ok: !!p.ok(json), ms: Math.round(performance.now() - t0) };
        if (p.id === 'relay' && r.ok) {
          r.up = {};
          for (const k of ['forecast', 'air', 'geocode']) r.up[k] = json.up?.[k]?.ok === true;
        }
      } catch (err) {
        r = { id: p.id, ok: false, ms: Math.round(performance.now() - t0), kind: err.kind };
      }
      if (!signal?.aborted) onResult?.(r);
      return r;
    }),
  );
  if (signal?.aborted) throw new ApiError('abort');

  if (relay) {
    const by = Object.fromEntries(results.map((r) => [r.id, r]));
    const up = by.relay?.ok ? by.relay.up || {} : null;
    for (const s of ['forecast', 'air', 'geocode']) {
      const direct = !!by[s]?.ok;
      const viaRelay = !!up && up[s] === true;
      if (!direct && viaRelay) remember(s, 'relay');
      else if (direct && !viaRelay) remember(s, 'direct');
    }
  }
  return results;
}
