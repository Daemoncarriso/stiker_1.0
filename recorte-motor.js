/**
 * FaceOverlay — recorte-motor.js
 *
 * Motor de la página «Recorte y stickers».
 *
 * 1. Recortador: MediaPipe Image Segmenter con el modelo «Selfie Multiclass» (256×256, Google,
 *    Apache 2.0). Da, para cada píxel, la probabilidad de 6 clases (CLASSES). Normalmente se ejecuta
 *    en un Web Worker de tipo módulo (este mismo archivo); si no se puede, en la página.
 * 2. Funciones puras (sin DOM) para afinar el borde, quitar manchas sueltas, limpiar el color del
 *    fondo que queda en el borde y montar el sticker con borde blanco y sombra.
 *
 * Todo se carga desde este sitio (vendor/ y models/). Ninguna imagen sale del dispositivo.
 */
import { installNetworkGuard, ASSETS } from './worker.js';

export const SEG_MODEL = new URL('./models/selfie_multiclass_256x256.tflite', import.meta.url).href;
const SEG_MODEL_BYTES = 16371837;

/** Clases del modelo, en su orden (según la documentación de MediaPipe). */
export const CLASSES = Object.freeze(['fondo', 'pelo', 'piel del cuerpo', 'piel de la cara', 'ropa', 'accesorios']);
export const MODEL_LABELS = Object.freeze(['background', 'hair', 'body-skin', 'face-skin', 'clothes', 'others']);

/** Qué clases forman cada opción de recorte. */
export const PARTS = Object.freeze({
  person: Object.freeze([1, 2, 3, 4, 5]), // persona entera
  head: Object.freeze([1, 3, 5]),         // cabeza: pelo, cara y accesorios (gafas, gorra…)
  face: Object.freeze([3]),               // solo la piel de la cara
});

/** Sticker de WhatsApp: 512×512, WebP de hasta 100 KB; recomiendan un borde blanco de 8 px. */
export const STICKER = Object.freeze({ size: 512, maxBytes: 100 * 1024, stroke: 8, pad: 24 });

function codedError(code, message, cause) {
  const e = new Error(message); e.code = code; if (cause) e.cause = cause; return e;
}
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smoothstep = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

/* =================================================================== recortador */

function webgl2Available() {
  try {
    if (typeof OffscreenCanvas === 'function') return !!new OffscreenCanvas(1, 1).getContext('webgl2');
    if (typeof document !== 'undefined') return !!document.createElement('canvas').getContext('webgl2');
  } catch { /* sin WebGL2 */ }
  return false;
}

/**
 * Crea el recortador. Métodos: init() → { delegate, labels }, segment(imagen) → { width, height,
 * masks } con masks = Uint8Array de 6 planos (0–255, uno por clase, en el orden de CLASSES).
 */
