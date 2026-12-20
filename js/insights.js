/* Skyview — pure weather logic. No DOM and no translated text: everything returns keys and numbers,
   ui.js turns them into sentences. All times are location wall-clock ISO strings ("YYYY-MM-DDTHH:MM"). */
import { isNum, lastIndexAtOrBefore, minutesBetween, compassIndex } from './util.js';

/* ------------------------------------------------------------- WMO weather codes */
// code → [text key, icon, group]
const WX = {
  0: ['clear', 'clear', 'clear'],
  1: ['mainlyClear', 'clear', 'clear'],
  2: ['partly', 'partly', 'cloudy'],
  3: ['overcast', 'overcast', 'cloudy'],
  45: ['fog', 'fog', 'fog'],
  48: ['rime', 'fog', 'fog'],
  51: ['drizzleL', 'drizzle', 'rain'],
  53: ['drizzleM', 'drizzle', 'rain'],
  55: ['drizzleH', 'drizzle', 'rain'],
  56: ['fzDrizzleL', 'sleet', 'rain'],
  57: ['fzDrizzleH', 'sleet', 'rain'],
  61: ['rainL', 'rain', 'rain'],
  63: ['rainM', 'rain', 'rain'],
  65: ['rainH', 'rainHeavy', 'rain'],
  66: ['fzRainL', 'sleet', 'rain'],
  67: ['fzRainH', 'sleet', 'rain'],
  71: ['snowL', 'snow', 'snow'],
  73: ['snowM', 'snow', 'snow'],
  75: ['snowH', 'snowHeavy', 'snow'],
  77: ['snowGrains', 'snow', 'snow'],
  80: ['showersL', 'showers', 'rain'],
  81: ['showersM', 'showers', 'rain'],
  82: ['showersH', 'rainHeavy', 'rain'],
  85: ['snowShowersL', 'snow', 'snow'],
  86: ['snowShowersH', 'snowHeavy', 'snow'],
  95: ['thunder', 'thunder', 'storm'],
  96: ['thunderHail', 'thunder', 'storm'],
  99: ['thunderHailH', 'thunder', 'storm'],
};
const DAYNIGHT_ICONS = new Set(['clear', 'partly', 'showers']);

export function weatherMeta(code, isDay = true) {
  const [key, icon, group] = WX[code] || ['unknown', 'overcast', 'cloudy'];
  const sprite = `wx-${icon}${DAYNIGHT_ICONS.has(icon) ? (isDay ? '-day' : '-night') : ''}`;
  return { code, key, icon, group, sprite, isDay: !!isDay };
}

/**
 * Sky CSS class from weather code + day/night/twilight.
 * Every weather has day and night variants so the background always reflects the actual time of day and the weather of the
 * current hour: clear / mainly clear (sun or moon), partly cloudy (sun or moon between clouds), overcast, fog, rain, snow, thunderstorm.
 * phase: 'day' | 'night' | 'dawn' | 'dusk'
 */
export function skyClass(code, isDay, phase = null) {
  const { group } = weatherMeta(code, isDay);
  const night = phase === 'night' || phase === 'dusk' || (!phase && !isDay);
  const twilight = phase === 'dawn' || phase === 'dusk';

  if (twilight && (group === 'clear' || group === 'cloudy')) {
    return phase === 'dawn' ? 'sky-dawn' : 'sky-dusk';
  }
  if (group === 'storm') return night ? 'sky-storm-night' : 'sky-storm-day';
  if (group === 'rain') return night ? 'sky-rain-night' : 'sky-rain-day';
  if (group === 'snow') return night ? 'sky-snow-night' : 'sky-snow-day';
  if (group === 'fog') return night ? 'sky-fog-night' : 'sky-fog-day';
  // partly cloudy (code 2) keeps the sun or moon in view between the clouds; overcast (3) hides it behind a full cover
  if (group === 'cloudy' && code === 2) return night ? 'sky-partly-night' : 'sky-partly-day';
  if (group === 'cloudy') return night ? 'sky-cloudy-night' : 'sky-cloudy-day';
  return night ? 'sky-clear-night' : 'sky-clear-day';
}

