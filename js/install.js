/* Skyview — install card.
   On the first visit (and again after a cooldown if it was waved away) a small card slides up from the bottom of the
   screen and offers to put the app on the home screen / desktop. It is fixed-position, so nothing on the page moves.
   - Chromium (Android, Windows, macOS, Linux, ChromeOS) and Samsung Internet: the browser's own install prompt is kept
     back (beforeinstallprompt) and fired from the card's button.
   - iPhone / iPad: there is no install API, so the card shows the two taps that do it (Share → Add to Home Screen).
   - Already installed (standalone window, or the browser said so): nothing is shown.
   The card never asks for anything else and stores a single small record (shown/dismissed/installed). */
import { ls, esc } from './util.js';
import { t } from './i18n.js';
import { ic } from './icons.js';

const KEY = 'skyview1.install';
const COOLDOWN_MS = 14 * 864e5; // after "not now" the card stays away for two weeks
const DELAY_MS = 1400; // after the page has loaded: let the weather paint first
const RETRY_MS = 2500;

let deferred = null; // the browser's beforeinstallprompt event
let armed = false; // page loaded and the delay has passed
let card = null;
let tries = 0;
let onChange = () => {};

export const isIOS = () =>
  /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isStandalone = () =>
  window.matchMedia?.('(display-mode: standalone)').matches === true ||
  window.matchMedia?.('(display-mode: window-controls-overlay)').matches === true ||
  navigator.standalone === true;

/** True while the browser's real install prompt is available (used by Settings). */
export const canPromptNative = () => !!deferred;

const record = () => ls.get(KEY, null) || {};
const remember = (state) => ls.set(KEY, { state, t: Date.now() });

function eligible() {
  if (isStandalone()) return false;
  const r = record();
  if (r.state === 'installed') return false;
  if (r.state === 'dismissed' && Date.now() - (r.t || 0) < COOLDOWN_MS) return false;
  return !!deferred || isIOS();
}

function html() {
  const ios = !deferred && isIOS();
  const head = `
    <img class="install-ic" src="icons/icon-192.png" alt="" width="44" height="44" decoding="async">
    <div class="install-tx">
      <p class="install-t" id="install-t">${esc(t(ios ? 'install.iosTitle' : 'install.title'))}</p>
      <p class="install-s">${ios
    ? `${esc(t('install.iosA'))} <span class="install-glyph">${ic('iosShare')}</span> ${esc(t('install.iosB'))}<bdi dir="ltr">Add to Home Screen</bdi>${esc(t('install.iosC'))}`
    : esc(t('install.sub'))}</p>
    </div>`;
  const actions = ios
    ? `<button type="button" class="btn ghost" data-inst="later">${esc(t('install.gotIt'))}</button>`
    : `<button type="button" class="btn" data-inst="go">${ic('download')}<span>${esc(t('install.btn'))}</span></button>
       <button type="button" class="btn ghost" data-inst="later">${esc(t('install.later'))}</button>`;
  return `${head}<div class="install-act">${actions}</div>`;
}

function place() {
  if (!card) return;
  document.documentElement.style.setProperty('--install-h', `${Math.ceil(card.offsetHeight) + 16}px`);
}

function show() {
  if (card || !armed || !eligible()) return;
  // Never on top of an open sheet (settings, places): try again a few times, then give up until the next visit.
  if (document.querySelector('dialog[open]')) {
    if (tries++ < 6) setTimeout(show, RETRY_MS);
    return;
  }
  card = document.createElement('aside');
  card.className = 'install';
  card.id = 'install';
  card.setAttribute('role', 'region');
  card.setAttribute('aria-labelledby', 'install-t');
  card.innerHTML = html();
  card.addEventListener('click', onCardClick);
  card.addEventListener('keydown', (e) => { if (e.key === 'Escape') dismiss(); });
  document.body.append(card);
  place();
  // next frame: lets the browser see the starting state so the slide-in runs
  requestAnimationFrame(() => requestAnimationFrame(() => card?.classList.add('is-in')));
  document.body.classList.add('has-install');
}

function hide() {
  if (!card) return;
  const gone = card;
  card = null;
  document.body.classList.remove('has-install');
  document.documentElement.style.removeProperty('--install-h');
  gone.classList.remove('is-in');
  setTimeout(() => gone.remove(), 260);
}

function dismiss() {
  remember('dismissed');
  hide();
}

/** Fires the browser's install dialog. Resolves with 'accepted' | 'dismissed' | 'unavailable'. */
export async function promptInstall() {
  const ev = deferred;
  if (!ev) return 'unavailable';
  deferred = null; // an event can be used only once
  let outcome = 'dismissed';
  try {
    ev.prompt();
    outcome = (await ev.userChoice)?.outcome || 'dismissed';
  } catch {
    outcome = 'dismissed';
  }
  remember(outcome === 'accepted' ? 'installed' : 'dismissed');
  hide();
  onChange();
  return outcome;
}

function onCardClick(e) {
  const b = e.target.closest('[data-inst]');
  if (!b) return;
  if (b.dataset.inst === 'go') promptInstall();
  else dismiss();
}

/** Re-renders the card in the current language (called after a language switch). */
export function refreshInstall() {
  if (card) { card.innerHTML = html(); place(); }
}

/** Wires the listeners. Call once, early; `changed` runs when the availability of the native prompt changes. */
export function initInstall(changed = () => {}) {
  onChange = changed;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // keep the browser's own mini-bar away; the card (or Settings) fires it
    deferred = e;
    onChange();
    show();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    remember('installed');
    hide();
    onChange();
  });
  window.addEventListener('resize', place, { passive: true });
  const arm = () => setTimeout(() => { armed = true; show(); }, DELAY_MS);
  if (document.readyState === 'complete') arm();
  else window.addEventListener('load', arm, { once: true });
}
