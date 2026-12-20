#!/usr/bin/env node
/*
 * Skyview data relay (Node.js) — the same gateway as relay.php, for a server that runs Node 18 or newer.
 *
 * A small, locked-down gateway that sits on the SAME site as the app and fetches the weather for it, so that a visitor whose
 * internet line cannot reach the foreign weather services still gets the forecast through the site. It is not a general proxy:
 * only five fixed services can be reached, every parameter is checked against a strict list, answers are kept for a while
 * (and served when a service is down), and each visitor address and the relay as a whole have a request budget.
 *
 *   node relay.mjs                      listens on 127.0.0.1:8787 and answers on any path
 *
 * Put it behind the site's web server so that the app can reach it on its own address, e.g. with Nginx
 *   location = /relay { proxy_pass http://127.0.0.1:8787; proxy_set_header X-Forwarded-For $remote_addr; }
 * and set RELAY = 'relay' in js/config.js. No packages are needed. Settings (all optional) go in relay.config.json next to this
 * file, or in the file named by SKYVIEW_RELAY_CONFIG; the names are the ones in relay.config.example.php, plus "port" and "host":
 *   { "port": 8787, "host": "127.0.0.1", "contact": "you@example.com", "ip_header": "x-forwarded-for" }
 *
 * Open  <relay address>?s=check  in a browser to see whether the relay can reach the services from this server.
 */
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

const DEFAULTS = {
  port: 8787,
  host: '127.0.0.1',
  upstream: {
    forecast: 'https://api.open-meteo.com/v1/forecast',
    air: 'https://air-quality-api.open-meteo.com/v1/air-quality',
    geocode: 'https://geocoding-api.open-meteo.com/v1/search',
    reverse: 'https://nominatim.openstreetmap.org/reverse',
    world: 'https://nominatim.openstreetmap.org/search',
  },
  ttl: { forecast: 300, air: 1800, geocode: 86400, reverse: 604800, world: 604800 },
  stale: { forecast: 43200, air: 43200, geocode: 2592000, reverse: 2592000, world: 2592000 },
  timeout: 8,
  rate_per_min: 240,
  nominatim_per_min: 30,
  upstream_per_min: 500,
  nominatim_gap_ms: 1100,
  max_body: 3000000,
  check_cache: 15,
  cors_origins: [],
  contact: '',
  ip_header: 'x-forwarded-for', // believed only from a loopback peer (the site's own web server proxying to 127.0.0.1); set '' to never use it
  cache_entries: 4000,
};

function loadConfig() {
  const cfg = structuredClone(DEFAULTS);
  const file = process.env.SKYVIEW_RELAY_CONFIG || join(here, 'relay.config.json');
  if (!existsSync(file)) return cfg;
  const user = JSON.parse(readFileSync(file, 'utf8'));
  for (const [k, v] of Object.entries(user)) {
    if (!(k in DEFAULTS)) continue;
    cfg[k] = v && typeof v === 'object' && !Array.isArray(v) ? { ...DEFAULTS[k], ...v } : v;
  }
  return cfg;
}

/* ------------------------------------------------------------ checking */
const ulen = (s) => [...s].length;
const textOk = (v, max) => !/[\u0000-\u001f\u007f]/.test(v) && !v.includes('\ufffd') && v.trim() !== '' && ulen(v) <= max; // U+FFFD: the address held invalid UTF-8
const intIn = (v, digits, lo, hi) => new RegExp(`^\\d{1,${digits}}$`).test(v) && Number(v) >= lo && Number(v) <= hi;
const RULES = {
  lat: (v) => /^-?\d{1,2}(\.\d{1,6})?$/.test(v) && Math.abs(Number(v)) <= 90,
  lon: (v) => /^-?\d{1,3}(\.\d{1,6})?$/.test(v) && Math.abs(Number(v)) <= 180,
  list: (v) => v.length <= 1500 && /^[A-Za-z0-9_]{1,60}(,[A-Za-z0-9_]{1,60}){0,59}$/.test(v),
  tz: (v) => /^(auto|[A-Za-z0-9_+-]{1,40}(\/[A-Za-z0-9_+-]{1,40}){0,2})$/.test(v),
  lang: (v) => /^[A-Za-z]{2,3}(-[A-Za-z]{2,4})?$/.test(v),
  alang: (v) => /^[A-Za-z0-9,;=. -]{2,40}$/.test(v),
  flag: (v) => v === '0' || v === '1',
  json: (v) => v === 'json',
  jsonv: (v) => v === 'json' || v === 'jsonv2',
  zoom: (v) => intIn(v, 2, 0, 18),
  days: (v) => intIn(v, 2, 1, 16),
  hours: (v) => intIn(v, 3, 1, 384),
  count: (v) => intIn(v, 3, 1, 100),
  limit: (v) => intIn(v, 2, 1, 20),
  model: (v) => ['best_match', 'gem_global', 'ecmwf_ifs025', 'icon_seamless'].includes(v),
  name: (v) => textOk(v, 100),
  query: (v) => textOk(v, 200),
};
const SPEC = {
  forecast: { need: ['latitude', 'longitude'], allow: { latitude: 'lat', longitude: 'lon', current: 'list', hourly: 'list', daily: 'list', timezone: 'tz', forecast_days: 'days', forecast_hours: 'hours', models: 'model' } },
  air: { need: ['latitude', 'longitude'], allow: { latitude: 'lat', longitude: 'lon', current: 'list', hourly: 'list', timezone: 'tz', forecast_days: 'days' } },
  geocode: { need: ['name'], allow: { name: 'name', count: 'count', language: 'lang', format: 'json' } },
  reverse: { need: ['lat', 'lon'], allow: { lat: 'lat', lon: 'lon', format: 'jsonv', zoom: 'zoom', addressdetails: 'flag', 'accept-language': 'alang' } },
  world: { need: ['q'], allow: { q: 'query', format: 'jsonv', limit: 'limit', addressdetails: 'flag', dedupe: 'flag', 'accept-language': 'alang' } },
};
const NOMINATIM = new Set(['reverse', 'world']);

