/* Skyview — network layer (Open-Meteo forecast, air quality and geocoding; Nominatim for names and world search).
   Every call is abortable and time-limited. When a data relay is configured (js/config.js) each call has two routes —
   straight to the public service, and through the relay on the app's own site — and the first one to answer wins. */
import { pkey, STORAGE_PREFIX } from './store.js';
import { ls } from './util.js';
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
  constructor(kind, message, status = 0) {
    super(message || kind);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
  }
}

/* ------------------------------------------------------------------- routes */

/** Absolute address of the relay, or '' when none is configured (or the setting is not a usable http(s) address). */
function relayBase() {
  if (!RELAY) return '';
  try {
    const u = new URL(RELAY, document.baseURI);
    return /^https?:$/.test(u.protocol) ? u.href : '';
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
      throw new ApiError(kind, reason || `HTTP ${res.status}`, res.status);
    }
    const json = await res.json();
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

const HEDGE_MS = 700; // second route joins sooner — filtered/slow lines often hang on the first hop
const HEDGE_AFTER_FAIL_MS = 120; // after a known-bad route, almost immediately try the other
const FAST_FAIL_MS = 5000; // a quick failure is worth another round; a slow one is left to the caller
const ROUND_PAUSE_MS = 400;
// timeout also retries: on Iranian mobile lines the first attempt often dies mid-way
const AGAIN = new Set(['network', 'server', 'timeout']);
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
 */
export async function getForecast(place, { days = 14, signal } = {}) {
  const build = (daily) =>
    new URLSearchParams({
      latitude: place.lat.toFixed(4),
      longitude: place.lon.toFixed(4),
      current: CURRENT.join(','),
      hourly: HOURLY.join(','),
      daily: daily.join(','),
      timezone: 'auto',
      forecast_days: String(days),
      forecast_hours: '72',
    });
  const call = (daily) => request('forecast', build(daily), { signal, timeout: 14000, rounds: 3 });
  let r;
  try {
    r = await call(DAILY);
  } catch (err) {
    if (err.kind !== 'bad') throw err;
    r = await call(DAILY.filter((k) => k !== 'sunshine_duration'));
  }
  const j = r.json;
  if (!j || !j.hourly || !Array.isArray(j.hourly.time) || !j.daily || !Array.isArray(j.daily.time)) {
    throw new ApiError('data', 'Unexpected forecast response');
  }
  return {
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
