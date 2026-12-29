/* Skyview — application shell: data flow, offline cache, dialogs, background, service worker. */
import { $, $$, debounce, nowWall, lowPerfDevice } from './util.js';
import * as store from './store.js';
import { S, setSetting } from './store.js';
import * as api from './api.js';
import { t, setLanguage, applyStatic, getLang, placeTitle, placeSub, plain, fTemp, ago } from './i18n.js';
import { injectSprite } from './icons.js';
import * as I from './insights.js';
import * as ui from './ui.js';
import { mountChart } from './charts.js';
import { createFx } from './fx.js';
import { norm, searchLocal, mergeResults, splitQuery, preferTail, parseCoords } from './places.js';
import * as install from './install.js';

const FRESH_MS = 10 * 60 * 1000; // a forecast younger than this is shown as is and not refetched
const REFRESH_MS = 12 * 60 * 1000; // auto-refresh while the app stays open
const AIR_FRESH_MS = 30 * 60 * 1000;
const SLOW_MS = 7000; // first load still waiting → hint + connection test (a bit more patience on slow IR lines)
const RETRY_MS = [2500, 6000, 15000, 40000, 90000, 180000]; // recover faster after a brief outage; last value repeats
const RATE_RETRY_MS = [300000, 600000, 900000]; // a 429 means the per-IP quota is spent: wait minutes, not seconds, or each retry burns more of it

const state = {
  place: null,
  data: null,
  air: null,
  airT: 0,
  airErr: null,
  airLoading: false,
  fetchedAt: 0,
  offline: false,
  error: null,
  loading: false,
  view: null,
  slow: false,
  swWaiting: null,
  /** Shown once when we fall back to Tehran (GPS/search unavailable or user chose guest). */
  guestBanner: false,
};
let fx = null;
let chartCtl = null;
let refreshCtl = null;
let airCtl = null;
let searchCtl = null;
let searchResults = [];
let activeResult = -1;
let updateRequested = false;
let accLang = '';
const lastHtml = new WeakMap();
const remoteCache = new Map();
const deepCache = new Map(); // explicit whole-map searches, kept for the session
let deepVisible = false;
let retryTimer = 0;
let retryN = 0;
let rateUntil = 0; // a 429's Retry-After (or a short default): no manual refresh burns quota before this
const net = { running: false, results: [] }; // the connection test shown in Settings
let netCtl = null;

const el = (id) => document.getElementById(id);

/* ------------------------------------------------------------ theme + sky */
const darkQuery = window.matchMedia?.('(prefers-color-scheme: dark)');
const effectiveTheme = () => (S.theme === 'auto' ? (darkQuery?.matches ? 'dark' : 'light') : S.theme);

function applyTheme() {
  const root = document.documentElement;
  root.setAttribute('data-theme', effectiveTheme());
  root.dataset.motion = S.motion;
  root.dataset.accent = S.accent;
  root.dataset.fontsize = S.fontsize;
  root.dataset.look = S.look;
  root.dataset.photo = S.photo;
  fx?.reseed();
  syncThemeColor();
}
/** Browser UI colour follows the sky gradient (read from the .sky element, where the sky-* class lives). */
function syncThemeColor() {
  const color = getComputedStyle(el('sky')).getPropertyValue('--sky-a').trim();
  const meta = $('meta[name="theme-color"]');
  if (color && meta) meta.setAttribute('content', color);
}
let fxKey = '';
function setSky(v) {
  const cls = I.skyClass(v.ctx.now.code, v.ctx.now.isDay, v.ctx.now.phase);
  el('sky').className = `sky ${cls}`;
  const root = document.documentElement;
  // sky key without the "sky-" prefix: clear-day | clear-night | rain-night | dawn | dusk | …
  root.dataset.sky = cls.slice(4);
  root.dataset.phase = v.ctx.now.phase || (v.ctx.now.isDay ? 'day' : 'night');
  const fxOn = S.effects === 'on' || (S.effects === 'auto' && !lowPerfDevice());
  root.dataset.glass = fxOn ? 'on' : 'off';
  root.dataset.cards = 'solid'; // glass cards removed at owner's request (2026-12-29); sky effects stay
  root.dataset.fx = fxOn ? 'on' : 'off';
  // (re)seed the particles only when the effect really changes — not on every tick
  const effect = I.fxFor(v.ctx.now.code);
  const key = `${fxOn}|${effect ? `${effect.type}:${effect.density}:${effect.lightning}` : ''}|${root.dataset.sky}`;
  if (key !== fxKey) {
    fxKey = key;
    fx?.set(effect, fxOn);
  }
  syncThemeColor();
}

