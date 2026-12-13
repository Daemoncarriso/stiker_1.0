/**
 * FaceOverlay — worker.js
 *
 * Motor de detección de rostros con MediaPipe Face Landmarker.
 *
 * - Normalmente se ejecuta como Web Worker de tipo módulo:
 *     new Worker('worker.js', { type: 'module' })
 *   y usa OffscreenCanvas (WebGL para MediaPipe y 2D para medir el color de la piel).
 * - Si el navegador no admite Workers de módulo u OffscreenCanvas, app.js importa este
 *   mismo archivo y usa createEngine() en el hilo principal.
 *
 * Todo se carga desde este mismo sitio (vendor/ y models/). Ninguna imagen ni dato sale
 * del dispositivo. Además, installNetworkGuard() bloquea cualquier conexión a otros
 * dominios, incluidas las métricas de uso que MediaPipe Tasks envía por defecto a
 * odml.pa.googleapis.com. Un Worker no hereda la CSP de la página (GitHub Pages no
 * permite enviar cabeceras), por eso el bloqueo también se aplica aquí.
 */

const BASE = import.meta.url;

export const ASSETS = Object.freeze({
  vision: new URL('./vendor/mediapipe/vision_bundle.mjs', BASE).href,
  wasmLoader: new URL('./vendor/mediapipe/wasm/vision_wasm_module_internal.js', BASE).href,
  wasmBinary: new URL('./vendor/mediapipe/wasm/vision_wasm_module_internal.wasm', BASE).href,
  model: new URL('./models/face_landmarker.task', BASE).href,
});

/** Contorno del óvalo facial de MediaPipe (FACE_OVAL), en orden alrededor de la cara. */
export const FACE_OVAL = Object.freeze([
  10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377,
  152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109,
]);

/**
 * Landmarks usados como anclaje. Se usan las comisuras de ojos y boca (no el iris ni los
 * labios) porque apenas se mueven al parpadear, mirar a un lado o abrir la boca.
 */
export const LANDMARKS = Object.freeze({
  eyeA: [33, 133],     // ojo derecho de la persona (izquierda de la imagen)
  eyeB: [362, 263],    // ojo izquierdo de la persona
  mouth: [61, 291],    // comisuras de la boca
  noseTip: 1,
  cheekA: 234,
  cheekB: 454,
});

const MAX_FACES = 2; // se detectan hasta 2 y se elige la más grande

/* ------------------------------------------------------------------ utilidades */