/** Minutes from sunrise/sunset → phase for richer sky (dawn / day / dusk / night). */
export function skyPhase(wall, sunrise, sunset) {
  if (!wall || !sunrise || !sunset) return null;
  const toMin = (iso) => {
    const h = Number(iso.slice(11, 13));
    const m = Number(iso.slice(14, 16));
    return h * 60 + m;
  };
  const w = toMin(wall);
  const sr = toMin(sunrise);
  const ss = toMin(sunset);
  // ~45 min twilight windows
  if (w >= sr - 45 && w < sr + 20) return 'dawn';
  if (w > ss - 20 && w <= ss + 45) return 'dusk';
  if (w >= sr && w < ss) return 'day';
  return 'night';
}

/** Particle effect for the background canvas (null = none). */
export function fxFor(code) {
  const { group } = weatherMeta(code);
  if (group === 'rain' || group === 'storm') {
    const heavy = [65, 67, 82, 95, 96, 99].includes(code);
    const light = [51, 56, 61, 66, 80].includes(code);
    return { type: 'rain', density: heavy ? 1 : light ? 0.35 : 0.6, lightning: group === 'storm' };
  }
  if (group === 'snow') {
    return { type: 'snow', density: [75, 86].includes(code) ? 1 : [71, 77, 85].includes(code) ? 0.4 : 0.65, lightning: false };
  }
  return null;
}

/* ----------------------------------------------------------------- context */
/**
 * Everything the UI needs about "now" for one place. `i` is the hourly index of the current hour,
 * `di` the daily index of today — both found by comparing wall-clock strings, so they stay right even for
 * cached data and for locations in other time zones.
 */
export function buildContext(data, air, wall) {
  const H = data.hourly;
  const D = data.daily;
  const last = H.time.length - 1;
  let i = lastIndexAtOrBefore(H.time, wall);
  const stale = i < 0 || (i === last && minutesBetween(H.time[last], wall) >= 60);
  if (i < 0) i = 0;
  const today = wall.slice(0, 10);
  let di = D.time.indexOf(today);
  if (di < 0) di = Math.max(0, lastIndexAtOrBefore(D.time, today));

  const hv = (k) => (H[k] ? H[k][i] : null);
  const dv = (k) => (D[k] ? D[k][di] : null);
  const cur = data.current;
  const age = cur && cur.time ? minutesBetween(cur.time, wall) : Infinity;
  const useCur = age >= -20 && age <= 90;
  const pick = (ck, hk) => (useCur && cur[ck] != null ? cur[ck] : hv(hk));

  const day = {
    date: D.time[di],
    code: dv('weather_code'),
    max: dv('temperature_2m_max'),
    min: dv('temperature_2m_min'),
    feelsMax: dv('apparent_temperature_max'),
    feelsMin: dv('apparent_temperature_min'),
    sunrise: dv('sunrise') || null,
    sunset: dv('sunset') || null,
    daylight: dv('daylight_duration'),
    sunshine: dv('sunshine_duration'),
    uvMax: dv('uv_index_max'),
    precipSum: dv('precipitation_sum'),
    precipHours: dv('precipitation_hours'),
    popMax: dv('precipitation_probability_max'),
    windMax: dv('wind_speed_10m_max'),
    gustMax: dv('wind_gusts_10m_max'),
    windDir: dv('wind_direction_10m_dominant'),
  };

  // is_day from API is 0 | 1 (sometimes boolean in mocks). Prefer current, then hourly, then sunrise/sunset.
  let rawIsDay = pick('is_day', 'is_day');
  if (rawIsDay == null && day.sunrise && day.sunset) {
    rawIsDay = wall >= day.sunrise && wall < day.sunset ? 1 : 0;
  }
  // Treat only explicit night (0 / false) as night; anything else → day (safe default only when no data).
  const isDayFlag = !(rawIsDay === 0 || rawIsDay === false);
  const phase = skyPhase(wall, day.sunrise, day.sunset) || (isDayFlag ? 'day' : 'night');

  const now = {
    temp: pick('temperature_2m', 'temperature_2m'),
    feels: pick('apparent_temperature', 'apparent_temperature'),
    humidity: pick('relative_humidity_2m', 'relative_humidity_2m'),
    code: pick('weather_code', 'weather_code'),
    isDay: isDayFlag,
    phase,
    cloud: pick('cloud_cover', 'cloud_cover'),
    pressure: pick('pressure_msl', 'pressure_msl'),
    wind: pick('wind_speed_10m', 'wind_speed_10m'),
    windDir: pick('wind_direction_10m', 'wind_direction_10m'),
    gust: pick('wind_gusts_10m', 'wind_gusts_10m'),
    uv: hv('uv_index'),
    vis: hv('visibility'),
    dew: hv('dew_point_2m'),
  };
  if (!isNum(now.code)) now.code = isNum(day.code) ? day.code : 3;

  return { data, air, wall, i, di, stale, now, day, H, D };
}