/* ----------------------------------------------------------------- rendering */
function focusSelector(node) {
  const d = node.dataset || {};
  if (!d.action) return null;
  return `[data-action="${d.action}"]${d.val != null ? `[data-val="${d.val}"]` : ''}${d.key ? `[data-key="${d.key}"]` : ''}`;
}
/** Replace a node's HTML only when it changed; keep keyboard focus on the same control. Returns true when it did change. */
function renderInto(node, html, sig = html) {
  if (!node) return false;
  node.hidden = !html;
  if (lastHtml.get(node) === sig) return false;
  const active = document.activeElement;
  const sel = active && node.contains(active) ? focusSelector(active) : null;
  node.innerHTML = html;
  lastHtml.set(node, sig);
  if (sel) node.querySelector(sel)?.focus({ preventScroll: true });
  return true;
}

/** Re-render a ribbon section, keeping its horizontal scroll position unless `reset` (new hour: "now" moves to the start). */
function renderRibbon(id, html, reset = false) {
  const node = el(id);
  const prev = node.querySelector('.ribbon')?.scrollLeft || 0;
  if (renderInto(node, html) && !reset && prev) {
    const strip = node.querySelector('.ribbon');
    if (strip) strip.scrollLeft = prev;
  }
}

function derive() {
  const { place, data, air } = state;
  const wall = nowWall(data.tz, data.utcOffset);
  const ctx = I.buildContext(data, air, wall);
  return {
    place, data, air, wall, ctx,
    aq: I.airNow(air, wall),
    airLoading: state.airLoading,
    airErr: state.airErr,
    fetchedAt: state.fetchedAt,
    offline: state.offline,
  };
}

let lastHour = '';
function renderStage(v) {
  const newHour = lastHour !== `${v.place.key}|${v.ctx.i}`;
  lastHour = `${v.place.key}|${v.ctx.i}`;
  renderRibbon('s-hourly', ui.hourlyHTML(v), newHour);
  renderRibbon('s-daily', ui.dailyHTML(v));
  renderAccs(v);
}

function ensureAccs() {
  const host = el('s-accs');
  host.hidden = false;
  if (accLang === getLang() && host.firstElementChild) return;
  accLang = getLang();
  chartCtl?.destroy();
  chartCtl = null;
  host.innerHTML = ui.accordionsHTML();
}

function renderAccs(v) {
  ensureAccs();
  for (const [id] of ui.ACCORDIONS) {
    const d = $(`.acc[data-acc="${id}"]`, el('s-accs'));
    if (!d) continue;
    const pv = $(`[data-pv="${id}"]`, d);
    const html = ui.accPreview(id, v);
    if (pv.dataset.h !== html) {
      pv.innerHTML = html;
      pv.dataset.h = html;
    }
    if (d.open) renderAccBody(id, d, v);
  }
}

function renderAccBody(id, d, v) {
  const body = $(`[data-body="${id}"]`, d);
  const changed = renderInto(body, ui.accBodyHTML(id, v));
  if (id !== 'chart') return;
  if (changed || !chartCtl) {
    chartCtl?.destroy();
    chartCtl = mountChart(body.querySelector('.chart-host'), () => ({ ctx: state.view.ctx, metric: ui.uiState.metric, hours: ui.uiState.hours }));
  } else chartCtl.draw();
}

function renderAcc(id) {
  const d = $(`.acc[data-acc="${id}"]`, el('s-accs'));
  if (!d || !state.view) return;
  if (d.open) renderAccBody(id, d, state.view);
  const pv = $(`[data-pv="${id}"]`, d);
  const html = ui.accPreview(id, state.view);
  if (pv.dataset.h !== html) {
    pv.innerHTML = html;
    pv.dataset.h = html;
  }
}

function renderTopbar() {
  const p = state.place;
  el('place-name').textContent = p ? placeTitle(p) : '…';
  el('place-sub').textContent = p ? placeSub(p) : '';
  el('place-sub').hidden = !p || !placeSub(p);
  const fav = !!p && store.isFavorite(p);
  const btn = el('btn-fav');
  btn.setAttribute('aria-pressed', String(fav));
  const label = t(fav ? 'pl.removeFav' : 'pl.addFav');
  btn.setAttribute('aria-label', label);
  btn.title = label;
}