function codedError(code, message, cause) {
  const err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

/**
 * Bloquea toda conexión de red a un origen distinto del propio sitio.
 * MediaPipe Tasks Vision 1.3.0 envía métricas de rendimiento cada 60 s a
 * https://odml.pa.googleapis.com/v1/log; con este bloqueo la petición falla
 * localmente (nunca llega a la red) y la librería desactiva su registrador.
 */
export function installNetworkGuard(scope = globalThis) {
  if (!scope || scope.__faceOverlayNetworkGuard) return;
  Object.defineProperty(scope, '__faceOverlayNetworkGuard', { value: true });

  const here = scope.location ? scope.location.href : undefined;
  const origin = scope.location ? scope.location.origin : undefined;
  const allowed = (raw) => {
    if (raw == null) return true;
    try {
      const u = new URL(String(raw), here);
      return u.protocol === 'blob:' || u.protocol === 'data:' || u.origin === origin;
    } catch {
      return false;
    }
  };
  const report = (url) => console.info(`[FaceOverlay] Conexión externa bloqueada: ${url}`);
  const blockedError = () => new TypeError('FaceOverlay bloquea las conexiones a otros dominios.');

  if (typeof scope.fetch === 'function') {
    const nativeFetch = scope.fetch.bind(scope);
    scope.fetch = function guardedFetch(input, init) {
      const url = typeof input === 'string' ? input
        : (input instanceof URL ? input.href : input && input.url);
      if (!allowed(url)) {
        report(url);
        return Promise.reject(blockedError());
      }
      return nativeFetch(input, init);
    };
  }

  if (typeof scope.XMLHttpRequest === 'function') {
    const proto = scope.XMLHttpRequest.prototype;
    const nativeOpen = proto.open;
    proto.open = function guardedOpen(method, url, ...rest) {
      if (!allowed(url)) {
        report(url);
        throw blockedError();
      }
      return nativeOpen.call(this, method, url, ...rest);
    };
  }

  if (scope.navigator && typeof scope.navigator.sendBeacon === 'function') {
    const nativeBeacon = scope.navigator.sendBeacon.bind(scope.navigator);
    scope.navigator.sendBeacon = (url, data) => {
      if (!allowed(url)) { report(url); return false; }
      return nativeBeacon(url, data);
    };
  }

  for (const name of ['WebSocket', 'EventSource']) {
    const Native = scope[name];
    if (typeof Native !== 'function') continue;
    const Guarded = function (url, ...args) {
      report(url);
      throw blockedError();
    };
    Guarded.prototype = Native.prototype;
    scope[name] = Guarded;
  }
}

/** Promedio de varios landmarks normalizados. */
function avgPoint(lm, indices) {
  let x = 0; let y = 0;
  for (const i of indices) { x += lm[i].x; y += lm[i].y; }
  return [x / indices.length, y / indices.length];
}

/** Anclajes normalizados [ojoA, ojoB, centroBoca] a partir de los landmarks. */
export function anchorsFromLandmarks(lm) {
  return [avgPoint(lm, LANDMARKS.eyeA), avgPoint(lm, LANDMARKS.eyeB), avgPoint(lm, LANDMARKS.mouth)];
}

/**
 * Región (en píxeles) donde se mide el color medio de la piel: entre los ojos y la boca
 * (nariz y mejillas). Se usa la misma definición en la foto y en cada cuadro del video.
 */
export function colorRegion(anchorsPx, w, h) {
  const [[ax, ay], [bx, by], [mx, my]] = anchorsPx;
  const ex = (ax + bx) / 2;
  const ey = (ay + by) / 2;
  const eyeDist = Math.hypot(bx - ax, by - ay);
  const eyeMouth = Math.hypot(mx - ex, my - ey);
  const cx = ex + (mx - ex) * 0.55;
  const cy = ey + (my - ey) * 0.55;
  const rw = Math.max(4, eyeDist * 1.15);
  const rh = Math.max(4, eyeMouth * 0.75);
  const x0 = Math.max(0, cx - rw / 2);
  const y0 = Math.max(0, cy - rh / 2);
  const x1 = Math.min(w, cx + rw / 2);
  const y1 = Math.min(h, cy + rh / 2);
  if (x1 - x0 < 2 || y1 - y0 < 2) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Color medio RGB de una región, ignorando sombras profundas y brillos extremos. */
export function meanColor(ctx, source, region) {
  const S = 16;
  ctx.clearRect(0, 0, S, S);
  ctx.drawImage(source, region.x, region.y, region.w, region.h, 0, 0, S, S);
  const d = ctx.getImageData(0, 0, S, S).data;
  let r = 0; let g = 0; let b = 0; let n = 0;
  let ra = 0; let ga = 0; let ba = 0; let na = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 200) continue;
    const R = d[i]; const G = d[i + 1]; const B = d[i + 2];
    ra += R; ga += G; ba += B; na++;
    const Y = 0.299 * R + 0.587 * G + 0.114 * B;
    if (Y < 25 || Y > 245) continue;
    r += R; g += G; b += B; n++;
  }
  if (n >= 8) return [r / n, g / n, b / n];
  if (na > 0) return [ra / na, ga / na, ba / na];
  return null;
}

function createSampler() {
  try {
    if (typeof OffscreenCanvas === 'function') {
      const ctx = new OffscreenCanvas(16, 16).getContext('2d', { willReadFrequently: true });
      if (ctx) return ctx;
    }
  } catch { /* sin OffscreenCanvas 2D */ }
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = 16; c.height = 16;
    return c.getContext('2d', { willReadFrequently: true });
  }
  return null;
}

function webgl2Available() {
  try {
    if (typeof OffscreenCanvas === 'function') {
      return !!new OffscreenCanvas(1, 1).getContext('webgl2');
    }
    if (typeof document !== 'undefined') {
      return !!document.createElement('canvas').getContext('webgl2');
    }
  } catch { /* sin WebGL2 */ }
  return false;
}

/** Devuelve la cara más grande (área del rectángulo que encierra sus landmarks). */
function largestFace(faces) {
  let best = null;
  for (const lm of faces || []) {
    let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
    for (const p of lm) {
      if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y;
    }
    const area = (x1 - x0) * (y1 - y0);
    if (!best || area > best.area) best = { lm, area, box: [x0, y0, x1, y1] };
  }
  return best;
}

/* ------------------------------------------------------------------ motor */

/**
 * Crea un motor de detección independiente del contexto (Worker o hilo principal).
 * Métodos: init(), detectImage(bitmap), detectVideo(bitmap, tsMs), resetVideo(), close().
 */