/** Hourly slice starting at the current hour. */
export function hourlyRows(ctx, count = 48) {
  const { H, i } = ctx;
  const rows = [];
  for (let k = i; k < Math.min(H.time.length, i + count); k++) {
    rows.push({
      k,
      time: H.time[k],
      code: H.weather_code?.[k],
      isDay: H.is_day?.[k] !== 0,
      temp: H.temperature_2m?.[k],
      pop: H.precipitation_probability?.[k],
      precip: H.precipitation?.[k],
      wind: H.wind_speed_10m?.[k],
    });
  }
  return rows;
}

/** Daily rows from today on, plus the temperature span used to scale the range bars. */
export function dailyRows(ctx) {
  const { D, di } = ctx;
  const rows = [];
  for (let d = di; d < D.time.length; d++) {
    const g = (k) => (D[k] ? D[k][d] : null);
    rows.push({
      d,
      date: D.time[d],
      code: g('weather_code'),
      max: g('temperature_2m_max'),
      min: g('temperature_2m_min'),
      feelsMax: g('apparent_temperature_max'),
      feelsMin: g('apparent_temperature_min'),
      sunrise: g('sunrise') || null,
      sunset: g('sunset') || null,
      daylight: g('daylight_duration'),
      sunshine: g('sunshine_duration'),
      uvMax: g('uv_index_max'),
      precipSum: g('precipitation_sum'),
      precipHours: g('precipitation_hours'),
      pop: g('precipitation_probability_max'),
      wind: g('wind_speed_10m_max'),
      gust: g('wind_gusts_10m_max'),
      windDir: g('wind_direction_10m_dominant'),
    });
  }
  for (const r of rows) {
    r.shown = dayCode(r);
    r.cloud = null;
    // a plain-sky day (clear … overcast) is described by its own hours, so the day icon can never disagree with the hourly strip
    if (r.shown >= 0 && r.shown <= 3) {
      const sky = daySky(ctx, r.d, r.daylight);
      if (sky) {
        r.shown = sky.code;
        r.cloud = sky.cloud;
      }
    }
  }
  const mins = rows.map((r) => r.min).filter(isNum);
  const maxs = rows.map((r) => r.max).filter(isNum);
  const lo = mins.length ? Math.min(...mins) : 0;
  const hi = maxs.length ? Math.max(...maxs) : 1;
  return { rows, lo, hi: hi > lo ? hi : lo + 1 };
}

/* --------------------------------------------------------- daily weather code
   Open-Meteo's daily weather_code is the *most severe* code of any hour of the day, so one overcast hour (code 3) turns a
   mostly sunny day into "cloudy", and one drizzle hour into "rain". We keep the given code only when the numbers back it up
   (thunder; rain/snow with real precipitation) and otherwise describe the day's sky.

   Two ways to describe the sky, in order of preference:
   1. daySky(): from the day's own hourly codes (see below). Used whenever the hourly data covers enough of the daylight,
      so the day icon and the hourly strip are made from the same numbers and cannot contradict each other.
   2. dayCode() alone: from sunshine_duration / daylight_duration, for days that have no hourly data (day 4 onwards).
      sunshine_duration counts every hour whose direct sun exceeds 120 W/m², which is a low bar: thin high cloud still passes
      it, while the hourly code (based on cloud cover) says "overcast". So the breaks below ask for a lot of sun before a day
      counts as clear, and the result is never cloudier than the API code (the worst hour of the day) allows. */