function renderBanners(v) {
  const list = [];
  if (state.offline) {
    list.push({ id: 'offline', kind: 'warn', icon: 'wifiOff', text: t('st.offlineBanner', { ago: ago(Date.now() - state.fetchedAt) }), action: 'refresh', actionLabel: t('st.retry') });
  }
  if (v?.ctx.stale && !state.offline) list.push({ id: 'stale', kind: 'warn', icon: 'clock', text: t('st.stale'), action: 'refresh', actionLabel: t('st.retry') });
  if (state.guestBanner) {
    list.push({ id: 'guest', kind: 'info', icon: 'pin', text: t('st.guestBanner'), action: 'open-places', actionLabel: t('pl.change') });
  }
  if (state.swWaiting) list.push({ id: 'update', kind: 'info', icon: 'download', text: t('app.updateReady'), action: 'apply-update', actionLabel: t('app.update') });
  renderInto(el('banners'), ui.bannersHTML(list));
}

/** Footer: the "updated … ago" text is patched in place so the footer is not rebuilt every tick. */
function renderFoot() {
  const v = state.view;
  const foot = el('foot');
  renderInto(foot, ui.footHTML(v, true));
  const a = foot.querySelector('.js-ago');
  if (a && v) a.textContent = ui.agoLine(v);
}

function updateTitle(v) {
  document.title = v ? plain(`${fTemp(v.ctx.now.temp)} ${placeTitle(state.place)} – ${t('app.name')}`) : t('app.title');
}

/** Full re-render from current state (cheap: unchanged HTML is not touched). */
function render() {
  renderTopbar();
  if (!state.place) return;
  if (!state.data) {
    state.view = null;
    renderInto(el('s-hourly'), state.error ? ui.errorHTML(state.error) : ui.skeletonHTML(state.slow));
    renderInto(el('s-daily'), '');
    el('s-accs').hidden = true;
    renderBanners(null);
    renderFoot();
    updateTitle(null);
    return;
  }
  const v = derive();
  state.view = v;
  setSky(v);
  renderBanners(v);
  renderStage(v);
  renderFoot();
  updateTitle(v);
}

/* ------------------------------------------------------------------ loading */
function loadPlace(place) {
  const p = store.setCurrent(place);
  clearRetry();
  state.place = p;
  state.error = null;
  state.slow = false;
  state.offline = false;
  state.airErr = null;
  airCtl?.abort();
  state.airLoading = false;
  const cached = store.cacheGet(p.key);
  if (cached) {
    state.data = cached.forecast;
    state.air = cached.air || null;
    state.airT = cached.airT || 0;
    state.fetchedAt = cached.t || cached.forecast.fetchedAt || 0;
  } else {
    state.data = null;
    state.air = null;
    state.airT = 0;
    state.fetchedAt = 0;
  }
  ui.uiState.day = null;
  render();
  const fresh = state.data && Date.now() - state.fetchedAt < FRESH_MS;
  if (!fresh) return refresh({ force: true });
  if (airOpen()) loadAir();
  return Promise.resolve();
}

function setSpin(on) {
  el('btn-refresh')?.classList.toggle('spin', on);
  el('btn-refresh')?.setAttribute('aria-busy', String(on));
}

function clearRetry() {
  clearTimeout(retryTimer);
  retryTimer = 0;
  retryN = 0;
}
/** After a failure the app tries again by itself, with growing pauses (see RETRY_MS), so a flaky line recovers without a tap. */
function scheduleRetry(kind, retryAfterMs = 0) {
  clearTimeout(retryTimer);
  const steps = kind === 'rate' ? RATE_RETRY_MS : RETRY_MS;
  const base = steps[Math.min(retryN++, steps.length - 1)];
  // honour Retry-After when the service sent one: never come back sooner than it asked
  const wait = Math.max(Math.round(base * (0.85 + Math.random() * 0.3)), retryAfterMs);
  retryTimer = setTimeout(() => {
    retryTimer = 0;
    if (!document.hidden) refresh({ force: true, auto: true });
  }, wait);
}

