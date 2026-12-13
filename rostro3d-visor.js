/**
 * FaceOverlay — rostro3d-visor.js
 *
 * Visor 3D mínimo con WebGL, sin librerías. Muestra la misma malla que se exporta.
 * Arrastrar gira, pellizcar o usar la rueda acerca. Flechas del teclado: girar.
 */

const VS = `
attribute vec3 p; attribute vec3 n; attribute vec2 u; attribute vec4 t;
uniform mat3 R; uniform float zoom; uniform vec2 aspect;
varying vec3 vn; varying vec2 vu; varying vec3 vt; varying vec3 vb; varying vec3 vq;
void main() {
  vec3 q = R * p;
  vn = R * n; vt = R * t.xyz; vb = cross(vn, vt) * t.w; vu = u; vq = q;
  float w = 1.0 - q.z / 4.5;
  gl_Position = vec4(q.xy * zoom * aspect, -q.z * 0.2 * w, w);
}`;

// Piel: luz principal envolvente (la sombra no es negra), relleno frío, contraluz suave y brillo.
const FS = `
precision mediump float;
varying vec3 vn; varying vec2 vu; varying vec3 vt; varying vec3 vb; varying vec3 vq;
uniform sampler2D tex; uniform sampler2D bump; uniform float relief;
void main() {
  vec3 n = normalize(gl_FrontFacing ? vn : -vn);
  vec3 key = normalize(vec3(-0.45, 0.55, 0.7));
  float d = 0.28 + 0.62 * max(dot(n, key), 0.0) + 0.18 * max(dot(n, normalize(vec3(0.8, -0.1, 0.4))), 0.0);
  vec3 m = texture2D(bump, vu).xyz * 2.0 - 1.0;
  vec3 s = normalize(vt * m.x + vb * m.y + n * m.z);
  vec3 v = normalize(vec3(0.0, 0.0, 4.5) - vq);
  float wrap = max((dot(s, key) + 0.45) / 1.45, 0.0);
  vec3 light = vec3(0.50, 0.50, 0.53) + vec3(0.62, 0.58, 0.54) * wrap + vec3(0.07, 0.08, 0.10) * max(dot(s, normalize(vec3(0.8, 0.0, 0.5))), 0.0);
  float spec = pow(max(dot(s, normalize(key + v)), 0.0), 22.0) * 0.10 + pow(1.0 - max(dot(s, v), 0.0), 4.0) * 0.05;
  vec3 c = mix(texture2D(tex, vu).rgb * light + spec, vec3(0.80, 0.78, 0.75) * d, relief);
  gl_FragColor = vec4(gl_FrontFacing ? c : c * 0.35, 1.0);
}`;

export class FaceViewer {
  constructor(canvas) {
    this.canvas = canvas;
    this.yaw = 0; this.pitch = 0; this.zoom = 1; this.relief = 0;
    this.auto = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.gl = null;
    this.raf = 0;
    this.pointers = new Map();
    this.abort = new AbortController();
    const on = (t, f, o = {}) => canvas.addEventListener(t, f, { signal: this.abort.signal, ...o });
    on('pointerdown', (e) => { this.auto = false; canvas.setPointerCapture(e.pointerId); this.pointers.set(e.pointerId, [e.clientX, e.clientY]); });
    on('pointermove', (e) => {
      const prev = this.pointers.get(e.pointerId);
      if (!prev) return;
      if (this.pointers.size === 2) {
        const other = Array.from(this.pointers.entries()).find(([id]) => id !== e.pointerId)[1];
        const before = Math.hypot(prev[0] - other[0], prev[1] - other[1]) || 1;
        this.setZoom(this.zoom * Math.hypot(e.clientX - other[0], e.clientY - other[1]) / before);
      } else {
        this.turn((e.clientX - prev[0]) * 0.01, (e.clientY - prev[1]) * 0.01);
      }
      this.pointers.set(e.pointerId, [e.clientX, e.clientY]);
      this.draw();
    });
    const up = (e) => this.pointers.delete(e.pointerId);
    on('pointerup', up); on('pointercancel', up);
    on('wheel', (e) => { e.preventDefault(); this.setZoom(this.zoom * Math.exp(-e.deltaY * 0.001)); this.draw(); }, { passive: false });
    on('keydown', (e) => {
      const d = { ArrowLeft: [-0.12, 0], ArrowRight: [0.12, 0], ArrowUp: [0, -0.12], ArrowDown: [0, 0.12] }[e.key];
      if (!d) return;
      e.preventDefault(); this.auto = false; this.turn(...d); this.draw();
    });
    on('webglcontextlost', (e) => { e.preventDefault(); this.gl = null; });
    if (typeof ResizeObserver === 'function') { this.ro = new ResizeObserver(() => this.draw()); this.ro.observe(canvas); }
  }

