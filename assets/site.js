/* ============================================================
   Shared site script (the WebGL scene lives in scene.js): nav, projects,
   reveals, cursor, sound, parallax.
   Edit SITE below to change your name and your projects.
   ============================================================ */
const SITE = {
  name: 'yourname',
  // Your projects: used by the constellation on the main page and the list on the work page.
  //   title, kind = short label beside the cursor (and under the star), img = (optional) background image on the work page,
  //   href = (optional) link to the project
  projects: [
    // Placeholder names, after works of art. Replace with your own.
    { title: 'Sistine',    kind: 'public installation' },
    { title: 'Galilee',    kind: 'creative technology' },
    { title: 'Primavera',  kind: 'climate & cities' },
    { title: 'Meninas',    kind: 'interactive portrait' },
    { title: 'Nymphéas',   kind: 'generative landscape' },
    { title: 'Guernica',   kind: 'civic storytelling' },
    { title: 'Arnolfini',  kind: 'venture & studio' },
    { title: 'Nighthawks', kind: 'research' },
  ],
};
window.SITE = SITE;

const page = document.body.dataset.page;

/* ---------- shared nav ---------- */
document.body.insertAdjacentHTML('afterbegin', `
<canvas id="field"></canvas><div class="vignette"></div>
<div class="page-fade on"></div>
<nav class="top mono">
  <span class="pill"><a href="index.html" data-p="main">main</a><a href="projects.html" data-p="projects">projects</a></span>
</nav>`);
document.querySelector(`nav.top a[data-p="${page}"]`)?.classList.add('on');

// sets an element's text (kept for older calls; the scramble effect is gone)
window.scramble = (el, _d, opt = {}) => { if (opt.to !== undefined) el.textContent = opt.to; };

/* ---------- reveals: .reveal fades in, lines inside a .mask slide up 0.12 s apart ---------- */
function observe() {
  const io = new IntersectionObserver(es => es.forEach(e => {
    if (!e.isIntersecting) return;
    e.target.classList.add('in');
    e.target.querySelectorAll('.mask').forEach((m, i) => setTimeout(() => m.classList.add('in'), i * 120));
    io.unobserve(e.target);
  }), { threshold: .15 });
  document.querySelectorAll('.reveal').forEach(el => io.observe(el));
}
requestAnimationFrame(() => { document.querySelector('.page-fade').classList.remove('on'); setTimeout(observe, 150); });

/* ---------- page transitions ---------- */
document.addEventListener('click', e => {
  const a = e.target.closest('a[href$=".html"]');
  if (!a || e.metaKey || e.ctrlKey || a.target) return;
  e.preventDefault();
  document.querySelector('.page-fade').classList.add('on');
  setTimeout(() => location.href = a.href, 420);
});
addEventListener('pageshow', e => { if (e.persisted) document.querySelector('.page-fade').classList.remove('on'); });

/* ---------- sound ---------- */
let ac, master;
document.getElementById('sound')?.addEventListener('click', e => {   // add <button id="sound"> to a page to bring sound back
  if (!ac) {
    ac = new AudioContext(); master = ac.createGain(); master.gain.value = 0;
    const lp = ac.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 900; lp.connect(ac.destination); master.connect(lp);
    window.__analyser = ac.createAnalyser(); window.__analyser.fftSize = 1024; master.connect(window.__analyser);
    [55, 82.4, 110.3, 164.8].forEach((f, i) => {
      const o = ac.createOscillator(), g = ac.createGain(), lfo = ac.createOscillator(), lg = ac.createGain();
      o.type = i ? 'sine' : 'triangle'; o.frequency.value = f; g.gain.value = .1 / (i + 1);
      lfo.frequency.value = .05 + i * .03; lg.gain.value = .04 / (i + 1); lfo.connect(lg).connect(g.gain);
      o.connect(g).connect(master); o.start(); lfo.start();
    });
  }
  const on = e.currentTarget.classList.toggle('on'); window.__soundOn = on;
  master.gain.setTargetAtTime(on ? .5 : 0, ac.currentTime, .5);
});