/** Forecast only: air quality is a separate, lazy request (see loadAir). `auto`: started by the app itself, so a failure is not announced with a toast. */
async function refresh({ force = false, auto = false, manual = false } = {}) {
  const place = state.place;
  if (!place) return;
  if (Date.now() < rateUntil) {
    // rate-limited: a manual tap gets an honest wait instead of another quota-burning request
    if (manual) ui.toast(t('err.cooldown', { m: Math.max(1, Math.ceil((rateUntil - Date.now()) / 60000)) }));
    if (!state.data && !retryTimer) scheduleRetry('rate', rateUntil - Date.now());
    return;
  }
  if (!force && state.data && Date.now() - state.fetchedAt < FRESH_MS && !state.offline) return;
  refreshCtl?.abort();
  const ctl = (refreshCtl = new AbortController());
  clearTimeout(retryTimer);
  retryTimer = 0;
  state.loading = true;
  setSpin(true);
  // a first load with nothing to show yet: when it drags on, say so and offer the connection test
  const slowTimer = state.data
    ? 0
    : setTimeout(() => {
        if (refreshCtl !== ctl || state.data) return;
        state.slow = true;
        render();
      }, SLOW_MS);
  try {
    const fc = await api.getForecast(place, {
      signal: ctl.signal,
      consensus: S.consensus !== 'off',
      // primary model on screen at once; the merged forecast replaces it below when the secondaries answer
      onPrimary: (primary) => {
        if (ctl.signal.aborted || state.place.key !== place.key) return;
        state.data = primary;
        state.fetchedAt = primary.fetchedAt;
        state.offline = false;
        state.error = null;
        render();
      },
    });
    if (ctl.signal.aborted || state.place.key !== place.key) return;
    state.data = fc;
    state.fetchedAt = fc.fetchedAt;
    state.offline = false;
    state.error = null;
    retryN = 0;
    rateUntil = 0;
    cachePlace();
    if (fc.tz && place.tz !== fc.tz) store.patchCurrent({ tz: fc.tz });
    state.place = store.getCurrent();
  } catch (err) {
    if (err?.kind === 'abort') return;
    if (state.data) {
      state.offline = true;
      if (!auto) ui.toast(t('err.toastStale'));
    } else {
      state.error = err;
    }
    if (err?.kind === 'rate') rateUntil = Date.now() + (err.retryAfterMs || 120000);
    if (err?.kind !== 'bad') scheduleRetry(err?.kind, err?.retryAfterMs || 0);
  } finally {
    clearTimeout(slowTimer);
    if (refreshCtl === ctl) {
      state.loading = false;
      state.slow = false;
      setSpin(false);
    }
  }
  render();
  if (airOpen()) loadAir();
}

function cachePlace() {
  if (state.place && state.data) store.cachePut(state.place.key, { t: state.fetchedAt, forecast: state.data, air: state.air, airT: state.airT });
}

const airOpen = () => !!$('.acc[data-acc="air"]', el('s-accs'))?.open;

async function loadAir({ force = false } = {}) {
  const place = state.place;
  if (!place || !state.data) return;
  if (!force && state.air && Date.now() - state.airT < AIR_FRESH_MS) return;
  if (state.airLoading && !force) return;
  airCtl?.abort();
  const ctl = (airCtl = new AbortController());
  state.airLoading = true;
  state.airErr = null;
  refreshAirView();
  try {
    const air = await api.getAir(place, { signal: ctl.signal });
    if (ctl.signal.aborted || state.place.key !== place.key) return;
    state.air = air;
    state.airT = Date.now();
    cachePlace();
  } catch (err) {
    if (err?.kind === 'abort') return;
    state.airErr = err;
  } finally {
    if (airCtl === ctl) {
      state.airLoading = false;
      refreshAirView();
    }
  }
}
function refreshAirView() {
  if (!state.data) return;
  state.view = derive();
  renderAcc('air');
}

/* ------------------------------------------------------------ places + geo */
const dlgPlaces = () => el('dlg-places');
const dlgSettings = () => el('dlg-settings');

function renderPlaceLists() {
  const favs = store.getFavorites();
  const recents = store.getRecents().filter((r) => !favs.some((f) => f.key === r.key));
  el('place-favs').hidden = !favs.length;
  el('place-recents').hidden = !recents.length;
  el('fav-list').innerHTML = favs.map((p, i) => ui.placeItemHTML(p, { kind: 'fav', i })).join('');
  el('recent-list').innerHTML = recents.map((p, i) => ui.placeItemHTML(p, { kind: 'recent', i })).join('');
  const showResults = searchResults.length > 0;
  el('place-results').innerHTML = searchResults.map((p, i) => ui.placeItemHTML(p, { kind: 'result', i })).join('');
  el('place-results').hidden = !showResults;
  el('place-deep').hidden = !deepVisible;
  setActiveResult(activeResult);
}
function listFor(kind) {
  if (kind === 'fav') return store.getFavorites();
  if (kind === 'result') return searchResults;
  const favs = store.getFavorites();
  return store.getRecents().filter((r) => !favs.some((f) => f.key === r.key));
}
function setActiveResult(i) {
  activeResult = i;
  $$('#place-results .pitem').forEach((li, k) => li.classList.toggle('active', k === i));
}
function placeMsg(text, isErr = false) {
  const m = el('place-msg');
  m.textContent = text;
  m.classList.toggle('err', isErr);
}

function openPlaces() {
  renderPlaceLists();
  placeMsg('');
  if (!dlgPlaces().open) dlgPlaces().showModal();
  requestAnimationFrame(() => el('place-q').focus());
}