export function createSegmenter() {
  let segmenter = null; let delegate = null; let labels = [];

  async function init() {
    if (segmenter) return { delegate, labels };
    installNetworkGuard(globalThis);
    let vision; let loader;
    try {
      [vision, loader] = await Promise.all([import(ASSETS.vision), import(ASSETS.wasmLoader)]);
    } catch (e) {
      throw codedError('VENDOR_MISSING', 'No se pudieron cargar las librerías locales de MediaPipe.', e);
    }
    const factory = loader.default || globalThis.ModuleFactory;
    if (typeof factory !== 'function') throw codedError('VENDOR_MISSING', 'El cargador WASM de MediaPipe no es válido.');
    let resp;
    try { resp = await fetch(SEG_MODEL); } catch (e) { throw codedError('MODEL_MISSING', 'No se pudo leer el modelo de recorte.', e); }
    if (!resp.ok) throw codedError('MODEL_MISSING', `No se encontró el modelo de recorte (HTTP ${resp.status}).`);
    const buffer = new Uint8Array(await resp.arrayBuffer());
    if (buffer.byteLength !== SEG_MODEL_BYTES) throw codedError('MODEL_MISSING', 'El archivo del modelo de recorte está incompleto o no es el esperado.');

    let last = null;
    for (const d of webgl2Available() ? ['GPU', 'CPU'] : ['CPU']) {
      try {
        globalThis.ModuleFactory = factory;
        const s = await vision.ImageSegmenter.createFromOptions(
          { wasmLoaderPath: '', wasmBinaryPath: ASSETS.wasmBinary },
          { baseOptions: { modelAssetBuffer: buffer, delegate: d }, runningMode: 'IMAGE', outputCategoryMask: false, outputConfidenceMasks: true },
        );
        s.segment(new ImageData(64, 64)).close(); // calentamiento: inicia la GPU ahora
        segmenter = s; delegate = d; labels = s.getLabels() || [];
        break;
      } catch (e) {
        last = e; console.warn(`[Recorte] No se pudo iniciar el recortador con ${d}:`, e);
      }
    }
    if (!segmenter) throw codedError('ENGINE_INIT', `No se pudo iniciar el recortador: ${last && last.message}`, last);
    return { delegate, labels };
  }

  /** Probabilidad de cada clase en cada píxel. Sin función de retorno, MediaPipe devuelve copias que hay que cerrar. */
  function segment(image) {
    if (!segmenter) throw codedError('ENGINE_INIT', 'El recortador no está listo.');
    const result = segmenter.segment(image);
    try {
      const list = result.confidenceMasks || [];
      if (list.length !== CLASSES.length) throw codedError('SEGMENT', `El modelo devolvió ${list.length} clases y se esperaban ${CLASSES.length}.`);
      const { width, height } = list[0]; const n = width * height;
      const masks = new Uint8Array(n * list.length);
      list.forEach((m, k) => {
        const f = m.getAsFloat32Array();
        for (let i = 0; i < n; i++) masks[k * n + i] = Math.round(clamp(f[i], 0, 1) * 255);
      });
      return { width, height, masks };
    } finally {
      result.close();
    }
  }

  function close() { try { segmenter && segmenter.close(); } catch { /* ya cerrado */ } segmenter = null; }

  return { init, segment, close, get delegate() { return delegate; } };
}

/* =================================================================== utilidades de imagen */

/** Remuestreo bilineal de un plano (por si las máscaras no tienen el tamaño de la imagen). */
export function resample(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return Float32Array.from(src);
  const out = new Float32Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const fy = clamp((y + 0.5) * sh / dh - 0.5, 0, sh - 1); const y0 = Math.floor(fy); const y1 = Math.min(sh - 1, y0 + 1); const ty = fy - y0;
    for (let x = 0; x < dw; x++) {
      const fx = clamp((x + 0.5) * sw / dw - 0.5, 0, sw - 1); const x0 = Math.floor(fx); const x1 = Math.min(sw - 1, x0 + 1); const tx = fx - x0;
      out[y * dw + x] = (src[y0 * sw + x0] * (1 - tx) + src[y0 * sw + x1] * tx) * (1 - ty) + (src[y1 * sw + x0] * (1 - tx) + src[y1 * sw + x1] * tx) * ty;
    }
  }
  return out;
}

/** Media en una ventana de (2r+1)², recortada en los bordes, con una imagen integral: O(n). */
export function boxBlur(src, w, h, r) {
  const W = w + 1; const S = new Float64Array(W * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) { row += src[y * w + x]; S[(y + 1) * W + x + 1] = S[y * W + x + 1] + row; }
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r); const y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r); const x1 = Math.min(w, x + r + 1);
      out[y * w + x] = (S[y1 * W + x1] - S[y0 * W + x1] - S[y1 * W + x0] + S[y0 * W + x0]) / ((y1 - y0) * (x1 - x0));
    }
  }
  return out;
}

/**
 * Filtro guiado (He, Sun y Tang, 2010): ajusta la máscara p a los bordes de la imagen guía I
 * (luminancia 0–1). Así un borde calculado a 256×256 sigue el contorno real del pelo y los hombros.
 */