const WET_MM = 0.3;
const SUN_BREAKS = [0.8, 0.55, 0.25]; // sun share of daylight → clear / mainly clear / partly cloudy, else overcast
const skyFromSun = (sun) => (sun >= SUN_BREAKS[0] ? 0 : sun >= SUN_BREAKS[1] ? 1 : sun >= SUN_BREAKS[2] ? 2 : 3);
export function dayCode(r) {
  const c = r.code;
  if (!isNum(c)) return 3;
  const group = (WX[c] || [])[2];
  if (c >= 95) return c; // thunderstorms are never an artefact of one hour
  const sun = isNum(r.sunshine) && isNum(r.daylight) && r.daylight > 0 ? Math.min(1, r.sunshine / r.daylight) : null;
  if (group === 'rain' || group === 'snow') {
    const mm = isNum(r.precipSum) ? r.precipSum : null;
    const pop = isNum(r.pop) ? r.pop : null;
    const wet = mm == null ? pop != null && pop >= 40 : mm >= WET_MM || (mm >= 0.1 && pop != null && pop >= 50);
    if (wet) return c;
    if (sun == null) return 3; // a "rain" code without rain behind it: cloudy is the honest fallback
  } else if (group === 'fog') {
    if (sun == null || sun < 0.35) return c; // fog that lasts the day; morning fog that burns off falls through
  } else if (sun == null) {
    return c;
  }
  const level = skyFromSun(sun);
  // the API code is the worst hour of the day, so no hour was cloudier than it: the day cannot come out cloudier than that
  return c >= 0 && c <= 3 ? Math.min(c, level) : level;
}

/* Sky level 0..3 (clear, mainly clear, partly cloudy, overcast) of one hour: its own code when that is a plain sky code,
   otherwise (fog, drizzle, rain…) its cloud cover, with the same breaks as the "cloud cover" words in the UI. */
const cloudLevel = (cc) => (cc < 20 ? 0 : cc < 60 ? 1 : cc < 90 ? 2 : 3);
function hourSky(H, k) {
  const c = H.weather_code?.[k];
  if (isNum(c) && c >= 0 && c <= 3) return c;
  const cc = H.cloud_cover?.[k];
  if (isNum(cc)) return cloudLevel(cc);
  return isNum(c) ? 3 : null;
}

/**
 * The sky of day `d` (index into ctx.D) from its own daylight hours: the mean of the hours' sky levels, rounded.
 * For today only the hours that are still to come count, which are exactly the hours the hourly strip shows.
 * Returns { code, cloud, n } — code 0..3, cloud = mean cloud cover in %, n = hours used — or null when the hourly data
 * covers too little of the day (then dayCode alone decides): at least one hour for today, otherwise half the daylight.
 */
export function daySky(ctx, d, daylight) {
  const { H, D, di, i } = ctx;
  const date = D.time?.[d];
  if (!date || !H?.time || !H.is_day) return null;
  let n = 0;
  let sum = 0;
  let cloudSum = 0;
  let cloudN = 0;
  for (let k = 0; k < H.time.length; k++) {
    if (H.time[k].slice(0, 10) !== date || (d === di && k < i) || !H.is_day[k]) continue;
    const level = hourSky(H, k);
    if (level == null) continue;
    n++;
    sum += level;
    const cc = H.cloud_cover?.[k];
    if (isNum(cc)) {
      cloudSum += cc;
      cloudN++;
    }
  }
  const expected = isNum(daylight) && daylight > 0 ? Math.round(daylight / 3600) : 12;
  const need = d === di ? 1 : Math.max(2, Math.ceil(expected / 2));
  if (n < need) return null;
  const mean = sum / n;
  return { code: mean < 0.5 ? 0 : mean < 1.5 ? 1 : mean < 2.5 ? 2 : 3, cloud: cloudN ? Math.round(cloudSum / cloudN) : null, n };
}

