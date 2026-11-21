/* Skyview — background weather particles (rain / snow) and lightning.
   Light on purpose: ≤150 particles in three depth layers (far = small/slow/faint, near = large/fast/bright) drawn in one batch per layer,
   a pre-rendered soft snowflake sprite, DPR capped at 1.5, a lightning bolt only while it flashes, paused while the tab is hidden. */
import { clamp, reducedMotion } from './util.js';

const RAIN = [
  { w: 0.7, a: 0.16 },
  { w: 1, a: 0.3 },
  { w: 1.5, a: 0.5 },
];

export function createFx(canvas, flashEl) {
  const g = canvas.getContext('2d');
  let effect = null;
  let layers = [[], [], []];
  let raf = 0;
  let last = 0;
  let W = 0;
  let H = 0;
  let flashTimer = 0;
  let light = false;
  let flake = null;
  let bolt = null;

  function size() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /** One soft round flake, painted once and then stamped with drawImage (cheap, and looks like out-of-focus snow when scaled up). */
  function makeFlake() {
    const c = document.createElement('canvas');
    c.width = c.height = 32;
    const x = c.getContext('2d');
    const rgb = light ? '112,140,184' : '255,255,255';
    const gr = x.createRadialGradient(16, 16, 0, 16, 16, 16);
    gr.addColorStop(0, `rgba(${rgb},1)`);
    gr.addColorStop(0.4, `rgba(${rgb},0.8)`);
    gr.addColorStop(1, `rgba(${rgb},0)`);
    x.fillStyle = gr;
    x.fillRect(0, 0, 32, 32);
    return c;
  }

  const layerOf = (z) => (z < 0.45 ? 0 : z < 0.82 ? 1 : 2);

  function seed() {
    layers = [[], [], []];
    light = document.documentElement.dataset.theme === 'light';
    flake = null;
    if (!effect) return;
    const area = W * H;
    if (effect.type === 'rain') {
      const n = Math.round(clamp((area / 5200) * effect.density, 24, 150));
      for (let k = 0; k < n; k++) {
        const z = Math.random();
        layers[layerOf(z)].push({ x: Math.random() * (W + 80), y: Math.random() * H, l: 8 + z * 20, v: 380 + z * 560 });
      }
    } else {
      flake = makeFlake();
      const n = Math.round(clamp((area / 6500) * effect.density, 24, 120));
      for (let k = 0; k < n; k++) {
        const z = Math.random();
        const L = layerOf(z);
        layers[L].push({ x: Math.random() * W, y: Math.random() * H, s: [3 + Math.random() * 2.4, 6 + Math.random() * 3.4, 11 + Math.random() * 6][L], v: 18 + z * 70, ph: Math.random() * 6.28, sw: 8 + z * 22, a: [0.5, 0.7, 0.55][L] });
      }
    }
  }

  function makeBolt(now) {
    let x = W * (0.12 + Math.random() * 0.76);
    let y = -10;
    const pts = [[x, y]];
    const branches = [];
    const endY = H * (0.32 + Math.random() * 0.3);
    while (y < endY) {
      y += 22 + Math.random() * 34;
      x += (Math.random() - 0.5) * 56;
      pts.push([x, y]);
      if (Math.random() < 0.24) {
        const dir = Math.random() < 0.5 ? -1 : 1;
        const b = [[x, y]];
        let bx = x;
        let by = y;
        for (let k = 0, n = 3 + ((Math.random() * 3) | 0); k < n; k++) {
          bx += dir * (10 + Math.random() * 22);
          by += 14 + Math.random() * 24;
          b.push([bx, by]);
        }
        branches.push(b);
      }
    }
    return { pts, branches, t0: now, life: 700 };
  }

  function drawBolt(now) {
    const age = now - bolt.t0;
    if (age > bolt.life) {
      bolt = null;
      return;
    }
    // a real strike flickers: bright, dip, bright again, then fades
    const f = age < 80 ? 1 : age < 140 ? 0.22 : age < 230 ? 0.9 : Math.max(0, 1 - (age - 230) / (bolt.life - 230));
    const trace = () => {
      g.beginPath();
      for (const seg of [bolt.pts, ...bolt.branches]) {
        g.moveTo(seg[0][0], seg[0][1]);
        for (let k = 1; k < seg.length; k++) g.lineTo(seg[k][0], seg[k][1]);
      }
    };
    g.lineJoin = 'round';
    g.lineCap = 'round';
    trace();
    g.strokeStyle = light ? `rgba(90,105,210,${0.34 * f})` : `rgba(170,195,255,${0.3 * f})`;
    g.lineWidth = 9;
    g.stroke();
    g.strokeStyle = `rgba(245,248,255,${0.96 * f})`;
    g.lineWidth = 1.9;
    g.stroke();
  }

  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000 || 0.016);
    last = now;
    g.clearRect(0, 0, W, H);
    if (!effect) return;
    if (effect.type === 'rain') {
      g.lineCap = 'round';
      for (let L = 0; L < 3; L++) {
        const st = RAIN[L];
        g.lineWidth = st.w;
        g.strokeStyle = light ? `rgba(50,95,150,${st.a + 0.14})` : `rgba(205,228,255,${st.a})`;
        g.beginPath();
        for (const p of layers[L]) {
          p.y += p.v * dt;
          p.x -= p.v * dt * 0.18;
          if (p.y > H + 20) {
            p.y = -20;
            p.x = Math.random() * (W + 80);
          }
          g.moveTo(p.x, p.y);
          g.lineTo(p.x + p.l * 0.18, p.y - p.l);
        }
        g.stroke();
      }
    } else {
      for (let L = 0; L < 3; L++) {
        for (const p of layers[L]) {
          p.ph += dt * 1.1;
          p.y += p.v * dt;
          p.x += Math.sin(p.ph) * p.sw * dt;
          if (p.y > H + p.s) {
            p.y = -p.s;
            p.x = Math.random() * W;
          }
          g.globalAlpha = p.a;
          g.drawImage(flake, p.x - p.s / 2, p.y - p.s / 2, p.s, p.s);
        }
      }
      g.globalAlpha = 1;
    }
    if (bolt) drawBolt(now);
  }

  function start() {
    if (raf || document.hidden) return;
    last = performance.now();
    raf = requestAnimationFrame(frame);
  }
  function stop() {
    cancelAnimationFrame(raf);
    raf = 0;
    bolt = null;
    g.clearRect(0, 0, W, H);
  }

  function scheduleFlash() {
    clearTimeout(flashTimer);
    if (!effect?.lightning) return;
    flashTimer = setTimeout(() => {
      if (!document.hidden) {
        if (flashEl) {
          flashEl.classList.remove('on');
          void flashEl.offsetWidth; // restart the CSS animation
          flashEl.classList.add('on');
        }
        if (raf) bolt = makeBolt(performance.now());
      }
      scheduleFlash();
    }, 5000 + Math.random() * 9000);
  }

  /** effect: {type:'rain'|'snow', density, lightning} or null. enabled=false forces "off". */
  function set(next, enabled = true) {
    effect = enabled && next && !reducedMotion() ? next : null;
    size();
    seed();
    if (effect) start();
    else stop();
    scheduleFlash();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop();
    else if (effect) start();
  });
  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      size();
      seed();
    }, 150);
  });

  return { set, reseed: () => seed(), isActive: () => !!effect, strike: () => { if (raf && effect?.lightning) bolt = makeBolt(performance.now()); } };
}
