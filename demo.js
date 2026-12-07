// A small live Flux in the page: smoke that pours from the pointer, swirls and fades.
// A light port of the same simulation Flux runs, WebGL Fluid Simulation by Pavel Dobryakov
// (MIT License, Copyright (c) 2017 Pavel Dobryakov): advection, curl and vorticity, a pressure
// solve, no bloom or rays. Plain JS, no libraries. Draws only while on screen, stirs itself
// gently when nobody is touching it, holds still when the reader asks for reduced motion, and
// leaves the still picture in place on a browser without WebGL.
(() => {
  const canvas = document.getElementById("flux-demo");
  const figure = canvas && canvas.closest("figure");
  if (!canvas || !figure) return;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const caption = figure.querySelector("figcaption");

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

  const P = { sim: 128, dye: 512, densityFade: 1.0, velocityFade: 0.2, pressure: 0.8, iterations: 20, curl: 30, radius: 0.25, force: 6000 };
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

  let dye, velocity, divergence, curl, pressure, simKey = "", rebuilt = false;
  function buffers() {
    const [sw, sh] = resolution(P.sim), [dw, dh] = resolution(P.dye);
    const key = `${sw}x${sh}/${dw}x${dh}`;
    if (key === simKey) return true;
    simKey = key; rebuilt = true;
    [dye, velocity, divergence, curl, pressure].forEach(free);
    dye = double(dw, dh); velocity = double(sw, sh); divergence = target(sw, sh); curl = target(sw, sh); pressure = double(sw, sh);
    return !!(dye && velocity && divergence && curl && pressure);
  }

  // ---- the simulation, one step at a time ----
  function step(dt) {
    let u = use("curl");
    gl.uniform2f(u.texelSize, velocity.tx, velocity.ty); gl.uniform1i(u.uVelocity, velocity.read.bind(0)); blit(curl);

    u = use("vorticity");
    gl.uniform2f(u.texelSize, velocity.tx, velocity.ty);
    gl.uniform1i(u.uVelocity, velocity.read.bind(0)); gl.uniform1i(u.uCurl, curl.bind(1));
    gl.uniform1f(u.curl, P.curl); gl.uniform1f(u.dt, dt); blit(velocity.write); velocity.swap();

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
    const u = use("display");
    gl.uniform1i(u.uTexture, dye.read.bind(0)); gl.uniform3f(u.ink, INK[0], INK[1], INK[2]); blit(null);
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

  // Colors drift around the wheel like Flux's Random hues; scaled down, since a splat adds up.
  let hue = Math.random();
  function color(k = 0.15) {
    hue = (hue + 0.002) % 1;
    const h = hue * 6, i = Math.floor(h), f = h - i, q = 1 - f;
    const rgb = [[1, f, 0], [q, 1, 0], [0, 1, f], [0, q, 1], [f, 0, 1], [1, 0, q]][i % 6];
    return rgb.map((c) => c * k);
  }
  function burst(n) {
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
      if (Math.abs(dx) + Math.abs(dy) > 0) queue.push([x, y, dx * P.force, dy * P.force, color()]);
    }
    pointer.x = x; pointer.y = y; pointer.last = performance.now();
    start();
  }
  const queue = [];
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerdown", (e) => {
    if (still.matches) return;
    const [x, y] = local(e); pointer.x = x; pointer.y = y; pointer.last = performance.now();
    hue = Math.random(); queue.push([x, y, 0, 0, color(0.9)]); start();
  });

  // Nobody touching it: a slow figure-eight, as Flux's own settings preview stirs itself.
  let stirT = 0, stirPrev = null;
  function stir(dt) {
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
    while (queue.length) splat(...queue.shift());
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
    canvas.hidden = true; figure.classList.remove("live");
  }
  canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); fail(); });

  function caption_() {
    caption.textContent = still.matches
      ? "Smoke from the same simulation, held still while your device asks for reduced motion."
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
})();
