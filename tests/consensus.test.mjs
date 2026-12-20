/* Consensus merge tests: these assert the EXISTING merge behaviour (median / mean / mode /
   circular mean, partial merges, primary-first rendering) — they must not change it.
   Run: node --test 'tests/*.test.mjs'   (no dependencies; fetch and storage are stubbed) */
import test from 'node:test';
import assert from 'node:assert/strict';

/* --- browser globals the modules touch at import/call time --- */
const storeMap = new Map();
globalThis.localStorage = {
  getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
  setItem: (k, v) => storeMap.set(k, String(v)),
  removeItem: (k) => storeMap.delete(k),
};
Object.defineProperty(globalThis, 'navigator', { value: { language: 'fa' }, configurable: true });
// GitHub Pages host: the PHP relay can never run there and must not even be tried
globalThis.document = { baseURI: 'https://example.github.io/weather/' };
globalThis.location = { hostname: 'example.github.io' };

const H = (temp, pop, code, dir) => ({
  time: ['2026-12-20T00:00', '2026-12-20T01:00', '2026-12-20T02:00'],
  temperature_2m: temp,
  precipitation_probability: pop,
  weather_code: code,
  wind_direction_10m: dir,
  is_day: [0, 0, 0],
});
const D = (max, min) => ({
  time: ['2026-12-20', '2026-12-21'],
  temperature_2m_max: max,
  temperature_2m_min: min,
  weather_code: [0, 1],
  precipitation_probability_max: [10, 20],
  wind_direction_10m_dominant: [350, 10],
  sunrise: ['2026-12-20T07:00', '2026-12-21T07:00'],
  sunset: ['2026-12-20T17:00', '2026-12-21T17:00'],
  daylight_duration: [36000, 36000],
});
const PAYLOADS = {
  best_match: { latitude: 35.69, longitude: 51.39, timezone: 'Asia/Tehran', utc_offset_seconds: 12600, current: { time: '2026-12-20T00:15', temperature_2m: 10 }, hourly: H([10, 20, 30], [0, 10, 20], [0, 1, 61], [350, 10, 90]), daily: D([20, 21], [5, 6]) },
  gem_global: { hourly: H([12, 22, 32], [10, 20, 30], [0, 2, 61], [10, 30, 90]), daily: D([24, 25], [7, 8]) },
  ecmwf_ifs025: { hourly: H([14, null, 34], [20, 30, 40], [1, 1, 63], [0, 20, null]), daily: D([22, 23], [6, 7]) },
  // icon_seamless answers 400: it must simply be left out of the merge
};
const seenUrls = [];
let secondaryDelayMs = 0;
globalThis.fetch = async (url) => {
  seenUrls.push(String(url));
  const model = new URL(url).searchParams.get('models') || 'best_match';
  if (model !== 'best_match' && secondaryDelayMs) await new Promise((r) => setTimeout(r, secondaryDelayMs));
  if (model === 'icon_seamless') return new Response(JSON.stringify({ reason: 'no' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  return new Response(JSON.stringify(PAYLOADS[model]), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const api = await import('../js/api.js');
const store = await import('../js/store.js');
const place = { lat: 35.69, lon: 51.39, tz: 'Asia/Tehran' };

test('relay is disabled on github.io and never requested', async () => {
  assert.equal(api.relayConfigured(), false);
  await api.getForecast(place, { consensus: false });
  assert.ok(seenUrls.length > 0 && seenUrls.every((u) => !u.includes('relay.php')), seenUrls.join(' '));
});

test('primary renders first (pending), then the merge replaces it — merge math unchanged', async () => {
  secondaryDelayMs = 60;
  const events = [];
  const fc = await api.getForecast(place, {
    consensus: true,
    onPrimary: (p) => events.push(['primary', p.consensus.pending, p.consensus.n, p.consensus.total, p.hourly.temperature_2m[0]]),
  });
  events.push(['merged', fc.consensus.n, fc.consensus.total]);
  secondaryDelayMs = 0;
  assert.deepEqual(events, [['primary', true, 1, 4, 10], ['merged', 3, 4]]); // icon failed: 3 of 4 models
  assert.deepEqual(fc.consensus.models, ['best_match', 'gem_global', 'ecmwf_ifs025']);
  // median (nulls ignored), mean for rain probability, mode for weather code, circular mean for wind direction
  assert.deepEqual(fc.hourly.temperature_2m, [12, 21, 32]);
  assert.deepEqual(fc.hourly.precipitation_probability, [10, 20, 30]);
  assert.deepEqual(fc.hourly.weather_code, [0, 1, 61]);
  assert.ok(Math.abs(fc.hourly.wind_direction_10m[0]) < 1, `circ mean ${fc.hourly.wind_direction_10m[0]}`);
  assert.deepEqual(fc.daily.temperature_2m_max, [22, 23]);
  assert.deepEqual(fc.modelsDaily.gem_global.max, [24, 25]);
  // secondaries really were asked for by model id (the relay allowlist must let this through)
  assert.ok(seenUrls.some((u) => u.includes('models=gem_global')));
});

test('consensus off: single model, no secondaries, no pending callback', async () => {
  const before = seenUrls.length;
  let called = false;
  const fc = await api.getForecast(place, { consensus: false, onPrimary: () => { called = true; } });
  assert.equal(called, false);
  assert.deepEqual(fc.consensus, { on: false, models: ['best_match'], n: 1, total: 1 });
  assert.equal(seenUrls.length, before + 1);
});

test('malformed cached forecast is dropped, not crashed on; bad air copy is dropped alone', () => {
  storeMap.set('skyview1.cache.bad', JSON.stringify({ v: store.CACHE_V, t: 1, forecast: { hourly: { time: 'nope' }, daily: null } }));
  assert.equal(store.cacheGet('bad'), null);
  assert.equal(storeMap.has('skyview1.cache.bad'), false);
  const good = {
    v: store.CACHE_V, t: 2, air: { hourly: { time: 'nope' } },
    forecast: { hourly: { time: ['2026-12-20T00:00'], temperature_2m: [1], weather_code: [0] }, daily: { time: ['2026-12-20'], temperature_2m_max: [2], temperature_2m_min: [0], weather_code: [0] }, current: null, consensus: { on: true, models: ['best_match'], n: 1, total: 4 }, modelsDaily: {} },
  };
  storeMap.set('skyview1.cache.good', JSON.stringify(good));
  const got = store.cacheGet('good');
  assert.ok(got && got.forecast && got.air === null);
});