/* ---------- shared pointer state ---------- */
const P = { x: innerWidth / 2, y: innerHeight / 2 };
addEventListener('pointermove', e => { P.x = e.clientX; P.y = e.clientY; });

/* ---------- cursor parallax (springy) ----------
   Every element drifts with the mouse on a spring, so it overshoots and settles.
   Depth comes from data-depth (pixels of travel) or a default per element type. */
(() => {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || matchMedia('(hover: none)').matches) return;
  const pick = [
    ['nav.top .pill', 8],
    ['main .mono, main p, .note', 22],
    ['main .btn', 26],
    ['main .who', 30],
    ['.counter, .hint', 14],
  ];
  const items = [];
  for (const [sel, d] of pick) document.querySelectorAll(sel).forEach((el, i) => {
    if (el.closest('[data-gl], .gl-text') || items.some(it => it.el === el || it.el.contains(el))) return;
    items.push({ el, d: +el.dataset.depth || d * (0.7 + ((i * 37) % 10) / 15), x: 0, y: 0, vx: 0, vy: 0 });
  });
  const loop = () => {
    const tx = P.x / innerWidth - .5, ty = P.y / innerHeight - .5;
    for (const it of items) {
      it.vx += (tx * it.d - it.x) * .045; it.vy += (ty * it.d - it.y) * .045;
      it.vx *= .84; it.vy *= .84; it.x += it.vx; it.y += it.vy;
      it.el.style.translate = `${it.x.toFixed(2)}px ${it.y.toFixed(2)}px`;
    }
    requestAnimationFrame(loop);
  };
  loop();
})();

/* ---------- small extras: cursor, magnetic links, scroll line ---------- */
(() => {
  document.body.insertAdjacentHTML('beforeend', `
    <div id="progress"></div>
    <div id="cur"></div><div id="ring"></div>`);
  // scroll progress hairline
  const prog = document.getElementById('progress');
  const onScroll = () => { const m = document.documentElement.scrollHeight - innerHeight; prog.style.transform = `scaleX(${m > 0 ? scrollY / m : 0})`; };
  addEventListener('scroll', onScroll, { passive: true }); onScroll();

  if (!matchMedia('(hover: hover) and (pointer: fine)').matches) return;
  document.documentElement.classList.add('custom-cursor');
  // cursor: a dot that follows exactly, a ring that trails and grows over anything clickable
  const cur = document.getElementById('cur'), ring = document.getElementById('ring');
  let x = -100, y = -100, rx = -100, ry = -100;
  addEventListener('mousemove', e => { x = e.clientX; y = e.clientY; });
  document.addEventListener('mouseover', e => ring.classList.toggle('hov', !!e.target.closest('a, button')));
  document.addEventListener('mousedown', () => ring.classList.add('down'));
  document.addEventListener('mouseup', () => ring.classList.remove('down'));
  // magnetic: links and buttons lean toward the cursor
  const mags = [...document.querySelectorAll('nav.top a')].map(el => ({ el, x: 0, y: 0 }));
  const loop = () => {
    rx += (x - rx) * .18; ry += (y - ry) * .18;
    cur.style.transform = `translate(${x}px, ${y}px)`;
    ring.style.transform = `translate(${rx}px, ${ry}px)`;
    for (const m of mags) {
      const r = m.el.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const dx = x - cx, dy = y - cy, d = Math.hypot(dx, dy), reach = Math.max(r.width, r.height) * .5 + 50;
      const k = d < reach ? (1 - d / reach) * .35 : 0;
      m.x += (dx * k - m.x) * .15; m.y += (dy * k - m.y) * .15;
      m.el.style.transform = `translate(${m.x.toFixed(2)}px, ${m.y.toFixed(2)}px)`;
    }
    requestAnimationFrame(loop);
  };
  loop();
})();