export function guidedFilter(I, p, w, h, r, eps) {
  const n = w * h; const II = new Float32Array(n); const IP = new Float32Array(n);
  for (let i = 0; i < n; i++) { II[i] = I[i] * I[i]; IP[i] = I[i] * p[i]; }
  const mI = boxBlur(I, w, h, r); const mP = boxBlur(p, w, h, r); const mII = boxBlur(II, w, h, r); const mIP = boxBlur(IP, w, h, r);
  const a = new Float32Array(n); const b = new Float32Array(n);
  for (let i = 0; i < n; i++) { a[i] = (mIP[i] - mI[i] * mP[i]) / (mII[i] - mI[i] * mI[i] + eps); b[i] = mP[i] - a[i] * mI[i]; }
  const ma = boxBlur(a, w, h, r); const mb = boxBlur(b, w, h, r);
  const q = new Float32Array(n);
  for (let i = 0; i < n; i++) q[i] = ma[i] * I[i] + mb[i];
  return q;
}

/** Distancia (px) de cada píxel al píxel marcado más cercano (Felzenszwalb y Huttenlocher, exacta). */
export function distanceTo(mark, w, h) {
  const INF = 1e20; const n = Math.max(w, h);
  const f = new Float64Array(n); const d = new Float64Array(n); const v = new Int32Array(n); const z = new Float64Array(n + 1);
  const g = new Float64Array(w * h);
  const pass = (len) => {
    let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < len; q++) {
      let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) { k--; s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q++) { while (z[k + 1] < q) k++; d[q] = (q - v[k]) * (q - v[k]) + f[v[k]]; }
  };
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = mark[y * w + x] ? 0 : INF;
    pass(h);
    for (let y = 0; y < h; y++) g[y * w + x] = d[y];
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = g[y * w + x];
    pass(w);
    for (let x = 0; x < w; x++) out[y * w + x] = Math.sqrt(d[x]);
  }
  return out;
}

/* =================================================================== máscara */

/** Suma de las probabilidades de las clases elegidas (0–1). masks: Uint8Array de 6 planos. */
export function alphaFrom(masks, n, classes) {
  const a = new Float32Array(n);
  for (const k of classes) for (let i = 0; i < n; i++) a[i] += masks[k * n + i];
  for (let i = 0; i < n; i++) a[i] = Math.min(1, a[i] / 255);
  return a;
}

/**
 * Quita las manchas sueltas. Se quedan la zona más grande, las que miden al menos bigShare de ella
 * (otra persona) y las pequeñas que están pegadas a ella (una mano separada por un hueco). Devuelve
 * también qué bordes de la foto toca.
 */
