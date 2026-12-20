/* ============================================================
   scene.js — one WebGL2 scene for the whole site.

   Draws, in order:
     0. (work page) the hovered project's image as a backdrop, gently flowing
     1. the particle cloud (additive, HDR so bright points bloom); particles gather on wet paint
     2. (main page) the project constellation: one star per project, joined by faint lines
     3. every element marked data-gl, as a textured quad over its HTML text
   then full-screen passes:
     4. liquid lens + the paint layer (drag on the main page to paint; it dissolves)
     5. bloom, edge blur, tone mapping, and an acrylic-paint relief over everything.

   Public API (window.Scene):
     Scene.addText(el, {depth})   draw an element's text in WebGL (its HTML text turns transparent)
     Scene.setBackdrop(src|null)  cross-fade the backdrop to an <img> or <canvas>, or to nothing
     Scene.stage = { vel, heat, scroll }  list speed spins/stirs the cloud, heat tints it orange
   ============================================================ */
(() => {
  const cv = document.getElementById('field');
  const gl = cv && cv.getContext('webgl2', { antialias: false, alpha: false, premultipliedAlpha: false, powerPreference: 'high-performance' });
  window.Scene = { addText() {}, setBackdrop() {}, stage: {} };
  if (!gl) return;                                    // no WebGL2: the plain HTML text stays visible
  document.documentElement.classList.add('gl');
  const HDR = !!gl.getExtension('EXT_color_buffer_float');
  gl.getExtension('OES_texture_float_linear');

  /* ---------------- helpers ---------------- */
  const compile = (vs, fs) => {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type); gl.shaderSource(s, '#version 300 es\nprecision highp float;\n' + src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.error(gl.getShaderInfoLog(s), src);
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    const cache = {};
    p.u = n => cache[n] ?? (cache[n] = gl.getUniformLocation(p, n));
    return p;
  };
  const makeTarget = (w, h) => {
    const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, HDR ? gl.RGBA16F : gl.RGBA8, w, h, 0, gl.RGBA, HDR ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fb, w, h };
  };
  const freeTarget = t => { if (t) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); } };
  const bindTarget = t => { gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fb : null); gl.viewport(0, 0, t ? t.w : cv.width, t ? t.h : cv.height); };
  const useTex = (unit, tex) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); };
  const damp = (a, b, rate, dt) => a + (b - a) * (1 - Math.exp(-rate * dt));
  const ease = { p2o: t => 1 - (1 - t) ** 2, p3o: t => 1 - (1 - t) ** 3, p2i: t => t * t, expo: t => t >= 1 ? 1 : 1 - 2 ** (-10 * t), lin: t => t };
  const tweens = [];
  const tween = (obj, key, to, dur, fn = ease.p2o, delay = 0) => {
    for (let i = tweens.length - 1; i >= 0; i--) if (tweens[i].obj === obj && tweens[i].key === key) tweens.splice(i, 1);
    tweens.push({ obj, key, from: null, to, dur, fn, t: -delay });
  };
  const runTweens = dt => {
    for (let i = tweens.length - 1; i >= 0; i--) {
      const w = tweens[i]; w.t += dt; if (w.t < 0) continue;
      if (w.from === null) w.from = w.obj[w.key];
      const k = Math.min(1, w.t / w.dur); w.obj[w.key] = w.from + (w.to - w.from) * w.fn(k);
      if (k >= 1) tweens.splice(i, 1);
    }
  };

  const NOISE = `
    float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float vn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3. - 2.*f);
      return mix(mix(hash(i), hash(i + vec2(1,0)), f.x), mix(hash(i + vec2(0,1)), hash(i + 1.), f.x), f.y); }`;
  const page = document.body.dataset.page;
  const ORANGE = [1, .36, .06];

  // full-screen triangle for post passes
  const FSV = `out vec2 uv; void main(){ vec2 p = vec2((gl_VertexID<<1)&2, gl_VertexID&2); uv = p; gl_Position = vec4(p*2.-1., 0., 1.); }`;
  const emptyVAO = gl.createVertexArray();
  const fullscreen = () => { gl.bindVertexArray(emptyVAO); gl.drawArrays(gl.TRIANGLES, 0, 3); };

  /* ---------------- 1. particles ---------------- */
  const partProg = compile(`
    in vec3 aPos; in vec3 aRnd; in vec3 aCol;
    uniform float t, aspect, dpr, focal, flow, bass;
    uniform vec2 cam; uniform float roll, pitch; uniform sampler2D paint; uniform vec2 ptexel; uniform float paintOn;
    out vec3 vCol; out vec3 vP; out float vH1, vH2, vPaint;
    float pa(vec2 n){ return textureLod(paint, vec2(n.x*.5 + .5, .5 - n.y*.5), 0.).a; }
    const float PI = 3.14159265;
    mat2 rot(float a){ return mat2(cos(a),-sin(a),sin(a),cos(a)); }
    void main(){
      vec3 p = aPos;
      float b = float(gl_VertexID) * 6.2831853 / 80.;                 // per-point wobble
      p += vec3(cos(b+t), sin(b+t), sin(b+t)) * .045;
      float s = aRnd.z;
      p.xz = rot(t*.025 + flow * (.6 + .8*fract(s*7.1))) * p.xz;      // inner layers spin faster when the stage moves
      p.y += sin(flow*.7 + p.x*.8) * .08 * clamp(abs(flow), 0., 1.);
      vP = p;
      // camera: offset with the cursor, roll with cursor speed, pitch with scroll
      p.xy -= cam; p.xy = rot(roll) * p.xy; p.yz = rot(pitch) * p.yz;
      float z = p.z + 6.5;
      gl_Position = vec4(p.x/z*focal/aspect, p.y/z*focal, 0., 1.);
      if (z < .2) gl_Position = vec4(9.);
      // wet paint pulls nearby particles onto the stroke and lights them up
      float here = 0.;
      if (paintOn > .5) {
        vec2 n = gl_Position.xy, e = ptexel * 6.;
        here = pa(n);
        vec2 grad = vec2(pa(n + vec2(e.x, 0.)) - pa(n - vec2(e.x, 0.)), pa(n + vec2(0., e.y)) - pa(n - vec2(0., e.y)));
        gl_Position.xy += grad * .05 * (.5 + fract(aRnd.y*13.1));
      }
      vPaint = here;
      float sz = sin(t + length(aPos)) * (bass*.4 + .1) + .1;
      gl_PointSize = dpr * (1.15 + sz * 5.) * clamp(5.5/z, .6, 2.2) * (1. + here*1.2);
      vCol = aCol; vH1 = fract(sin(s*91.7)*43758.5); vH2 = fract(sin((s+7.919)*31.3)*24634.6);
    }`, `
    in vec3 vCol; in vec3 vP; in float vH1, vH2, vPaint;
    uniform float t, bass, mid, treble, hit, vivid, alpha, heat; uniform vec3 duoA, duoB;
    out vec4 o;
    void main(){
      float r = length(gl_PointCoord - .5);
      float disc = smoothstep(.5, .15, r);
      vec3 base = vCol * .7;
      float s = smoothstep(0., 1., sin(t*.9)*.5 + .5);                // breathing
      float W = mix(s, bass, .5);
      float z = sin(length(vP)*1.1 - .9*t);
      float q = sin(.6*vP.x + .45*z + .8*vP.y - .55*t + 1.7);
      float fe = smoothstep(.55, 1., (z*.6 + q*.4)*.5 + .5) * (W*.6 + .4);   // travelling vivid bands
      float lum = dot(base, vec3(.299,.587,.114));
      vec3 duo = mix(duoA, duoB, sin(.7*vP.y + .3*vP.x + .25*t + .6*vH1)*.5 + .5) * (lum*2.2 + .06);
      vec3 col = mix(base, duo, clamp(fe*vivid*(mid*.5 + .75), 0., 1.)) * (1. + 1.4*fe);
      float th = .93 - .12*hit;                                        // a few points sparkle
      float star = smoothstep(th, th + .03, vH1);
      float tw = max(pow(sin(t*(1.6*vH2 + .5) + vH1*6.2831)*.5 + .5, 6.), hit*vH2);
      float sparkle = star * tw * 10. * (treble*.8 + hit*1.5 + .7) * (fe + .5*W + .5);
      vec3 c = col * (vH2*vH2*vH2*1.3 + .6) * (W*.35 + .8) + (col + duo*.25 + .08) * sparkle * .35;
      c = mix(c, duoA * (lum*2.6 + .1) * (1. + fe), heat * .55);       // orange flood
      c = mix(c, vec3(1., .62, .3) * (.5 + sparkle*.1), clamp(vPaint, 0., 1.) * .8);
      float a = disc * alpha;
      o = vec4(c * a, a);
    }`);

  // the cloud: a few glowing clusters, two loose arms and a sparse field of stars
  const N = innerWidth < 760 ? 26000 : 60000, F = 9, data = new Float32Array(N * F);
  const R = Math.random, g = () => { let u = 0, v = 0; while (!u) u = R(); while (!v) v = R(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(6.2831853 * v); };
  const clusters = Array.from({ length: 7 }, (_, i) => ({ c: i ? [g() * 1.7, g() * .45, g() * .9] : [0, 0, 0], s: i ? .22 + R() * .4 : .5 }));
  const pal = [[1, .93, .82, .42], [1, .74, .45, .25], [1, .45, .15, .18], [.7, .8, 1, .15]];
  const pickCol = () => { let r = R(); for (const c of pal) if ((r -= c[3]) < 0) return c; return pal[0]; };
  for (let i = 0; i < N; i++) {
    const r = R(); let p;
    if (r < .62) { const c = clusters[R() * clusters.length | 0]; p = [c.c[0] + g() * c.s * 1.4, c.c[1] + g() * c.s * .6, c.c[2] + g() * c.s]; }
    else if (r < .88) { const t = R(), a = t * Math.PI * 1.5 + (R() < .5 ? 0 : Math.PI), rad = .35 + t * 3.4;
      p = [Math.cos(a) * rad + g() * .18 * (t + .2), Math.sin(a * 2) * .3 + g() * .12, Math.sin(a) * rad * .55 + g() * .18]; }
    else p = [(R() - .5) * 16, (R() - .5) * 9, (R() - .5) * 10];
    const c = pickCol();
    data.set([p[0], p[1], p[2], R(), R(), R(), c[0], c[1], c[2]], i * F);
  }
  const partVAO = gl.createVertexArray(); gl.bindVertexArray(partVAO);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  [['aPos', 0], ['aRnd', 3], ['aCol', 6]].forEach(([n, off]) => {
    const l = gl.getAttribLocation(partProg, n); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 3, gl.FLOAT, false, F * 4, off * 4);
  });

  /* ---------------- 2. text quads ---------------- */
  const textProg = compile(`
    in vec2 aC;
    uniform vec4 rect; uniform vec2 screen, off, tilt; uniform float focal;
    out vec2 vUv; out vec2 vS;
    void main(){
      vec2 local = (aC - .5) * rect.zw;
      vec3 P = vec3(local.x, -local.y, 0.);
      P.yz = mat2(cos(tilt.x),-sin(tilt.x),sin(tilt.x),cos(tilt.x)) * P.yz;
      P.xz = mat2(cos(tilt.y),-sin(tilt.y),sin(tilt.y),cos(tilt.y)) * P.xz;
      float k = focal / (focal - P.z);
      vec2 S = rect.xy + rect.zw*.5 + off + vec2(P.x, -P.y) * k;
      vS = S; vUv = aC;
      gl_Position = vec4(S.x/screen.x*2. - 1., 1. - S.y/screen.y*2., 0., 1.);
    }`, `
    in vec2 vUv; in vec2 vS;
    uniform sampler2D tex, reliefTex; uniform vec2 texel, res; uniform float blur, dim, gain, paintAmt; uniform vec3 color; uniform vec4 clip;
    out vec4 o;
    ${NOISE}
    void main(){
      if (vS.x < clip.x || vS.y < clip.y || vS.x > clip.z || vS.y > clip.w) discard;
      float a;
      if (blur < .5) a = texture(tex, vUv).a;
      else {                                                           // 12 taps on a golden-angle disc
        float lod = log2(max(1., blur*.35)); a = 0.;
        for (int i = 0; i < 12; i++) { float fi = float(i), an = fi*2.39996, rr = sqrt((fi+.5)/12.);
          a += textureLod(tex, vUv + vec2(cos(an), sin(an)) * rr * blur * texel, lod).a; }
        a /= 12.;
      }
      vec3 tc = pow(texture(tex, vUv).rgb, vec3(2.2)) * 1.25;          // run colour, in linear light so orange stays orange after tone mapping
      vec3 c = tc * gain * pow(dim, 2.2);
      if (paintAmt > 0.) {
        vec4 rl = texture(reliefTex, vec2(vS.x / res.x, 1. - vS.y / res.y));        // baked dry-brush texture
        float h = rl.a, lit = rl.b;
        float cover = smoothstep(.18, .5, h + a*.25);                                  // thin paint where the brush skipped
        c *= mix(1., (.62 + .7*h) * (1. + (lit - .72)*2.2), paintAmt);
        a *= mix(1., .35 + .65*cover, paintAmt);
      }
      o = vec4(c * a, a);
    }`);
  const quadVAO = gl.createVertexArray(); gl.bindVertexArray(quadVAO);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  const aC = gl.getAttribLocation(textProg, 'aC'); gl.enableVertexAttribArray(aC); gl.vertexAttribPointer(aC, 2, gl.FLOAT, false, 0, 0);

  const DEPTHS = [2.1, 2.7, 1.75, 2.4];
  const texts = [];
  const parseColor = c => { const m = c.match(/[\d.]+/g) || [213, 209, 199]; return [m[0] / 255, m[1] / 255, m[2] / 255]; };
  function addText(el, opt = {}) {
    if (texts.some(t => t.el === el)) return;
    const c2 = document.createElement('canvas');
    const t = { el, c2, x2: c2.getContext('2d'), tex: gl.createTexture(), dirty: true, key: '', pad: 0, blur: 0, dim: 1, depth: opt.depth ?? DEPTHS[texts.length % 4], clipEl: el.closest('.mask') };
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    new MutationObserver(() => t.dirty = true).observe(el, { subtree: true, characterData: true, childList: true });
    el.classList.add('gl-text');
    texts.push(t);
  }
  // draw the element's text, white, into its own canvas, matching the HTML layout exactly
  function raster(t, r) {
    const cs = getComputedStyle(t.el), fs = parseFloat(cs.fontSize), dpr = Math.min(devicePixelRatio, 2);
    t.pad = Math.ceil(fs * .12) + 4;
    const w = r.width + t.pad * 2, h = r.height + t.pad * 2;
    t.c2.width = Math.ceil(w * dpr / 16) * 16; t.c2.height = Math.ceil(h * dpr / 16) * 16;
    t.cw = t.c2.width / dpr; t.ch = t.c2.height / dpr;
    const x = t.x2; x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, t.cw, t.ch);
    const st = { '87.5%': 'semi-condensed', '100%': 'normal', '112.5%': 'semi-expanded', '125%': 'expanded', '150%': 'extra-expanded' }[cs.fontStretch] || 'normal';
    x.font = `${cs.fontStyle} ${cs.fontWeight} ${st} ${cs.fontSize} ${cs.fontFamily}`;
    if ('letterSpacing' in x) x.letterSpacing = cs.letterSpacing;
    x.textBaseline = 'alphabetic';
    // text runs with their own colours (e.g. <em> in orange)
    const up = cs.textTransform === 'uppercase', runs = [];
    const walk = node => node.childNodes.forEach(c => { if (c.nodeType !== 3) return walk(c); const k = getComputedStyle(node); runs.push([c.nodeValue, k.color, k.fontStyle, k.fontWeight]); });
    walk(t.el);
    runs.forEach(r => { r[0] = r[0].replace(/\s+/g, ' '); if (up) r[0] = r[0].toUpperCase(); });
    if (runs.length) { runs[0][0] = runs[0][0].replace(/^ /, ''); runs[runs.length - 1][0] = runs[runs.length - 1][0].replace(/ $/, ''); }
    const txt = runs.map(r => r[0]).join('');
    const fontFor = r => `${r[2]} ${r[3]} ${st} ${cs.fontSize} ${cs.fontFamily}`;
    let width = 0; for (const r of runs) { x.font = fontFor(r); width += x.measureText(r[0]).width; }
    x.font = `${cs.fontStyle} ${cs.fontWeight} ${st} ${cs.fontSize} ${cs.fontFamily}`;
    const mt = x.measureText(txt), asc = mt.fontBoundingBoxAscent ?? fs * .8, desc = mt.fontBoundingBoxDescent ?? fs * .2;
    const align = cs.textAlign, pl = parseFloat(cs.paddingLeft), pr = parseFloat(cs.paddingRight);
    let tx = t.pad + pl;
    if (align === 'center') tx = t.pad + pl + (r.width - pl - pr - width) / 2;
    else if (align === 'right' || align === 'end') tx = t.pad + r.width - pr - width;
    const by = t.pad + (r.height - asc - desc) / 2 + asc;
    for (const r of runs) { x.font = fontFor(r); x.fillStyle = r[1]; x.fillText(r[0], tx, by); tx += x.measureText(r[0]).width; }
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, t.c2);
    gl.generateMipmap(gl.TEXTURE_2D);
    t.key = `${Math.round(r.width)}x${Math.round(r.height)}`; t.dirty = false;
  }
  document.fonts?.ready.then(() => texts.forEach(t => t.dirty = true));
  addEventListener('resize', () => texts.forEach(t => t.dirty = true));

  /* ---------------- 3. lens  4. bloom + finish ---------------- */
  const lensProg = compile(FSV, `
    in vec2 uv; uniform sampler2D scene, paint; uniform float aspect, pull, wave, waveAmp, edge, stir, phase; uniform vec2 mouse, ptexel; uniform vec3 orange; uniform float paintOn;
    out vec4 o;
    ${NOISE}
    float pa(vec2 u){ return texture(paint, vec2(u.x, 1. - u.y)).a; }
    void main(){
      vec2 c = (uv - .5) * vec2(aspect, 1.); float d = length(c); vec2 dir = d > 0. ? c / d : vec2(0.);
      float pl = pull * d * exp(-6.*d*d);                                         // pinch toward the centre
      float g = (d - wave) / .11; float ring = g * exp(-g*g) * waveAmp;            // shock ring
      float A = smoothstep(.42 - .25*stir, 1.35, length(uv - .5) * 2.);            // liquid edges
      float th = atan(c.y, c.x);
      float T = 1. + (sin(7.*th + .35*phase) * sin(12.*d - .6*phase) * .5 + sin(3.*th - .21*phase + 5.*d) * .35) * (1. + .8*stir);
      vec2 cm = c - mouse;
      float ed = A*A * (edge + .13*stir) * T * (1. + 1.6*stir*exp(-5.*dot(cm,cm))) * min(aspect, 1.);
      vec2 bulge = cm * exp(-9.*dot(cm,cm)) * (.05 + .22*stir);                    // lens under the cursor
      vec2 off = (dir * (ring - pl - ed) - bulge) / vec2(aspect, 1.);
      // the drawn trail (invisible itself) refracts the scene like a ripple in glass
      vec2 e = ptexel * 1.5;
      if (paintOn > .5) {
        vec2 pg = vec2(pa(uv + vec2(e.x, 0.)) - pa(uv - vec2(e.x, 0.)), pa(uv + vec2(0., e.y)) - pa(uv - vec2(0., e.y)));
        off -= pg * .035;
      }                                                              // the trail bends what is behind it
      vec3 col = vec3(texture(scene, uv + off).r, texture(scene, uv + off*1.12).g, texture(scene, uv + off*1.24).b);
      o = vec4(col, 1.);
    }`);
  const brightProg = compile(FSV, `
    in vec2 uv; uniform sampler2D src; uniform float threshold; out vec4 o;
    void main(){ vec3 c = texture(src, uv).rgb; float l = dot(c, vec3(.299,.587,.114)); o = vec4(c * smoothstep(threshold, threshold + .01, l), 1.); }`);
  const blurProg = compile(FSV, `
    in vec2 uv; uniform sampler2D src; uniform vec2 dir; uniform int radius; out vec4 o;
    void main(){
      float sigma = float(radius) * .5; vec3 acc = texture(src, uv).rgb; float wsum = 1.;
      for (int i = 1; i < 24; i++) { if (i > radius) break; float w = exp(-float(i*i) / (2.*sigma*sigma));
        acc += (texture(src, uv + dir*float(i)).rgb + texture(src, uv - dir*float(i)).rgb) * w; wsum += 2.*w; }
      o = vec4(acc / wsum, 1.);
    }`);
  const finalProg = compile(FSV, `
    in vec2 uv; uniform sampler2D lens, b0, b1, b2, b3, b4, reliefTex; uniform vec2 px, res; uniform float strength, exposure; out vec4 o;
    ${NOISE}
    vec3 aces(vec3 x){ return clamp((x*(2.51*x + .03)) / (x*(2.43*x + .59) + .14), 0., 1.); }
    float rand(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main(){
      vec3 c = texture(lens, uv).rgb;
      float e = smoothstep(.15, .5, abs(uv.y - .5));                               // soften the top and bottom
      if (e > 0.) { vec3 acc = vec3(0.); float ws = 0.;
        for (int i = -4; i <= 4; i++) { float w = exp(-float(i*i) / 18.); acc += texture(lens, uv + vec2(0., float(i)*4.*px.y)).rgb * w; ws += w; }
        c = mix(c, acc / ws, e); }
      vec3 bl = texture(b0,uv).rgb*.54 + texture(b1,uv).rgb*.62 + texture(b2,uv).rgb*.70 + texture(b3,uv).rgb*.78 + texture(b4,uv).rgb*.86;
      c += bl * strength / 2.4;
      c = aces(c * exposure);
      c = pow(c, vec3(1./1.25));
      vec4 rl = texture(reliefTex, uv);                                             // baked once per resize
      float h = rl.g, lit = rl.r;
      float l = dot(c, vec3(.299,.587,.114));
      c *= 1. + (lit - .72) * .55;                                                  // raised paint catches the light
      c += (h - .5) * .022 * (1. - l) + (lit - .72) * .012;                          // dark areas read as painted canvas
      o = vec4(c, 1.);
    }`);



  /* ---------------- baked paint textures (computed once per resize, not every frame) ----------------
     r,g = acrylic canvas over the whole frame (light, height); b,a = dry-brush strokes for the headline */
  const reliefProg = compile(FSV, `
    in vec2 uv; uniform vec2 res; out vec4 o;
    ${NOISE}
    // acrylic paint on canvas: patches of brush streaks in a few directions over canvas tooth
    mat2 R(float a){ return mat2(cos(a), -sin(a), sin(a), cos(a)); }
    float relief(vec2 p){
      float w1 = vn(p*.0045 + 3.), w2 = vn(p*.0045 + 11.), w3 = vn(p*.0045 + 23.);
      w1 = pow(w1, 4.); w2 = pow(w2, 4.); w3 = pow(w3, 4.);
      vec2 s1 = R(.35)*p, s2 = R(1.9)*p, s3 = R(2.7)*p;
      float st = (vn(s1*vec2(.03, .5))*w1 + vn(s2*vec2(.03, .5))*w2 + vn(s3*vec2(.03, .5))*w3) / (w1 + w2 + w3 + 1e-4);
      float fine = vn(p*vec2(.9, .9));
      float weave = sin(p.x*.75)*sin(p.y*.75)*.5 + .5;
      return st*.75 + fine*.17 + weave*.08;
    }
    float brushH(vec2 p){ vec2 q = mat2(.993, -.12, .12, .993) * p;
      return vn(q*vec2(.018, .32))*.55 + vn(q*vec2(.06, 1.4))*.3 + vn(p*.5)*.15; }
    void main(){
      vec2 p = uv * res;
      float h = relief(p), hx = relief(p + vec2(1., 0.)) - h, hy = relief(p + vec2(0., 1.)) - h;
      float lit = dot(normalize(vec3(-hx*3., -hy*3., 1.)), normalize(vec3(-.55, .6, .75)));
      vec2 q = vec2(p.x, res.y - p.y);
      float bh = brushH(q), bx = brushH(q + vec2(1., 0.)) - bh, by = brushH(q + vec2(0., 1.)) - bh;
      float blit = dot(normalize(vec3(-bx*7., -by*7., 1.)), normalize(vec3(-.5, .65, .75)));
      o = vec4(clamp(lit, 0., 1.), h, clamp(blit, 0., 1.), bh);
    }`);

  /* ---------------- 0. backdrop (work page) ---------------- */
  const backProg = compile(FSV, `
    in vec2 uv; uniform sampler2D img; uniform vec2 fit, shift; uniform float alpha, t, stir, vel, zoom; out vec4 o;
    ${NOISE}
    void main(){
      vec2 u = (uv - .5) * fit / zoom + .5 + shift;
      // the image flows like wet paint: slow currents, more when the cursor or the list moves
      float k = .006 + .02*stir + min(.03, abs(vel)*.000012);
      u += (vec2(vn(u*3. + t*.12), vn(u*3. + 9. - t*.1)) - .5) * k * 2.;
      u.y += sin(u.x*5. + t*.4) * clamp(vel*.000004, -.02, .02);
      vec3 c = pow(texture(img, clamp(u, .001, .999)).rgb, vec3(2.2));
      float v = smoothstep(1.25, .3, length((uv - .5) * vec2(1.4, 1.)));
      c *= .32 * v;
      o = vec4(c * alpha, alpha);
    }`);
  const backTex = new Map();
  const backs = [];                                   // [{tex, aspect, a}], newest last
  const texFor = src => {
    if (backTex.has(src)) return backTex.get(src);
    const e = { tex: gl.createTexture(), aspect: 1.6, ready: false };
    const up = () => {
      gl.bindTexture(gl.TEXTURE_2D, e.tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      e.aspect = (src.naturalWidth || src.width) / (src.naturalHeight || src.height); e.ready = true;
    };
    if (src.tagName === 'IMG' && !src.complete) src.addEventListener('load', up, { once: true }); else up();
    backTex.set(src, e); return e;
  };
  function setBackdrop(src) {
    backs.forEach(b => tween(b, 'a', 0, .7, ease.p2o));
    if (src) { const b = { entry: texFor(src), a: 0, z: 1.08 }; backs.push(b); tween(b, 'a', 1, .9, ease.p3o); tween(b, 'z', 1, 2.4, ease.p3o); }
  }

  /* ---------------- paint layer (main page: drag to paint) ---------------- */
  const pc = document.createElement('canvas'), px2 = pc.getContext('2d');
  const paintTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, paintTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const PS = .3;                                       // paint resolution relative to CSS pixels
  let paintLive = false, lastStroke = -1e9, fadeAcc = 0;
  const sizePaint = () => { pc.width = Math.ceil(innerWidth * PS); pc.height = Math.ceil(innerHeight * PS); };
  sizePaint(); addEventListener('resize', sizePaint);
  let brush = null;
  const stroke = (x0, y0, x1, y1, v) => {
    const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy) || 1, nx = -dy / len, ny = dx / len;
    const w = Math.max(14, Math.min(34, 34 - v * 8)) * PS;
    px2.lineCap = 'round';
    px2.strokeStyle = 'rgba(255,255,255,.55)'; px2.lineWidth = w * .75;
    px2.beginPath(); px2.moveTo(x0 * PS, y0 * PS); px2.lineTo(x1 * PS, y1 * PS); px2.stroke();
    for (const b of brush.bristles) {                  // bristle marks give the stroke its texture
      const o = b.o * w * .55;
      px2.strokeStyle = `rgba(255,255,255,${b.a})`; px2.lineWidth = b.w * w;
      px2.beginPath(); px2.moveTo(x0 * PS + nx * o, y0 * PS + ny * o); px2.lineTo(x1 * PS + nx * o, y1 * PS + ny * o); px2.stroke();
    }
    lastStroke = performance.now(); paintLive = true;
  };
  if (page === 'main') {
    addEventListener('pointerdown', e => {
      if (e.button || e.target.closest('a, button')) return;
      brush = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: performance.now(), moved: false,
        bristles: Array.from({ length: 9 }, () => ({ o: Math.random() * 2 - 1, w: .08 + Math.random() * .22, a: .25 + Math.random() * .6 })) };
    });
    addEventListener('pointermove', e => {
      if (!brush) return;
      if (!brush.moved && Math.hypot(e.clientX - brush.sx, e.clientY - brush.sy) < 5) return;
      brush.moved = true; document.documentElement.classList.add('painting');
      const now = performance.now(), v = Math.hypot(e.clientX - brush.x, e.clientY - brush.y) / Math.max(1, now - brush.t);
      stroke(brush.x, brush.y, e.clientX, e.clientY, v);
      brush.x = e.clientX; brush.y = e.clientY; brush.t = now;
    });
    addEventListener('pointerup', () => {
      if (brush && !brush.moved && hoverStar >= 0) openStar(hoverStar);
      brush = null; document.documentElement.classList.remove('painting');
    });
  }

  /* ---------------- constellation (main page): one star per project ---------------- */
  const projects = (window.SITE && SITE.projects) || [];
  const stars = [], edges = [];
  let hoverStar = -1, starLabel = null;
  if (page === 'main' && projects.length) {
    let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const kx = Math.min(1.3, innerWidth / innerHeight * .95);
    projects.forEach((p, i) => {
      const a = i / projects.length * Math.PI * 2 + rnd() * .6, r = 1.6 + rnd() * 1.3;
      stars.push({ p, i, major: true, pos: [Math.cos(a) * r * kx, (rnd() - .5) * 2.6, Math.sin(a) * r * .8], a: 0, hl: 0, sx: -1e3, sy: -1e3, tw: rnd() * 6.28 });
    });
    // smaller placeholder nodes fill out the network (future projects, ideas, collaborators…)
    const MINOR = 30;
    for (let k = 0; k < MINOR; k++) {
      const a = rnd() * Math.PI * 2, r = .9 + rnd() * 2.6;
      stars.push({ i: -1, major: false, pos: [Math.cos(a) * r * kx, (rnd() - .5) * 3.2, Math.sin(a) * r * .9], a: 0, hl: 0, tw: rnd() * 6.28 });
    }
    // join them with a minimum spanning tree, plus a few short extra links, so it reads as a network
    const d = (a, b) => Math.hypot(a.pos[0] - b.pos[0], a.pos[1] - b.pos[1], a.pos[2] - b.pos[2]);
    const inT = [0];
    while (inT.length < stars.length) {
      let best = null;
      for (const i of inT) stars.forEach((s2, j) => { if (!inT.includes(j) && (!best || d(stars[i], s2) < best[2])) best = [i, j, d(stars[i], s2)]; });
      edges.push({ a: best[0], b: best[1], p: 0 }); inT.push(best[1]);
    }
    const has = (a, b) => edges.some(e => (e.a === a && e.b === b) || (e.a === b && e.b === a));
    const pairs = [];
    stars.forEach((A, i) => stars.forEach((B, j) => { if (j > i && !has(i, j)) pairs.push([i, j, d(A, B)]); }));
    pairs.sort((x, y) => x[2] - y[2]).slice(0, 9).forEach(([a, b]) => edges.push({ a, b, p: 0 }));
    stars.forEach((s2, i) => tween(s2, 'a', 1, 1.2, ease.p3o, .3 + (s2.major ? i * .12 : .6 + rnd() * 1.4)));
    edges.forEach((e, i) => tween(e, 'p', 1, 1.6, ease.p3o, .8 + i * .05));
    starLabel = document.createElement('div'); starLabel.className = 'star-label';
    document.body.appendChild(starLabel);
  }
  function openStar(i) {
    document.querySelector('.page-fade')?.classList.add('on');
    setTimeout(() => location.href = `projects.html#${i + 1}`, 420);
  }
  const starProg = compile(`
    in vec4 aS; in float aK; out float vHl, vA, vK;
    uniform float dpr;
    void main(){ gl_Position = vec4(aS.xy, 0., 1.); gl_PointSize = mix(12., 34. + 22.*aS.w, aK) * dpr; vHl = aS.w; vA = aS.z; vK = aK; }`, `
    in float vHl, vA, vK; uniform vec3 orange; out vec4 o;
    void main(){
      vec2 r = gl_PointCoord - .5; float d = dot(r, r);
      float core = exp(-d*260.)*3. + exp(-d*40.)*.45;
      float spikes = (exp(-abs(r.x)*90.)*exp(-abs(r.y)*9.) + exp(-abs(r.y)*90.)*exp(-abs(r.x)*9.)) * (.7 + vHl) * vK;
      vec3 c = mix(vec3(1., .9, .78), orange*1.6, .25 + .75*vHl);
      float glow = min(core + spikes, 1.4 + .6*vHl);                  // brightness ceiling, a little higher when hovered
      o = vec4(c * glow * min(vA, 1.), 1.);
    }`);
  const lineProg = compile(`
    in vec3 aL; out float vA;
    void main(){ gl_Position = vec4(aL.xy, 0., 1.); vA = aL.z; }`, `
    in float vA; uniform vec3 orange; out vec4 o;
    void main(){ o = vec4(mix(vec3(1., .88, .75), orange, .5) * vA, 1.); }`);
  const starBuf = gl.createBuffer(), lineBuf = gl.createBuffer();
  const starVAO = gl.createVertexArray(); gl.bindVertexArray(starVAO); gl.bindBuffer(gl.ARRAY_BUFFER, starBuf);
  { const l = gl.getAttribLocation(starProg, 'aS'); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 4, gl.FLOAT, false, 20, 0);
    const k = gl.getAttribLocation(starProg, 'aK'); gl.enableVertexAttribArray(k); gl.vertexAttribPointer(k, 1, gl.FLOAT, false, 20, 16); }
  const lineVAO = gl.createVertexArray(); gl.bindVertexArray(lineVAO); gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
  { const l = gl.getAttribLocation(lineProg, 'aL'); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 3, gl.FLOAT, false, 0, 0); }

  /* ---------------- state ---------------- */
  const L = { pull: 0, wave: 0, waveAmp: 0, edge: .1, stir: 0, impulse: 0, phase: 0, mx: 0, my: 0 };
  const C = { px: 0, py: 0, cx: 0, cy: 0, vx: 0, vy: 0, roll: 0, zoom: 1, zoomT: 1, pitch: 0 };
  const A = { bass: .3, mid: .4, treble: .3, hit: 0 };
  const S = { flow: 0, heat: 0, vel: 0 };

  let ptr = { x: innerWidth / 2, y: innerHeight / 2, lx: innerWidth / 2, ly: innerHeight / 2, lt: performance.now(), vx: 0 };
  addEventListener('pointermove', e => {
    const now = performance.now(), dt = Math.max(1, now - ptr.lt);
    const v = Math.hypot(e.clientX - ptr.lx, e.clientY - ptr.ly) / dt;     // px per ms
    L.impulse = Math.max(L.impulse, Math.min(1, v / 2.5));
    ptr.vx = (e.clientX - ptr.lx) / dt;
    ptr.x = ptr.lx = e.clientX; ptr.y = ptr.ly = e.clientY; ptr.lt = now;
  });

  const holding = false;
  window.Scene = { addText, setBackdrop, stage: { vel: 0, heat: 0, scroll: 0 } };
  document.querySelectorAll('[data-gl]').forEach(el => addText(el));

  /* ---------------- render targets ---------------- */
  // the scene renders at up to 1.5x (1.25x on phones) and steps down by itself if frames run slow
  let dpr = 1, quality = 1, sceneT, lensT, reliefT, mips = [], tmps = [];
  const resize = () => {
    dpr = Math.min(devicePixelRatio, innerWidth < 760 ? 1.25 : 1.5) * quality;
    cv.width = Math.round(innerWidth * dpr); cv.height = Math.round(innerHeight * dpr);
    [sceneT, lensT, ...mips, ...tmps].forEach(freeTarget); mips = []; tmps = [];
    sceneT = makeTarget(cv.width, cv.height); lensT = makeTarget(cv.width, cv.height);
    let w = cv.width >> 1, h = cv.height >> 1;
    for (let i = 0; i < 5; i++) { mips.push(makeTarget(Math.max(1, w), Math.max(1, h))); tmps.push(makeTarget(Math.max(1, w), Math.max(1, h))); w >>= 1; h >>= 1; }
    // bake the paint textures at CSS-pixel size
    if (reliefT) { gl.deleteTexture(reliefT.tex); gl.deleteFramebuffer(reliefT.fb); }
    const rt = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, rt);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, innerWidth, innerHeight, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const rfb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, rfb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rt, 0);
    reliefT = { tex: rt, fb: rfb, w: innerWidth, h: innerHeight };
    bindTarget(reliefT); gl.disable(gl.BLEND); gl.useProgram(reliefProg); gl.uniform2f(reliefProg.u('res'), innerWidth, innerHeight); fullscreen();
  };
  addEventListener('resize', resize); resize();

  /* ---------------- frame ---------------- */
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const FG = parseColor(getComputedStyle(document.documentElement).getPropertyValue('--fg-rgb') || '213,209,199');
  let last = performance.now(), T = 0; const perf = { ema: 1 / 60, t: -2, last: performance.now() };
  const frame = now => {
    const dt = Math.min(.1, (now - last) / 1000); last = now; T += still ? 0 : dt;
    // adaptive quality: if frames average slower than ~45 fps for 2 s, render at a lower resolution
    const raw = (now - perf.last) / 1000; perf.last = now;
    if (raw < .25) { perf.ema = perf.ema * .95 + raw * .05; perf.t += raw; }       // ignore throttled/background frames
    if (perf.t > 2 && !document.hidden) {
      if (perf.ema > 1 / 45 && quality > .55) { quality *= .8; resize(); }
      else if (perf.ema < 1 / 58 && quality < 1) { quality = Math.min(1, quality / .8); resize(); }
      perf.t = 0;
    }
    runTweens(dt);
    const st = window.Scene.stage || {};

    // pointer → lens stir and mouse; camera springs
    L.impulse *= Math.exp(-2.5 * dt);
    L.stir = damp(L.stir, L.impulse, L.impulse > L.stir ? 10 : 2, dt);
    if (still) L.stir = 0;
    L.phase += dt * (1 + 5 * L.stir);
    const aspect = innerWidth / innerHeight;
    L.mx = damp(L.mx, (ptr.x / innerWidth - .5) * aspect, 6, dt); L.my = damp(L.my, .5 - ptr.y / innerHeight, 6, dt);
    const nx = ptr.x / innerWidth * 2 - 1, ny = -(ptr.y / innerHeight * 2 - 1);
    C.px = damp(C.px, nx, 3, dt); C.py = damp(C.py, ny, 3, dt);
    // critically damped spring for the camera offset
    const spring = (k, target) => { const w = 2 / .9; const a = w * w * (target - C[k]) - 2 * w * C['v' + k[1]]; C['v' + k[1]] += a * dt; C[k] += C['v' + k[1]] * dt; };
    spring('cx', -.7 * C.px * .85); spring('cy', -.7 * C.py * .45);
    C.roll = damp(C.roll, Math.max(-1, Math.min(1, -ptr.vx * .6)) * .05, 3, dt); ptr.vx *= Math.exp(-4 * dt);
    C.zoom = damp(C.zoom, C.zoomT, holding ? 1.6 : 3, dt);
    C.pitch = damp(C.pitch, -scrollY * .0006 + Math.sin((st.scroll || 0) * .0012) * .12, 3, dt);

    // fake audio (or the real sound when it is on)
    const an = window.__analyser;
    if (an && window.__soundOn) {
      const buf = an._buf || (an._buf = new Uint8Array(an.frequencyBinCount)); an.getByteFrequencyData(buf);
      const hz = an.context.sampleRate / 2 / buf.length, band = (a, b) => { let s = 0, n = 0; for (let i = Math.floor(a / hz); i < Math.min(buf.length, b / hz); i++, n++) s += buf[i]; return n ? s / n / 255 : 0; };
      const bb = band(20, 160) * 1.6, mm = band(160, 2500) * 2, tt = band(2500, 16000) * 4;
      A.hit = Math.max(A.hit * .85, Math.max(0, tt - A.treble) * 4);
      A.bass = damp(A.bass, bb, bb > A.bass ? 8 : 1.5, dt); A.mid = damp(A.mid, mm, mm > A.mid ? 5 : 1.2, dt); A.treble = damp(A.treble, tt, tt > A.treble ? 14 : 3, dt);
    } else {
      A.bass = .35 + .3 * Math.sin(T * .7) * Math.sin(T * .23); A.mid = .45 + .25 * Math.sin(T * .41 + 1);
      A.treble = .3 + .2 * Math.sin(T * 1.3) * Math.sin(T * .17); A.hit *= .9;
      if (Math.random() < dt * .15) A.hit = Math.max(A.hit, .6 + Math.random() * .4);
    }

    // the stage: list movement spins/stirs/dollies, hovering heats it orange
    S.vel = damp(S.vel, st.vel || 0, 6, dt);
    S.flow += S.vel * .00035 * dt * 60 / 60;
    S.heat = damp(S.heat, st.heat || 0, (st.heat || 0) > S.heat ? 4 : 1.5, dt);
    const sp = Math.abs(S.vel);
    if (sp > 50) L.impulse = Math.max(L.impulse, Math.min(1, sp / 4000));
    C.zoomT = holding ? 1.18 : 1 + Math.min(.3, sp / 7000) + S.heat * .06;

    // ---- paint: dissolves a little every 90 ms, re-uploaded while there is any ----
    if (paintLive) {
      fadeAcc += dt;
      if (fadeAcc > .09) { fadeAcc = 0; px2.globalCompositeOperation = 'destination-out'; px2.fillStyle = 'rgba(0,0,0,.05)'; px2.fillRect(0, 0, pc.width, pc.height); px2.globalCompositeOperation = 'source-over'; }
      if (now - lastStroke > 6000) { px2.clearRect(0, 0, pc.width, pc.height); }
      gl.bindTexture(gl.TEXTURE_2D, paintTex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pc);
      if (now - lastStroke > 6000) paintLive = false;
    }

    // ---- scene ----
    bindTarget(sceneT);
    gl.clearColor(.027, .027, .027, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);

    // backdrop images, oldest first
    for (let i = backs.length - 2; i >= 0; i--) if (backs[i].a < .002) backs.splice(i, 1);
    if (backs.length && backs[backs.length - 1].a < .002 && !tweens.some(w => w.obj === backs[backs.length - 1])) backs.pop();
    if (backs.length) {
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.useProgram(backProg);
      for (const b of backs) {
        if (!b.entry.ready || b.a < .002) continue;
        const sa = aspect, ia = b.entry.aspect;
        useTex(0, b.entry.tex); gl.uniform1i(backProg.u('img'), 0);
        gl.uniform2f(backProg.u('fit'), Math.min(1, sa / ia), Math.min(1, ia / sa));
        gl.uniform2f(backProg.u('shift'), -C.px * .012, -C.py * .012);
        [['alpha', b.a], ['t', T], ['stir', L.stir], ['vel', S.vel], ['zoom', b.z]].forEach(([n, v]) => gl.uniform1f(backProg.u(n), v));
        fullscreen();
      }
    }
    gl.blendFunc(gl.ONE, gl.ONE);
    useTex(1, paintTex);
    gl.useProgram(partProg); gl.bindVertexArray(partVAO);
    const focal = 2.4 * C.zoom;
    [['t', T], ['aspect', aspect], ['dpr', dpr], ['focal', focal], ['flow', S.flow], ['heat', S.heat],
     ['bass', A.bass], ['mid', A.mid], ['treble', A.treble], ['hit', A.hit], ['vivid', .9 + S.heat * 1.3], ['alpha', .38 + S.heat * .3], ['roll', C.roll], ['pitch', C.pitch]]
      .forEach(([n, v]) => gl.uniform1f(partProg.u(n), v));
    gl.uniform2f(partProg.u('cam'), C.cx, C.cy);
    gl.uniform3f(partProg.u('duoA'), 1, .42, .1); gl.uniform3f(partProg.u('duoB'), 1, .78, .42);
    gl.uniform1i(partProg.u('paint'), 1); gl.uniform1f(partProg.u('paintOn'), paintLive ? 1 : 0); gl.uniform2f(partProg.u('ptexel'), 1 / pc.width, 1 / pc.height);
    gl.drawArrays(gl.POINTS, 0, N);

    // ---- constellation: project the stars with the cloud's own camera ----
    if (stars.length) {
      const rot = T * .025, cr = Math.cos(rot), sr = Math.sin(rot), rc = Math.cos(C.roll), rs = Math.sin(C.roll), pcs = Math.cos(C.pitch), pss = Math.sin(C.pitch);
      let best = -1, bestD = 34;
      for (const st2 of stars) {
        let [x, y, z] = st2.pos;
        [x, z] = [cr * x + sr * z, -sr * x + cr * z];
        x -= C.cx; y -= C.cy;
        [x, y] = [rc * x + rs * y, -rs * x + rc * y];
        [y, z] = [pcs * y + pss * z, -pss * y + pcs * z];
        const zz = z + 6.5;
        st2.nx = x / zz * focal / aspect; st2.ny = y / zz * focal; st2.z = zz;
        st2.sx = (st2.nx * .5 + .5) * innerWidth; st2.sy = (.5 - st2.ny * .5) * innerHeight;
        const dd = Math.hypot(st2.sx - ptr.x, st2.sy - ptr.y);
        if (st2.major && dd < bestD && !brush?.moved) { bestD = dd; best = st2.i; }
      }
      if (best !== hoverStar) {
        hoverStar = best;
        document.documentElement.classList.toggle('on-star', best >= 0);
        if (best >= 0) { const p = projects[best]; starLabel.innerHTML = `<b>${p.title}</b><span>${p.kind || ''}</span>`; }
        starLabel.classList.toggle('on', best >= 0);
      }
      if (hoverStar >= 0) { const h = stars[hoverStar]; starLabel.style.transform = `translate(${(h.sx + 22).toFixed(1)}px, ${(h.sy - 12).toFixed(1)}px)`; }
      stars.forEach(st2 => st2.hl = damp(st2.hl, st2.major && st2.i === hoverStar ? 1 : 0, 8, dt));

      // lines as thin quads, drawn in as they appear
      const lv = [], wpx = .55 * dpr;
      for (const e of edges) {
        if (e.p <= 0) continue;
        const A2 = stars[e.a], B2 = stars[e.b];
        const ax = A2.nx, ay = A2.ny, bx = ax + (B2.nx - ax) * e.p, by = ay + (B2.ny - ay) * e.p;
        const dxp = (bx - ax) * cv.width, dyp = (by - ay) * cv.height, l = Math.hypot(dxp, dyp) || 1;
        const ox = -dyp / l * wpx / cv.width, oy = dxp / l * wpx / cv.height;
        const al = .12 + .4 * Math.max(A2.hl, B2.hl);              // quiet until a connected star is hovered
        lv.push(ax + ox, ay + oy, al, ax - ox, ay - oy, al, bx + ox, by + oy, al, bx + ox, by + oy, al, ax - ox, ay - oy, al, bx - ox, by - oy, al);
      }
      gl.useProgram(lineProg); gl.uniform3fv(lineProg.u('orange'), ORANGE); gl.bindVertexArray(lineVAO);
      gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(lv), gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.TRIANGLES, 0, lv.length / 3);
      const sv = [];
      for (const st2 of stars) sv.push(st2.nx, st2.ny, st2.a * (st2.major ? .8 : .4) * (.6 + .25 * Math.sin(T * 1.7 + st2.tw)) * Math.min(1.1, 6.5 / st2.z), st2.hl, st2.major ? 1 : 0);
      gl.useProgram(starProg); gl.uniform1f(starProg.u('dpr'), dpr); gl.uniform3fv(starProg.u('orange'), ORANGE); gl.bindVertexArray(starVAO);
      gl.bindBuffer(gl.ARRAY_BUFFER, starBuf); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(sv), gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.POINTS, 0, stars.length);   // 5 floats per star
    }

    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(textProg); gl.bindVertexArray(quadVAO);
    gl.uniform2f(textProg.u('screen'), innerWidth, innerHeight);
    gl.uniform1f(textProg.u('focal'), 1400);
    gl.uniform1i(textProg.u('tex'), 0); useTex(2, reliefT.tex); gl.uniform1i(textProg.u('reliefTex'), 2); gl.uniform2f(textProg.u('res'), innerWidth, innerHeight);
    for (const t of texts) {
      if (!t.el.isConnected) continue;
      const r = t.el.getBoundingClientRect();
      if (r.width < 1 || r.bottom < -200 || r.top > innerHeight + 200) continue;
      const cs = getComputedStyle(t.el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      if (t.dirty || t.key !== `${Math.round(r.width)}x${Math.round(r.height)}`) raster(t, r);
      // blur and dim come from CSS custom properties, eased here
      const tb = parseFloat(cs.getPropertyValue('--scene-blur')) || 0, td = parseFloat(cs.getPropertyValue('--scene-dim') || 1);
      t.blur = damp(t.blur, tb * dpr, 6, dt); t.dim = damp(t.dim, isNaN(td) ? 1 : td, 6, dt);
      const tp = parseFloat(cs.getPropertyValue('--paint')) || 0;
      const ox = C.px * (2.2 - t.depth) * 16, oy = -C.py * (2.2 - t.depth) * 9;
      gl.uniform4f(textProg.u('rect'), r.left - t.pad, r.top - t.pad, t.cw, t.ch);
      gl.uniform2f(textProg.u('off'), still ? 0 : ox, still ? 0 : oy);
      gl.uniform2f(textProg.u('tilt'), still ? 0 : C.py * .035, still ? 0 : C.px * .055);
      gl.uniform2f(textProg.u('texel'), 1 / t.c2.width, 1 / t.c2.height);
      gl.uniform1f(textProg.u('blur'), t.blur); gl.uniform1f(textProg.u('dim'), t.dim); gl.uniform1f(textProg.u('gain'), 1.5); gl.uniform1f(textProg.u('paintAmt'), tp);
      const cr = t.clipEl ? t.clipEl.getBoundingClientRect() : null;
      const gm = 2 + t.blur / dpr * 1.5;   // let blurred halos spill past the mask
      if (cr) gl.uniform4f(textProg.u('clip'), cr.left - t.pad + ox, cr.top + oy - gm, cr.right + t.pad + ox, cr.bottom + oy + gm);
      else gl.uniform4f(textProg.u('clip'), -1e5, -1e5, 1e5, 1e5);
      useTex(0, t.tex);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    gl.disable(gl.BLEND);

    // ---- lens ----
    bindTarget(lensT); gl.useProgram(lensProg); useTex(0, sceneT.tex);
    gl.uniform1i(lensProg.u('scene'), 0); useTex(1, paintTex); gl.uniform1i(lensProg.u('paint'), 1);
    gl.uniform2f(lensProg.u('ptexel'), 1 / pc.width, 1 / pc.height); gl.uniform3fv(lensProg.u('orange'), ORANGE); gl.uniform1f(lensProg.u('paintOn'), paintLive ? 1 : 0);
    [['aspect', aspect], ['pull', L.pull], ['wave', L.wave], ['waveAmp', L.waveAmp], ['edge', L.edge], ['stir', L.stir], ['phase', L.phase]].forEach(([n, v]) => gl.uniform1f(lensProg.u(n), v));
    gl.uniform2f(lensProg.u('mouse'), L.mx, L.my);
    fullscreen();

    // ---- bloom ----
    const radii = [6, 10, 14, 18, 22];
    for (let i = 0; i < 5; i++) {
      bindTarget(mips[i]);
      gl.useProgram(i ? blurProg : brightProg);
      if (i === 0) { useTex(0, lensT.tex); gl.uniform1i(brightProg.u('src'), 0); gl.uniform1f(brightProg.u('threshold'), .2); }
      else { useTex(0, mips[i - 1].tex); gl.uniform1i(blurProg.u('src'), 0); gl.uniform2f(blurProg.u('dir'), 0, 0); gl.uniform1i(blurProg.u('radius'), 0); }
      fullscreen();
      gl.useProgram(blurProg); gl.uniform1i(blurProg.u('src'), 0); gl.uniform1i(blurProg.u('radius'), radii[i] >> 1);
      bindTarget(tmps[i]); useTex(0, mips[i].tex); gl.uniform2f(blurProg.u('dir'), 1 / mips[i].w, 0); fullscreen();
      bindTarget(mips[i]); useTex(0, tmps[i].tex); gl.uniform2f(blurProg.u('dir'), 0, 1 / mips[i].h); fullscreen();
    }

    // ---- finish ----
    bindTarget(null); gl.useProgram(finalProg);
    useTex(0, lensT.tex); gl.uniform1i(finalProg.u('lens'), 0);
    mips.forEach((m, i) => { useTex(i + 1, m.tex); gl.uniform1i(finalProg.u('b' + i), i + 1); });
    gl.uniform2f(finalProg.u('px'), 1 / cv.width, 1 / cv.height);
    gl.uniform1f(finalProg.u('strength'), .68); gl.uniform1f(finalProg.u('exposure'), 1.05);
    gl.uniform2f(finalProg.u('res'), innerWidth, innerHeight); useTex(6, reliefT.tex); gl.uniform1i(finalProg.u('reliefTex'), 6);
    fullscreen();

    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
})();