/** True when this hour looks wet enough to count in a rain window. */
function hourIsWet(H, k) {
  const pr = H.precipitation?.[k];
  const pop = H.precipitation_probability?.[k];
  if (isNum(pr) && pr >= 0.2) return true;
  if (isNum(pop) && pop >= 50 && isNum(pr) && pr >= 0.05) return true;
  return false;
}

/**
 * Continuous wet stretch starting at index `from` (inclusive), within [from, toMax].
 * Returns { start, end, endNext, peakPop } or null.
 */
function wetStretch(H, from, toMax) {
  if (from > toMax || !hourIsWet(H, from)) return null;
  let end = from;
  let peakPop = H.precipitation_probability?.[from] ?? null;
  for (let k = from + 1; k <= toMax; k++) {
    if (!hourIsWet(H, k)) break;
    end = k;
    const pop = H.precipitation_probability?.[k];
    if (isNum(pop) && (!isNum(peakPop) || pop > peakPop)) peakPop = pop;
  }
  return {
    start: H.time[from],
    end: H.time[end],
    endNext: H.time[Math.min(H.time.length - 1, end + 1)] || H.time[end],
    peakPop: isNum(peakPop) ? peakPop : null,
  };
}

/**
 * Rain outlook for the next ~18 h (summary + cards).
 * { type: nowRain|laterRain|dry, at?, endAt?, windowStart?, windowEnd?, pop? }
 */
export function rainOutlook(ctx) {
  const { H, i, now } = ctx;
  const toMax = Math.min(H.time.length - 1, i + 18);
  const g = weatherMeta(now.code).group;
  const rainingNow = g === 'rain' || g === 'storm' || hourIsWet(H, i);

  if (rainingNow) {
    const stretch = wetStretch(H, i, toMax) || {
      start: H.time[i],
      end: H.time[i],
      endNext: H.time[Math.min(H.time.length - 1, i + 1)],
      peakPop: H.precipitation_probability?.[i] ?? null,
    };
    return {
      type: 'nowRain',
      at: stretch.start,
      endAt: stretch.endNext,
      windowStart: stretch.start,
      windowEnd: stretch.endNext,
      pop: stretch.peakPop,
    };
  }

  for (let k = i + 1; k <= toMax; k++) {
    if (!hourIsWet(H, k)) continue;
    const stretch = wetStretch(H, k, toMax);
    if (!stretch) continue;
    return {
      type: 'laterRain',
      at: stretch.start,
      endAt: stretch.endNext,
      windowStart: stretch.start,
      windowEnd: stretch.endNext,
      pop: stretch.peakPop,
    };
  }
  return { type: 'dry' };
}

/**
 * Best continuous rain window for a calendar day (day-detail panel).
 * Returns { start, end, peakPop, hours } or null.
 */
export function rainWindowForDay(ctx, dayIndex) {
  const { H, D, di } = ctx;
  const d = di + dayIndex;
  if (!D?.time?.[d]) return null;
  const date = D.time[d];
  const idxs = [];
  for (let k = 0; k < H.time.length; k++) {
    if (H.time[k].slice(0, 10) === date) idxs.push(k);
  }
  if (!idxs.length) return null;

  let best = null;
  let k = idxs[0];
  const last = idxs[idxs.length - 1];
  while (k <= last) {
    if (!hourIsWet(H, k)) {
      k++;
      continue;
    }
    const stretch = wetStretch(H, k, last);
    if (!stretch) {
      k++;
      continue;
    }
    const hours = Math.max(1, Math.round(minutesBetween(stretch.start, stretch.end) / 60) + 1);
    if (!best || hours > best.hours || (hours === best.hours && (stretch.peakPop || 0) > (best.peakPop || 0))) {
      best = { ...stretch, hours };
    }
    let next = k + 1;
    while (next <= last && hourIsWet(H, next)) next++;
    k = next;
  }
  if (!best) return null;
  return { start: best.start, end: best.endNext, peakPop: best.peakPop, hours: best.hours };
}