  turn(dy, dp) {
    this.yaw = Math.max(-1.5, Math.min(1.5, this.yaw + dy));
    this.pitch = Math.max(-1.2, Math.min(1.2, this.pitch + dp));
  }

  setZoom(z) { this.zoom = Math.max(0.5, Math.min(4, z)); }

  /** Carga la malla. Devuelve false si el navegador no tiene WebGL. */
  load({ positions, normals, tangents, uvs, faces, image, reliefImage }) {
    const gl = this.canvas.getContext('webgl', { antialias: true, alpha: true, preserveDrawingBuffer: false });
    if (!gl) return false;
    this.gl = gl;
    const compile = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const pr = gl.createProgram();
    gl.attachShader(pr, compile(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, compile(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr));
    gl.useProgram(pr);
    // Centra la cara y la escala a una caja de ±1.
    const lo = [1e9, 1e9, 1e9]; const hi = [-1e9, -1e9, -1e9];
    positions.forEach((v, i) => { lo[i % 3] = Math.min(lo[i % 3], v); hi[i % 3] = Math.max(hi[i % 3], v); });
    const k = 2 / Math.max(hi[0] - lo[0], hi[1] - lo[1]);
    const P = Float32Array.from(positions, (v, i) => (v - (lo[i % 3] + hi[i % 3]) / 2) * k);
    for (const [name, data, size] of [['p', P, 3], ['n', normals, 3], ['u', uvs, 2], ['t', tangents, 4]]) {
      const loc = gl.getAttribLocation(pr, name);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, Uint16Array.from(faces), gl.STATIC_DRAW);
    this.count = faces.length;
    const soft = gl.getExtension('EXT_texture_filter_anisotropic'); // más nitidez en las mejillas vistas de lado
    [['tex', image], ['bump', reliefImage]].forEach(([name, img], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      if (soft) gl.texParameterf(gl.TEXTURE_2D, soft.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(soft.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
      gl.uniform1i(gl.getUniformLocation(pr, name), unit);
    });    this.loc = Object.fromEntries(['R', 'zoom', 'aspect', 'relief'].map((n) => [n, gl.getUniformLocation(pr, n)]));
    gl.enable(gl.DEPTH_TEST);
    const t0 = performance.now();
    const spin = (t) => {
      if (!this.gl || this.abort.signal.aborted || !this.auto) return;
      this.yaw = 0.6 * Math.sin((t - t0) / 1400);
      this.draw();
      this.raf = requestAnimationFrame(spin);
    };
    if (this.auto) this.raf = requestAnimationFrame(spin); else this.draw();
    return true;
  }

  draw() {
    const { gl, canvas } = this;
    if (!gl || !this.count) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(canvas.clientWidth * dpr) || 300; const h = Math.round(canvas.clientHeight * dpr) || 300;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const cy = Math.cos(this.yaw); const sy = Math.sin(this.yaw); const cp = Math.cos(this.pitch); const sp = Math.sin(this.pitch);
    // Rx(pitch) · Ry(yaw), por columnas
    gl.uniformMatrix3fv(this.loc.R, false, [cy, sp * sy, -cp * sy, 0, cp, sp, sy, -sp * cy, cp * cy]);
    gl.uniform1f(this.loc.zoom, 0.85 * this.zoom);
    gl.uniform2f(this.loc.aspect, w > h ? h / w : 1, w > h ? 1 : w / h);
    gl.uniform1f(this.loc.relief, this.relief);
    gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_SHORT, 0);
  }

  setRelief(on) { this.relief = on ? 1 : 0; this.draw(); }

  front() { this.auto = false; this.yaw = 0; this.pitch = 0; this.zoom = 1; this.draw(); }

  destroy() {
    this.auto = false;
    cancelAnimationFrame(this.raf);
    this.abort.abort();
    if (this.ro) this.ro.disconnect();
    const ext = this.gl && this.gl.getExtension('WEBGL_lose_context');
    if (ext) ext.loseContext();
    this.gl = null;
  }
}