/** The checked, canonical query string for a service — or { error }. */
function buildQuery(service, params) {
  const spec = SPEC[service];
  const clean = new Map();
  for (const [k, v] of params) {
    if (k === 's') continue;
    if (!Object.hasOwn(spec.allow, k)) return { error: 'Unknown or malformed parameter' };
    if (!RULES[spec.allow[k]](v)) return { error: `Invalid value for ${k}` };
    clean.set(k, v);
  }
  for (const k of spec.need) if (!clean.has(k)) return { error: `Missing ${k}` };
  const query = [...clean.keys()]
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(clean.get(k)).replaceAll('%2C', ',')}`)
    .join('&');
  return { query };
}

/* --------------------------------------------------------------- server */
export function createRelay(cfg = loadConfig()) {
  const cache = new Map(); // key -> { t, body }
  const windows = new Map(); // name -> { slot, n }
  let nomTail = Promise.resolve();
  let nomLast = 0;
  let nomWaiting = 0;
  let checkSaved = null;

  const bump = (name, windowSec) => {
    const slot = Math.floor(Date.now() / 1000 / windowSec);
    const w = windows.get(name);
    if (!w || w.slot !== slot) {
      windows.set(name, { slot, n: 1 });
      return 1;
    }
    return ++w.n;
  };
  const sweeper = setInterval(() => {
    const slot = Math.floor(Date.now() / 60000);
    for (const [k, w] of windows) if (w.slot < slot - 1) windows.delete(k);
  }, 60000);
  sweeper.unref();

  const store = (key, body) => {
    cache.delete(key);
    cache.set(key, { t: Date.now(), body });
    while (cache.size > cfg.cache_entries) cache.delete(cache.keys().next().value);
  };

  const userAgent = (host) => `SkyviewRelay/1.0 (+https://${String(host || 'localhost').replace(/[^A-Za-z0-9.:-]/g, '')}${cfg.contact ? `; ${String(cfg.contact).replace(/[^\x20-\x7e]/g, '')}` : ''})`;

  /** { status, body, timeout, ms } — status 0 means no answer at all. */
  async function httpGet(url, host, timeoutSec = cfg.timeout) {
    const t0 = Date.now();
    const out = { status: 0, body: '', timeout: false, ms: 0 };
    try {
      const res = await fetch(url, {
        redirect: 'manual',
        headers: { Accept: 'application/json', 'User-Agent': userAgent(host) },
        signal: AbortSignal.timeout(timeoutSec * 1000),
      });
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > cfg.max_body) throw new Error('answer too large');
      out.status = res.status;
      out.body = buf.toString('utf8');
    } catch (err) {
      out.status = 0;
      out.timeout = err?.name === 'TimeoutError';
    }
    out.ms = Date.now() - t0;
    return out;
  }

  /** OpenStreetMap allows one request per second for the whole application: one at a time, a gap apart. */
  function nominatimTurn(job) {
    if (nomWaiting >= 3) return null;
    nomWaiting++;
    const run = nomTail.then(async () => {
      const wait = nomLast + cfg.nominatim_gap_ms - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      try {
        return await job();
      } finally {
        nomLast = Date.now();
        nomWaiting--;
      }
    });
    nomTail = run.catch(() => {});
    return run;
  }

  const visitor = (req) => {
    const peer = req.socket.remoteAddress || '';
    // The forwarded-for header is only believed when the immediate peer is this same machine (the documented
    // reverse-proxy setup). If the relay is ever exposed directly, a visitor cannot spoof their address —
    // and so cannot dodge the per-address budget — by sending the header themselves.
    const loopback = peer === '::1' || peer.startsWith('127.') || peer.startsWith('::ffff:127.');
    const h = cfg.ip_header && loopback ? String(req.headers[cfg.ip_header.toLowerCase()] || '').split(',')[0].trim() : '';
    return /^[0-9a-fA-F:.]{2,45}$/.test(h) ? h : peer;
  };

  return http.createServer(async (req, res) => {
    const origin = req.headers.origin || '';
    const send = (status, body, headers = {}) => {
      const h = {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Skyview-Relay': '1',
        ...headers,
      };
      if (origin && cfg.cors_origins.includes(origin)) {
        h['Access-Control-Allow-Origin'] = origin;
        h.Vary = 'Origin';
        h['Access-Control-Expose-Headers'] = 'Age, X-Skyview-Cache';
      }
      res.writeHead(status, h);
      res.end(body);
    };
    const fail = (status, reason, headers = {}) => send(status, JSON.stringify({ error: true, reason }), { 'Cache-Control': 'no-store', ...headers });

    try {
      if (req.method === 'OPTIONS') {
        return send(204, '', { 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': 'Accept, Content-Type', 'Access-Control-Max-Age': '86400' });
      }
      if (req.method !== 'GET') return fail(405, 'Only GET is supported', { Allow: 'GET, OPTIONS' });

      const url = new URL(req.url, 'http://relay.invalid');
      const params = [...url.searchParams];
      if (new Set(params.map(([k]) => k)).size !== params.length) return fail(400, 'Bad request');
      const service = url.searchParams.get('s') || '';
      const ip = visitor(req);

      if (service === 'check') {
        if (bump(`check:${ip}`, 60) > 8) return fail(429, 'Too many checks', { 'Retry-After': '30' });
        if (checkSaved && Date.now() - checkSaved.t < cfg.check_cache * 1000) return send(200, checkSaved.body, { 'Cache-Control': 'no-store' });
        const tiny = {
          forecast: 'latitude=35.69&longitude=51.39&current=temperature_2m&forecast_days=1',
          air: 'latitude=35.69&longitude=51.39&hourly=us_aqi&forecast_days=1',
          geocode: 'name=Tehran&count=1&format=json',
        };
        const up = {};
        await Promise.all(
          Object.entries(tiny).map(async ([name, q]) => {
            const r = await httpGet(`${cfg.upstream[name]}?${q}`, req.headers.host, Math.min(4, cfg.timeout));
            let ok = false;
            try {
              ok = r.status === 200 && typeof JSON.parse(r.body) === 'object';
            } catch {
              /* not JSON */
            }
            up[name] = { ok, ms: r.ms };
          }),
        );
        const body = JSON.stringify({ ok: true, relay: 1, v: 1, up, transport: 'node', cache: 'memory' });
        checkSaved = { t: Date.now(), body };
        return send(200, body, { 'Cache-Control': 'no-store' });
      }

      if (!Object.hasOwn(SPEC, service)) return fail(400, 'Unknown service');
      const built = buildQuery(service, params);
      if (built.error) return fail(400, built.error);
      const { query } = built;

      const key = createHash('sha1').update(`${service}\n${query}`).digest('hex');
      const ttl = cfg.ttl[service] * 1000;
      const entry = cache.get(key);
      const age = entry ? Math.max(0, Math.floor((Date.now() - entry.t) / 1000)) : 0;
      const ok = (body, a, how) => send(200, body, { 'Cache-Control': `public, max-age=0, s-maxage=${cfg.ttl[service]}`, Age: String(a), 'X-Skyview-Cache': how });
      if (entry && Date.now() - entry.t < ttl) return ok(entry.body, age, 'hit');
      const fallback = (status, reason, headers) => (entry && age <= cfg.stale[service] ? ok(entry.body, age, 'stale') : fail(status, reason, headers));

      const isNom = NOMINATIM.has(service);
      if (bump(`ip:${ip}:${isNom ? 'n' : 'o'}`, 60) > (isNom ? cfg.nominatim_per_min : cfg.rate_per_min)) return fallback(429, 'Too many requests', { 'Retry-After': '30' });
      if (!isNom && bump('all:o', 60) > cfg.upstream_per_min) return fallback(429, 'The relay is busy', { 'Retry-After': '20' });

      const target = `${cfg.upstream[service]}?${query}`;
      const r = isNom ? await nominatimTurn(() => httpGet(target, req.headers.host)) : await httpGet(target, req.headers.host);
      if (r === null) return fallback(429, 'The relay is busy', { 'Retry-After': '5' });

      if (r.status === 200) {
        let good = false;
        try {
          good = typeof JSON.parse(r.body) === 'object';
        } catch {
          /* not JSON */
        }
        if (good) {
          store(key, r.body);
          return ok(r.body, 0, 'miss');
        }
        return fallback(502, 'The service sent an unreadable answer');
      }
      if (r.status === 400) {
        let body = JSON.stringify({ error: true, reason: 'The service rejected the request' });
        try {
          if (typeof JSON.parse(r.body) === 'object') body = r.body;
        } catch {
          /* keep the generic reason */
        }
        return send(400, body, { 'Cache-Control': 'no-store' });
      }
      if (r.status === 429) return fallback(429, 'The service is busy', { 'Retry-After': '30' });
      if (r.timeout) return fallback(504, 'The service took too long');
      return fallback(502, r.status > 0 ? 'The service answered with an error' : 'The service could not be reached');
    } catch (err) {
      console.error('[relay]', err);
      if (!res.headersSent) fail(500, 'Internal error');
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cfg = loadConfig();
  const server = createRelay(cfg);
  server.listen(cfg.port, cfg.host, () => console.log(`Skyview relay listening on http://${cfg.host}:${cfg.port}`));
}