/** Show a result list, keeping the highlighted entry if it is still there (so a late network answer never moves the cursor). */
function setResults(list, keepKey) {
  searchResults = list;
  const at = keepKey ? list.findIndex((p) => p.key === keepKey) : -1;
  activeResult = list.length ? Math.max(0, at) : -1;
  renderPlaceLists();
}

const remoteKey = (q) => {
  const { head, tail } = splitQuery(q);
  return `${getLang()}|${norm(head)}|${norm(tail)}`;
};
function setDeepVisible(v) {
  deepVisible = v;
  const d = el('place-deep');
  if (d) d.hidden = !v;
}
/** Everything known for this query: the gazetteer, then Open-Meteo, then (once asked for) the whole OpenStreetMap. */
function compose(q) {
  const key = remoteKey(q);
  const { tail } = splitQuery(q);
  const local = searchLocal(q);
  const remote = preferTail(remoteCache.get(key) || [], tail, { strict: local.length > 0 });
  return mergeResults(mergeResults(local, remote, 10), deepCache.get(key) || [], 14);
}
function settle(q, list) {
  const worldDone = deepCache.has(remoteKey(q));
  placeMsg(list.length ? '' : t(worldDone ? 'pl.noneWorld' : 'pl.none'));
  setDeepVisible(!worldDone);
}

const runRemote = debounce(async (q) => {
  searchCtl?.abort();
  const ctl = (searchCtl = new AbortController());
  const key = remoteKey(q);
  const { head, tail } = splitQuery(q);
  try {
    if (!remoteCache.has(key)) {
      const found = await api.searchPlaces(head, getLang(), { signal: ctl.signal, count: tail ? 30 : 10 });
      remoteCache.set(key, found);
      if (remoteCache.size > 40) remoteCache.delete(remoteCache.keys().next().value);
    }
  } catch (err) {
    if (err.kind === 'abort') return;
    placeMsg(searchResults.length ? '' : t(err.kind === 'rate' ? 'err.rate' : 'pl.searchFail'), !searchResults.length);
    return;
  }
  if (ctl.signal.aborted || el('place-q').value.trim() !== q) return;
  const merged = compose(q);
  setResults(merged, searchResults[activeResult]?.key);
  settle(q, merged);
}, 200);

/** The explicit "search the whole world" step (Enter with no result, or the button): OpenStreetMap by name. */
async function runDeep(q) {
  q = q.trim();
  if (q.length < 2) return;
  runRemote.cancel();
  searchCtl?.abort();
  const ctl = (searchCtl = new AbortController());
  const key = remoteKey(q);
  setDeepVisible(false);
  placeMsg(t('pl.searchingWorld'));
  try {
    if (!deepCache.has(key)) {
      deepCache.set(key, await api.searchWorld(q, getLang(), { signal: ctl.signal }));
      if (deepCache.size > 20) deepCache.delete(deepCache.keys().next().value);
    }
  } catch (err) {
    if (err.kind === 'abort') return;
    setDeepVisible(true);
    placeMsg(t(err.kind === 'rate' ? 'err.rate' : 'pl.deepFail'), true);
    return;
  }
  if (ctl.signal.aborted || el('place-q').value.trim() !== q) return;
  const merged = compose(q);
  setResults(merged, searchResults[activeResult]?.key);
  settle(q, merged);
}

const coordPlace = (c) => ({ ...store.makePlace({ lat: c.lat, lon: c.lon, name: null, sub: { [getLang()]: t('pl.coordSub') }, tz: null }), coord: true });

