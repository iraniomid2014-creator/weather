/* Skyview — place search that answers before the network does.
   The bundled gazetteer (data/cities.js) is matched on every keystroke; Open-Meteo geocoding results are merged in afterwards. */
import { CITIES } from '../data/cities.js';
import { pkey } from './store.js';

const ARABIC_TO_PERSIAN = { ي: 'ی', ى: 'ی', ئ: 'ی', ك: 'ک', ة: 'ه', ۀ: 'ه', أ: 'ا', إ: 'ا', آ: 'ا', ؤ: 'و' };

/** Comparison form of a name: lower-case, no accents/diacritics/ZWNJ, Arabic letter variants and Persian digits unified. */
export function norm(s) {
  let x = String(s ?? '')
    .toLowerCase()
    .replace(/[يىئكةۀأإآؤ]/g, (c) => ARABIC_TO_PERSIAN[c]);
  x = x
    .normalize('NFKD')
    .replace(/[̀-ͯ‌-‏ـً-ٰٟ]/g, '')
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  return x.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

const INDEX = CITIES.map(([en, fa, lat, lon, tz, subEn, subFa, extra], rank) => {
  const keys = [norm(en), norm(fa)];
  if (extra) keys.push(norm(extra));
  return {
    rank,
    sub: norm(`${subEn || ''} ${subFa || ''}`),
    keys: keys.map((k) => ({ k, ns: k.replace(/ /g, '') })),
    place: {
      key: pkey(lat, lon),
      name: { en, fa },
      sub: { en: subEn, fa: subFa },
      lat,
      lon,
      tz,
    },
  };
});

function scoreKey(q, qns, { k, ns }) {
  if (k === q) return 100;
  if (k.startsWith(q)) return 85;
  if (` ${k}`.includes(` ${q}`)) return 65; // a later word starts with the query
  if (q.length >= 3 && k.includes(q)) return 40;
  if (qns.length >= 3 && ns.includes(qns)) return 35; // "bandarabbas" ↔ "bandar abbas"
  return 0;
}

/** "Paris, France" → head "Paris" (the name) and tail "France" (what narrows it down). Either comma, Latin or Persian. */
export function splitQuery(q) {
  const s = String(q ?? '');
  const i = s.search(/[,،]/);
  if (i < 0) return { head: s.trim(), tail: '' };
  return { head: s.slice(0, i).trim(), tail: s.slice(i + 1).replace(/[,،]+/g, ' ').trim() };
}

/** Every word of the tail must start a word of the haystack ("fr" → "france"). */
function tailMatches(tailNorm, hay) {
  if (!tailNorm) return true;
  const words = hay.split(' ');
  return tailNorm.split(' ').every((w) => words.some((x) => x.startsWith(w)));
}

/** Keeps the entries that agree with the tail; when none does (a spelling or alias we do not know) keeps them all —
 *  unless `strict`, used when the bundled gazetteer already matched the tail, so the odd ones out are plainly something else. */
export function preferTail(list, tail, { strict = false } = {}) {
  const t = norm(tail);
  if (!t) return list;
  const hit = list.filter((p) => tailMatches(t, norm(`${Object.values(p.sub || {}).join(' ')} ${Object.values(p.name || {}).join(' ')}`)));
  return hit.length || strict ? hit : list;
}

/** Best gazetteer matches for what the user has typed so far (instant, offline). */
export function searchLocal(query, limit = 6) {
  const { head, tail } = splitQuery(query);
  const q = norm(head);
  if (!q) return [];
  const t = norm(tail);
  const qns = q.replace(/ /g, '');
  const hits = [];
  for (const e of INDEX) {
    if (t && !tailMatches(t, e.sub)) continue;
    let best = 0;
    for (const key of e.keys) {
      const s = scoreKey(q, qns, key);
      if (s > best) best = s;
    }
    if (best) hits.push({ e, s: best * 1000 - e.rank });
  }
  hits.sort((a, b) => b.s - a.s);
  return hits.slice(0, limit).map((h) => ({ ...h.e.place, local: true }));
}

const near = (a, b) => Math.abs(a.lat - b.lat) < 0.15 && Math.abs(a.lon - b.lon) < 0.15;

/** Local hits first, then network results that are not the same city (within ~15 km of a hit already listed). */
export function mergeResults(local, remote, max = 10) {
  const out = local.slice(0, max);
  const seen = new Set(out.map((p) => p.key));
  for (const r of remote) {
    if (out.length >= max) break;
    if (seen.has(r.key) || local.some((l) => near(l, r))) continue;
    seen.add(r.key);
    out.push(r);
  }
  return out;
}

/* ------------------------------------------------------------- coordinates
   "35.7, 51.4"  "35.7 51.4"  "-33.86,151.21"  "35.69N 139.69E"  "N35.69 E139.69"  "35°41'N 51°25'E"  "۳۵٫۷، ۵۱٫۴"
   and links or geo: URIs that carry "@lat,lon" / "q=lat,lon" / "ll=lat,lon". Anything out of range is not coordinates. */
const COMP = String.raw`([NSEW])?\s*(-?\d+(?:\.\d+)?)\s*(?:°|º|˚)?\s*(?:(\d+(?:\.\d+)?)\s*['′’]\s*)?(?:(\d+(?:\.\d+)?)\s*(?:"|″|”|''|’’)\s*)?([NSEW])?`;
const PAIR = new RegExp(`^${COMP}\\s*[,;\\s]\\s*${COMP}$`, 'i');
const IN_LINK = /(?:@|geo:|[?&#/](?:q|ll|query|center|destination)=)\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/i;

function component(deg, min, sec, h1, h2) {
  const d = Number(deg);
  const m = min == null ? 0 : Number(min);
  const sc = sec == null ? 0 : Number(sec);
  if (!Number.isFinite(d) || m >= 60 || sc >= 60) return null;
  let v = Math.abs(d) + m / 60 + sc / 3600;
  const h = (h1 || h2 || '').toUpperCase();
  if (d < 0 || Object.is(d, -0) || h === 'S' || h === 'W') v = -v;
  return { v, h };
}

/** → { lat, lon } or null. */
export function parseCoords(input) {
  let s = String(input ?? '').trim();
  if (!s || s.length > 120) return null;
  s = s
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/٫/g, '.')
    .replace(/[،؛]/g, ',')
    .replace(/[−–—]/g, '-');
  let a;
  let b;
  const link = /^(?:https?:|geo:)|@/i.test(s) ? IN_LINK.exec(decodeURIComponent_(s)) : null;
  if (link) {
    a = { v: Number(link[1]), h: '' };
    b = { v: Number(link[2]), h: '' };
  } else {
    const m = PAIR.exec(s);
    if (!m) return null;
    a = component(m[2], m[3], m[4], m[1], m[5]);
    b = component(m[7], m[8], m[9], m[6], m[10]);
  }
  if (!a || !b) return null;
  const isLat = (h) => h === 'N' || h === 'S';
  const isLon = (h) => h === 'E' || h === 'W';
  let lat = a;
  let lon = b;
  if (isLat(b.h) || isLon(a.h)) [lat, lon] = [b, a];
  if (isLon(lat.h) || isLat(lon.h) || (isLat(a.h) && isLat(b.h)) || (isLon(a.h) && isLon(b.h))) return null;
  if (!(Math.abs(lat.v) <= 90 && Math.abs(lon.v) <= 180)) return null;
  return { lat: lat.v, lon: lon.v };
}

function decodeURIComponent_(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