/* ------------------------------------------------------------------ levels */
const AQI_BREAKS = { us: [50, 100, 150, 200, 300], eu: [20, 40, 60, 80, 100] };
/** AQI → category index 0..5 (−1 when unknown). */
export function aqiLevel(value, std = 'us') {
  if (!isNum(value)) return -1;
  const b = AQI_BREAKS[std] || AQI_BREAKS.us;
  let idx = 0;
  while (idx < b.length && value > b[idx]) idx++;
  return idx;
}
/** UV index → 0 low … 4 extreme. */
export const uvLevel = (v) => (!isNum(v) ? -1 : v < 3 ? 0 : v < 6 ? 1 : v < 8 ? 2 : v < 11 ? 3 : 4);
/** Wind km/h → 0 calm … 5 storm. */
export const windLevel = (kmh) => (!isNum(kmh) ? -1 : kmh < 2 ? 0 : kmh < 20 ? 1 : kmh < 39 ? 2 : kmh < 62 ? 3 : kmh < 89 ? 4 : 5);
export { compassIndex };

/** Current air-quality sample (null when the series is missing or older than 3 h). */
export function airNow(air, wall) {
  const A = air?.hourly;
  if (!A || !Array.isArray(A.time)) return null;
  let j = lastIndexAtOrBefore(A.time, wall);
  if (j < 0 || minutesBetween(A.time[j], wall) > 180) return null;
  // the current hour is sometimes a hole (both indexes null) while its neighbours have values:
  // fall back to the nearest usable sample within ±3 h instead of showing nothing
  const usable = (k) => k >= 0 && k < A.time.length && (isNum(A.us_aqi?.[k]) || isNum(A.european_aqi?.[k]));
  if (!usable(j)) {
    let found = -1;
    for (let d = 1; d <= 3 && found < 0; d++) {
      if (usable(j - d)) found = j - d;
      else if (usable(j + d)) found = j + d;
    }
    if (found < 0) return null;
    j = found;
  }
  const g = (k) => (A[k] && isNum(A[k][j]) ? A[k][j] : null);
  const r = {
    j,
    time: A.time[j],
    us: g('us_aqi'),
    eu: g('european_aqi'),
    pm25: g('pm2_5'),
    pm10: g('pm10'),
    o3: g('ozone'),
    no2: g('nitrogen_dioxide'),
    so2: g('sulphur_dioxide'),
    co: g('carbon_monoxide'),
  };
  return r.us == null && r.eu == null ? null : r;
}

/** AQI values for the next `hours` hours, for the small forecast strip. */
export function airSeries(air, wall, std = 'us', hours = 24) {
  const A = air?.hourly;
  if (!A) return [];
  const key = std === 'eu' ? 'european_aqi' : 'us_aqi';
  const j0 = lastIndexAtOrBefore(A.time, wall);
  if (j0 < 0 || !A[key]) return [];
  const out = [];
  for (let j = j0; j < Math.min(A.time.length, j0 + hours); j++) out.push({ time: A.time[j], v: isNum(A[key][j]) ? A[key][j] : null });
  return out;
}

/* ----------------------------------------------------------------- summary */
/** Facts for the one-line summary under the current temperature. */
export function summaryFacts(ctx) {
  const { now, day } = ctx;
  return { code: now.code, hi: day.max, lo: day.min, event: rainOutlook(ctx), gust: isNum(day.gustMax) ? day.gustMax : null };
}

/** Pressure tendency over the next 3 h (forecast, not observation): rising | falling | steady. */
export function pressureTrend(ctx) {
  const { H, i } = ctx;
  const a = H.pressure_msl?.[i];
  const b = H.pressure_msl?.[Math.min(H.time.length - 1, i + 3)];
  if (!isNum(a) || !isNum(b)) return null;
  const d = b - a;
  return d >= 1 ? 'rising' : d <= -1 ? 'falling' : 'steady';
}