/** Numbers and coordinates read left to right even in the Persian interface; words keep the page direction. */
const NUMERIC_QUERY = /^[\s\d.,،٫°'"′″−+\-NSEWnsew۰-۹٠-٩]+$/;
function onSearchInput() {
  const input = el('place-q');
  const q = input.value.trim();
  input.dir = NUMERIC_QUERY.test(q) && /[\d۰-۹٠-٩]/.test(q) ? 'ltr' : '';
  runRemote.cancel();
  searchCtl?.abort();
  setDeepVisible(false);
  if (!q) {
    placeMsg('');
    return setResults([]);
  }
  // coordinates are not a search: they are the place
  const c = parseCoords(q);
  if (c) {
    setResults([coordPlace(c)]);
    return placeMsg('');
  }
  // the bundled gazetteer answers on every keystroke; the network only adds what it does not know
  const { head } = splitQuery(q);
  const list = compose(q);
  setResults(list);
  if (head.length < 2) return placeMsg(list.length ? '' : t('pl.minChars'));
  if (remoteCache.has(remoteKey(q))) return settle(q, list);
  placeMsg(t('pl.searching'));
  runRemote(q);
}

function choosePlace(p) {
  if (!p) return;
  state.guestBanner = false;
  if (dlgPlaces().open) dlgPlaces().close();
  searchResults = [];
  el('place-q').value = '';
  window.scrollTo({ top: 0 });
  loadPlace(p);
  if (p.coord) nameCurrentPlace(store.getCurrent());
}

/** Looks up a city-level name for a place that has none (typed coordinates, "my location"); the coordinates stay as the title when nothing comes back. */
async function nameCurrentPlace(place) {
  if (!place) return;
  try {
    const named = await api.reversePlace(place.lat, place.lon, getLang());
    const cur = store.getCurrent();
    if (named && cur && cur.key === place.key) {
      store.patchCurrent({ name: { ...(cur.name || {}), ...named.name }, sub: { ...(cur.sub || {}), ...named.sub } });
      state.place = store.getCurrent();
      render();
    }
  } catch {
    /* keep the coordinates as the title */
  }
}

function useDefaultPlace({ reason = 'guest' } = {}) {
  state.guestBanner = true;
  if (dlgPlaces().open) dlgPlaces().close();
  loadPlace(store.DEFAULT_PLACE);
  if (reason === 'geo') ui.toast(t('pl.geoFallback'), { ms: 3500 });
  else if (reason === 'error') ui.toast(t('err.showTehranToast'), { ms: 3000 });
}

function useMyLocation() {
  if (!('geolocation' in navigator) || !window.isSecureContext) {
    const msg = t(window.isSecureContext ? 'pl.geoUnavailable' : 'pl.geoSecure');
    dlgPlaces().open ? placeMsg(`${msg} ${t('pl.geoFallback')}`, true) : ui.toast(msg);
    // keep the page useful: fall back to Tehran if we have nothing to show
    if (!state.data) useDefaultPlace({ reason: 'geo' });
    return;
  }
  if (dlgPlaces().open) placeMsg(t('pl.locating'));
  else ui.toast(t('pl.locating'), { ms: 2500 });
  const btn = $('[data-action="locate-me"]', dlgPlaces());
  btn?.setAttribute('disabled', '');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      btn?.removeAttribute('disabled');
      state.guestBanner = false;
      const { latitude: lat, longitude: lon } = pos.coords;
      const place = store.makePlace({ lat, lon, name: null, sub: null });
      choosePlace(place);
      // the rounded coordinates, not the raw GPS fix: a city-level name needs nothing more, and nothing more leaves the device
      nameCurrentPlace(store.getCurrent());
    },
    (err) => {
      btn?.removeAttribute('disabled');
      const key = err.code === 1 ? 'pl.geoDenied' : err.code === 3 ? 'pl.geoTimeout' : 'pl.geoUnavailable';
      const msg = `${t(key)} ${t('pl.geoFallback')}`;
      dlgPlaces().open ? placeMsg(msg, true) : ui.toast(msg, { ms: 4000 });
      if (!state.data) useDefaultPlace({ reason: 'geo' });
    },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
  );
}

/* ----------------------------------------------------------------- settings */

function renderSettings() {
  const body = el('settings-body');
  const top = body.scrollTop;
  const active = document.activeElement;
  const sel = active && body.contains(active) ? focusSelector(active) : null;
  body.innerHTML = ui.settingsHTML({ canInstall: install.canPromptNative(), isIOS: install.isIOS(), standalone: install.isStandalone(), net: netView() });
  body.scrollTop = top;
  if (sel) body.querySelector(sel)?.focus({ preventScroll: true });
}

function openSettings({ test = false } = {}) {
  renderSettings();
  if (!dlgSettings().open) dlgSettings().showModal();
  if (test) {
    el('set-net')?.scrollIntoView({ block: 'start' });
    runNetTest();
  }
}

/* The connection test: one tiny request to each thing the app needs (see api.testConnection), shown as it arrives. */
const netView = () => ({ running: net.running, results: net.results, relay: api.relayConfigured(), route: api.getRoute() });

function renderNet() {
  const box = el('net-box');
  if (!box) return;
  renderInto(box, ui.netHTML(netView()));
  const btn = $('[data-action="net-run"]', box.parentElement);
  if (!btn) return;
  btn.disabled = net.running;
  const label = btn.querySelector('span');
  if (label) label.textContent = ui.netButtonLabel(net);
}

async function runNetTest() {
  if (net.running) return;
  const ctl = (netCtl = new AbortController());
  net.running = true;
  net.results = [];
  renderNet();
  try {
    net.results = await api.testConnection({
      signal: ctl.signal,
      onResult: (r) => {
        net.results = [...net.results.filter((x) => x.id !== r.id), r];
        renderNet();
      },
    });
  } catch (err) {
    if (err?.kind !== 'abort') net.results = [];
  } finally {
    if (netCtl === ctl) {
      net.running = false;
      renderNet();
    }
  }
  // the test may have found a route that works: with nothing on screen yet, try the forecast again right away
  if (!state.data && !state.loading && state.place) refresh({ force: true, auto: true });
}