export function createEngine() {
  let vision = null;
  let factory = null;
  let landmarker = null;
  let mode = null;
  let delegate = null;
  let lastTs = 0;
  let sampler = null;

  async function fetchModel() {
    let resp;
    try {
      resp = await fetch(ASSETS.model);
    } catch (e) {
      throw codedError('MODEL_MISSING', 'No se pudo leer el modelo de detección.', e);
    }
    if (!resp.ok) throw codedError('MODEL_MISSING', `No se encontró el modelo (HTTP ${resp.status}).`);
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength < 1_000_000) throw codedError('MODEL_MISSING', 'El archivo del modelo está incompleto.');
    return buf;
  }

  async function create(delegateName, modelBuffer) {
    // Se precarga el cargador WASM propio para no depender de importScripts ni de
    // etiquetas <script> (así funciona igual en un Worker de módulo y en la página).
    globalThis.ModuleFactory = factory;
    const instance = await vision.FaceLandmarker.createFromOptions(
      { wasmLoaderPath: '', wasmBinaryPath: ASSETS.wasmBinary },
      {
        baseOptions: { modelAssetBuffer: modelBuffer, delegate: delegateName },
        runningMode: 'IMAGE',
        numFaces: MAX_FACES,
        minFaceDetectionConfidence: 0.5,
        minFacePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
        outputFaceBlendshapes: false,
        outputFacialTransformationMatrixes: false,
      },
    );
    // Calentamiento: obliga a inicializar la GPU ahora y no en el primer cuadro.
    const blank = new ImageData(64, 64);
    instance.detect(blank);
    return instance;
  }

  async function init() {
    if (landmarker) return { delegate };
    installNetworkGuard(globalThis);

    let loaderModule;
    try {
      [vision, loaderModule] = await Promise.all([import(ASSETS.vision), import(ASSETS.wasmLoader)]);
    } catch (e) {
      throw codedError('VENDOR_MISSING', 'No se pudieron cargar las librerías locales de MediaPipe.', e);
    }
    factory = loaderModule.default || globalThis.ModuleFactory;
    if (typeof factory !== 'function') {
      throw codedError('VENDOR_MISSING', 'El cargador WASM de MediaPipe no es válido.');
    }
    const modelBuffer = await fetchModel();
    sampler = createSampler();

    const delegates = webgl2Available() ? ['GPU', 'CPU'] : ['CPU'];
    let lastError = null;
    for (const d of delegates) {
      try {
        landmarker = await create(d, modelBuffer);
        delegate = d;
        mode = 'IMAGE';
        break;
      } catch (e) {
        lastError = e;
        console.warn(`[FaceOverlay] No se pudo iniciar MediaPipe con ${d}:`, e);
        landmarker = null;
      }
    }
    if (!landmarker) {
      throw codedError('ENGINE_INIT', `No se pudo iniciar el detector: ${lastError && lastError.message}`, lastError);
    }
    return { delegate };
  }

  async function setMode(m) {
    if (mode !== m) {
      await landmarker.setOptions({ runningMode: m });
      mode = m;
    }
  }

  function measure(bitmap, anchorsNorm) {
    const w = bitmap.width; const h = bitmap.height;
    const px = anchorsNorm.map(([x, y]) => [x * w, y * h]);
    const region = colorRegion(px, w, h);
    return region && sampler ? meanColor(sampler, bitmap, region) : null;
  }

  /** Foto del rostro (modo IMAGE). Devuelve todos los landmarks de la cara más grande. */
  async function detectImage(bitmap) {
    if (!landmarker) throw codedError('ENGINE_INIT', 'El detector no está listo.');
    await setMode('IMAGE');
    const res = landmarker.detect(bitmap);
    const faces = res.faceLandmarks ? res.faceLandmarks.length : 0;
    const face = largestFace(res.faceLandmarks);
    if (!face) return { found: false, faces: 0 };
    const flat = new Float32Array(face.lm.length * 2);
    face.lm.forEach((p, i) => { flat[2 * i] = p.x; flat[2 * i + 1] = p.y; });
    const anchors = anchorsFromLandmarks(face.lm);
    return {
      found: true,
      faces,
      landmarks: flat,
      anchors,
      box: face.box,
      mean: measure(bitmap, anchors),
      width: bitmap.width,
      height: bitmap.height,
    };
  }

  /** Fotograma suelto para «Rostro 3D»: todos los landmarks de la cara más grande, con z. */
  async function detectFace3D(bitmap) {
    if (!landmarker) throw codedError('ENGINE_INIT', 'El detector no está listo.');
    await setMode('IMAGE');
    const res = landmarker.detect(bitmap);
    const face = largestFace(res.faceLandmarks);
    if (!face) return { found: false, faces: 0 };
    const flat = new Float32Array(face.lm.length * 3);
    face.lm.forEach((p, i) => { flat[3 * i] = p.x; flat[3 * i + 1] = p.y; flat[3 * i + 2] = p.z; });
    return { found: true, faces: res.faceLandmarks.length, landmarks: flat, box: face.box };
  }

  /** Cuadro de video (modo VIDEO). Solo devuelve los anclajes y el color medio. */
  async function detectVideo(bitmap, tsMs) {
    if (!landmarker) throw codedError('ENGINE_INIT', 'El detector no está listo.');
    await setMode('VIDEO');
    // MediaPipe exige marcas de tiempo estrictamente crecientes.
    const ts = Math.max(lastTs + 1, Math.round(tsMs));
    lastTs = ts;
    const res = landmarker.detectForVideo(bitmap, ts);
    const face = largestFace(res.faceLandmarks);
    if (!face) return { found: false };
    const anchors = anchorsFromLandmarks(face.lm);
    return { found: true, anchors, box: face.box, mean: measure(bitmap, anchors) };
  }

  /** Reinicia el seguimiento entre trabajos (vuelve a crear el grafo de VIDEO). */
  async function resetVideo() {
    if (!landmarker) return;
    await landmarker.setOptions({ runningMode: 'VIDEO' });
    mode = 'VIDEO';
    lastTs += 1000;
  }

  function close() {
    try { landmarker && landmarker.close(); } catch { /* ya cerrado */ }
    landmarker = null;
  }

  return { init, detectImage, detectFace3D, detectVideo, resetVideo, close, get delegate() { return delegate; } };
}