export function keepMain(alpha, w, h, { bigShare = 0.15, nearShare = 0.01, near = 0.06 } = {}) {
  const n = w * h; const label = new Int32Array(n); const areas = [0]; const stack = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (label[i] || alpha[i] < 0.5) continue;
    const id = areas.length; let top = 0; let area = 0; stack[top++] = i; label[i] = id;
    while (top) {
      const p = stack[--top]; area++;
      const x = p % w; const y = (p - x) / w;
      if (x > 0 && !label[p - 1] && alpha[p - 1] >= 0.5) { label[p - 1] = id; stack[top++] = p - 1; }
      if (x < w - 1 && !label[p + 1] && alpha[p + 1] >= 0.5) { label[p + 1] = id; stack[top++] = p + 1; }
      if (y > 0 && !label[p - w] && alpha[p - w] >= 0.5) { label[p - w] = id; stack[top++] = p - w; }
      if (y < h - 1 && !label[p + w] && alpha[p + w] >= 0.5) { label[p + w] = id; stack[top++] = p + w; }
    }
    areas.push(area);
  }
  let main = 0; for (let k = 1; k < areas.length; k++) if (areas[k] > (areas[main] || 0)) main = k;
  const largest = areas[main] || 0;
  const ok = new Uint8Array(areas.length); ok[main] = 1;
  if (areas.length > 2) {
    const mainMask = new Uint8Array(n); for (let i = 0; i < n; i++) if (label[i] === main) mainMask[i] = 1;
    const dMain = distanceTo(mainMask, w, h); const gap = new Float64Array(areas.length).fill(Infinity);
    for (let i = 0; i < n; i++) if (label[i] && dMain[i] < gap[label[i]]) gap[label[i]] = dMain[i];
    for (let k = 1; k < areas.length; k++) {
      if (areas[k] >= bigShare * largest || (areas[k] >= nearShare * largest && gap[k] <= near * Math.max(w, h))) ok[k] = 1;
    }
  }
  const keep = new Uint8Array(n); let kept = 0; let removed = 0;
  for (let i = 0; i < n; i++) {
    if (!label[i]) continue;
    if (ok[label[i]]) { keep[i] = 1; kept++; } else removed++;
  }
  const out = new Float32Array(n);
  if (kept) {
    // Lo semitransparente (pelo suelto, borde suave) se queda si está cerca de lo que se conserva.
    const dist = distanceTo(keep, w, h); const reach = Math.max(4, Math.round(Math.max(w, h) / 120));
    for (let i = 0; i < n; i++) out[i] = alpha[i] * clamp((2 * reach - dist[i]) / reach, 0, 1);
  }
  const edge = (test) => { let c = 0; for (let i = 0; i < n; i++) if (keep[i] && test(i % w, Math.floor(i / w))) c++; return c; };
  const touches = {
    top: edge((x, y) => y === 0) > w * 0.02, bottom: edge((x, y) => y === h - 1) > w * 0.02,
    left: edge((x) => x === 0) > h * 0.02, right: edge((x) => x === w - 1) > h * 0.02,
  };
  return { alpha: out, share: kept / n, removedShare: removed / n, touches };
}

/** Luminancia 0–1 de una imagen RGBA. */
export function luminance(rgba, n) {
  const I = new Float32Array(n);
  for (let i = 0; i < n; i++) I[i] = (0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2]) / 255;
  return I;
}

/**
 * Afina el borde con la imagen: filtro guiado (radio ≈ 1/100 del lado mayor) y una curva que quita
 * la neblina de los valores intermedios sin endurecer el pelo.
 */
export function refineAlpha(rgba, coarse, w, h) {
  const r = Math.max(2, Math.round(Math.max(w, h) / 100));
  const q = guidedFilter(luminance(rgba, w * h), coarse, w, h, r, 8e-4);
  const out = new Float32Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = smoothstep(0.1, 0.9, q[i]);
  return out;
}

/**
 * Quita el color del fondo que queda en el borde semitransparente: allí el color se acerca al de la
 * persona más cercana (media de los píxeles bien opacos de alrededor).
 */
export function decontaminate(rgba, alpha, w, h) {
  const n = w * h; const r = Math.max(2, Math.round(Math.max(w, h) / 200));
  const wgt = new Float32Array(n); const ch = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) { const a = alpha[i]; wgt[i] = a * a * a * a; for (let c = 0; c < 3; c++) ch[c][i] = rgba[i * 4 + c] * wgt[i]; }
  const W = boxBlur(wgt, w, h, r); const F = ch.map((c) => boxBlur(c, w, h, r));
  const out = new Uint8ClampedArray(rgba);
  for (let i = 0; i < n; i++) {
    const a = alpha[i];
    if (a > 0.97 || a < 0.01 || W[i] < 1e-4) continue;
    const t = a * a;
    for (let c = 0; c < 3; c++) out[i * 4 + c] = F[c][i] / W[i] * (1 - t) + rgba[i * 4 + c] * t;
  }
  return out;
}

/** Imagen RGBA con la transparencia del recorte. */
export function applyAlpha(rgba, alpha) {
  const out = new Uint8ClampedArray(rgba);
  for (let i = 0; i < alpha.length; i++) out[i * 4 + 3] = Math.round(alpha[i] * 255);
  return out;
}