function parseVal(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return raw;
}

function applyLanguage() {
  setLanguage(S.lang);
  applyStatic();
  render();
  install.refreshInstall();
  if (dlgPlaces().open) renderPlaceLists();
}

function onSetting(key, value) {
  if (!setSetting(key, value)) return;
  if (key === 'lang') applyLanguage();
  else if (['theme', 'motion', 'accent', 'fontsize', 'look', 'photo'].includes(key)) { applyTheme(); render(); }
  else render();
  if (dlgSettings().open) renderSettings();
  if (key === 'consensus') refresh({ force: true }); // the toggle takes effect now, not at the next scheduled refresh
}

async function resetEverything() {
  if (!window.confirm(t('set.resetConfirm'))) return;
  store.resetAll();
  try {
    const regs = (await navigator.serviceWorker?.getRegistrations?.()) || [];
    await Promise.all(regs.map((r) => r.unregister()));
    if (window.caches) await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
  } catch {
    /* best effort */
  }
  location.replace(location.pathname);
}

/* ------------------------------------------------------------------ SW */
async function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('sw.js');
    if (!reg) return;
    const announce = (worker) => {
      state.swWaiting = worker;
      if (state.view) renderBanners(state.view);
    };
    if (reg.waiting && navigator.serviceWorker.controller) announce(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      nw?.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) announce(nw);
      });
    });
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (updateRequested) location.reload();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) reg.update().catch(() => {});
    });
  } catch (err) {
    console.warn('[skyview] service worker registration failed', err);
  }
}

/* ------------------------------------------------------------------- events */
function onClick(e) {
  const target = e.target.closest('[data-action]');
  if (!target) return;
  const { action, val, key, kind, i } = target.dataset;
  switch (action) {
    case 'open-places': return openPlaces();
    case 'open-settings': return openSettings();
    case 'net-test': return openSettings({ test: true });
    case 'net-run': return runNetTest();
    case 'close-dialog': return target.closest('dialog')?.close();
    case 'refresh':
      if (airOpen()) loadAir({ force: true });
      return refresh({ force: true, manual: true });
    case 'reload-air': return loadAir({ force: true });
    case 'toggle-fav-current': {
      if (!state.place) return;
      const on = store.toggleFavorite(state.place);
      ui.toast(t(on ? 'pl.addedFav' : 'pl.removedFav'));
      return renderTopbar();
    }
    case 'pick-day': {
      const k = Number(val);
      ui.uiState.day = ui.uiState.day === k ? null : k;
      if (state.view) renderRibbon('s-daily', ui.dailyHTML(state.view));
      return ui.uiState.day != null && $(`.dcell[data-val="${k}"]`)?.focus({ preventScroll: true });
    }
    case 'chart-hours': ui.uiState.hours = Number(val); return state.view && renderAcc('chart');
    case 'chart-metric': ui.uiState.metric = val; return state.view && renderAcc('chart');
    case 'set': return onSetting(key, parseVal(val));
    case 'install': return install.promptInstall();
    case 'reset-all': return resetEverything();
    case 'locate-me': return useMyLocation();
    case 'use-default-place': return useDefaultPlace({ reason: 'error' });
    case 'deep-search': return runDeep(el('place-q').value);
    case 'pick-place': return choosePlace(listFor(kind)[Number(i)]);
    case 'toggle-fav': {
      const p = listFor(kind)[Number(i)];
      if (p) store.toggleFavorite(p);
      renderPlaceLists();
      return renderTopbar();
    }
    case 'remove-recent': {
      const p = listFor('recent')[Number(i)];
      if (p) store.removeRecent(p.key);
      return renderPlaceLists();
    }
    case 'apply-update':
      updateRequested = true;
      return state.swWaiting?.postMessage({ type: 'SKIP_WAITING' });
    default:
  }
}

/** An accordion was opened or closed: its body is built only now (closed ones cost nothing). */
function onToggle(e) {
  const d = e.target;
  if (!(d instanceof HTMLDetailsElement) || !d.classList.contains('acc')) return;
  const id = d.dataset.acc;
  if (d.open) ui.uiState.open.add(id);
  else ui.uiState.open.delete(id);
  if (d.open) {
    if (state.view) renderAcc(id);
    if (id === 'air') loadAir();
  } else if (id === 'chart') {
    chartCtl?.destroy();
    chartCtl = null;
    lastHtml.delete($('[data-body="chart"]', d));
  }
}

