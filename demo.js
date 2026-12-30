// A small live Flux in the page: smoke that pours from the pointer, swirls and fades.
// A light port of the same simulation Flux runs, WebGL Fluid Simulation by Pavel Dobryakov
// (MIT License, Copyright (c) 2017 Pavel Dobryakov): advection, curl and vorticity, a pressure
// solve, no bloom or rays. Plain JS, no libraries. Draws only while on screen, stirs itself
// gently when nobody is touching it, holds still when the reader asks for reduced motion, and
// leaves the still picture in place on a browser without WebGL.
//
// The page has two: plain smoke, and Topographic, the look Flux opens in. Topographic is the app's own
// Contour material, Vortex tool, Wisps source and air currents (Render/FluidShaders.metal and
// FluidWorld.swift), with the designer's own settings.
function fluxDemo(id, topo) {
  const canvas = document.getElementById(id);
  const figure = canvas && canvas.closest("figure");
  if (!canvas || !figure) return;
  const still = window.pageStill || matchMedia("(prefers-reduced-motion: reduce)");
  const caption = figure.querySelector("figcaption span"), was = caption.textContent;

  const opts = { alpha: false, depth: false, stencil: false, antialias: false, preserveDrawingBuffer: false };
  let gl = canvas.getContext("webgl2", opts);
  const isGL2 = !!gl;
  if (!gl) gl = canvas.getContext("webgl", opts) || canvas.getContext("experimental-webgl", opts);
  if (!gl) return; // the still picture stays

  // Half-float render targets with linear filtering, or nothing.
  let halfFloat, internal, format = gl.RGBA;
  if (isGL2) {
    if (!gl.getExtension("EXT_color_buffer_float") && !gl.getExtension("EXT_color_buffer_half_float")) return;
    halfFloat = gl.HALF_FLOAT; internal = gl.RGBA16F;
  } else {
    const ext = gl.getExtension("OES_texture_half_float");
    if (!ext || !gl.getExtension("OES_texture_half_float_linear")) return;
    halfFloat = ext.HALF_FLOAT_OES; internal = gl.RGBA;
  }

  const small = matchMedia("(max-width: 45rem)").matches;
  const P = topo
    ? { sim: 160, dye: small ? 512 : 768, densityFade: 0.212, velocityFade: 1.143, pressure: 0.73, iterations: 24, curl: 4, radius: 0.16, force: 3000, turbulence: 0.182, rise: 0.0245 }
    : { sim: 128, dye: 512, densityFade: 1.0, velocityFade: 0.2, pressure: 0.8, iterations: 20, curl: 30, radius: 0.25, force: 6000 };
  const INK = [22 / 255, 22 / 255, 20 / 255]; // #161614, the band the smoke sits on

  // ---- shaders (GLSL ES 1.00 runs in both WebGL versions) ----
  const VERT = `precision highp float;
    attribute vec2 aPosition; varying vec2 vUv, vL, vR, vT, vB; uniform vec2 texelSize;
    void main () { vUv = aPosition * .5 + .5;
      vL = vUv - vec2(texelSize.x, 0.); vR = vUv + vec2(texelSize.x, 0.);
      vT = vUv + vec2(0., texelSize.y); vB = vUv - vec2(0., texelSize.y);
      gl_Position = vec4(aPosition, 0., 1.); }`;
  const FRAG = {
    clear: `precision mediump float; varying highp vec2 vUv; uniform sampler2D uTexture; uniform float value;
      void main () { gl_FragColor = value * texture2D(uTexture, vUv); }`,
    splat: `precision highp float; varying vec2 vUv; uniform sampler2D uTarget; uniform float aspectRatio, radius; uniform vec3 color; uniform vec2 point;
      void main () { vec2 p = vUv - point; p.x *= aspectRatio; vec3 s = exp(-dot(p, p) / radius) * color;
        gl_FragColor = vec4(texture2D(uTarget, vUv).xyz + s, 1.); }`,
    advect: `precision highp float; varying vec2 vUv; uniform sampler2D uVelocity, uSource; uniform vec2 texelSize; uniform float dt, dissipation;
      void main () { vec2 coord = vUv - dt * texture2D(uVelocity, vUv).xy * texelSize;
        gl_FragColor = texture2D(uSource, coord) / (1. + dissipation * dt); }`,
    divergence: `precision mediump float; varying highp vec2 vUv, vL, vR, vT, vB; uniform sampler2D uVelocity;
      void main () { float L = texture2D(uVelocity, vL).x, R = texture2D(uVelocity, vR).x, T = texture2D(uVelocity, vT).y, B = texture2D(uVelocity, vB).y;
        vec2 C = texture2D(uVelocity, vUv).xy;
        if (vL.x < 0.) L = -C.x; if (vR.x > 1.) R = -C.x; if (vT.y > 1.) T = -C.y; if (vB.y < 0.) B = -C.y;
        gl_FragColor = vec4(.5 * (R - L + T - B), 0., 0., 1.); }`,
    curl: `precision mediump float; varying highp vec2 vUv, vL, vR, vT, vB; uniform sampler2D uVelocity;
      void main () { float L = texture2D(uVelocity, vL).y, R = texture2D(uVelocity, vR).y, T = texture2D(uVelocity, vT).x, B = texture2D(uVelocity, vB).x;
        gl_FragColor = vec4(.5 * (R - L - T + B), 0., 0., 1.); }`,
    vorticity: `precision highp float; varying vec2 vUv, vL, vR, vT, vB; uniform sampler2D uVelocity, uCurl; uniform float curl, dt;
      void main () { float L = texture2D(uCurl, vL).x, R = texture2D(uCurl, vR).x, T = texture2D(uCurl, vT).x, B = texture2D(uCurl, vB).x, C = texture2D(uCurl, vUv).x;
        vec2 f = .5 * vec2(abs(T) - abs(B), abs(R) - abs(L)); f /= length(f) + .0001; f *= curl * C; f.y *= -1.;
        vec2 v = texture2D(uVelocity, vUv).xy + f * dt; gl_FragColor = vec4(clamp(v, -1000., 1000.), 0., 1.); }`,
    pressure: `precision mediump float; varying highp vec2 vUv, vL, vR, vT, vB; uniform sampler2D uPressure, uDivergence;
      void main () { float L = texture2D(uPressure, vL).x, R = texture2D(uPressure, vR).x, T = texture2D(uPressure, vT).x, B = texture2D(uPressure, vB).x;
        gl_FragColor = vec4((L + R + B + T - texture2D(uDivergence, vUv).x) * .25, 0., 0., 1.); }`,
    gradient: `precision mediump float; varying highp vec2 vUv, vL, vR, vT, vB; uniform sampler2D uPressure, uVelocity;
      void main () { float L = texture2D(uPressure, vL).x, R = texture2D(uPressure, vR).x, T = texture2D(uPressure, vT).x, B = texture2D(uPressure, vB).x;
        gl_FragColor = vec4(texture2D(uVelocity, vUv).xy - vec2(R - L, T - B), 0., 1.); }`,
    // The dye is light over the ink: Flux's own alpha, max(r, g, b), composited here.
    display: `precision highp float; varying vec2 vUv; uniform sampler2D uTexture; uniform vec3 ink;
      void main () { vec3 c = texture2D(uTexture, vUv).rgb; float a = clamp(max(c.r, max(c.g, c.b)), 0., 1.);
        gl_FragColor = vec4(min(c + ink * (1. - a), 1.), 1.); }`,
  };

  if (topo) {
    // A whirl about the point: Flux's Vortex tool (kSplat, mode 2).
    FRAG.whirl = `precision highp float; varying vec2 vUv; uniform sampler2D uTarget; uniform float aspectRatio, radius, strength; uniform vec2 point;
      void main () { vec2 d = vUv - point; d.x *= aspectRatio;
        gl_FragColor = vec4(texture2D(uTarget, vUv).xy + strength * vec2(-d.y, d.x) * exp(-dot(d, d) / radius) / sqrt(radius), 0., 1.); }`;
    // The air: smoke lifts a little, and slow eddies turn it (kCurrents).
    FRAG.currents = `precision highp float; varying vec2 vUv; uniform sampler2D uVelocity, uDye; uniform float rise, turbulence, time, dt, aspectRatio, height;
      vec2 hash (vec2 p) { p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3))); return -1. + 2. * fract(sin(p) * 43758.5453123); }
      float noise (vec2 p) { vec2 i = floor(p), f = fract(p), u = f * f * (3. - 2. * f);
        return mix(mix(dot(hash(i), f), dot(hash(i + vec2(1., 0.)), f - vec2(1., 0.)), u.x),
                   mix(dot(hash(i + vec2(0., 1.)), f - vec2(0., 1.)), dot(hash(i + vec2(1., 1.)), f - vec2(1., 1.)), u.x), u.y); }
      float potential (vec2 q) { return noise(q + vec2(0., time * .11)) + .5 * noise(q * 2.1 + vec2(time * .07, 3.7)); }
      void main () { vec2 v = texture2D(uVelocity, vUv).xy; vec3 c = texture2D(uDye, vUv).rgb;
        v.y += rise * .9 * clamp(max(c.r, max(c.g, c.b)) * 12., 0., 1.) * height * dt;
        vec2 q = vec2(vUv.x * aspectRatio, vUv.y) * 3.; float e = .02;
        vec2 k = vec2(potential(q + vec2(0., e)) - potential(q - vec2(0., e)), potential(q - vec2(e, 0.)) - potential(q + vec2(e, 0.))) / (2. * e);
        gl_FragColor = vec4(v + turbulence * .35 * k * height * dt, 0., 1.); }`;
    // The page's grid is a small piece of a desktop's, so the density is evened out before it's drawn
    // (and the curl above is calmer than the app's 37): lines follow the smoke, not the grid.
    FRAG.soften = `precision highp float; varying vec2 vUv, vL, vR, vT, vB; uniform sampler2D uTexture; uniform vec2 texelSize;
      void main () { vec2 d = texelSize * .7071;
        gl_FragColor = texture2D(uTexture, vUv) * .2 + .12 * (texture2D(uTexture, vL) + texture2D(uTexture, vR) + texture2D(uTexture, vT) + texture2D(uTexture, vB))
          + .08 * (texture2D(uTexture, vUv + d) + texture2D(uTexture, vUv - d) + texture2D(uTexture, vUv + vec2(d.x, -d.y)) + texture2D(uTexture, vUv + vec2(-d.x, d.y))); }`;
    // Contour: a line wherever the smoke's density crosses a level, like a map's (fDisplay, material 3).
    // The slope is taken from the pixels beside this one, so it needs no derivatives extension.
    FRAG.display = `precision highp float; varying vec2 vUv; uniform sampler2D uTexture; uniform vec3 ink; uniform vec2 pixel; uniform float levels, brightness, opacity, halfWidth;
      float top (vec3 c) { return max(c.r, max(c.g, c.b)); }
      float height (vec2 uv) { return sqrt(clamp(top(texture2D(uTexture, uv).rgb) * 2.5, 0., 1.)) * levels; }
      void main () { vec3 raw = texture2D(uTexture, vUv).rgb; float m = top(raw); vec3 hue = raw / max(m, 1e-5);
        float h = height(vUv);
        float fw = max(.5 * (abs(height(vUv + vec2(pixel.x, 0.)) - height(vUv - vec2(pixel.x, 0.))) + abs(height(vUv + vec2(0., pixel.y)) - height(vUv - vec2(0., pixel.y)))), 1e-4);
        float f = fract(h), px = min(f, 1. - f) / fw;
        float line = (1. - clamp(px - halfWidth, 0., 1.)) * step(.02, m);
        line *= clamp((1. / fw - 2.5) / 2.5, 0., 1.);
        vec3 c = hue * line * 1.25 * brightness; float a = clamp(top(c), 0., 1.) * opacity;
        gl_FragColor = vec4(min(c + ink * (1. - a), 1.), 1.); }`;
  }

  function shader(type, src) {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null;
  }
  const vs = shader(gl.VERTEX_SHADER, VERT);
  const programs = {};
  for (const [name, src] of Object.entries(FRAG)) {
    const fs = shader(gl.FRAGMENT_SHADER, src);
    if (!vs || !fs) return;
    const p = gl.createProgram();
    gl.attachShader(p, vs); gl.attachShader(p, fs); gl.bindAttribLocation(p, 0, "aPosition"); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) return;
    const u = {};
    for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i < n; i++) {
      const info = gl.getActiveUniform(p, i); u[info.name] = gl.getUniformLocation(p, info.name);
    }
    programs[name] = { p, u };
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 1, 1, 1, 1, -1]), gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 0, 2, 3]), gl.STATIC_DRAW);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.enableVertexAttribArray(0);

  function blit(target) {
    if (target) { gl.viewport(0, 0, target.w, target.h); gl.bindFramebuffer(gl.FRAMEBUFFER, target.fb); }
    else { gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight); gl.bindFramebuffer(gl.FRAMEBUFFER, null); }
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
  }
  function use(name) { const pr = programs[name]; gl.useProgram(pr.p); return pr.u; }

  function target(w, h) {
    gl.activeTexture(gl.TEXTURE0);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, halfFloat, null);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.viewport(0, 0, w, h); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    return ok ? { tex, fb, w, h, tx: 1 / w, ty: 1 / h, bind(unit) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); return unit; } } : null;
  }
  function double(w, h) {
    const a = target(w, h), b = target(w, h);
    if (!a || !b) return null;
    return { read: a, write: b, w, h, tx: a.tx, ty: a.ty, swap() { [this.read, this.write] = [this.write, this.read]; } };
  }
  function free(t) { if (!t) return; for (const x of t.read ? [t.read, t.write] : [t]) { gl.deleteTexture(x.tex); gl.deleteFramebuffer(x.fb); } }

  function resolution(r) {
    let a = gl.drawingBufferWidth / gl.drawingBufferHeight; if (a < 1) a = 1 / a;
    const lo = Math.round(r), hi = Math.round(r * a);
    return gl.drawingBufferWidth > gl.drawingBufferHeight ? [hi, lo] : [lo, hi];
  }

  let soft, dye, velocity, divergence, curl, pressure, simKey = "", rebuilt = false;
  function buffers() {
    const [sw, sh] = resolution(P.sim), [dw, dh] = resolution(P.dye);
    const key = `${sw}x${sh}/${dw}x${dh}`;
    if (key === simKey) return true;
    simKey = key; rebuilt = true;
    [soft, dye, velocity, divergence, curl, pressure].forEach(free);
    if (topo) soft = double(dw, dh);
    dye = double(dw, dh); velocity = double(sw, sh); divergence = target(sw, sh); curl = target(sw, sh); pressure = double(sw, sh);
    return !!(dye && velocity && divergence && curl && pressure);
  }

  // ---- the simulation, one step at a time ----
  let clock = Math.random() * 500;
  function step(dt) {
    let u = use("curl");
    gl.uniform2f(u.texelSize, velocity.tx, velocity.ty); gl.uniform1i(u.uVelocity, velocity.read.bind(0)); blit(curl);

    u = use("vorticity");
    gl.uniform2f(u.texelSize, velocity.tx, velocity.ty);
    gl.uniform1i(u.uVelocity, velocity.read.bind(0)); gl.uniform1i(u.uCurl, curl.bind(1));
    gl.uniform1f(u.curl, P.curl); gl.uniform1f(u.dt, dt); blit(velocity.write); velocity.swap();

    if (topo) {
      clock += dt;
      u = use("currents");
      gl.uniform1i(u.uVelocity, velocity.read.bind(0)); gl.uniform1i(u.uDye, dye.read.bind(1));
      gl.uniform1f(u.rise, P.rise); gl.uniform1f(u.turbulence, P.turbulence); gl.uniform1f(u.time, clock); gl.uniform1f(u.dt, dt);
      gl.uniform1f(u.aspectRatio, velocity.w / velocity.h); gl.uniform1f(u.height, velocity.h); blit(velocity.write); velocity.swap();
    }

    u = use("divergence");
    gl.uniform2f(u.texelSize, velocity.tx, velocity.ty); gl.uniform1i(u.uVelocity, velocity.read.bind(0)); blit(divergence);

    u = use("clear");
    gl.uniform1i(u.uTexture, pressure.read.bind(0)); gl.uniform1f(u.value, P.pressure); blit(pressure.write); pressure.swap();

    u = use("pressure");
    gl.uniform2f(u.texelSize, velocity.tx, velocity.ty); gl.uniform1i(u.uDivergence, divergence.bind(0));
    for (let i = 0; i < P.iterations; i++) { gl.uniform1i(u.uPressure, pressure.read.bind(1)); blit(pressure.write); pressure.swap(); }

    u = use("gradient");
    gl.uniform2f(u.texelSize, velocity.tx, velocity.ty);
    gl.uniform1i(u.uPressure, pressure.read.bind(0)); gl.uniform1i(u.uVelocity, velocity.read.bind(1)); blit(velocity.write); velocity.swap();

    u = use("advect");
    gl.uniform2f(u.texelSize, velocity.tx, velocity.ty);
    const v = velocity.read.bind(0);
    gl.uniform1i(u.uVelocity, v); gl.uniform1i(u.uSource, v);
    gl.uniform1f(u.dt, dt); gl.uniform1f(u.dissipation, P.velocityFade); blit(velocity.write); velocity.swap();

    gl.uniform1i(u.uVelocity, velocity.read.bind(0)); gl.uniform1i(u.uSource, dye.read.bind(1));
    gl.uniform1f(u.dissipation, P.densityFade); blit(dye.write); dye.swap();
  }

  function render() {
    let from = dye.read;
    if (topo && soft) {
      const k = use("soften");
      for (const r of [1.5, 2.5, 3.5]) {
        gl.uniform2f(k.texelSize, dye.tx * r, dye.ty * r); gl.uniform1i(k.uTexture, from.bind(0)); blit(soft.write); soft.swap(); from = soft.read;
      }
    }
    const u = use("display");
    gl.uniform1i(u.uTexture, from.bind(0)); gl.uniform3f(u.ink, INK[0], INK[1], INK[2]);
    if (topo) {
      gl.uniform2f(u.pixel, 1 / canvas.width, 1 / canvas.height); gl.uniform1f(u.levels, 4 + 18 * 0.765);
      gl.uniform1f(u.brightness, 0.593); gl.uniform1f(u.opacity, 0.862); gl.uniform1f(u.halfWidth, 0.5);
    }
    blit(null);
  }

  function splat(x, y, dx, dy, color) {
    const aspect = canvas.width / canvas.height;
    let u = use("splat");
    gl.uniform1i(u.uTarget, velocity.read.bind(0)); gl.uniform1f(u.aspectRatio, aspect);
    gl.uniform2f(u.point, x, y); gl.uniform3f(u.color, dx, dy, 0);
    gl.uniform1f(u.radius, (P.radius / 100) * (aspect > 1 ? aspect : 1));
    blit(velocity.write); velocity.swap();
    gl.uniform1i(u.uTarget, dye.read.bind(0)); gl.uniform3f(u.color, color[0], color[1], color[2]);
    blit(dye.write); dye.swap();
  }

  function whirl(x, y, strength) {
    const aspect = canvas.width / canvas.height, u = use("whirl");
    gl.uniform1i(u.uTarget, velocity.read.bind(0)); gl.uniform1f(u.aspectRatio, aspect); gl.uniform2f(u.point, x, y);
    gl.uniform1f(u.strength, strength / 0.43); gl.uniform1f(u.radius, (P.radius / 100) * (aspect > 1 ? aspect : 1) * 1.8);
    blit(velocity.write); velocity.swap();
  }

  // Topographic's three colors, shuffled.
  const PALETTE = [[1, 0.951, 0.324], [0, 0.703, 0.96], [0.98, 0.547, 0.192]];
  const pick = () => PALETTE[Math.floor(Math.random() * 3)];

  // Colors drift around the wheel like Flux's Random hues; scaled down, since a splat adds up.
  let hue = Math.random();
  function color(k = 0.15) {
    if (topo) return pick().map((c) => c * 0.079 * (k / 0.15));
    hue = (hue + 0.002) % 1;
    const h = hue * 6, i = Math.floor(h), f = h - i, q = 1 - f;
    const rgb = [[1, f, 0], [q, 1, 0], [0, 1, f], [0, q, 1], [f, 0, 1], [1, 0, q]][i % 6];
    return rgb.map((c) => c * k);
  }
  function burst(n) {
    if (topo) {
      // Open on a landscape already drawn: soft hills, turned a little, then the air takes over.
      const wide = canvas.width / canvas.height, count = Math.max(5, Math.round(wide * 5)), keep = P.radius;
      for (let i = 0; i < count; i++) {
        P.radius = keep * (3 + Math.random() * 7);
        const x = (i + 0.2 + Math.random() * 0.6) / count, y = 0.15 + Math.random() * 0.7;
        splat(x, y, 0, 0, pick().map((c) => c * (0.1 + Math.random() * 0.16))); whirl(x, y, (Math.random() < 0.5 ? -1 : 1) * 25);
      }
      P.radius = keep;
      for (let i = 0; i < 70; i++) step(1 / 60);
      return;
    }
    for (let i = 0; i < n; i++) {
      hue = Math.random();
      const a = Math.random() * Math.PI * 2;
      splat(0.25 + Math.random() * 0.5, 0.25 + Math.random() * 0.5, Math.cos(a) * 900, Math.sin(a) * 900, color(1.2));
    }
  }

  // ---- sizing, pointer, stirring, pausing ----
  function size() {
    const r = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    if (!buffers()) { fail(); return false; }
    // New buffers start empty: seed them, unless a held picture is about to be made.
    if (rebuilt && !still.matches) { rebuilt = false; burst(5); }
    return true;
  }

  const pointer = { x: 0, y: 0, moved: false, last: -1e9, down: false };
  function local(e) {
    const r = canvas.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, 1 - (e.clientY - r.top) / r.height];
  }
  function move(e) {
    if (still.matches) return;
    const [x, y] = local(e);
    if (pointer.last > 0 && performance.now() - pointer.last < 200) {
      const aspect = canvas.width / canvas.height;
      let dx = x - pointer.x, dy = y - pointer.y;
      if (aspect < 1) dx *= aspect; if (aspect > 1) dy /= aspect;
      if (Math.abs(dx) + Math.abs(dy) > 0) {
        if (topo) {
          // Vortex: a left turn spins one way, a right turn the other; a straight run keeps the last.
          const turn = lastTurn[0] * dy - lastTurn[1] * dx; if (Math.abs(turn) > 1e-9) spin = turn > 0 ? 1 : -1; lastTurn = [dx, dy];
          const speed = Math.hypot(dx, dy), calm = 0.29 + 0.71 * Math.min(speed / 0.01, 1); // Flare Damping
          queue.push([x, y, dx * P.force * 0.35, dy * P.force * 0.35, color(0.15 * calm), Math.min(speed * P.force * 2.4, 160) * spin]);
        } else queue.push([x, y, dx * P.force, dy * P.force, color()]);
      }
    }
    pointer.x = x; pointer.y = y; pointer.last = performance.now();
    start();
  }
  const queue = [];
  let lastTurn = [0, 0], spin = 1;
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerdown", (e) => {
    if (still.matches) return;
    const [x, y] = local(e); pointer.x = x; pointer.y = y; pointer.last = performance.now();
    hue = Math.random(); queue.push([x, y, 0, 0, color(0.9)]); start();
  });

  // Nobody touching it: a slow figure-eight, as Flux's own settings preview stirs itself.
  let stirT = 0, stirPrev = null;
  // Topographic is fed by Wisps instead: three wanderers on slow paths of their own, always there.
  const wisps = topo ? [[0.31, 0.47, 0], [0.23, 0.37, 2.4], [0.41, 0.29, 4.1]].map((w) => ({ w, c: pick().slice(), to: pick(), last: null })) : [];
  function wander(dt) {
    if (Math.random() < dt * 10 / 3) wisps[Math.floor(Math.random() * 3)].to = pick();
    for (const o of wisps) {
      const [a, b, p] = o.w, x = 0.5 + 0.42 * Math.sin(clock * a + p), y = 0.5 + 0.36 * Math.sin(clock * b + p * 1.7);
      const ease = 1 - Math.exp(-dt / 0.9); o.c = o.c.map((v, i) => v + (o.to[i] - v) * ease);
      if (o.last) splat(x, y, (x - o.last[0]) * P.force, (y - o.last[1]) * P.force, o.c.map((v) => v * 0.079 * 0.25 * 0.31 * WISP));
      o.last = [x, y];
    }
  }
  const WISP = 1.6; // the page is a small piece of a desktop, crossed sooner
  function stir(dt) {
    if (topo) { wander(dt); return; }
    if (performance.now() - pointer.last < 3000) { stirPrev = null; return; }
    stirT += dt;
    const x = 0.5 + 0.3 * Math.sin(stirT * 0.55), y = 0.5 + 0.22 * Math.sin(stirT * 1.1);
    if (stirPrev) splat(x, y, (x - stirPrev[0]) * 3500, (y - stirPrev[1]) * 3500, color(0.06));
    stirPrev = [x, y];
  }

  let visible = true, frame = 0, last = 0, failed = false;
  function loop(now) {
    frame = 0;
    if (failed) return;
    const dt = Math.min((now - (last || now)) / 1000, 1 / 60) || 1 / 60;
    last = now;
    if (!size()) return;
    while (queue.length) { const q = queue.shift(); splat(...q); if (q[5]) whirl(q[0], q[1], q[5]); }
    stir(dt);
    step(dt);
    render();
    if (visible && !still.matches) frame = requestAnimationFrame(loop);
  }
  function start() { if (!frame && visible && !still.matches && !failed) { last = 0; frame = requestAnimationFrame(loop); } }

  // Reduced motion: let the opening burst settle into a still picture of real smoke, then stop.
  function hold() {
    if (!size()) return;
    queue.length = 0;
    if (rebuilt) { rebuilt = false; burst(5); for (let i = 0; i < 20; i++) step(1 / 60); }
    render();
  }

  function fail() {
    failed = true;
    if (frame) cancelAnimationFrame(frame);
    canvas.hidden = true; figure.classList.remove("live"); caption.textContent = was;
  }
  canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); fail(); });

  function caption_() {
    if (failed) return;
    caption.textContent = still.held ? (topo ? "Topographic, paused." : "Smoke, paused.") : topo
      ? (still.matches ? "Topographic, from the same simulation, held still while your device asks for reduced motion." : "Try it: move through the lines, or drag a finger across them.")
      : still.matches ? "Smoke from the same simulation, held still while your device asks for reduced motion."
      : "Try it: move your pointer through the dark, or drag a finger across it.";
  }

  // It works: swap the still picture for the live one.
  canvas.hidden = false;
  figure.classList.add("live");
  caption_();
  new IntersectionObserver(([en]) => { visible = en.isIntersecting; if (visible) start(); }).observe(canvas);
  new ResizeObserver(() => { if (failed) return; if (still.matches) hold(); else { size(); start(); } }).observe(canvas);
  still.addEventListener("change", () => { caption_(); if (still.matches) hold(); else start(); });
  if (still.matches) hold(); else start();
}
fluxDemo("flux-topo", true);
fluxDemo("flux-demo", false);