/** Rectángulo que encierra lo visible (alfa > 4 %), o null si no hay nada. */
export function boundsOf(alpha, w, h) {
  let x0 = w; let y0 = h; let x1 = -1; let y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (alpha[y * w + x] > 0.04) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/** Dónde poner un recorte de bw×bh dentro de un sticker de size×size dejando pad píxeles libres. */
export function fitBox(bw, bh, size = STICKER.size, pad = STICKER.pad) {
  const scale = (size - 2 * pad) / Math.max(bw, bh);
  const w = bw * scale; const h = bh * scale;
  return { scale, x: (size - w) / 2, y: (size - h) / 2, w, h };
}

/**
 * Borde blanco y sombra suave alrededor de un recorte ya colocado en el sticker (RGBA de size×size).
 * stroke: grosor del borde en px (0 = sin borde). shadow: sombra debajo, desplazada 4 px.
 */
export function decorate(rgba, size, { stroke = STICKER.stroke, shadow = true } = {}) {
  const n = size * size; const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = rgba[i * 4 + 3] / 255;
  let shape = a;
  if (stroke > 0) {
    // El borde sigue una versión algo suavizada del contorno, para que el pelo suelto no lo deshilache.
    const soft = boxBlur(a, size, size, 2); const inside = new Uint8Array(n);
    for (let i = 0; i < n; i++) inside[i] = soft[i] >= 0.5 ? 1 : 0;
    const d = distanceTo(inside, size, size); shape = new Float32Array(n);
    for (let i = 0; i < n; i++) shape[i] = Math.max(a[i], clamp(stroke + 0.5 - d[i], 0, 1));
  }
  let sh = null;
  if (shadow) {
    const off = 4; const moved = new Float32Array(n);
    for (let y = off; y < size; y++) for (let x = 0; x < size; x++) moved[y * size + x] = shape[(y - off) * size + x];
    sh = boxBlur(boxBlur(moved, size, size, 3), size, size, 3);
  }
  const out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    // Capas, de abajo arriba: sombra negra (28 %), blanco del borde y la persona.
    let r = 0; let g = 0; let b = 0; let al = sh ? sh[i] * 0.28 : 0;
    if (stroke > 0) { const s = shape[i]; const ao = s + al * (1 - s); if (ao > 0) { r = (255 * s + r * al * (1 - s)) / ao; g = (255 * s + g * al * (1 - s)) / ao; b = (255 * s + b * al * (1 - s)) / ao; } al = ao; }
    const fa = a[i]; const ao = fa + al * (1 - fa);
    if (ao > 0) {
      r = (rgba[i * 4] * fa + r * al * (1 - fa)) / ao; g = (rgba[i * 4 + 1] * fa + g * al * (1 - fa)) / ao; b = (rgba[i * 4 + 2] * fa + b * al * (1 - fa)) / ao;
    }
    out[i * 4] = r; out[i * 4 + 1] = g; out[i * 4 + 2] = b; out[i * 4 + 3] = Math.round(ao * 255);
  }
  return out;
}

/* =================================================================== modo Worker */

const IS_WORKER = typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope
  && new URL(import.meta.url).pathname === new URL(globalThis.location.href).pathname;

if (IS_WORKER) {
  installNetworkGuard(globalThis);
  const engine = createSegmenter();
  let queue = Promise.resolve();
  const reply = (msg, transfer = []) => globalThis.postMessage(msg, transfer);
  globalThis.onmessage = ({ data: msg }) => {
    queue = queue.then(async () => {
      try {
        if (msg.type === 'init') reply({ id: msg.id, ok: true, result: await engine.init() });
        else if (msg.type === 'segment') {
          const result = engine.segment(msg.bitmap); msg.bitmap.close();
          reply({ id: msg.id, ok: true, result }, [result.masks.buffer]);
        } else reply({ id: msg.id, ok: false, error: { code: 'BAD_MESSAGE', message: `Mensaje desconocido: ${msg.type}` } });
      } catch (e) {
        try { msg.bitmap && msg.bitmap.close(); } catch { /* nada */ }
        reply({ id: msg.id, ok: false, error: { code: (e && e.code) || 'ENGINE', message: String((e && e.message) || e) } });
      }
    });
  };
}