function onKeydown(e) {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
  const modal = document.querySelector('dialog[open]');
  // radio groups: arrow keys move between options
  if (e.target.getAttribute?.('role') === 'radio' && /^Arrow(Left|Right)$/.test(e.key)) {
    const group = [...e.target.parentElement.querySelectorAll('[role="radio"]')];
    const rtl = document.documentElement.dir === 'rtl';
    const step = (e.key === 'ArrowRight') === !rtl ? 1 : -1;
    const next = group[(group.indexOf(e.target) + step + group.length) % group.length];
    e.preventDefault();
    next.focus();
    next.click();
    return;
  }
  if (!typing && !modal && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.key === '/') { e.preventDefault(); openPlaces(); }
    else if (e.key === 'r') refresh({ force: true, manual: true });
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openPlaces();
  }
}

/** Mouse users can drag a ribbon sideways (touch and trackpads scroll natively). */
function wireRibbonDrag() {
  let strip = null;
  let startX = 0;
  let startLeft = 0;
  let moved = false;
  document.addEventListener('pointerdown', (e) => {
    moved = false;
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    const s = e.target.closest?.('.ribbon');
    if (!s || s.scrollWidth <= s.clientWidth) return;
    strip = s;
    startX = e.clientX;
    startLeft = s.scrollLeft;
  });
  document.addEventListener('pointermove', (e) => {
    if (!strip) return;
    const dx = e.clientX - startX;
    if (!moved && Math.abs(dx) < 6) return;
    moved = true;
    strip.classList.add('dragging');
    strip.scrollLeft = startLeft - dx;
  });
  const end = () => {
    if (strip) strip.classList.remove('dragging');
    strip = null;
  };
  document.addEventListener('pointerup', end);
  document.addEventListener('pointercancel', end);
  // a drag must not count as a click on the day under the pointer
  document.addEventListener('click', (e) => { if (moved) { e.stopPropagation(); e.preventDefault(); moved = false; } }, true);
}

function wireSearch() {
  const q = el('place-q');
  q.addEventListener('input', onSearchInput);
  q.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && searchResults.length) { e.preventDefault(); setActiveResult((activeResult + 1) % searchResults.length); }
    else if (e.key === 'ArrowUp' && searchResults.length) { e.preventDefault(); setActiveResult((activeResult - 1 + searchResults.length) % searchResults.length); }
  });
  el('place-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (searchResults.length) choosePlace(searchResults[Math.max(0, activeResult)]);
    else runDeep(q.value);
  });
  dlgPlaces().addEventListener('close', () => {
    runRemote.cancel();
    searchCtl?.abort();
    searchResults = [];
    activeResult = -1;
    setDeepVisible(false);
    q.value = '';
  });
}

/* --------------------------------------------------------------------- init */
function init() {
  setLanguage(S.lang);
  injectSprite();
  applyStatic();
  applyTheme();
  fx = createFx(el('fx'), el('flash'));

  document.addEventListener('click', onClick);
  document.addEventListener('keydown', onKeydown);
  document.addEventListener('toggle', onToggle, true);
  $$('dialog').forEach((d) => d.addEventListener('click', (e) => { if (e.target === d) d.close(); }));
  wireSearch();
  wireRibbonDrag();
  darkQuery?.addEventListener?.('change', () => S.theme === 'auto' && applyTheme());
  window.addEventListener('online', () => {
    retryN = 0;
    refresh({ force: true, auto: true });
  });
  window.addEventListener('offline', () => { if (state.data) { state.offline = true; render(); } });
  install.initInstall(() => { if (dlgSettings().open) renderSettings(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !state.place || state.loading) return;
    if (!state.data || Date.now() - state.fetchedAt > FRESH_MS) refresh({ force: true, auto: true });
  });
  const onScroll = () => el('topbar').classList.toggle('is-scrolled', window.scrollY > 8);
  window.addEventListener('scroll', onScroll, { passive: true });

  {
    const saved = store.getCurrent();
    if (!saved) state.guestBanner = true; // first visit: Tehran default with a clear note
    loadPlace(saved || store.DEFAULT_PLACE);
  }

  setInterval(() => {
    if (document.hidden || !state.data) return;
    render();
    if (Date.now() - state.fetchedAt > REFRESH_MS && !state.loading && !retryTimer) refresh({ force: true, auto: true });
  }, 30000);
  // the offline copy is fetched once the page has settled, so it never competes with the first forecast
  const later = () => (window.requestIdleCallback ? window.requestIdleCallback(registerSW, { timeout: 2500 }) : setTimeout(registerSW, 1500));
  if (document.readyState === 'complete') later();
  else window.addEventListener('load', later, { once: true });
}

init();