/* ------------------------------------------------------------------ modo Worker */

// Solo cuando este archivo es el propio Worker: otro Worker (el del recorte) también lo importa
// para usar installNetworkGuard y ASSETS, y no debe recibir estos mensajes.
const IS_WORKER = typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope
  && new URL(import.meta.url).pathname === new URL(globalThis.location.href).pathname;

if (IS_WORKER) {
  installNetworkGuard(globalThis);
  const engine = createEngine();
  let queue = Promise.resolve();

  const reply = (msg, transfer = []) => globalThis.postMessage(msg, transfer);
  const errInfo = (e) => ({ code: (e && e.code) || 'ENGINE', name: e && e.name, message: String((e && e.message) || e) });

  async function handle(msg) {
    const { id, type } = msg;
    try {
      switch (type) {
        case 'init': {
          const info = await engine.init();
          reply({ id, ok: true, result: info });
          break;
        }
        case 'image': {
          const result = await engine.detectImage(msg.bitmap);
          msg.bitmap.close();
          reply({ id, ok: true, result }, result.landmarks ? [result.landmarks.buffer] : []);
          break;
        }
        case 'face3d': {
          const result = await engine.detectFace3D(msg.bitmap);
          msg.bitmap.close();
          reply({ id, ok: true, result }, result.landmarks ? [result.landmarks.buffer] : []);
          break;
        }
        case 'video': {
          const result = await engine.detectVideo(msg.bitmap, msg.ts);
          if (msg.returnBitmap) {
            reply({ id, ok: true, result, bitmap: msg.bitmap }, [msg.bitmap]);
          } else {
            msg.bitmap.close();
            reply({ id, ok: true, result });
          }
          break;
        }
        case 'reset': {
          await engine.resetVideo();
          reply({ id, ok: true });
          break;
        }
        case 'close': {
          engine.close();
          reply({ id, ok: true });
          break;
        }
        default:
          reply({ id, ok: false, error: { code: 'BAD_MESSAGE', message: `Mensaje desconocido: ${type}` } });
      }
    } catch (e) {
      if (msg.bitmap && msg.returnBitmap) {
        reply({ id, ok: false, error: errInfo(e), bitmap: msg.bitmap }, [msg.bitmap]);
      } else {
        try { msg.bitmap && msg.bitmap.close(); } catch { /* nada */ }
        reply({ id, ok: false, error: errInfo(e) });
      }
    }
  }

  // Los mensajes se procesan en orden estricto: el modo VIDEO lo necesita.
  globalThis.onmessage = (ev) => {
    queue = queue.then(() => handle(ev.data));
  };
}
