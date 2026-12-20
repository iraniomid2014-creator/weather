/* Node relay allowlist tests (no dependencies): the consensus `models` parameter must pass,
   anything else unknown must still be refused. Run: node --test 'tests/*.test.mjs' */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRelay } from '../relay/relay.mjs';

const upstreamHits = [];
const upstream = http.createServer((req, res) => {
  upstreamHits.push(req.url);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const up = `http://127.0.0.1:${upstream.address().port}`;

const relay = createRelay({
  port: 0, host: '127.0.0.1',
  upstream: { forecast: `${up}/forecast`, air: `${up}/air`, geocode: `${up}/geocode`, reverse: `${up}/reverse`, world: `${up}/world` },
  ttl: { forecast: 300, air: 1800, geocode: 86400, reverse: 604800, world: 604800 },
  stale: { forecast: 43200, air: 43200, geocode: 2592000, reverse: 2592000, world: 2592000 },
  timeout: 8, rate_per_min: 240, nominatim_per_min: 30, upstream_per_min: 500,
  nominatim_gap_ms: 1100, max_body: 3000000, check_cache: 15, cors_origins: [], contact: '',
  ip_header: 'x-forwarded-for', cache_entries: 4000,
});
await new Promise((r) => relay.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${relay.address().port}`;
test.after(() => { relay.close(); upstream.close(); });

test('consensus models parameter is allowed through the relay', async () => {
  for (const m of ['gem_global', 'ecmwf_ifs025', 'icon_seamless']) {
    const res = await fetch(`${base}/?s=forecast&latitude=35.69&longitude=51.39&models=${m}`);
    assert.equal(res.status, 200, m);
    await res.text();
  }
  assert.ok(upstreamHits.some((u) => u.includes('models=gem_global')));
});

test('unknown model / unknown parameter are still refused', async () => {
  for (const q of ['models=evil_model', 'models=gem_global,icon_seamless', 'admin=1']) {
    const res = await fetch(`${base}/?s=forecast&latitude=35.69&longitude=51.39&${q}`);
    assert.equal(res.status, 400, q);
    await res.text();
  }
});
