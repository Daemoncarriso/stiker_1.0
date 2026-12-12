/**
 * FaceOverlay — app.js
 *
 * Flujo de la interfaz (5 pasos), preparación de la imagen, análisis del movimiento de la
 * cara (fase 1), composición cuadro a cuadro con los keyframes del análisis (fase 2),
 * codificación con WebCodecs + mp4-muxer y modo alternativo con MediaRecorder.
 *
 * Privacidad: todo ocurre en este dispositivo. No hay fetch a otros dominios, ni
 * analítica, ni cookies, ni almacenamiento de archivos. Los blobs se liberan con
 * URL.revokeObjectURL en cuanto dejan de usarse.
 */
import { installNetworkGuard, createEngine } from './worker.js';
import { trackFromKeys, keyframesJson, readDraft, guessSegments, injectIntoDraft } from './capcut.js';
import { analyzeMotion, LEVELS, CRITICAL_TYPES } from './analysis.js';

installNetworkGuard(window);

// El código cargó: se quita el aviso de «la aplicación no terminó de cargar».
document.getElementById('boot-error')?.remove();

/* =================================================================== constantes */

const OUT_W = 1280;
const OUT_H = 720;
const FPS = 30;
const MAX_DURATION_S = 10 * 60;
const DURATION_TOLERANCE_S = 0.5;     // margen por redondeo del contenedor
const COLOR_STRENGTH = 0.9;           // 1 = igualar el color medio por completo
const MAX_OVERLAY_SIDE = 1024;        // la imagen subida se reduce a este lado máximo
// Anclajes supuestos (ojo izq., ojo der., boca, en fracción del ancho/alto) para una imagen
// sin cara detectable: proporciones típicas de un recorte de cara de frente.
const DEFAULT_ANCHORS = [[0.32, 0.42], [0.68, 0.42], [0.5, 0.76]];
const VIDEO_BITRATE = 5_000_000;
const AUDIO_BITRATE = 128_000;
const KEYFRAME_EVERY = FPS * 2;       // un cuadro clave cada 2 s
const MAX_IN_FLIGHT = 4;              // cuadros capturados pendientes antes de pausar el video
const ANALYSIS_MAX_W = 640;           // ancho de los cuadros que se analizan
const ANALYSIS_FPS = 15;              // instantes por segundo que se analizan (fase 1)
const REALTIME_PREROLL_MS = 800;      // modo compatible: tiempo para que arranque el codificador
const IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
  || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
const AUDIO_DECODE_MAX_BYTES = (IS_MOBILE ? 200 : 600) * 1024 * 1024;

const caps = {
  secure: window.isSecureContext,
  webcodecs: typeof VideoEncoder === 'function' && typeof VideoFrame === 'function',
  audioEncoder: typeof AudioEncoder === 'function' && typeof AudioData === 'function',
  rvfc: typeof HTMLVideoElement !== 'undefined' && 'requestVideoFrameCallback' in HTMLVideoElement.prototype,
  mediaRecorder: typeof MediaRecorder === 'function'
    && typeof HTMLCanvasElement.prototype.captureStream === 'function',
};

/* =================================================================== utilidades */

const $ = (sel) => document.querySelector(sel);

const el = {
  engineStatus: $('#engine-status'),
  offlineStatus: $('#offline-status'),
  stepper: $('#stepper'),
  steps: [1, 2, 3, 4, 5].map((n) => $(`#step-${n}`)),
  // paso 1
  faceInput: $('#face-input'),
  facePreview: $('#face-preview'),
  faceImg: $('#face-img'),
  faceMsg: $('#face-msg'),
  faceNext: $('#face-next'),
  // paso 2
  videoInput: $('#video-input'),
  videoPreview: $('#video-preview'),
  videoEl: $('#video-el'),
  videoInfo: $('#video-info'),
  videoMsg: $('#video-msg'),
  videoBack: $('#video-back'),
  videoNext: $('#video-next'),
  // paso 3
  consentBoxes: ['#c-face', '#c-video', '#c-use', '#c-label'].map((s) => $(s)),
  optWatermark: $('#opt-watermark'),
  modeInfo: $('#mode-info'),
  consentBack: $('#consent-back'),
  consentNext: $('#consent-next'),
  // paso 4
  jobSummary: $('#job-summary'),
  processIdle: $('#process-idle'),
  processRunning: $('#process-running'),
  processBack: $('#process-back'),
  processStart: $('#process-start'),
  processCancel: $('#process-cancel'),
  processMsg: $('#process-msg'),
  progress: $('#progress'),
  progressPct: $('#progress-pct'),
  progressDetail: $('#progress-detail'),
  progressSr: $('#progress-sr'),
  outCanvas: $('#out-canvas'),
  sourceHolder: $('#source-holder'),
  // paso 5
  resultVideo: $('#result-video'),
  resultInfo: $('#result-info'),
  resultMsg: $('#result-msg'),
  downloadLink: $('#download-link'),
  shareBtn: $('#share-btn'),
  againVideo: $('#again-video'),
  restart: $('#restart'),
  processOptions: $('#process-options'),
  // análisis
  analysisPanel: $('#analysis-panel'),
  analysisChart: $('#analysis-chart'),
  analysisLegend: $('#analysis-legend'),
  analysisInfo: $('#analysis-info'),
  analysisList: $('#analysis-list'),
  analysisMore: $('#analysis-more'),
  // keyframes de CapCut
  kfInfo: $('#kf-info'),
  kfScale: $('#kf-scale'),
  kfFlipRot: $('#kf-flip-rot'),
  kfDownload: $('#kf-download'),
  draftInput: $('#draft-input'),
  draftOptions: $('#draft-options'),
  draftTarget: $('#draft-target'),
  draftVideo: $('#draft-video'),
  draftApply: $('#draft-apply'),
  draftMsg: $('#draft-msg'),
  // actualización
  updateBanner: $('#update-banner'),
  updateBtn: $('#update-btn'),
};

const outCtx = el.outCanvas.getContext('2d', { alpha: false });

function codedError(code, message, cause) {
  const err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

function abortError() {
  return new DOMException('Proceso cancelado', 'AbortError');
}

function checkAbort(signal) {
  if (signal && signal.aborted) throw signal.reason || abortError();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const nf1 = new Intl.NumberFormat('es', { maximumFractionDigits: 1 });
const nf0 = new Intl.NumberFormat('es', { maximumFractionDigits: 0 });

function fmtDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h) return `${h} h ${m} min`;
  if (m) return `${m} min ${String(sec).padStart(2, '0')} s`;
  return `${sec} s`;
}

function fmtBytes(bytes) {
  if (bytes < 1024 * 1024) return `${nf0.format(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${nf1.format(bytes / 1024 / 1024)} MB`;
  return `${nf1.format(bytes / 1024 ** 3)} GB`;
}

function fileStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function showMsg(box, kind, content) {
  box.className = `msg${kind && kind !== 'info' ? ` msg-${kind}` : ''}`;
  box.replaceChildren();
  for (const text of Array.isArray(content) ? content : [content]) {
    const p = document.createElement('p');
    p.textContent = text;
    box.append(p);
  }
  box.hidden = false;
}

function hideMsg(box) {
  box.hidden = true;
  box.replaceChildren();
}

function fillInfo(dl, rows) {
  dl.replaceChildren();
  for (const [k, v] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    dl.append(dt, dd);
  }
}

function waitEvent(target, okEvent, { errorEvent = 'error', errorCode = 'VIDEO_DECODE', timeout = 0, signal } = {}) {
  return new Promise((resolve, reject) => {
    let timer = 0;
    const done = (fn, arg) => {
      target.removeEventListener(okEvent, onOk);
      if (errorEvent) target.removeEventListener(errorEvent, onErr);
      if (signal) signal.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      fn(arg);
    };
    const onOk = (e) => done(resolve, e);
    const onErr = (e) => done(reject, e instanceof Event ? codedError(errorCode, `Evento de error: ${e.type}`) : e);
    const onAbort = () => done(reject, signal.reason || abortError());
    target.addEventListener(okEvent, onOk);
    if (errorEvent) target.addEventListener(errorEvent, onErr);
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort);
    }
    if (timeout) timer = setTimeout(() => done(reject, codedError('TIMEOUT', 'Tiempo de espera agotado.')), timeout);
  });
}

/**
 * v.play() sin tratar como fallo su interrupción (AbortError): ocurre cuando una pausa o una
 * recarga llega antes de que empiece la reproducción, algo habitual en los móviles porque la
 * app pausa el video para no adelantarse al procesamiento. Quien vigila la reproducción la
 * reanuda después. Los demás errores se pasan a onFail (o se lanzan).
 */
function playSafe(v, onFail) {
  let p;
  try { p = v.play(); } catch (e) { p = Promise.reject(e); }
  if (!p || typeof p.then !== 'function') return Promise.resolve();
  return p.catch((e) => {
    if (e && e.name === 'AbortError') {
      console.info('[FaceOverlay] Reproducción interrumpida (se reanudará):', e.message);
      return;
    }
    if (onFail) onFail(e);
    else throw e;
  });
}

/** Describe el error de un elemento <video> (para el detalle técnico). */
function mediaErrorInfo(v) {
  const err = v && v.error;
  if (!err) return 'sin código';
  const names = { 1: 'ABORTED', 2: 'NETWORK', 3: 'DECODE', 4: 'SRC_NOT_SUPPORTED' };
  return `MEDIA_ERR_${names[err.code] || err.code}${err.message ? ` (${err.message})` : ''}`;
}

/**
 * Reabre el reproductor tras un error de decodificación y vuelve al instante t.
 * En Android el decodificador por hardware puede fallar o ser reclamado por el sistema a mitad
 * de la reproducción; recargar el elemento crea un decodificador nuevo.
 */
async function reviveVideo(v, t, signal) {
  const src = v.currentSrc || v.src;
  v.pause();
  v.removeAttribute('src');
  v.load();
  await sleep(300);
  v.src = src;
  v.load();
  await waitEvent(v, 'loadeddata', { timeout: 15000, signal });
  if (t > 0) {
    v.currentTime = Math.min(t, Math.max(0, (v.duration || t) - 0.05));
    await waitEvent(v, 'seeked', { timeout: 15000, signal });
  }
}

/** Espera a que termine una búsqueda (seek); si el reproductor falla, lo reabre y reintenta. */
async function seekVideo(v, t, signal) {
  for (let attempt = 0; ; attempt++) {
    try {
      if (v.error) throw codedError('VIDEO_DECODE', 'El reproductor está en error.');
      v.pause();
      v.currentTime = t;
      await waitEvent(v, 'seeked', { timeout: 15000, signal });
      return;
    } catch (e) {
      if (signal && signal.aborted) throw e;
      if (attempt >= 2 || !(e && (e.code === 'VIDEO_DECODE' || e.code === 'TIMEOUT'))) {
        if (e && e.code === 'VIDEO_DECODE') e.detail = e.detail || `búsqueda a ${t.toFixed(2)} s · ${mediaErrorInfo(v)}`;
        throw e;
      }
      console.warn('[FaceOverlay] Reabriendo el video tras un fallo al buscar:', mediaErrorInfo(v));
      await reviveVideo(v, t, signal);
      return;
    }
  }
}

function isMemoryError(e) {
  const msg = String((e && e.message) || e || '');
  return (e && (e.name === 'QuotaExceededError' || e instanceof RangeError))
    || /out of memory|memory|allocation|alloc/i.test(msg);
}

function friendlyError(e) {
  const code = e && e.code;
  const name = e && e.name;
  const msg = String((e && e.message) || e || '');
  switch (code) {
    case 'MODEL_MISSING':
      return 'No se encontró el modelo de detección (models/face_landmarker.task). Ejecuta el script scripts/descargar-dependencias y vuelve a publicar la app.';
    case 'VENDOR_MISSING':
      return 'Faltan las librerías locales en vendor/. Ejecuta el script scripts/descargar-dependencias y vuelve a publicar la app.';
    case 'ENGINE_INIT':
      return 'No se pudo iniciar el detector de rostros en este navegador. Prueba con una versión reciente de Chrome, Edge o Safari.';
    case 'IMAGE_EMPTY':
      return 'La imagen es transparente por completo (o casi): no hay nada que colocar. Revisa el recorte.';
    case 'DRAFT_PARSE':
      return 'No se pudo leer el archivo como JSON. Si viene de una versión reciente de CapCut para PC, es probable que el proyecto esté cifrado y no se pueda editar: usa el archivo de keyframes JSON.';
    case 'DRAFT_SCHEMA':
    case 'DRAFT_RANGE':
      return msg;
    case 'IMAGE_FORMAT':
      return 'Formato de imagen no soportado. Usa un archivo JPG, PNG o WebP.';
    case 'VIDEO_FORMAT':
    case 'VIDEO_DECODE':
    case 'DECODER':
      return 'Este navegador no puede leer el video (formato o códec no soportado). Prueba con un MP4 en H.264. En iPhone: Ajustes › Cámara › Formatos › «Más compatible».';
    case 'TOO_LONG':
      return msg;
    case 'NO_FRAMES':
      return 'No se pudo leer ningún cuadro del video. Puede estar dañado o usar un códec no soportado.';
    case 'VIDEO_STALL':
      return 'El video dejó de avanzar durante el procesamiento. Puede estar dañado; prueba con otro archivo.';
    case 'UNSUPPORTED':
      return 'Este navegador no puede generar video (faltan WebCodecs y MediaRecorder). Usa una versión reciente de Chrome, Edge o Safari.';
    default:
      break;
  }
  // Una cancelación del usuario se informa aparte; un AbortError aquí lo provocó el navegador.
  if (name === 'AbortError') {
    return 'El navegador interrumpió la reproducción del video. Vuelve a intentarlo; si se repite, cierra otras apps y pestañas y mantén la pantalla encendida.';
  }
  if (isMemoryError(e)) {
    return 'Memoria insuficiente para procesar este video. Cierra otras pestañas o aplicaciones, o prueba con un video más corto o de menor resolución.';
  }
  if (name === 'NotSupportedError') return 'Formato no soportado por este navegador.';
  if (name === 'EncodingError' || name === 'OperationError') {
    return 'Falló la codificación del video en este dispositivo. Vuelve a intentarlo o usa otro navegador (se recomiendan Chrome o Edge).';
  }
  return `Ocurrió un error inesperado: ${msg}`;
}

/* ---------------------------------------------------- URLs de blobs (se liberan siempre) */

const liveUrls = new Set();

function makeUrl(blob) {
  const url = URL.createObjectURL(blob);
  liveUrls.add(url);
  return url;
}

function freeUrl(url) {
  if (!url) return;
  URL.revokeObjectURL(url);
  liveUrls.delete(url);
}

window.addEventListener('pagehide', () => {
  for (const url of liveUrls) URL.revokeObjectURL(url);
  liveUrls.clear();
});

/* =================================================================== estado */

const state = {
  step: 1,
  face: null,     // rostro preparado
  video: null,    // { file, url, duration, width, height }
  plan: null,     // modo de salida calculado
  planPromise: null,
  job: null,      // trabajo en curso
  result: null,   // { blob, url, filename, ... }
};

/* =================================================================== detector */

class Detector {
  constructor() {
    this.worker = null;
    this.engine = null;
    this.kind = null;
    this.info = null;
    this.seq = 0;
    this.pending = new Map();
    this.broken = null;
  }

  canUseWorker() {
    return typeof Worker === 'function' && typeof OffscreenCanvas === 'function' && typeof createImageBitmap === 'function';
  }

  async init() {
    if (this.canUseWorker()) {
      try {
        this.info = await this.initWorker();
        this.kind = 'worker';
        return this.info;
      } catch (e) {
        this.terminateWorker(e);
        if (e && (e.code === 'MODEL_MISSING' || e.code === 'VENDOR_MISSING')) throw e;
        console.warn('[FaceOverlay] Worker no disponible; se usará el hilo principal.', e);
      }
    }
    this.engine = createEngine();
    this.info = await this.engine.init();
    this.kind = 'main';
    return this.info;
  }

  initWorker() {
    return new Promise((resolve, reject) => {
      let worker;
      try {
        worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module', name: 'faceoverlay-detector' });
      } catch (e) {
        reject(e);
        return;
      }
      this.worker = worker;
      worker.onmessage = (ev) => this.onMessage(ev.data);
      worker.onerror = (ev) => {
        if (ev.preventDefault) ev.preventDefault();
        const err = codedError('WORKER', ev.message || 'El Worker de detección falló.');
        this.broken = err;
        this.failPending(err);
        reject(err);
      };
      this.post('init').then((msg) => {
        if (msg.ok) resolve(msg.result);
        else reject(codedError(msg.error.code, msg.error.message));
      }, reject);
    });
  }

  terminateWorker(reason) {
    if (this.worker) this.worker.terminate();
    this.worker = null;
    this.failPending(reason || codedError('WORKER', 'Worker detenido.'));
  }

  failPending(err) {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  post(type, payload = {}, transfer = []) {
    if (this.broken) return Promise.reject(this.broken);
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, ...payload }, transfer);
    });
  }

  onMessage(msg) {
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    p.resolve(msg);
  }

  /** Detecta en la foto (modo IMAGE). Consume el bitmap. */
  async detectImage(bitmap) {
    if (this.worker) {
      const msg = await this.post('image', { bitmap }, [bitmap]);
      if (!msg.ok) throw codedError(msg.error.code, msg.error.message);
      return msg.result;
    }
    try {
      return await this.engine.detectImage(bitmap);
    } finally {
      bitmap.close();
    }
  }

  /**
   * Detecta en un cuadro (modo VIDEO). Si returnBitmap es true devuelve el bitmap
   * para dibujarlo; si no, lo cierra. Nunca rechaza por un fallo de un solo cuadro.
   */
  async detectVideo(bitmap, ts, returnBitmap) {
    if (this.worker) {
      const msg = await this.post('video', { bitmap, ts, returnBitmap }, [bitmap]);
      return {
        result: msg.ok ? msg.result : { found: false },
        bitmap: msg.bitmap || null,
        error: msg.ok ? null : msg.error,
      };
    }
    let result = { found: false };
    let error = null;
    try {
      result = await this.engine.detectVideo(bitmap, ts);
    } catch (e) {
      error = e;
    }
    if (!returnBitmap) bitmap.close();
    return { result, bitmap: returnBitmap ? bitmap : null, error };
  }

  async resetVideo() {
    if (this.worker) {
      const msg = await this.post('reset');
      if (!msg.ok) throw codedError(msg.error.code, msg.error.message);
      return;
    }
    await this.engine.resetVideo();
  }
}

const detector = new Detector();
const detectorReady = detector.init();

detectorReady.then((info) => {
  const where = detector.kind === 'worker' ? 'Web Worker' : 'hilo principal';
  el.engineStatus.textContent = `Detector de rostros listo (${info.delegate === 'GPU' ? 'GPU' : 'CPU'} · ${where}). Todo se procesa en tu dispositivo.`;
  el.engineStatus.classList.add('ready');
}, (e) => {
  console.error(e);
  el.engineStatus.textContent = friendlyError(e);
  el.engineStatus.classList.add('error');
});

let muxerLibPromise = null;
function loadMuxerLib() {
  if (!muxerLibPromise) {
    muxerLibPromise = import('./vendor/mp4-muxer/mp4-muxer.mjs').catch((e) => {
      muxerLibPromise = null;
      throw codedError('VENDOR_MISSING', 'No se encontró mp4-muxer en vendor/.', e);
    });
  }
  return muxerLibPromise;
}

/* =================================================================== navegación por pasos */

function goTo(step, focus = true) {
  state.step = step;
  el.steps.forEach((section, i) => { section.hidden = i + 1 !== step; });
  for (const li of el.stepper.children) {
    const n = Number(li.dataset.step);
    li.classList.toggle('done', n < step);
    li.classList.toggle('current', n === step);
    if (n === step) li.setAttribute('aria-current', 'step');
    else li.removeAttribute('aria-current');
  }
  if (!focus) return;
  window.scrollTo({ top: 0, behavior: 'auto' });
  el.steps[step - 1].querySelector('h2').focus({ preventScroll: true });
}

/* =================================================================== paso 1: rostro */

// Se acepta cualquier imagen que el navegador sepa abrir (PNG, WebP, JPG, AVIF, GIF y, en
// Safari, HEIC). Algunos móviles entregan el archivo sin tipo: entonces decide la extensión
// y, al final, si el navegador consigue decodificarla.
const IMAGE_TYPES = /^image\//;
const IMAGE_EXT = /\.(jpe?g|jfif|png|webp|avif|gif|bmp|heic|heif)$/i;
const DETECT_IMAGE_TIMEOUT_MS = 20000;

/** Carga la imagen. decode() falla sin motivo en algunos navegadores: se recurre a onload. */
async function loadImage(url) {
  const img = new Image();
  img.decoding = 'async';
  const loaded = new Promise((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(codedError('IMAGE_FORMAT', 'No se pudo leer la imagen.'));
  });
  img.src = url;
  try {
    await img.decode();
  } catch {
    if (!img.complete || !img.naturalWidth) await loaded;
  }
  if (!img.naturalWidth || !img.naturalHeight) throw codedError('IMAGE_FORMAT', 'Imagen vacía.');
  return img;
}

/** Detecta la cara en la imagen sin bloquear el paso: si el detector falla o tarda, null. */
async function detectInImage(canvas) {
  let timer = 0;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), DETECT_IMAGE_TIMEOUT_MS); });
  const work = (async () => {
    await detectorReady;
    return detector.detectImage(await createImageBitmap(canvas));
  })().catch((e) => {
    console.warn('[FaceOverlay] No se pudo detectar la cara en la imagen:', e);
    return null;
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function clearFace() {
  if (state.face) freeUrl(state.face.url);
  state.face = null;
  el.faceImg.removeAttribute('src');
  el.facePreview.hidden = true;
  el.faceNext.disabled = true;
  hideMsg(el.faceMsg);
}

let faceToken = 0;

async function handleFaceFile(file) {
  clearFace();
  const token = ++faceToken;
  if (!file) return;
  if (file.type && !IMAGE_TYPES.test(file.type) && !IMAGE_EXT.test(file.name)) {
    showMsg(el.faceMsg, 'error', friendlyError(codedError('IMAGE_FORMAT')));
    el.faceInput.value = '';
    return;
  }
  showMsg(el.faceMsg, 'info', 'Leyendo la imagen…');
  const url = makeUrl(file);
  try {
    const img = await loadImage(url);
    if (token !== faceToken) { freeUrl(url); return; }
    el.faceImg.src = url;
    el.facePreview.hidden = false;
    showMsg(el.faceMsg, 'info', 'Preparando la imagen…');
    const face = await prepareOverlay(img, url);
    if (token !== faceToken) { freeUrl(url); return; }
    state.face = face;

    const first = face.aligned
      ? 'Imagen lista. Se alineará con la cara del video usando los ojos y la boca detectados en ella.'
      : 'Imagen lista.';
    showMsg(el.faceMsg, face.warnings.length ? 'warn' : 'ok', [first, ...face.warnings]);
    el.faceNext.disabled = false;
  } catch (e) {
    freeUrl(url);
    if (token !== faceToken) return;
    console.error(e);
    el.faceImg.removeAttribute('src');
    el.facePreview.hidden = true;
    el.faceInput.value = '';
    showMsg(el.faceMsg, 'error', friendlyError(e));
    state.face = null;
  }
}

/**
 * Prepara la imagen subida TAL CUAL (el recorte se hace fuera de la app): se reduce a un
 * tamaño máximo, se conserva su transparencia y se calculan los anclajes (ojos y boca).
 * Si la imagen contiene una cara detectable, los anclajes salen de ella y la alineación es
 * precisa; si no (máscara, dibujo, recorte muy ajustado), se suponen las proporciones
 * típicas de una cara recortada.
 */
async function prepareOverlay(img, url) {
  const iw = img.naturalWidth;
  const ih = img.naturalHeight;
  if (!iw || !ih) throw codedError('IMAGE_FORMAT', 'Imagen vacía.');
  const sc = Math.min(1, MAX_OVERLAY_SIDE / Math.max(iw, ih));
  const w = Math.max(8, Math.round(iw * sc));
  const h = Math.max(8, Math.round(ih * sc));

  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h);

  // Transparencia y color medio de la parte visible
  const d = data.data;
  let transparent = 0;
  let r = 0; let g = 0; let b = 0; let n = 0;
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3];
    if (a < 250) transparent++;
    if (a >= 200) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
  }
  if (!n) throw codedError('IMAGE_EMPTY', 'La imagen es completamente transparente o casi.');
  const hasAlpha = transparent > (w * h) * 0.01;

  // Detección opcional: se coloca sobre gris neutro con margen, porque el detector
  // necesita algo de contexto alrededor de la cara y no entiende la transparencia.
  const pad = Math.round(0.3 * Math.max(w, h));
  const dw = w + 2 * pad;
  const dh = h + 2 * pad;
  const det = document.createElement('canvas');
  det.width = dw;
  det.height = dh;
  const dctx = det.getContext('2d');
  dctx.fillStyle = '#808080';
  dctx.fillRect(0, 0, dw, dh);
  dctx.drawImage(c, pad, pad);
  const res = await detectInImage(det);

  const aligned = !!(res && res.found);
  const anchors = aligned
    ? res.anchors.map(([x, y]) => [x * dw - pad, y * dh - pad])
    : DEFAULT_ANCHORS.map(([x, y]) => [x * w, y * h]);
  const centroid = [
    (anchors[0][0] + anchors[1][0] + anchors[2][0]) / 3,
    (anchors[0][1] + anchors[1][1] + anchors[2][1]) / 3,
  ];
  const mean = aligned && res.mean ? res.mean : [r / n, g / n, b / n];

  const warnings = [];
  if (!aligned) {
    warnings.push('No se detectó una cara en la imagen: se centrará sobre la cara del video suponiendo que es un recorte de cara (ojos a ~42 % de la altura y boca a ~76 %). Ajusta el recorte si queda desplazada.');
  } else if (res.faces > 1) {
    warnings.push(`La imagen contiene ${res.faces} caras; se alineará con la más grande.`);
  }
  if (!hasAlpha) {
    warnings.push('La imagen no tiene transparencia: se verá como un rectángulo sobre el video. Para un resultado limpio, usa un PNG recortado con fondo transparente.');
  }

  return {
    url,
    canvas: c,
    data,
    width: w,
    height: h,
    naturalWidth: iw,
    naturalHeight: ih,
    scale: w / iw,          // píxeles de trabajo por píxel original
    anchors,
    centroid,
    mean,
    aligned,
    hasAlpha,
    warnings,
  };
}

/* =================================================================== paso 2: video */

const VIDEO_TYPES = /^video\/(mp4|webm|quicktime|x-m4v)$/;
const VIDEO_EXT = /\.(mp4|m4v|webm|mov)$/i;

function clearVideo() {
  if (state.video) freeUrl(state.video.url);
  state.video = null;
  state.plan = null;
  state.planPromise = null;
  el.videoEl.removeAttribute('src');
  el.videoEl.load();
  el.videoPreview.hidden = true;
  el.videoNext.disabled = true;
  hideMsg(el.videoMsg);
  for (const box of el.consentBoxes) box.checked = false;
  updateConsent();
}

async function ensureDuration(video) {
  if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
  // Algunos WebM no declaran duración: se fuerza al navegador a calcularla.
  try {
    video.currentTime = 1e101;
    await waitEvent(video, 'durationchange', { timeout: 8000 });
  } catch { /* se intenta igualmente */ }
  const d = video.duration;
  video.currentTime = 0;
  return d;
}

let videoToken = 0;

async function handleVideoFile(file) {
  clearVideo();
  const token = ++videoToken;
  if (!file) return;
  if (!VIDEO_TYPES.test(file.type) && !VIDEO_EXT.test(file.name)) {
    showMsg(el.videoMsg, 'error', 'Formato no soportado. Elige un video MP4, WebM o MOV.');
    el.videoInput.value = '';
    return;
  }
  showMsg(el.videoMsg, 'info', 'Leyendo el video…');
  const url = makeUrl(file);
  const v = el.videoEl;
  try {
    v.preload = 'auto';
    v.src = url;
    try {
      await waitEvent(v, 'loadedmetadata', { timeout: 20000 });
    } catch (e) {
      throw codedError('VIDEO_FORMAT', 'No se pudieron leer los metadatos del video.', e);
    }
    const duration = await ensureDuration(v);
    if (!Number.isFinite(duration) || duration <= 0) {
      throw codedError('VIDEO_FORMAT', 'No se pudo determinar la duración del video.');
    }
    if (duration > MAX_DURATION_S + DURATION_TOLERANCE_S) {
      throw codedError('TOO_LONG', `El video dura ${fmtDuration(duration)}. El máximo permitido es de 10 minutos: recórtalo e inténtalo de nuevo.`);
    }
    if (!v.videoWidth || !v.videoHeight) {
      throw codedError('VIDEO_FORMAT', 'El archivo no contiene una pista de video legible.');
    }
    // Comprueba que el primer cuadro se puede decodificar (p. ej. HEVC no soportado).
    // En iOS el navegador puede no cargar datos hasta reproducir: el tiempo de espera no es un error.
    if (v.readyState < 2) {
      try {
        await waitEvent(v, 'loadeddata', { timeout: 5000 });
      } catch (e) {
        if (!(e && e.code === 'TIMEOUT')) throw codedError('VIDEO_DECODE', 'No se pudo decodificar el video.', e);
      }
    }

    if (token !== videoToken) { freeUrl(url); return; }
    const video = { file, url, duration, width: v.videoWidth, height: v.videoHeight };
    state.video = video;
    el.videoPreview.hidden = false;
    fillInfo(el.videoInfo, [
      ['Archivo', file.name],
      ['Duración', fmtDuration(duration)],
      ['Resolución', `${v.videoWidth}×${v.videoHeight}`],
      ['Tamaño', fmtBytes(file.size)],
      ['Salida', `${OUT_W}×${OUT_H} · ${FPS} fps`],
    ]);
    hideMsg(el.videoMsg);
    el.videoNext.disabled = false;
    // Se adelanta el cálculo del modo de salida.
    state.planPromise = computePlan(video).then((plan) => {
      if (state.video === video) state.plan = plan;
      return plan;
    });
  } catch (e) {
    freeUrl(url);
    if (token !== videoToken) return;
    console.error(e);
    v.removeAttribute('src');
    v.load();
    el.videoPreview.hidden = true;
    el.videoInput.value = '';
    showMsg(el.videoMsg, 'error', friendlyError(e));
  }
}

/* =================================================================== paso 3: consentimiento y plan */

function updateConsent() {
  const all = el.consentBoxes.every((b) => b.checked);
  el.consentNext.disabled = !(all && state.plan && state.plan.mode);
}

async function pickVideoEncoderConfig() {
  const base = {
    width: OUT_W,
    height: OUT_H,
    bitrate: VIDEO_BITRATE,
    framerate: FPS,
    latencyMode: 'quality',
    avc: { format: 'avc' },
  };
  for (const codec of ['avc1.640028', 'avc1.4d0028', 'avc1.42e028', 'avc1.42001f']) {
    try {
      const { supported, config } = await VideoEncoder.isConfigSupported({ ...base, codec });
      if (supported) return { ...base, ...(config || {}), codec };
    } catch { /* se prueba el siguiente */ }
  }
  return null;
}

async function pickAudioEncoderConfig(channels, sampleRate) {
  if (!caps.audioEncoder) return null;
  const candidates = [
    { codec: 'mp4a.40.2', muxCodec: 'aac', label: 'AAC' },
    { codec: 'opus', muxCodec: 'opus', label: 'Opus' },
  ];
  for (const c of candidates) {
    const config = { codec: c.codec, sampleRate, numberOfChannels: channels, bitrate: AUDIO_BITRATE };
    try {
      const r = await AudioEncoder.isConfigSupported(config);
      if (r.supported) return { config: r.config || config, muxCodec: c.muxCodec, label: c.label };
    } catch { /* siguiente */ }
  }
  return null;
}

function pickRecorderMime() {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4',
  ];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

/** Decide cómo conservar el audio en el modo WebCodecs. */
async function planAudio(file, movie) {
  if (movie && !movie.fragmented) {
    if (!movie.audio) return { kind: 'none', note: 'El video no tiene pista de audio.' };
    if (movie.audio.codec === 'aac' && movie.audio.n > 0) return { kind: 'copy', track: movie.audio };
  }
  const enc = await pickAudioEncoderConfig(2, 48000);
  if (!enc) return { kind: 'realtime', note: 'Este navegador no puede recodificar el audio de este video con WebCodecs.' };
  if (file.size > AUDIO_DECODE_MAX_BYTES) {
    return { kind: 'realtime', note: `El archivo (${fmtBytes(file.size)}) es demasiado grande para extraer su audio en memoria.` };
  }
  return { kind: 'decode', label: enc.label };
}

async function computePlan(video) {
  const notes = [];
  if (!caps.secure) {
    notes.push('La página no se abrió con HTTPS ni desde localhost: WebCodecs y el uso sin conexión no están disponibles.');
  }
  let movie = null;
  try {
    movie = await parseMp4(video.file);
  } catch (e) {
    console.warn('[FaceOverlay] No se pudo analizar el contenedor:', e);
  }
  // Lectura directa de los cuadros (sin reproducir) si el navegador puede decodificar el video.
  const decode = await planDecode(movie, video);
  if (!decode.ok) console.info(`[FaceOverlay] Lectura directa no disponible: ${decode.reason}.`);

  let videoConfig = null;
  if (caps.secure && caps.webcodecs && (caps.rvfc || decode.ok)) videoConfig = await pickVideoEncoderConfig();

  if (videoConfig) {
    let audio = await planAudio(video.file, movie);
    if (audio.kind === 'realtime') {
      if (caps.mediaRecorder) {
        notes.push(`${audio.note} Se usará el modo compatible en tiempo real para conservar el audio original.`);
        return { mode: 'realtime', audio: { kind: 'stream' }, recorderMime: pickRecorderMime(), decode, notes };
      }
      audio = { kind: 'none', note: `${audio.note} El resultado no tendrá sonido.` };
    }
    return { mode: 'webcodecs', videoConfig, audio, decode, notes };
  }
  if (caps.mediaRecorder) {
    notes.push('Este navegador no admite la codificación H.264 con WebCodecs: se usará el modo compatible, que reproduce el video en tiempo real mientras lo graba.');
    return { mode: 'realtime', audio: { kind: 'stream' }, recorderMime: pickRecorderMime(), decode, notes };
  }
  return { mode: null, notes, error: codedError('UNSUPPORTED', 'Sin WebCodecs ni MediaRecorder.') };
}

function describePlan(plan) {
  if (!plan.mode) return friendlyError(plan.error);
  if (plan.mode === 'webcodecs') {
    const audio = {
      copy: 'se copia el audio AAC original sin recomprimir',
      decode: `el audio se recodifica a ${plan.audio.label || 'AAC'}`,
      none: 'sin audio',
    }[plan.audio.kind];
    return `Modo principal: MP4 (H.264) generado cuadro por cuadro con WebCodecs; ${audio}.`;
  }
  const ext = plan.recorderMime && plan.recorderMime.startsWith('video/mp4') ? 'MP4' : 'WebM';
  return `Modo compatible: el video se reproduce en tiempo real y se graba con MediaRecorder (${ext}, con el audio original).`;
}

async function enterConsentStep() {
  goTo(3);
  el.modeInfo.textContent = 'Comprobando la compatibilidad de este navegador…';
  updateConsent();
  try {
    await state.planPromise;
    const plan = state.plan;
    if (!plan) return;
    el.modeInfo.textContent = [describePlan(plan), ...plan.notes].join(' ');
  } catch (e) {
    console.error(e);
    el.modeInfo.textContent = friendlyError(e);
  }
  updateConsent();
}

/* =================================================================== paso 4: resumen */

function enterProcessStep() {
  const plan = state.plan;
  const v = state.video;
  const audioText = plan.mode === 'realtime'
    ? 'Audio original (grabado en tiempo real)'
    : { copy: 'AAC original, sin recomprimir', decode: `Recodificado a ${plan.audio.label || 'AAC'}`, none: 'Sin audio' }[plan.audio.kind];
  fillInfo(el.jobSummary, [
    ['Video', v.file.name],
    ['Duración', fmtDuration(v.duration)],
    ['Salida', `${OUT_W}×${OUT_H} · ${FPS} fps`],
    ['Modo', plan.mode === 'webcodecs' ? 'WebCodecs (cuadro por cuadro)' : 'Compatible (tiempo real)'],
    ['Audio', audioText],
    ['Lectura del video', plan.decode && plan.decode.ok
      ? (plan.mode === 'webcodecs'
        ? `Directa (${plan.decode.label}): sin reproducir, más rápida`
        : `Análisis directo (${plan.decode.label}); la grabación va en tiempo real`)
      : 'Reproduciendo el video'],
    ['Marca visible', el.optWatermark.checked ? 'Sí' : 'No'],
  ]);
  hideMsg(el.processMsg);
  goTo(4);
}

/* =================================================================== composición */

function fitRect(w, h) {
  const s = Math.min(OUT_W / w, OUT_H / h);
  const dw = Math.max(2, Math.round(w * s));
  const dh = Math.max(2, Math.round(h * s));
  return { x: Math.floor((OUT_W - dw) / 2), y: Math.floor((OUT_H - dh) / 2), w: dw, h: dh };
}

function drawWatermark(ctx) {
  ctx.save();
  ctx.font = '600 22px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'bottom';
  ctx.shadowColor = 'rgba(0,0,0,0.75)';
  ctx.shadowBlur = 4;
  ctx.fillStyle = 'rgba(255,255,255,0.88)';
  ctx.fillText('Editado con IA', OUT_W - 18, OUT_H - 14);
  ctx.restore();
}

/**
 * Dibuja la imagen sobre la cara usando la trayectoria del análisis (keyframes
 * interpolados), es decir, exactamente lo que se exporta a CapCut.
 */
class Compositor {
  constructor(face, motion, rect, videoW, videoH) {
    this.face = face;
    this.motion = motion;
    this.rect = rect;
    this.kx = rect.w / videoW;
    this.ky = rect.h / videoH;
    this.canvas = document.createElement('canvas');
    this.canvas.width = face.width;
    this.canvas.height = face.height;
    this.ctx = this.canvas.getContext('2d');
    this.ctx.drawImage(face.canvas, 0, 0);
    this.out = this.ctx.createImageData(face.width, face.height);
    this.gain = [1, 1, 1];
    this.applied = [1, 1, 1];
    this.stats = { frames: 0, drawn: 0 };
  }

  /** Aplica la ganancia de color por canal a la imagen (solo si cambió). */
  recolor() {
    const g = this.gain;
    const a = this.applied;
    if (Math.abs(g[0] - a[0]) < 0.008 && Math.abs(g[1] - a[1]) < 0.008 && Math.abs(g[2] - a[2]) < 0.008) return;
    const lut = [new Uint8ClampedArray(256), new Uint8ClampedArray(256), new Uint8ClampedArray(256)];
    for (let v = 0; v < 256; v++) {
      lut[0][v] = v * g[0];
      lut[1][v] = v * g[1];
      lut[2][v] = v * g[2];
    }
    const src = this.face.data.data;
    const dst = this.out.data;
    const [lr, lg, lb] = lut;
    for (let i = 0; i < src.length; i += 4) {
      dst[i] = lr[src[i]];
      dst[i + 1] = lg[src[i + 1]];
      dst[i + 2] = lb[src[i + 2]];
      dst[i + 3] = src[i + 3];
    }
    this.ctx.putImageData(this.out, 0, 0);
    this.applied = [g[0], g[1], g[2]];
  }

  /** Dibuja la imagen para el instante t (segundos del video original). */
  drawAt(ctx, t) {
    this.stats.frames++;
    const p = this.motion ? this.motion.evaluate(t) : null;
    if (!p || !p.on) return false;
    // El color solo se ajusta si la imagen es una foto de cara; un dibujo o máscara se deja igual.
    if (this.face.aligned && this.face.mean) {
      const mean = this.motion.colorAt(t);
      if (mean) {
        for (let c = 0; c < 3; c++) {
          const raw = clamp(mean[c] / Math.max(8, this.face.mean[c]), 0.55, 1.8);
          this.gain[c] = 1 + COLOR_STRENGTH * (raw - 1);
        }
      }
      this.recolor();
    }
    const X = this.rect.x + p.X * this.kx;
    const Y = this.rect.y + p.Y * this.ky;
    const s = p.s * this.kx;
    const c = Math.cos(p.th) * s;
    const n = Math.sin(p.th) * s;
    const hw = this.face.width / 2;
    const hh = this.face.height / 2;
    ctx.save();
    ctx.setTransform(c, n, -n, c, X - (c * hw - n * hh), Y - (n * hw + c * hh));
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.canvas, 0, 0);
    ctx.restore();
    this.stats.drawn++;
    return true;
  }
}
/* =================================================================== salida en memoria */

/**
 * Recibe los datos del muxer (posición + bytes) como Blobs. Los navegadores pueden
 * paginar Blobs grandes a disco, lo que evita un único ArrayBuffer gigante.
 * Admite reescrituras (mp4-muxer corrige la cabecera "mdat" al final).
 */
class BlobSink {
  constructor() {
    this.parts = [];
    this.end = 0;
  }

  write(data, position) {
    const size = data.byteLength;
    if (position === this.end) {
      this.parts.push({ start: position, size, blob: new Blob([data]) });
      this.end += size;
      return;
    }
    if (position > this.end) {
      this.parts.push({ start: this.end, size: position - this.end, blob: new Blob([new Uint8Array(position - this.end)]) });
      this.parts.push({ start: position, size, blob: new Blob([data]) });
      this.end = position + size;
      return;
    }
    const wEnd = position + size;
    const next = [];
    for (const p of this.parts) {
      const pEnd = p.start + p.size;
      if (pEnd <= position || p.start >= wEnd) { next.push(p); continue; }
      if (p.start < position) next.push({ start: p.start, size: position - p.start, blob: p.blob.slice(0, position - p.start) });
      if (pEnd > wEnd) next.push({ start: wEnd, size: pEnd - wEnd, blob: p.blob.slice(wEnd - p.start) });
    }
    next.push({ start: position, size, blob: new Blob([data]) });
    next.sort((x, y) => x.start - y.start);
    this.parts = next;
    this.end = Math.max(this.end, wEnd);
  }

  toBlob(type) {
    return new Blob(this.parts.map((p) => p.blob), { type });
  }
}

/* =================================================================== audio: lectura mínima de MP4/MOV */

async function readBytes(file, start, end) {
  return new Uint8Array(await file.slice(start, end).arrayBuffer());
}

const u16 = (b, p) => (b[p] << 8) | b[p + 1];
const u32 = (b, p) => ((b[p] << 24) >>> 0) + (b[p + 1] << 16) + (b[p + 2] << 8) + b[p + 3];
const i32 = (b, p) => (b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3];
const u64 = (b, p) => u32(b, p) * 2 ** 32 + u32(b, p + 4);
const i64 = (b, p) => i32(b, p) * 2 ** 32 + u32(b, p + 4);
const fourcc = (b, p) => String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);

function forEachBox(b, start, end, fn) {
  let p = start;
  while (p + 8 <= end) {
    let size = u32(b, p);
    const type = fourcc(b, p + 4);
    let hdr = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      size = u64(b, p + 8);
      hdr = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < hdr || p + size > end) break;
    if (fn(type, p + hdr, p + size) === false) break;
    p += size;
  }
}

function findBox(b, start, end, path) {
  let range = [start, end];
  for (const t of path) {
    let found = null;
    forEachBox(b, range[0], range[1], (type, s, e) => {
      if (type === t) { found = [s, e]; return false; }
      return true;
    });
    if (!found) return null;
    range = found;
  }
  return range;
}

/** Lee la caja "moov" (esté al principio o al final) sin cargar el archivo entero. */
async function parseMp4(file) {
  const size = file.size;
  let pos = 0;
  let first = true;
  for (let guard = 0; pos + 8 <= size && guard < 100000; guard++) {
    const h = await readBytes(file, pos, Math.min(size, pos + 16));
    let boxSize = u32(h, 0);
    const type = fourcc(h, 4);
    let hdr = 8;
    if (first) {
      if (!/^(ftyp|moov|mdat|free|skip|wide|pnot|uuid)$/.test(type)) return null; // no es MP4/MOV
      first = false;
    }
    if (boxSize === 1) { boxSize = u64(h, 8); hdr = 16; } else if (boxSize === 0) { boxSize = size - pos; }
    if (boxSize < hdr) return null;
    if (type === 'moov') {
      if (boxSize > 128 * 1024 * 1024) throw new Error('Caja moov demasiado grande.');
      const moov = await readBytes(file, pos, pos + boxSize);
      return parseMovie(moov, hdr, file.size);
    }
    pos += boxSize;
  }
  return null;
}

function parseMovie(b, hdr, fileSize) {
  let movieTimescale = 1000;
  let fragmented = false;
  const traks = [];
  forEachBox(b, hdr, b.length, (type, s, e) => {
    if (type === 'mvhd') movieTimescale = b[s] === 1 ? u32(b, s + 20) : u32(b, s + 12);
    else if (type === 'mvex') fragmented = true;
    else if (type === 'trak') traks.push([s, e]);
    return true;
  });
  let audio = null;
  let video = null;
  for (const [s, e] of traks) {
    if (!audio) audio = parseAudioTrak(b, s, e, movieTimescale, fileSize);
    if (!video) video = parseVideoTrak(b, s, e, movieTimescale, fileSize);
  }
  return { fragmented, audio, video };
}

function parseEsds(b, start, end) {
  let p = start + 4; // versión y flags
  const readDesc = () => {
    const tag = b[p++];
    let len = 0;
    for (let i = 0; i < 4; i++) {
      const v = b[p++];
      len = (len << 7) | (v & 0x7f);
      if (!(v & 0x80)) break;
    }
    return { tag, len };
  };
  let d = readDesc();
  if (d.tag !== 0x03) return null;
  p += 2; // ES_ID
  const flags = b[p++];
  if (flags & 0x80) p += 2;
  if (flags & 0x40) p += 1 + b[p];
  if (flags & 0x20) p += 2;
  d = readDesc();
  if (d.tag !== 0x04) return null;
  const oti = b[p];
  p += 13;
  if (p >= end) return { oti, asc: null };
  d = readDesc();
  if (d.tag !== 0x05 || p + d.len > end) return { oti, asc: null };
  return { oti, asc: b.slice(p, p + d.len) };
}

function parseAsc(asc) {
  const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  const aot = asc[0] >> 3;
  const fi = ((asc[0] & 0x07) << 1) | (asc[1] >> 7);
  let sampleRate = rates[fi] || 0;
  let channels = (asc[1] >> 3) & 0x0f;
  if (fi === 15 && asc.length >= 5) {
    sampleRate = ((asc[1] & 0x7f) << 17) | (asc[2] << 9) | (asc[3] << 1) | (asc[4] >> 7);
    channels = (asc[4] >> 3) & 0x0f;
  }
  return { aot, sampleRate, channels };
}

/** Devuelve la pista de audio con su tabla de muestras, o null si no es una pista de audio. */
function parseAudioTrak(b, s, e, movieTimescale, fileSize) {
  const mdia = findBox(b, s, e, ['mdia']);
  if (!mdia) return null;
  const hdlr = findBox(b, mdia[0], mdia[1], ['hdlr']);
  if (!hdlr || fourcc(b, hdlr[0] + 8) !== 'soun') return null;
  const mdhd = findBox(b, mdia[0], mdia[1], ['mdhd']);
  const stbl = findBox(b, mdia[0], mdia[1], ['minf', 'stbl']);
  if (!mdhd || !stbl) return { codec: 'other', n: 0 };
  const timescale = b[mdhd[0]] === 1 ? u32(b, mdhd[0] + 20) : u32(b, mdhd[0] + 12);
  const get = (t) => findBox(b, stbl[0], stbl[1], [t]);

  // Descripción de la muestra
  const stsd = get('stsd');
  if (!stsd) return { codec: 'other', n: 0 };
  const entry = stsd[0] + 8;
  const entrySize = u32(b, entry);
  const format = fourcc(b, entry + 4);
  const es = entry + 8;
  const entryEnd = Math.min(stsd[1], entry + entrySize);
  const version = u16(b, es + 8);
  let channels = u16(b, es + 16);
  let sampleRate = u32(b, es + 24) >>> 16;
  let childStart = es + 28;
  if (version === 1) childStart += 16;
  if (version === 2) {
    const dv = new DataView(b.buffer, b.byteOffset);
    sampleRate = Math.round(dv.getFloat64(es + 32));
    channels = u32(b, es + 40);
    childStart += 36;
  }
  let esds = findBox(b, childStart, entryEnd, ['esds']);
  if (!esds) {
    const wave = findBox(b, childStart, entryEnd, ['wave']);
    if (wave) esds = findBox(b, wave[0], wave[1], ['esds']);
  }
  let codec = 'other';
  let asc = null;
  if (format === 'mp4a' && esds) {
    const r = parseEsds(b, esds[0], esds[1]);
    if (r && r.asc && r.asc.length >= 2 && [0x40, 0x66, 0x67, 0x68].includes(r.oti)) {
      codec = 'aac';
      asc = r.asc;
    }
  }

  const table = readSampleTable(b, get, fileSize, 1024);
  if (!table) return { codec: 'other', n: 0 };
  const { n, sizes, offsets, dts, durs } = table;
  const { delay, mediaStart } = readEditList(b, s, e, movieTimescale);
  return { codec, format, asc, channels, sampleRate, timescale, n, sizes, offsets, dts, durs, delay, mediaStart };
}

/**
 * Tabla de muestras de una pista (stbl): tamaño, posición en el archivo, tiempo de
 * decodificación y duración de cada muestra; para video también el desfase de composición
 * (ctts) y qué muestras son cuadros clave (stss).
 */
function readSampleTable(b, get, fileSize, fallbackDur) {
  const stts = get('stts');
  const stsc = get('stsc');
  const stsz = get('stsz');
  const stco = get('stco');
  const co64 = get('co64');
  if (!stts || !stsc || !stsz || !(stco || co64)) return null;

  // Tamaños
  const fixed = u32(b, stsz[0] + 4);
  let n = u32(b, stsz[0] + 8);
  const sizes = new Uint32Array(n);
  for (let i = 0; i < n; i++) sizes[i] = fixed || u32(b, stsz[0] + 12 + 4 * i);

  // Tiempos de decodificación y duraciones
  const dts = new Float64Array(n);
  const durs = new Uint32Array(n);
  let k = 0;
  let t = 0;
  const sttsCount = u32(b, stts[0] + 4);
  for (let j = 0; j < sttsCount && k < n; j++) {
    const count = u32(b, stts[0] + 8 + 8 * j);
    const delta = u32(b, stts[0] + 12 + 8 * j);
    for (let c = 0; c < count && k < n; c++) { dts[k] = t; durs[k] = delta; t += delta; k++; }
  }
  for (; k < n; k++) { dts[k] = t; durs[k] = durs[k - 1] || fallbackDur; t += durs[k]; }

  // Posición de cada muestra en el archivo
  const chunkCount = stco ? u32(b, stco[0] + 4) : u32(b, co64[0] + 4);
  const chunkOffsets = new Float64Array(chunkCount);
  for (let j = 0; j < chunkCount; j++) {
    chunkOffsets[j] = stco ? u32(b, stco[0] + 8 + 4 * j) : u64(b, co64[0] + 8 + 8 * j);
  }
  const offsets = new Float64Array(n);
  const scCount = u32(b, stsc[0] + 4);
  let si = 0;
  for (let ei = 0; ei < scCount && si < n; ei++) {
    const firstChunk = u32(b, stsc[0] + 8 + 12 * ei);
    const perChunk = u32(b, stsc[0] + 12 + 12 * ei);
    const nextFirst = ei + 1 < scCount ? u32(b, stsc[0] + 8 + 12 * (ei + 1)) : chunkCount + 1;
    for (let chunk = firstChunk; chunk < nextFirst && chunk <= chunkCount && si < n; chunk++) {
      let off = chunkOffsets[chunk - 1];
      for (let q = 0; q < perChunk && si < n; q++) { offsets[si] = off; off += sizes[si]; si++; }
    }
  }
  n = Math.min(n, si);
  while (n > 0 && offsets[n - 1] + sizes[n - 1] > fileSize) n--; // archivo truncado

  // Desfase de composición (cuadros B): pts = dts + ctts
  let cts = null;
  const ctts = get('ctts');
  if (ctts) {
    cts = new Int32Array(n);
    const signed = b[ctts[0]] === 1;
    const count = u32(b, ctts[0] + 4);
    let q = 0;
    for (let j = 0; j < count && q < n; j++) {
      const c = u32(b, ctts[0] + 8 + 8 * j);
      const off = signed ? i32(b, ctts[0] + 12 + 8 * j) : u32(b, ctts[0] + 12 + 8 * j);
      for (let r = 0; r < c && q < n; r++) cts[q++] = off;
    }
  }

  // Cuadros clave (sin stss, todas las muestras lo son)
  let sync = null;
  const stss = get('stss');
  if (stss) {
    sync = new Uint8Array(n);
    const count = u32(b, stss[0] + 4);
    for (let j = 0; j < count; j++) {
      const idx = u32(b, stss[0] + 8 + 4 * j) - 1;
      if (idx >= 0 && idx < n) sync[idx] = 1;
    }
  }

  return { n, sizes, offsets, dts, durs, cts, sync };
}

/** Lista de edición: retardo inicial (tramos vacíos) e instante de la pista donde empieza. */
function readEditList(b, s, e, movieTimescale) {
  let delay = 0;
  let mediaStart = 0;
  const elst = findBox(b, s, e, ['edts', 'elst']);
  if (elst) {
    const v = b[elst[0]];
    const count = u32(b, elst[0] + 4);
    let p = elst[0] + 8;
    for (let j = 0; j < count; j++) {
      const segDur = v === 1 ? u64(b, p) : u32(b, p);
      const mediaTime = v === 1 ? i64(b, p + 8) : i32(b, p + 4);
      p += v === 1 ? 20 : 12;
      if (mediaTime === -1) { delay += segDur / movieTimescale; continue; }
      mediaStart = mediaTime;
      break;
    }
  }
  return { delay, mediaStart };
}

const hex2 = (x) => x.toString(16).padStart(2, '0');
const dec2 = (x) => String(x).padStart(2, '0');

/** Cadena de códec de WebCodecs a partir de la caja de configuración del MP4. */
function videoCodecString(format, box, b) {
  const [s, e] = box.range;
  if (box.type === 'avcC' && e - s >= 4) {
    return `${format === 'avc3' ? 'avc3' : 'avc1'}.${hex2(b[s + 1])}${hex2(b[s + 2])}${hex2(b[s + 3])}`;
  }
  if (box.type === 'hvcC' && e - s >= 13) {
    const space = ['', 'A', 'B', 'C'][b[s + 1] >> 6];
    const tier = (b[s + 1] >> 5) & 1 ? 'H' : 'L';
    const profile = b[s + 1] & 0x1f;
    let compat = u32(b, s + 2);
    let rev = 0;
    for (let i = 0; i < 32; i++) { rev = (rev << 1) | (compat & 1); compat >>>= 1; }
    const level = b[s + 12];
    const cons = [];
    for (let i = 6; i < 12; i++) cons.push(b[s + i]);
    while (cons.length && cons[cons.length - 1] === 0) cons.pop();
    const tail = cons.map((x) => x.toString(16).toUpperCase()).join('.');
    const prefix = format === 'hev1' ? 'hev1' : 'hvc1';
    return `${prefix}.${space}${profile}.${(rev >>> 0).toString(16).toUpperCase()}.${tier}${level}${tail ? `.${tail}` : ''}`;
  }
  if (box.type === 'vpcC' && e - s >= 7) {
    return `vp09.${dec2(b[s + 4])}.${dec2(b[s + 5])}.${dec2(b[s + 6] >> 4)}`;
  }
  if (box.type === 'av1C' && e - s >= 4) {
    const profile = b[s + 1] >> 5;
    const level = b[s + 1] & 0x1f;
    const tier = b[s + 2] >> 7 ? 'H' : 'M';
    const high = (b[s + 2] >> 6) & 1;
    const twelve = (b[s + 2] >> 5) & 1;
    return `av01.${profile}.${dec2(level)}${tier}.${dec2(high ? (twelve ? 12 : 10) : 8)}`;
  }
  return null;
}

/** Giro de presentación (0, 90, 180 o 270, sentido horario) según la matriz de tkhd. */
function trackRotation(b, s, e) {
  const tkhd = findBox(b, s, e, ['tkhd']);
  if (!tkhd) return 0;
  const p = tkhd[0] + (b[tkhd[0]] === 1 ? 52 : 40);
  if (p + 16 > tkhd[1]) return 0;
  const a = i32(b, p) / 65536;
  const bb = i32(b, p + 4) / 65536;
  const deg = Math.round((Math.atan2(bb, a) * 180) / Math.PI / 90) * 90;
  return ((deg % 360) + 360) % 360;
}

/** Devuelve la pista de video con su configuración para VideoDecoder, o null. */
function parseVideoTrak(b, s, e, movieTimescale, fileSize) {
  const mdia = findBox(b, s, e, ['mdia']);
  if (!mdia) return null;
  const hdlr = findBox(b, mdia[0], mdia[1], ['hdlr']);
  if (!hdlr || fourcc(b, hdlr[0] + 8) !== 'vide') return null;
  const mdhd = findBox(b, mdia[0], mdia[1], ['mdhd']);
  const stbl = findBox(b, mdia[0], mdia[1], ['minf', 'stbl']);
  if (!mdhd || !stbl) return { supported: false, reason: 'pista incompleta' };
  const timescale = b[mdhd[0]] === 1 ? u32(b, mdhd[0] + 20) : u32(b, mdhd[0] + 12);
  const get = (t) => findBox(b, stbl[0], stbl[1], [t]);

  const stsd = get('stsd');
  if (!stsd || u32(b, stsd[0] + 4) < 1) return { supported: false, reason: 'sin descripción' };
  const entry = stsd[0] + 8;
  const entryEnd = Math.min(stsd[1], entry + u32(b, entry));
  const format = fourcc(b, entry + 4);
  const codedWidth = u16(b, entry + 32);
  const codedHeight = u16(b, entry + 34);
  let box = null;
  forEachBox(b, entry + 86, entryEnd, (type, cs, ce) => {
    if (/^(avcC|hvcC|vpcC|av1C)$/.test(type)) { box = { type, range: [cs, ce] }; return false; }
    return true;
  });
  const codec = box ? videoCodecString(format, box, b) : null;
  if (!codec) return { supported: false, reason: `códec ${format}` };

  const table = readSampleTable(b, get, fileSize, Math.max(1, Math.round(timescale / 30)));
  if (!table || !table.n) return { supported: false, reason: 'sin muestras' };
  const { delay, mediaStart } = readEditList(b, s, e, movieTimescale);
  return {
    supported: true,
    format,
    codec,
    // vpcC no se pasa como descripción; avcC/hvcC/av1C sí.
    description: box.type === 'vpcC' ? null : b.slice(box.range[0], box.range[1]),
    codedWidth,
    codedHeight,
    rotation: trackRotation(b, s, e),
    timescale,
    delay,
    mediaStart,
    ...table,
  };
}

/** Copia las muestras AAC originales al MP4 de salida, sin decodificar ni recomprimir. */
class AacCopySource {
  constructor(file, track) {
    this.file = file;
    this.t = track;
    this.i = 0;
    this.block = null;
    this.muxer = null;
    this.first = true;
    this.lastTs = 0;
    const a = parseAsc(track.asc);
    this.sampleRate = track.sampleRate || a.sampleRate || track.timescale;
    this.channels = track.channels || a.channels || 2;
    this.meta = {
      decoderConfig: {
        codec: `mp4a.40.${a.aot || 2}`,
        sampleRate: this.sampleRate,
        numberOfChannels: this.channels,
        description: track.asc,
      },
    };
    this.label = 'AAC original';
  }

  get muxerConfig() {
    return { codec: 'aac', numberOfChannels: this.channels, sampleRate: this.sampleRate };
  }

  attach(muxer) { this.muxer = muxer; }

  timeOf(i) {
    return (this.t.dts[i] - this.t.mediaStart) / this.t.timescale + this.t.delay;
  }

  async read(i) {
    const t = this.t;
    if (!this.block || i < this.block.first || i > this.block.last) {
      const start = t.offsets[i];
      let end = start + t.sizes[i];
      let last = i;
      while (last + 1 < t.n && t.offsets[last + 1] === end && end - start < 1 << 20) {
        last++;
        end += t.sizes[last];
      }
      this.block = { first: i, last, start, bytes: await readBytes(this.file, start, end) };
    }
    const off = t.offsets[i] - this.block.start;
    return this.block.bytes.subarray(off, off + t.sizes[i]);
  }

  async pumpUntil(tSec) {
    const t = this.t;
    while (this.i < t.n) {
      const i = this.i;
      const start = this.timeOf(i);
      if (start > tSec) break;
      const dur = t.durs[i] / t.timescale;
      if (start + dur > 1e-6) {
        const data = await this.read(i);
        const ts = Math.max(this.lastTs, Math.round(Math.max(0, start) * 1e6));
        this.muxer.addAudioChunkRaw(data, 'key', ts, Math.round(dur * 1e6), this.first ? this.meta : undefined);
        this.first = false;
        this.lastTs = ts;
      }
      this.i++;
    }
  }

  async finish() { await this.pumpUntil(Infinity); }

  close() { this.block = null; }
}

/** Decodifica el audio (Web Audio) y lo vuelve a codificar con AudioEncoder (AAC u Opus). */
class ReencodeAudioSource {
  static async create(file, signal) {
    let buffer = await file.arrayBuffer();
    checkAbort(signal);
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OAC) throw new Error('Web Audio no disponible.');
    const ctx = new OAC(2, 48000, 48000);
    const audioBuffer = await new Promise((resolve, reject) => {
      const p = ctx.decodeAudioData(buffer, resolve, reject);
      if (p && typeof p.then === 'function') p.then(resolve, reject);
    });
    buffer = null;
    checkAbort(signal);
    const channels = Math.min(2, audioBuffer.numberOfChannels);
    const sel = await pickAudioEncoderConfig(channels, audioBuffer.sampleRate);
    if (!sel) throw new Error('No hay un codificador de audio compatible.');
    return new ReencodeAudioSource(audioBuffer, channels, sel);
  }

  constructor(audioBuffer, channels, sel) {
    this.buffer = audioBuffer;
    this.channels = channels;
    this.sampleRate = audioBuffer.sampleRate;
    this.total = audioBuffer.length;
    this.pos = 0;
    this.sel = sel;
    this.error = null;
    this.muxer = null;
    this.label = `${sel.label} recodificado`;
    this.encoder = new AudioEncoder({
      output: (chunk, meta) => {
        try { this.muxer.addAudioChunk(chunk, meta); } catch (e) { this.error = this.error || e; }
      },
      error: (e) => { this.error = this.error || e; },
    });
    this.encoder.configure(sel.config);
  }

  get muxerConfig() {
    return { codec: this.sel.muxCodec, numberOfChannels: this.channels, sampleRate: this.sampleRate };
  }

  attach(muxer) { this.muxer = muxer; }

  async pumpUntil(tSec) {
    const target = Math.min(this.total, Math.ceil(tSec * this.sampleRate));
    const CHUNK = 4096;
    while (this.pos < target) {
      if (this.error) throw this.error;
      const n = Math.min(CHUNK, this.total - this.pos);
      const data = new Float32Array(n * this.channels);
      for (let c = 0; c < this.channels; c++) {
        data.set(this.buffer.getChannelData(c).subarray(this.pos, this.pos + n), c * n);
      }
      const audioData = new AudioData({
        format: 'f32-planar',
        sampleRate: this.sampleRate,
        numberOfFrames: n,
        numberOfChannels: this.channels,
        timestamp: Math.round((this.pos / this.sampleRate) * 1e6),
        data,
      });
      this.encoder.encode(audioData);
      audioData.close();
      this.pos += n;
      if (this.encoder.encodeQueueSize > 32) await drainEncoder(this.encoder, 8);
    }
    if (this.error) throw this.error;
  }

  async finish() {
    await this.pumpUntil(Infinity);
    await this.encoder.flush();
    if (this.error) throw this.error;
  }

  close() {
    try { if (this.encoder.state !== 'closed') this.encoder.close(); } catch { /* cerrado */ }
    this.buffer = null;
  }
}

async function drainEncoder(encoder, max, signal) {
  while (encoder.encodeQueueSize > max) {
    checkAbort(signal);
    if (encoder.state === 'closed') return;
    if ('ondequeue' in encoder) {
      await Promise.race([new Promise((r) => encoder.addEventListener('dequeue', r, { once: true })), sleep(50)]);
    } else {
      await sleep(4);
    }
  }
}

/* =================================================================== captura de cuadros */

function makeCaptureCanvas(w, h) {
  if (typeof OffscreenCanvas === 'function') {
    try {
      const c = new OffscreenCanvas(w, h);
      const ctx = c.getContext('2d', { alpha: false });
      if (ctx && typeof c.transferToImageBitmap === 'function') {
        return { ctx, take: () => Promise.resolve(c.transferToImageBitmap()) };
      }
    } catch { /* se usa un canvas normal */ }
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { alpha: false });
  return { ctx, take: () => createImageBitmap(c) };
}

/**
 * Obtiene los cuadros del video reproduciéndolo (silenciado) y capturando cada cuadro
 * presentado con requestVideoFrameCallback. Si el procesamiento va más lento que la
 * reproducción, pausa el video hasta ponerse al día: el resultado no depende del tiempo
 * real. Solo guarda en memoria unos pocos cuadros a la vez.
 */
class PlaybackCapture {
  constructor(video, opts) {
    this.video = video;
    this.opts = opts;
    this.chain = Promise.resolve();
  }

  run() {
    const v = this.video;
    const { width, height, totalOut, signal, tsBase, onProcessed } = this.opts;
    // detect: detectar la cara en cada cuadro (fase de análisis).
    // keepBitmap: entregar el cuadro para dibujarlo (fase de generación).
    const detect = this.opts.detect !== false;
    const keepBitmap = this.opts.keepBitmap !== false;
    // fps: instantes que se necesitan (i/fps). 30 para generar el video, 15 para el análisis.
    const fps = this.opts.fps || FPS;
    // Velocidad adaptativa: se reproduce más rápido mientras el equipo no pierde cuadros.
    const adaptive = this.opts.adaptiveRate === true;
    const cap = makeCaptureCanvas(width, height);
    // Con el detector en el hilo principal, cada detección bloquea la página mientras el video
    // sigue avanzando y se perderían cuadros: se pausa tras cada cuadro capturado.
    const mainThread = detect && !detector.worker;
    const maxInFlight = mainThread ? 1 : MAX_IN_FLIGHT;
    const resumeAt = mainThread ? 0 : 1;

    return new Promise((resolve, reject) => {
      const queue = [];
      const listeners = [];
      const drainWaiters = [];
      let lastM = -1;
      let interval = 0;
      let captured = 0;
      let recovered = 0;
      let ended = false;
      let consuming = false;
      let finished = false;
      let bpPaused = false;
      let hidden = false;
      let recovering = false;
      let lastSynthetic = false; // lastM viene de una búsqueda (no es el tiempo exacto de un cuadro)
      let lastPF = -1;           // presentedFrames del último callback (-1: desconocido)
      let lastDropped = 0;
      let watchdog = 0;
      let lastCT = -1;
      let lastMove = performance.now();

      const on = (target, type, fn) => {
        target.addEventListener(type, fn);
        listeners.push(() => target.removeEventListener(type, fn));
      };
      const cleanup = () => {
        finished = true;
        listeners.forEach((off) => off());
        clearInterval(watchdog);
        try { v.pause(); } catch { /* nada */ }
        try { v.playbackRate = 1; } catch { /* nada */ }
        for (const item of queue) item.resultP.then((r) => r.bitmap && r.bitmap.close(), () => {});
        queue.length = 0;
        drainWaiters.splice(0).forEach((fn) => fn());
      };
      const fail = (e) => {
        if (finished) return;
        cleanup();
        reject(e);
      };
      const maybeFinish = () => {
        if (!finished && ended && !recovering && !consuming && queue.length === 0) {
          cleanup();
          if (recovered) console.info(`[FaceOverlay] ${recovered} cuadros recuperados con búsqueda exacta.`);
          if (adaptive) console.info(`[FaceOverlay] Velocidad de reproducción: ×${rateLog.join(' → ×')} (máx. ×${RATES[maxRateIdx]}) · ${workMs.toFixed(1)} ms por cuadro.`);
          resolve({ captured, recovered, maxRate: RATES[maxRateIdx] });
        }
      };
      const resumeIfPossible = () => {
        if (finished || ended || hidden || recovering || !bpPaused || queue.length > resumeAt) return;
        bpPaused = false;
        playSafe(v, fail);
      };

      // ¿Algún cuadro de salida (t = i/30) mostrará este cuadro de origen?
      const needed = (m) => {
        const i = Math.ceil(m * fps - 1e-6);
        if (captured === 0) return true;
        if (i >= totalOut) return false;
        if (!interval) return true;
        return i / fps < m + interval * 0.98;
      };

      // ---- velocidad de reproducción adaptativa
      const RATES = [1, 1.5, 2, 3, 4];
      let rateIdx = 0;
      let maxRateIdx = 0;
      let cleanSince = performance.now(); // desde cuándo no se pierden cuadros
      let ceiling = RATES.length - 1;     // tope temporal tras perder cuadros
      let ceilingUntil = 0;
      let bpPauses = 0;                   // pausas por estar el procesamiento al límite
      let rateChangedAt = 0;
      let workMs = 0;                     // tiempo medio de procesamiento por cuadro (ms)
      const addWork = (ms) => { workMs = workMs ? workMs * 0.9 + ms * 0.1 : ms; };
      const rateLog = [1];
      // Tiempo dedicado a recuperar cuadros perdidos (búsquedas exactas) en los últimos 3 s.
      // Recuperar unos pocos cuadros cuesta poco; si se lleva mucho tiempo, conviene ir más despacio.
      const recLog = [];
      const recoveryShare = (now) => {
        while (recLog.length && now - recLog[0][0] > 3000) recLog.shift();
        return recLog.reduce((a, r) => a + r[1], 0) / 3000;
      };
      const applyRate = () => {
        rateChangedAt = performance.now();
        rateLog.push(RATES[rateIdx]);
        try { v.playbackRate = RATES[rateIdx]; } catch { /* sin cambio de velocidad */ }
      };
      // Se baja un escalón y no se vuelve a intentar esa velocidad en 60 s: así, en los equipos
      // en los que ir más rápido no compensa, el coste de probar es pequeño.
      const slowDown = () => {
        const now = performance.now();
        cleanSince = now;
        if (!adaptive || rateIdx === 0) return;
        ceiling = rateIdx - 1;
        ceilingUntil = now + 60000;
        rateIdx = ceiling;
        applyRate();
      };
      const maybeSpeedUp = (now) => {
        if (!adaptive || v.paused) { bpPauses = 0; return; }
        const top = now < ceilingUntil ? ceiling : RATES.length - 1;
        // Si el procesamiento ya va al límite (pausas frecuentes), ir más rápido no ayuda.
        const busy = bpPauses > 2;
        bpPauses = 0;
        if (busy || rateIdx >= top || now - rateChangedAt < 900 || now - cleanSince < 900) return;
        if (recoveryShare(now) > 0.1) return;
        // Margen: con la velocidad siguiente, ¿qué parte del tiempo se iría en procesar cuadros?
        // Si pasa de ~45 %, el navegador empezaría a saltarse cuadros y no compensa.
        const perSec = Math.min(fps, interval ? 1 / interval : fps);
        if (RATES[rateIdx + 1] * perSec * (workMs / 1000) > 0.45) return;
        rateIdx++;
        maxRateIdx = Math.max(maxRateIdx, rateIdx);
        cleanSince = now;
        applyRate();
      };

      const pump = async () => {
        if (consuming || finished) return;
        consuming = true;
        try {
          while (queue.length && !finished) {
            const item = queue[0];
            const r = await item.resultP;
            queue.shift();
            drainWaiters.splice(0).forEach((fn) => fn());
            if (finished) { if (r.bitmap) r.bitmap.close(); break; }
            if (r.error) console.warn('[FaceOverlay] Detección fallida en un cuadro:', r.error);
            const w0 = performance.now();
            await onProcessed(item.m, r.bitmap, r.result);
            addWork(performance.now() - w0 + (item.captureMs || 0));
            resumeIfPossible();
          }
        } catch (e) {
          consuming = false;
          fail(e);
          return;
        }
        consuming = false;
        maybeFinish();
      };

      // Copia el cuadro que muestra ahora el video y lo pone en cola para detectar el rostro.
      const capture = (m) => {
        const c0 = performance.now();
        cap.ctx.drawImage(v, 0, 0, width, height);
        const bitmapP = cap.take();
        const captureMs = performance.now() - c0;
        let resultP;
        if (detect) {
          resultP = this.chain.then(() => bitmapP).then((bmp) => detector.detectVideo(bmp, tsBase + m * 1000, keepBitmap));
          this.chain = resultP.catch(() => {});
        } else {
          resultP = bitmapP.then((bmp) => ({ result: null, bitmap: bmp, error: null }));
        }
        queue.push({ m, resultP, captureMs });
        captured++;
        pump();
      };

      // Instantes de salida (i/30) posteriores a `from` y anteriores a `to` que deberían mostrar
      // un cuadro de origen que no se llegó a capturar.
      const missingTargets = (from, to) => {
        const start = from < 0 ? 0 : from + (interval || 1 / fps) * 0.9;
        const list = [];
        for (let i = Math.ceil(start * fps - 1e-6); i < totalOut && i / fps < to - 1e-6; i++) list.push(i / fps);
        return list;
      };

      // Si el navegador no llegó a presentar algunos cuadros (equipo sobrecargado, ventana
      // tapada…), se recuperan con búsquedas exactas (seek) antes de seguir reproduciendo.
      // Es más lento que reproducir, pero el resultado no se salta cuadros.
      const recover = async (targets) => {
        recovering = true;
        const recStart = performance.now();
        const atEnd = v.ended;
        v.pause();
        try {
          for (const t of targets) {
            while (!finished && queue.length >= maxInFlight) {
              await new Promise((r) => drainWaiters.push(r));
            }
            if (finished) return;
            await seekVideo(v, t, signal);
            if (finished) return;
            capture(t);
            recovered++;
            lastM = t;
            lastSynthetic = true;
          }
        } finally {
          recovering = false;
          lastPF = -1;
          lastDropped = droppedFrames();
        }
        if (adaptive && !atEnd) {
          const now = performance.now();
          recLog.push([now, now - recStart]);
          if (recoveryShare(now) > 0.25) slowDown();
        }
        bpPaused = true;
        resumeIfPossible();
      };

      const droppedFrames = () => {
        try { return v.getVideoPlaybackQuality().droppedVideoFrames || 0; } catch { return 0; }
      };

      const onFrame = (_now, meta) => {
        if (finished) return;
        try {
          const m = meta.mediaTime;
          const pf = typeof meta.presentedFrames === 'number' ? meta.presentedFrames : -1;
          const dropped = droppedFrames();
          if (!recovering && m > lastM + 1e-6) {
            const d = lastM >= 0 ? m - lastM : m;
            // ¿Se saltó cuadros? Lo dicen presentedFrames (callbacks perdidos) y droppedVideoFrames
            // (cuadros descartados); sin esos datos, un salto de tiempo anormal.
            let gap;
            if (lastM < 0) gap = m > 1.5 / FPS;
            else if (pf >= 0 && lastPF >= 0) gap = (pf - lastPF > 1 || dropped > lastDropped) && (!interval || d > interval * 1.4);
            else gap = interval > 0 && d > interval * 1.6;
            const targets = gap ? missingTargets(lastM, m) : [];
            if (targets.length) {
              recover(targets).catch(fail);
            } else {
              if (lastM >= 0 && !gap && !lastSynthetic && d > 0.002 && d < 0.25) {
                interval = interval ? interval * 0.85 + d * 0.15 : d;
              }
              if (needed(m)) capture(m);
              lastM = m;
              lastSynthetic = false;
            }
          }
          if (!recovering) {
            lastPF = pf;
            lastDropped = dropped;
          }
          if (!recovering && queue.length >= maxInFlight && !v.paused) {
            bpPauses++;
            bpPaused = true;
            v.pause();
          }
        } catch (e) {
          fail(e);
          return;
        }
        v.requestVideoFrameCallback(onFrame);
      };

      on(v, 'ended', () => {
        // Deja pasar el último callback de cuadro antes de cerrar.
        setTimeout(() => {
          if (finished || recovering || !v.ended) return;
          // ¿Faltan cuadros del final que el navegador no llegó a presentar?
          const targets = missingTargets(lastM, v.duration);
          if (targets.length) { recover(targets).catch(fail); return; }
          ended = true;
          maybeFinish();
        }, 250);
      });
      // Error del reproductor: se reabre el video y se sigue desde el último cuadro procesado
      // (hasta 3 veces). Si vuelve a fallar, se informa con el detalle técnico.
      let revives = 0;
      on(v, 'error', () => {
        if (finished || recovering) return;
        const info = mediaErrorInfo(v);
        if (revives >= 3) {
          const err = codedError('VIDEO_DECODE', 'Error al decodificar el video.');
          err.detail = `${info} en ${Math.max(0, lastM).toFixed(2)} s, tras ${revives} reintentos`;
          fail(err);
          return;
        }
        revives++;
        console.warn(`[FaceOverlay] Error del reproductor (${info}) en ${lastM.toFixed(2)} s: reabriendo (intento ${revives}).`);
        recovering = true;
        reviveVideo(v, Math.max(0, lastM), signal).then(() => {
          recovering = false;
          lastPF = -1;
          lastDropped = droppedFrames();
          lastMove = performance.now();
          if (finished) return;
          slowDown();
          applyRate(); // load() vuelve a la velocidad normal
          v.requestVideoFrameCallback(onFrame);
          bpPaused = true;
          resumeIfPossible();
        }, (e) => {
          recovering = false;
          if (e && e.code === 'VIDEO_DECODE') e.detail = `${info}; no se pudo reabrir (${mediaErrorInfo(v)})`;
          fail(e);
        });
      });
      on(document, 'visibilitychange', () => {
        if (finished || ended) return;
        if (document.hidden) {
          hidden = true;
          if (!recovering) v.pause();
        } else if (hidden) {
          hidden = false;
          if (recovering) return; // al terminar la recuperación se reanuda sola
          // Vuelve al último cuadro procesado para no perder los que pasaron en segundo plano.
          if (lastM >= 0) v.currentTime = lastM;
          if (bpPaused) resumeIfPossible();
          else playSafe(v, fail);
        }
      });
      if (signal) on(signal, 'abort', () => fail(signal.reason || abortError()));

      watchdog = setInterval(() => {
        const now = performance.now();
        if (finished || hidden || ended || recovering || v.ended) { lastMove = now; return; }
        maybeSpeedUp(now);
        if (v.paused) {
          // Pausa que nadie pidió (p. ej. un play() interrumpido): se reanuda.
          if (bpPaused) lastMove = now;
          else if (now - lastMove > 2500) { lastMove = now; playSafe(v, fail); }
          return;
        }
        if (v.currentTime !== lastCT) { lastCT = v.currentTime; lastMove = now; return; }
        const stuck = now - lastMove;
        if (stuck > 4000 && v.duration - v.currentTime < 0.5) { ended = true; maybeFinish(); return; }
        if (stuck > 30000) { fail(codedError('VIDEO_STALL', 'El video dejó de avanzar.')); return; }
        if (stuck > 8000) playSafe(v, () => {});
      }, 1000);

      v.requestVideoFrameCallback(onFrame);
      playSafe(v, fail);
    });
  }
}

/* =================================================================== lectura directa (WebCodecs) */

/**
 * Prepara la lectura directa de un MP4/MOV: los cuadros se decodifican con VideoDecoder sin
 * reproducir el video, tan rápido como lo permita el equipo. Devuelve null si no es posible
 * (otro contenedor, MP4 fragmentado, códec no soportado…); entonces se reproduce el video.
 */
async function planDecode(movie, video) {
  if (!caps.secure || typeof VideoDecoder !== 'function' || typeof EncodedVideoChunk !== 'function') {
    return { ok: false, reason: 'el navegador no tiene VideoDecoder' };
  }
  if (!movie) return { ok: false, reason: 'no es MP4/MOV' };
  if (movie.fragmented) return { ok: false, reason: 'MP4 fragmentado' };
  const t = movie.video;
  if (!t) return { ok: false, reason: 'sin pista de video' };
  if (!t.supported) return { ok: false, reason: t.reason };
  const config = {
    codec: t.codec,
    codedWidth: t.codedWidth || undefined,
    codedHeight: t.codedHeight || undefined,
    ...(t.description ? { description: t.description } : {}),
  };
  try {
    const { supported } = await VideoDecoder.isConfigSupported(config);
    if (!supported) return { ok: false, reason: `códec ${t.codec} no soportado` };
  } catch (e) {
    return { ok: false, reason: `códec ${t.codec}: ${e.message}` };
  }
  // El giro de la pista debe cuadrar con lo que muestra el navegador.
  const swapped = t.rotation % 180 === 90;
  const w = swapped ? t.codedHeight : t.codedWidth;
  const h = swapped ? t.codedWidth : t.codedHeight;
  if (w && h && video.width && video.height && Math.abs(w / h - video.width / video.height) > 0.05) {
    return { ok: false, reason: `proporción inesperada (${w}×${h} frente a ${video.width}×${video.height})` };
  }
  return { ok: true, track: t, config, label: t.codec.split('.')[0].toUpperCase() };
}

/** Cuadros del video decodificados en orden de presentación: { m (s), frame (VideoFrame) }. */
class Mp4FrameSource {
  constructor(file, decode, duration) {
    this.file = file;
    this.t = decode.track;
    this.config = decode.config;
    this.duration = duration;
    const t = this.t;
    // Instante de presentación (s) de cada muestra, como lo cuenta el reproductor.
    this.times = new Float64Array(t.n);
    for (let i = 0; i < t.n; i++) {
      const pts = t.dts[i] + (t.cts ? t.cts[i] : 0) - t.mediaStart;
      this.times[i] = pts / t.timescale + t.delay;
    }
    this.sorted = Float64Array.from(this.times).sort();
  }

  /** Instante del cuadro siguiente al que empieza en m (o el final del video). */
  nextTime(m) {
    const a = this.sorted;
    let lo = 0;
    let hi = a.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (a[mid] <= m + 2e-6) lo = mid + 1; else hi = mid; // m viene redondeado a µs
    }
    return lo < a.length ? a[lo] : Math.max(this.duration, m + 1e-3);
  }

  async *frames(signal) {
    const t = this.t;
    const out = [];
    let failure = null;
    let wake = null;
    const notify = () => { if (wake) { const w = wake; wake = null; w(); } };
    const decoder = new VideoDecoder({
      output: (frame) => { out.push(frame); notify(); },
      error: (e) => { failure = failure || e; notify(); },
    });
    decoder.addEventListener('dequeue', notify);
    decoder.configure(this.config);

    // Lectura por bloques de muestras contiguas (máx. 8 MB) para no pedir el archivo trozo a trozo.
    let buf = null;
    let bufStart = 0;
    let bufEnd = 0;
    const sampleBytes = async (i) => {
      const start = t.offsets[i];
      const end = start + t.sizes[i];
      if (!buf || start < bufStart || end > bufEnd) {
        let j = i;
        let last = end;
        while (j + 1 < t.n && t.offsets[j + 1] >= start && t.offsets[j + 1] + t.sizes[j + 1] - start <= 8 * 1024 * 1024) {
          j++;
          last = Math.max(last, t.offsets[j] + t.sizes[j]);
        }
        buf = await readBytes(this.file, start, last);
        bufStart = start;
        bufEnd = last;
      }
      return buf.subarray(start - bufStart, end - bufStart);
    };

    let i = 0;
    let flushed = false;
    let flushing = false;
    try {
      while (true) {
        if (failure) throw codedError('DECODER', `VideoDecoder: ${failure.message || failure}`, failure);
        checkAbort(signal);
        if (out.length) {
          const frame = out.shift();
          const m = frame.timestamp / 1e6;
          if (m < -1e-4) { frame.close(); continue; } // antes del inicio (lista de edición)
          yield { m, frame };
          continue;
        }
        if (i < t.n && decoder.decodeQueueSize < 4) {
          const data = await sampleBytes(i);
          const key = i === 0 || !t.sync || t.sync[i] === 1;
          decoder.decode(new EncodedVideoChunk({
            type: key ? 'key' : 'delta',
            timestamp: Math.round(this.times[i] * 1e6),
            duration: Math.round((t.durs[i] / t.timescale) * 1e6),
            data,
          }));
          i++;
          continue;
        }
        if (i >= t.n && !flushing) {
          flushing = true;
          decoder.flush().then(() => { flushed = true; notify(); }, (e) => { failure = failure || e; notify(); });
          continue;
        }
        if (flushed && !out.length) break;
        await new Promise((r) => { wake = r; setTimeout(r, 50); });
      }
    } finally {
      for (const f of out.splice(0)) f.close();
      try { if (decoder.state !== 'closed') decoder.close(); } catch { /* cerrado */ }
    }
  }
}

/**
 * Igual que PlaybackCapture, pero con los cuadros de Mp4FrameSource: no depende de la
 * reproducción, así que no pierde cuadros ni tiene que esperar al tiempo real.
 */
class DecoderCapture {
  constructor(source, opts) {
    this.source = source;
    this.opts = opts;
  }

  async run() {
    const { width, height, totalOut, signal, tsBase, onProcessed, onPreview } = this.opts;
    const detect = this.opts.detect !== false;
    const keepBitmap = this.opts.keepBitmap !== false;
    const fps = this.opts.fps || FPS;
    const rotation = this.source.t.rotation;
    const swapped = rotation % 180 === 90;
    const cap = makeCaptureCanvas(width, height);
    const queue = [];
    let chain = Promise.resolve();
    let captured = 0;

    const drain = async () => {
      const item = queue.shift();
      const r = await item.resultP;
      if (r.error) console.warn('[FaceOverlay] Detección fallida en un cuadro:', r.error);
      await onProcessed(item.m, r.bitmap, r.result);
    };

    try {
      for await (const { m, frame } of this.source.frames(signal)) {
        // ¿Algún instante i/fps mostrará este cuadro? (hasta que empiece el siguiente)
        const i = Math.ceil(m * fps - 1e-6);
        const needed = captured === 0 || (i < totalOut && i / fps < this.source.nextTime(m) - 1e-6);
        if (!needed) { frame.close(); continue; }
        const ctx = cap.ctx;
        try {
          if (rotation) {
            ctx.save();
            ctx.translate(width / 2, height / 2);
            ctx.rotate((rotation * Math.PI) / 180);
            const dw = swapped ? height : width;
            const dh = swapped ? width : height;
            ctx.drawImage(frame, -dw / 2, -dh / 2, dw, dh);
            ctx.restore();
          } else {
            ctx.drawImage(frame, 0, 0, width, height);
          }
        } finally {
          frame.close();
        }
        if (onPreview) onPreview(ctx.canvas, m);
        const bitmapP = cap.take();
        let resultP;
        if (detect) {
          resultP = chain.then(() => bitmapP).then((bmp) => detector.detectVideo(bmp, tsBase + m * 1000, keepBitmap));
          chain = resultP.catch(() => {});
        } else {
          resultP = bitmapP.then((bmp) => ({ result: null, bitmap: bmp, error: null }));
        }
        queue.push({ m, resultP });
        captured++;
        while (queue.length >= MAX_IN_FLIGHT) await drain();
      }
      while (queue.length) await drain();
    } finally {
      for (const item of queue.splice(0)) item.resultP.then((r) => r.bitmap && r.bitmap.close(), () => {});
    }
    if (!captured) throw codedError('DECODER', 'El decodificador no entregó ningún cuadro.');
    return { captured, recovered: 0 };
  }
}

/** Elige cómo obtener los cuadros: lectura directa si se puede; si no, reproduciendo el video. */
function makeCapture(job, opts) {
  if (job.decode && job.decode.ok) {
    const src = new Mp4FrameSource(state.video.file, job.decode, state.video.duration);
    return new DecoderCapture(src, opts);
  }
  return new PlaybackCapture(job.video, opts);
}

/* =================================================================== trabajo: WebCodecs */

async function runWebCodecsJob(job) {
  const { video: v, plan, signal } = job;
  const { Muxer, StreamTarget } = await loadMuxerLib();
  const duration = state.video.duration;
  const totalOut = Math.max(1, Math.ceil(duration * FPS - 1e-3));
  const rect = fitRect(v.videoWidth, v.videoHeight);

  // Audio
  let audio = null;
  if (plan.audio.kind === 'copy') {
    audio = new AacCopySource(state.video.file, plan.audio.track);
  } else if (plan.audio.kind === 'decode') {
    setDetail('Extrayendo el audio…');
    try {
      audio = await ReencodeAudioSource.create(state.video.file, signal);
    } catch (e) {
      checkAbort(signal);
      if (isMemoryError(e)) throw e;
      console.warn('[FaceOverlay] Audio no disponible:', e);
      job.notes.push('No se pudo extraer el audio (puede que el video no tenga sonido). El resultado no tendrá audio.');
    }
  } else if (plan.audio.note) {
    job.notes.push(plan.audio.note);
  }
  if (audio) job.cleanup.push(() => audio.close());

  const sink = new BlobSink();
  const muxer = new Muxer({
    target: new StreamTarget({
      onData: (data, position) => sink.write(data, position),
      chunked: true,
      chunkSize: 4 * 1024 * 1024,
    }),
    video: { codec: 'avc', width: OUT_W, height: OUT_H, frameRate: FPS },
    ...(audio ? { audio: audio.muxerConfig } : {}),
    fastStart: false,
    firstTimestampBehavior: 'cross-track-offset',
  });
  if (audio) audio.attach(muxer);

  let failure = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      try { muxer.addVideoChunk(chunk, meta); } catch (e) { failure = failure || e; }
    },
    error: (e) => { failure = failure || e; },
  });
  encoder.configure(plan.videoConfig);
  job.cleanup.push(() => {
    try { if (encoder.state !== 'closed') encoder.close(); } catch { /* cerrado */ }
  });

  const ctx = outCtx;
  const comp = job.compositor;
  const frameDur = 1e6 / FPS;
  let nextOut = 0;
  let hasComposite = false;

  // Codifica los cuadros de salida con t < tLimit usando el lienzo actual.
  const emitUntil = async (tLimit) => {
    while (nextOut < totalOut && nextOut / FPS < tLimit - 1e-4) {
      if (failure) throw failure;
      checkAbort(signal);
      const ts = Math.round(nextOut * frameDur);
      if (audio) await audio.pumpUntil(ts / 1e6 + 1);
      const frame = new VideoFrame(el.outCanvas, { timestamp: ts, duration: Math.round(frameDur) });
      try {
        encoder.encode(frame, { keyFrame: nextOut % KEYFRAME_EVERY === 0 });
      } finally {
        frame.close();
      }
      nextOut++;
      if (encoder.encodeQueueSize > 8) await drainEncoder(encoder, 4, signal);
      job.progress(nextOut, totalOut);
    }
  };

  const composite = (bitmap, m) => {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, OUT_W, OUT_H);
    ctx.drawImage(bitmap, rect.x, rect.y, rect.w, rect.h);
    comp.drawAt(ctx, m);
    if (job.opts.watermark) drawWatermark(ctx);
  };

  const capture = makeCapture(job, {
    width: rect.w,
    height: rect.h,
    totalOut,
    signal,
    tsBase: job.tsBase,
    detect: false,
    // Sin velocidad adaptativa: esta fase necesita todos los cuadros y, al acelerar, el
    // navegador empieza a saltárselos; recuperarlos cuesta más de lo que se gana.
    onProcessed: async (m, bitmap) => {
      if (!bitmap) return;
      if (hasComposite) await emitUntil(m);
      try { composite(bitmap, m); } finally { bitmap.close(); }
      hasComposite = true;
      await emitUntil(m); // primer cuadro: rellena los cuadros de salida anteriores
    },
  });

  await capture.run();
  if (!hasComposite) throw codedError('NO_FRAMES', 'Sin cuadros.');
  await emitUntil(Infinity);

  setDetail('Finalizando el archivo…');
  await encoder.flush();
  if (failure) throw failure;
  if (audio) await audio.finish();
  muxer.finalize();
  encoder.close();

  return {
    blob: sink.toBlob('video/mp4'),
    ext: 'mp4',
    format: audio ? `MP4 · H.264 + ${audio.label}` : 'MP4 · H.264 (sin audio)',
  };
}

/* =================================================================== trabajo: tiempo real (alternativo) */

async function runRealtimeJob(job) {
  const { video: v, plan, signal } = job;
  const rect = fitRect(v.videoWidth, v.videoHeight);
  const ctx = outCtx;
  const comp = job.compositor;

  // La pose ya está calculada (análisis previo): solo se pinta, sin detectar durante la grabación.
  const paint = () => {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, OUT_W, OUT_H);
    ctx.drawImage(v, rect.x, rect.y, rect.w, rect.h);
    comp.drawAt(ctx, v.currentTime);
    if (job.opts.watermark) drawWatermark(ctx);
  };
  paint(); // el lienzo ya muestra el primer cuadro cuando se crea el stream
  const stream = el.outCanvas.captureStream(FPS);
  job.cleanup.push(() => stream.getTracks().forEach((t) => t.stop()));
  if (job.audioDest) {
    for (const t of job.audioDest.stream.getAudioTracks()) stream.addTrack(t);
  } else {
    job.notes.push('No se pudo capturar el audio en este navegador: el resultado no tendrá sonido.');
  }

  const mime = plan.recorderMime;
  const recorder = new MediaRecorder(stream, {
    ...(mime ? { mimeType: mime } : {}),
    videoBitsPerSecond: VIDEO_BITRATE,
    audioBitsPerSecond: AUDIO_BITRATE,
  });
  const chunks = [];
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  const stopped = new Promise((resolve, reject) => {
    recorder.onstop = resolve;
    recorder.onerror = (e) => reject(e.error || e);
  });
  job.cleanup.push(() => { if (recorder.state !== 'inactive') recorder.stop(); });

  const total = Math.max(1, Math.round(state.video.duration * FPS));
  let running = true;
  const loop = () => {
    if (!running || job.done) return;
    paint();
    job.progress(Math.min(total, Math.round(v.currentTime * FPS)), total);
    schedule();
  };
  const schedule = () => {
    if (caps.rvfc) v.requestVideoFrameCallback(loop);
    else requestAnimationFrame(loop);
  };

  const onVis = () => {
    if (document.hidden) {
      v.pause();
      if (recorder.state === 'recording') recorder.pause();
    } else if (running) {
      if (recorder.state === 'paused') recorder.resume();
      playSafe(v, () => {});
    }
  };
  document.addEventListener('visibilitychange', onVis);
  job.cleanup.push(() => document.removeEventListener('visibilitychange', onVis));

  paint();
  recorder.start(1000);
  // Pre-roll: algunos codificadores (VP9 en Chrome) descartan los cuadros que llegan mientras se
  // inicializan (~0,5 s). Se repinta el primer cuadro un momento antes de reproducir para no
  // perder el principio del video.
  const preroll = setInterval(paint, 1000 / FPS);
  try {
    await sleep(REALTIME_PREROLL_MS);
  } finally {
    clearInterval(preroll);
  }
  if (signal.aborted) throw codedError('CANCELLED', 'Cancelado por el usuario.');
  const endedP = waitEvent(v, 'ended', { signal });
  schedule();
  // Si el navegador interrumpe el inicio de la reproducción, se reintenta.
  for (let i = 0; i < 5 && v.paused && !v.ended; i++) {
    await playSafe(v);
    if (v.paused && !v.ended) await sleep(400);
    checkAbort(signal);
  }
  setDetail('Grabando en tiempo real…');
  await endedP;
  running = false;
  paint();
  await sleep(300);
  recorder.stop();
  await stopped;

  const type = (mime || recorder.mimeType || 'video/webm').split(';')[0];
  const ext = type.includes('mp4') ? 'mp4' : 'webm';
  return {
    blob: new Blob(chunks, { type }),
    ext,
    format: `${ext.toUpperCase()} · grabado con MediaRecorder`,
  };
}

/* =================================================================== fase 1: análisis */

/**
 * Vista previa del análisis: el cuadro (src: video o lienzo; null = el que ya está dibujado)
 * con los puntos de la cara que se van detectando.
 */
function drawAnalysisPreview(src, rect, det) {
  const ctx = outCtx;
  if (src) {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, OUT_W, OUT_H);
    try { ctx.drawImage(src, rect.x, rect.y, rect.w, rect.h); } catch { /* cuadro no disponible */ }
  }
  if (!det || !det.found) return;
  const pts = det.anchors.map(([x, y]) => [rect.x + x * rect.w, rect.y + y * rect.h]);
  ctx.save();
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(34, 211, 238, 0.9)';
  ctx.fillStyle = '#22d3ee';
  ctx.beginPath();
  pts.forEach(([x, y], i) => { if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
  ctx.closePath();
  ctx.stroke();
  for (const [x, y] of pts) {
    ctx.beginPath();
    ctx.arc(x, y, 7, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/**
 * Recorre el video y detecta la cara en cada cuadro (sin generar nada todavía).
 * Devuelve [{ t, anchors (px del video) | null, mean }].
 */
async function runAnalysis(job) {
  const { video: v, signal } = job;
  const vw = v.videoWidth;
  const vh = v.videoHeight;
  const dw = Math.min(ANALYSIS_MAX_W, vw);
  const dh = Math.max(2, Math.round((vh * dw) / vw));
  const rect = fitRect(vw, vh);
  // Se analizan 15 instantes por segundo: los keyframes son pocos y el suavizado no necesita más.
  const totalOut = Math.max(1, Math.ceil(state.video.duration * ANALYSIS_FPS - 1e-3));
  const samples = [];
  let lastPreview = 0;
  const direct = !!(job.decode && job.decode.ok);
  let previewM = -1;
  const record = (m, det) => {
    const ok = det && det.found;
    samples.push({ t: m, anchors: ok ? det.anchors.map(([x, y]) => [x * vw, y * vh]) : null, mean: ok ? det.mean : null });
    if (direct) {
      // Lectura directa: se muestra la copia guardada del cuadro junto con sus puntos.
      if (m === previewM) {
        drawAnalysisPreview(previewBuf.canvas, rect, det);
        previewM = -1;
        lastPreview = performance.now();
      }
      return;
    }
    const now = performance.now();
    if (now - lastPreview > 66) { lastPreview = now; drawAnalysisPreview(v, rect, det); }
  };
  // La decodificación va por delante de la detección: se guarda una copia del cuadro
  // elegido para la vista previa hasta que lleguen sus puntos.
  let previewBuf = null;
  const onPreview = (canvas, m) => {
    if (previewM >= 0 || performance.now() - lastPreview < 66) return;
    if (!previewBuf) {
      const c = document.createElement('canvas');
      c.width = canvas.width;
      c.height = canvas.height;
      previewBuf = { canvas: c, ctx: c.getContext('2d', { alpha: false }) };
    }
    previewBuf.ctx.drawImage(canvas, 0, 0);
    previewM = m;
  };

  if (direct || caps.rvfc) {
    const capture = makeCapture(job, {
      onPreview,
      width: dw,
      height: dh,
      totalOut,
      signal,
      tsBase: job.tsBase,
      detect: true,
      keepBitmap: false,
      fps: ANALYSIS_FPS,
      adaptiveRate: true,
      onProcessed: (m, _bitmap, det) => {
        record(m, det);
        job.progress(Math.min(totalOut, Math.round(m * ANALYSIS_FPS) + 1), totalOut);
      },
    });
    await capture.run();
    return samples;
  }

  // Sin requestVideoFrameCallback: se reproduce en tiempo real y se analiza cada cuadro libre.
  const cap = makeCaptureCanvas(dw, dh);
  await new Promise((resolve, reject) => {
    let busy = false;
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      v.pause();
      if (err) reject(err); else resolve();
    };
    const tick = () => {
      if (done) return;
      if (signal.aborted) { finish(signal.reason || abortError()); return; }
      if (!busy && !v.paused && !v.ended) {
        busy = true;
        const m = v.currentTime;
        cap.ctx.drawImage(v, 0, 0, dw, dh);
        cap.take()
          .then((bmp) => detector.detectVideo(bmp, job.tsBase + m * 1000, false))
          .then(({ result }) => record(m, result))
          .catch((e) => console.warn('[FaceOverlay] Detección fallida:', e))
          .finally(() => { busy = false; });
      }
      // Pausa no pedida (reproducción interrumpida o pestaña recuperada): se reanuda.
      if (v.paused && !v.ended && !document.hidden) {
        if (++pausedTicks % 60 === 0) playSafe(v, finish);
      } else pausedTicks = 0;
      job.progress(Math.min(totalOut, Math.round(v.currentTime * FPS)), totalOut);
      requestAnimationFrame(tick);
    };
    let pausedTicks = 0;
    v.addEventListener('ended', () => setTimeout(() => finish(), 400), { once: true });
    v.addEventListener('error', () => finish(codedError('VIDEO_DECODE', 'Error al decodificar el video.')), { once: true });
    playSafe(v, finish).then(() => requestAnimationFrame(tick));
  });
  return samples;
}

function selectedLevel() {
  const r = document.querySelector('input[name="track-level"]:checked');
  return r && LEVELS[r.value] ? r.value : 'balanced';
}

/* =================================================================== informe del análisis */

function cssVar(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

/** Gráfica: intensidad del movimiento, tramos sin cara, puntos críticos y keyframes. */
function drawAnalysisChart(canvas, motion) {
  const { chart, critical, keyTimes } = motion.report;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.max(300, Math.round(canvas.clientWidth || 640));
  const H = 200;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const text = cssVar('--text', '#0f172a');
  const muted = cssVar('--text-muted', '#475569');
  const border = cssVar('--border', '#cbd5e1');
  const primary = cssVar('--primary', '#0e7490');
  const n = chart.t.length;
  const t0 = chart.t[0];
  const t1 = Math.max(t0 + 1e-3, chart.t[n - 1]);
  const padL = 8; const padR = 8;
  const critY = 14; const plotTop = 30; const plotBot = 150; const keyY0 = 158; const keyY1 = 172;
  const x = (tt) => padL + ((tt - t0) / (t1 - t0)) * (W - padL - padR);

  ctx.clearRect(0, 0, W, H);
  ctx.font = '11px system-ui, sans-serif';

  // Tramos sin cara
  ctx.fillStyle = 'rgba(239, 68, 68, 0.12)';
  for (let i = 0; i < n;) {
    if (chart.on[i]) { i++; continue; }
    let j = i;
    while (j + 1 < n && !chart.on[j + 1]) j++;
    ctx.fillRect(x(chart.t[i]), plotTop, Math.max(1, x(chart.t[j]) - x(chart.t[i])), plotBot - plotTop);
    i = j + 1;
  }

  // Intensidad del movimiento (escala hasta el percentil 98)
  const sortedI = Float32Array.from(chart.intensity).sort();
  const top = Math.max(0.5, sortedI[Math.floor(0.98 * (sortedI.length - 1))] || 0.5);
  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, plotBot + 0.5);
  ctx.lineTo(W - padR, plotBot + 0.5);
  ctx.stroke();
  ctx.beginPath();
  for (let i = 0; i < n; i++) {
    const y = plotBot - Math.min(1, chart.intensity[i] / top) * (plotBot - plotTop - 4);
    if (i) ctx.lineTo(x(chart.t[i]), y); else ctx.moveTo(x(chart.t[i]), y);
  }
  ctx.lineTo(x(chart.t[n - 1]), plotBot);
  ctx.lineTo(x(chart.t[0]), plotBot);
  ctx.closePath();
  ctx.globalAlpha = 0.18;
  ctx.fillStyle = primary;
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.strokeStyle = primary;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (let i = 0; i < n; i++) {
    const y = plotBot - Math.min(1, chart.intensity[i] / top) * (plotBot - plotTop - 4);
    if (i) ctx.lineTo(x(chart.t[i]), y); else ctx.moveTo(x(chart.t[i]), y);
  }
  ctx.stroke();

  // Keyframes
  ctx.strokeStyle = text;
  ctx.globalAlpha = 0.7;
  ctx.lineWidth = 1;
  for (const kt of keyTimes) {
    const xx = Math.round(x(kt)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(xx, keyY0);
    ctx.lineTo(xx, keyY1);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // Puntos críticos
  for (const c of critical) {
    ctx.fillStyle = CRITICAL_TYPES[c.type].color;
    ctx.beginPath();
    ctx.arc(x(c.t), critY, 4, 0, Math.PI * 2);
    ctx.fill();
  }

  // Eje de tiempo
  ctx.fillStyle = muted;
  ctx.textBaseline = 'top';
  const dur = t1 - t0;
  const stepS = [1, 2, 5, 10, 15, 30, 60, 120][[1, 2, 5, 10, 15, 30, 60, 120].findIndex((s) => dur / s <= 10)] || 120;
  for (let s = Math.ceil(t0 / stepS) * stepS; s <= t1 + 1e-6; s += stepS) {
    const xx = x(s);
    ctx.textAlign = xx < 20 ? 'left' : (xx > W - 20 ? 'right' : 'center');
    ctx.fillText(fmtClock(s), xx, keyY1 + 8);
  }
}

function fmtClock(s) {
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  return `${m}:${String(Math.floor(sec)).padStart(2, '0')}`;
}

function renderAnalysis(motion) {
  el.analysisPanel.hidden = !motion;
  if (!motion) return;
  const r = motion.report;
  fillInfo(el.analysisInfo, [
    ['Nivel de detalle', motion.levelLabel],
    ['Cara visible', `${Math.round(r.coverage * 100)} % del video`],
    ['Puntos críticos', r.critical.length.toLocaleString('es')],
    ['Keyframes', `${r.keys.toLocaleString('es')} (media ${nf1.format(r.avgKeysPerSecond)}/s · máx. ${r.maxKeysPerSecond}/s en los tramos complejos)`],
    ['Desviación máxima', `${nf1.format(r.maxErrorPx)} px respecto a la trayectoria suavizada`],
    ['Cuadros corregidos', `${r.filled.toLocaleString('es')} interpolados · ${r.outliers.toLocaleString('es')} detecciones descartadas`],
  ]);

  // Leyenda: tipos presentes con su número
  const counts = new Map();
  for (const c of r.critical) counts.set(c.type, (counts.get(c.type) || 0) + 1);
  el.analysisLegend.replaceChildren(...[...counts.entries()].map(([type, count]) => {
    const li = document.createElement('li');
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = CRITICAL_TYPES[type].color;
    li.append(dot, `${CRITICAL_TYPES[type].label}: ${count}`);
    return li;
  }));

  // Lista de puntos críticos (los más marcados primero si hay muchos)
  const MAX_LIST = 40;
  const list = r.critical.length > MAX_LIST
    ? [...r.critical].sort((a, b) => b.strength - a.strength).slice(0, MAX_LIST).sort((a, b) => a.t - b.t)
    : r.critical;
  el.analysisList.replaceChildren(...list.map((c) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'crit-btn';
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = CRITICAL_TYPES[c.type].color;
    const time = document.createElement('span');
    time.className = 'crit-time';
    time.textContent = fmtClock(c.t) + `.${String(Math.floor((c.t % 1) * 10))}`;
    btn.append(dot, time, ` ${c.label}`);
    btn.setAttribute('aria-label', `Ver ${c.label} en ${fmtDuration(c.t)}`);
    btn.addEventListener('click', () => {
      el.resultVideo.currentTime = c.t;
      el.resultVideo.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    li.append(btn);
    return li;
  }));
  el.analysisMore.hidden = r.critical.length <= MAX_LIST;
  el.analysisMore.textContent = `Se muestran los ${MAX_LIST} más marcados de ${r.critical.length}.`;

  requestAnimationFrame(() => drawAnalysisChart(el.analysisChart, motion));
}

window.addEventListener('resize', () => {
  if (state.result && state.result.motion && state.step === 5) drawAnalysisChart(el.analysisChart, state.result.motion);
});

/* =================================================================== orquestación */

const wake = {
  lock: null,
  wanted: false,
  async acquire() {
    this.wanted = true;
    if (!('wakeLock' in navigator) || this.lock || document.hidden) return;
    try {
      this.lock = await navigator.wakeLock.request('screen');
      this.lock.addEventListener('release', () => { this.lock = null; });
    } catch (e) {
      console.info('[FaceOverlay] Wake Lock no disponible:', e && e.message);
    }
  },
  async release() {
    this.wanted = false;
    try { if (this.lock) await this.lock.release(); } catch { /* liberado */ }
    this.lock = null;
  },
};

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && wake.wanted) wake.acquire();
});

function setDetail(text) {
  el.progressDetail.textContent = text;
}

function makeProgress(job) {
  let lastUi = 0;
  let lastAnnounced = -1;
  let eta = null;
  return (done, total) => {
    const now = performance.now();
    if (now - lastUi < 200 && done < total) return;
    lastUi = now;
    const ph = job.phase || { offset: 0, span: 1, label: '' };
    const p = ph.offset + ph.span * (total ? Math.min(1, done / total) : 0);
    const pct = Math.floor(p * 100);
    const elapsed = (now - job.t0) / 1000;
    if (p > 0.01 && elapsed > 2) {
      const raw = (elapsed * (1 - p)) / p;
      eta = eta == null ? raw : eta * 0.85 + raw * 0.15;
    }
    el.progress.value = p * 100;
    el.progressPct.textContent = `${pct} %`;
    const etaText = eta == null ? 'calculando el tiempo restante…' : `quedan aprox. ${fmtDuration(eta)}`;
    el.progressDetail.textContent = `${ph.label ? `${ph.label} · ` : ''}cuadro ${done.toLocaleString('es')} de ${total.toLocaleString('es')} · ${etaText}`;
    const decile = Math.floor(pct / 10);
    if (decile !== lastAnnounced) {
      lastAnnounced = decile;
      el.progressSr.textContent = `Progreso: ${pct} %`;
    }
  };
}

function setRunningUi(on) {
  el.processIdle.hidden = on;
  el.processOptions.hidden = on;
  el.processRunning.hidden = !on;
  if (on) {
    el.progress.value = 0;
    el.progressPct.textContent = '0 %';
    el.progressDetail.textContent = 'Preparando…';
  }
}

function drawPlaceholder() {
  outCtx.fillStyle = '#000';
  outCtx.fillRect(0, 0, OUT_W, OUT_H);
  outCtx.fillStyle = '#9ca3af';
  outCtx.font = '600 32px system-ui, sans-serif';
  outCtx.textAlign = 'center';
  outCtx.textBaseline = 'middle';
  outCtx.fillText('Vista previa del resultado', OUT_W / 2, OUT_H / 2);
}

/** Se llama directamente desde el clic: lo síncrono ocurre dentro del gesto del usuario. */
function startJob() {
  if (state.job) return;
  const plan = state.plan;
  if (!plan || !plan.mode || !state.face || !state.video) {
    showMsg(el.processMsg, 'error', 'Falta información para procesar. Revisa los pasos anteriores.');
    return;
  }
  hideMsg(el.processMsg);

  // Libera el reproductor de la vista previa del paso 2: en los móviles el número de
  // decodificadores de video por hardware es limitado.
  el.videoEl.pause();
  el.videoEl.removeAttribute('src');
  el.videoEl.load();

  const v = document.createElement('video');
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  v.muted = plan.mode !== 'realtime';
  v.preload = 'auto';
  v.setAttribute('aria-label', 'Video original en proceso');
  v.src = state.video.url;
  el.sourceHolder.replaceChildren(v);

  const job = {
    plan,
    video: v,
    opts: { watermark: el.optWatermark.checked, level: selectedLevel() },
    controller: new AbortController(),
    cleanup: [],
    notes: [...plan.notes],
    decode: plan.decode || null,
    t0: performance.now(),
    tsBase: 0,
    done: false,
  };
  job.signal = job.controller.signal;
  job.progress = makeProgress(job);

  if (plan.mode === 'realtime') {
    // El audio se enruta a una pista de grabación, no a los altavoces.
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      try {
        const ac = new AC();
        const src = ac.createMediaElementSource(v);
        const dest = ac.createMediaStreamDestination();
        src.connect(dest);
        ac.resume().catch(() => {});
        job.audioDest = dest;
        job.cleanup.push(() => { ac.close().catch(() => {}); });
      } catch (e) {
        console.warn('[FaceOverlay] Sin captura de audio:', e);
      }
    }
    // iOS exige iniciar la reproducción con sonido dentro del gesto del usuario.
    const p = v.play();
    if (p) {
      job.unlock = Promise.race([p.then(() => v.pause()), sleep(5000)]).catch(() => {});
    }
  }

  state.job = job;
  setRunningUi(true);
  runJob(job);
}

async function runJob(job) {
  const v = job.video;
  const { signal } = job;
  await wake.acquire();
  try {
    if (job.unlock) await job.unlock;
    if (v.readyState < 1) await waitEvent(v, 'loadedmetadata', { timeout: 20000, signal });
    if (v.readyState < 2) {
      try {
        await waitEvent(v, 'loadeddata', { timeout: 10000, signal });
      } catch (e) {
        if (signal.aborted || (e && e.code !== 'VIDEO_DECODE')) throw e;
        await reviveVideo(v, 0, signal);
      }
    }
    if (v.currentTime > 0) await seekVideo(v, 0, signal);
    if (!v.videoWidth) throw codedError('VIDEO_DECODE', 'Sin pista de video.');
    drawPlaceholder();

    // Si la lectura directa (VideoDecoder) falla en este dispositivo, se repite la fase
    // reproduciendo el video.
    const withFallback = async (fn) => {
      try {
        return await fn();
      } catch (e) {
        if (signal.aborted || !(e && e.code === 'DECODER') || !(job.decode && job.decode.ok) || !caps.rvfc) throw e;
        console.warn('[FaceOverlay] La lectura directa falló; se reproducirá el video:', e);
        job.decode = { ok: false, reason: e.message };
        job.notes.push('La lectura directa del video falló en este dispositivo: se usó la reproducción, que es más lenta.');
        await seekVideo(v, 0, signal);
        return fn();
      }
    };

    // Fase 1: análisis del movimiento de la cara → keyframes
    job.phase = { offset: 0, span: 0.5, label: 'Fase 1 de 2: analizando el movimiento' };
    const samples = await withFallback(async () => {
      await detector.resetVideo();
      job.tsBase = 0;
      return runAnalysis(job);
    });
    setDetail('Calculando los keyframes…');
    await sleep(0);
    job.motion = analyzeMotion(samples, { face: state.face, level: job.opts.level });
    if (job.motion) {
      const r = job.motion.report;
      console.info(`[FaceOverlay] Análisis: ${r.frames} cuadros, ${r.critical.length} puntos críticos, ${r.keys} keyframes (error máx. ${r.maxErrorPx.toFixed(2)} px).`);
    }
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    job.compositor = new Compositor(state.face, job.motion, fitRect(vw, vh), vw, vh);

    // Fase 2: generación del video con esos keyframes
    await seekVideo(v, 0, signal);
    job.phase = {
      offset: 0.5,
      span: 0.5,
      label: job.plan.mode === 'webcodecs' ? 'Fase 2 de 2: generando el video' : 'Fase 2 de 2: grabando en tiempo real',
    };

    const res = job.plan.mode === 'webcodecs' ? await withFallback(() => runWebCodecsJob(job)) : await runRealtimeJob(job);
    finishJob(job, res);
  } catch (e) {
    if (signal.aborted) {
      showMsg(el.processMsg, 'info', 'Procesamiento cancelado. Puedes volver a intentarlo cuando quieras.');
    } else {
      console.error(e);
      let text = friendlyError(e);
      if (e && (e.code === 'VIDEO_DECODE' || e.code === 'VIDEO_STALL' || e.code === 'TIMEOUT' || e.name === 'AbortError')) {
        const phase = job.phase ? job.phase.label.replace(/:.*/, '') : 'preparación';
        const detail = e.detail || (e.name === 'AbortError' ? `AbortError: ${e.message}` : mediaErrorInfo(v));
        text += ` Detalle técnico: ${phase} · ${detail} · ${state.video.width}×${state.video.height}.`;
        if (e.code === 'VIDEO_DECODE') {
          text += ' Si el video se ve bien en el paso 2, cierra otras apps y pestañas y vuelve a intentarlo.';
        }
      }
      showMsg(el.processMsg, 'error', text);
    }
  } finally {
    cleanupJob(job);
  }
}

function cleanupJob(job) {
  job.done = true;
  for (const fn of job.cleanup.splice(0).reverse()) {
    try { fn(); } catch (e) { console.warn(e); }
  }
  const v = job.video;
  try {
    v.pause();
    v.removeAttribute('src');
    v.load();
  } catch { /* nada */ }
  v.remove();
  // Devuelve el video a la vista previa del paso 2 (sin cargarlo hasta que se vea).
  if (state.video && state.video.url) {
    el.videoEl.preload = 'metadata';
    el.videoEl.src = state.video.url;
  }
  wake.release();
  state.job = null;
  setRunningUi(false);
  drawPlaceholder();
}

function finishJob(job, res) {
  clearResult();
  const filename = `faceoverlay_AI_${fileStamp()}.${res.ext}`;
  const { frames, drawn } = job.compositor.stats;
  const coverage = frames ? Math.round((drawn / frames) * 100) : 0;
  const url = makeUrl(res.blob);
  state.result = { blob: res.blob, url, filename };

  el.resultVideo.src = url;
  el.downloadLink.href = url;
  el.downloadLink.download = filename;
  el.downloadLink.setAttribute('aria-label', `Descargar ${filename}`);

  fillInfo(el.resultInfo, [
    ['Archivo', filename],
    ['Formato', res.format],
    ['Tamaño', fmtBytes(res.blob.size)],
    ['Duración', fmtDuration(state.video.duration)],
    ['Rostro superpuesto', `${coverage} % de los cuadros`],
    ['Tiempo de proceso', fmtDuration((performance.now() - job.t0) / 1000)],
  ]);

  const notes = [...job.notes];
  if (drawn === 0) notes.unshift('No se detectó ningún rostro en el video, así que no se superpuso nada: los cuadros quedan como en el original.');
  if (notes.length) showMsg(el.resultMsg, 'warn', notes);
  else showMsg(el.resultMsg, 'ok', 'Listo. El archivo se generó en tu dispositivo y no se ha enviado a ningún sitio.');

  let canShare = false;
  try {
    const f = new File([res.blob], filename, { type: res.blob.type });
    canShare = typeof navigator.canShare === 'function' && navigator.canShare({ files: [f] });
  } catch { canShare = false; }
  el.shareBtn.hidden = !canShare;

  // Keyframes del análisis, para CapCut
  const vw = job.video.videoWidth || state.video.width;
  const vh = job.video.videoHeight || state.video.height;
  state.result.motion = job.motion;
  state.result.track = job.motion
    ? trackFromKeys(job.motion.keys, { face: state.face, videoW: vw, videoH: vh, coverage: job.motion.report.coverage })
    : null;
  state.result.stamp = fileStamp();
  renderAnalysis(job.motion);
  refreshKeyframes();

  goTo(5);
}

/* =================================================================== keyframes de CapCut */

const kfState = { url: null, draft: null, draftName: '' };

function kfOptions() {
  const calib = Number(String(el.kfScale.value).replace(',', '.'));
  return {
    calib: Number.isFinite(calib) && calib > 0 ? calib : 1,
    flipRot: el.kfFlipRot.checked,
  };
}

function clearKeyframeLink() {
  freeUrl(kfState.url);
  kfState.url = null;
  el.kfDownload.removeAttribute('href');
  el.kfDownload.setAttribute('aria-disabled', 'true');
}

/** (Re)genera el JSON de keyframes con los ajustes actuales. */
function refreshKeyframes() {
  clearKeyframeLink();
  const r = state.result;
  const track = r && r.track;
  if (!track) {
    fillInfo(el.kfInfo, [['Rastreo', 'No se detectó la cara en el video: no hay keyframes.']]);
    el.draftInput.disabled = true;
    return;
  }
  el.draftInput.disabled = false;
  const out = keyframesJson(track, { ...kfOptions(), duration: state.video.duration });
  if (!out) {
    fillInfo(el.kfInfo, [['Rastreo', 'Sin datos utilizables.']]);
    return;
  }
  const name = `faceoverlay_keyframes_${r.stamp}.json`;
  kfState.url = makeUrl(new Blob([out.text], { type: 'application/json' }));
  el.kfDownload.href = kfState.url;
  el.kfDownload.download = name;
  el.kfDownload.removeAttribute('aria-disabled');
  fillInfo(el.kfInfo, [
    ['Instantes clave', `${track.frames.length.toLocaleString('es')} (los mismos del análisis)`],
    ['Keyframes en total', `${out.count.toLocaleString('es')} (posición X/Y, escala X/Y, rotación y opacidad)`],
    ['Imagen', `${track.image.width}×${track.image.height}`],
  ]);
}

function clearDraft() {
  kfState.draft = null;
  kfState.draftName = '';
  el.draftOptions.hidden = true;
  el.draftTarget.replaceChildren();
  el.draftVideo.replaceChildren();
  el.draftInput.value = '';
  hideMsg(el.draftMsg);
}

async function handleDraftFile(file) {
  clearDraft();
  if (!file) return;
  if (!state.result || !state.result.track) return;
  try {
    if (file.size > 200 * 1024 * 1024) throw codedError('DRAFT_SCHEMA', 'El archivo es demasiado grande para ser un proyecto de CapCut.');
    const parsed = readDraft(await file.text());
    kfState.draft = parsed;
    kfState.draftName = file.name;
    const guess = guessSegments(parsed, {
      videoName: state.video.file.name,
      videoW: state.result.track.video.width,
      videoH: state.result.track.video.height,
    });
    for (const [select, selected] of [[el.draftTarget, guess.targetId], [el.draftVideo, guess.videoId]]) {
      select.replaceChildren(...parsed.segments.map((s) => {
        const o = document.createElement('option');
        o.value = s.id;
        o.textContent = s.label;
        o.selected = s.id === selected;
        return o;
      }));
    }
    el.draftOptions.hidden = false;
    const canvas = parsed.canvas.width ? `${parsed.canvas.width}×${parsed.canvas.height}` : 'desconocido';
    showMsg(el.draftMsg, 'info', `Proyecto leído: ${parsed.segments.length} clips, lienzo ${canvas}. Revisa qué clip es la imagen y cuál el video.`);
  } catch (e) {
    console.error(e);
    clearDraft();
    showMsg(el.draftMsg, 'error', friendlyError(e));
  }
}

function applyDraft() {
  const parsed = kfState.draft;
  const track = state.result && state.result.track;
  if (!parsed || !track) return;
  try {
    const res = injectIntoDraft(parsed, track, {
      targetId: el.draftTarget.value,
      videoId: el.draftVideo.value,
      ...kfOptions(),
    });
    const url = makeUrl(new Blob([res.text], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = kfState.draftName || 'draft_content.json';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => freeUrl(url), 60_000);
    showMsg(el.draftMsg, res.warnings.length ? 'warn' : 'ok', [
      `Se insertaron ${res.count.toLocaleString('es')} keyframes y se descargó «${a.download}».`,
      'Con CapCut cerrado, sustituye el archivo del mismo nombre en la carpeta del proyecto por el descargado y vuelve a abrir el proyecto.',
      ...res.warnings,
    ]);
  } catch (e) {
    console.error(e);
    showMsg(el.draftMsg, 'error', friendlyError(e));
  }
}

function clearResult() {
  clearKeyframeLink();
  clearDraft();
  el.analysisPanel.hidden = true;
  if (!state.result) return;
  freeUrl(state.result.url);
  state.result = null;
  el.resultVideo.removeAttribute('src');
  el.resultVideo.load();
  el.downloadLink.removeAttribute('href');
  hideMsg(el.resultMsg);
}

/* =================================================================== eventos */

function enableDrop(input, handler) {
  const label = document.querySelector(`label[for="${input.id}"]`);
  label.addEventListener('dragover', (e) => { e.preventDefault(); label.classList.add('dragover'); });
  label.addEventListener('dragleave', () => label.classList.remove('dragover'));
  label.addEventListener('drop', (e) => {
    e.preventDefault();
    label.classList.remove('dragover');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handler(file);
  });
}

window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

el.faceInput.addEventListener('change', () => handleFaceFile(el.faceInput.files[0]));
el.videoInput.addEventListener('change', () => handleVideoFile(el.videoInput.files[0]));
enableDrop(el.faceInput, handleFaceFile);
enableDrop(el.videoInput, handleVideoFile);

el.faceNext.addEventListener('click', () => { if (state.face) goTo(2); });
el.videoBack.addEventListener('click', () => goTo(1));
el.videoNext.addEventListener('click', () => { if (state.video) enterConsentStep(); });
for (const box of el.consentBoxes) box.addEventListener('change', updateConsent);
el.consentBack.addEventListener('click', () => goTo(2));
el.consentNext.addEventListener('click', () => {
  if (el.consentBoxes.every((b) => b.checked) && state.plan && state.plan.mode) enterProcessStep();
});
el.processBack.addEventListener('click', () => goTo(3));
el.processStart.addEventListener('click', startJob);
el.processCancel.addEventListener('click', () => {
  if (state.job) state.job.controller.abort();
});

el.shareBtn.addEventListener('click', async () => {
  const r = state.result;
  if (!r) return;
  try {
    const file = new File([r.blob], r.filename, { type: r.blob.type });
    await navigator.share({ files: [file], title: 'FaceOverlay' });
  } catch (e) {
    if (e && e.name !== 'AbortError') showMsg(el.resultMsg, 'warn', 'No se pudo compartir el archivo. Usa el botón «Descargar video».');
  }
});

el.kfScale.addEventListener('change', refreshKeyframes);
el.kfFlipRot.addEventListener('change', refreshKeyframes);
el.kfDownload.addEventListener('click', (e) => { if (!kfState.url) e.preventDefault(); });
el.draftInput.addEventListener('change', () => handleDraftFile(el.draftInput.files[0]));
el.draftApply.addEventListener('click', applyDraft);

el.againVideo.addEventListener('click', () => {
  clearResult();
  clearVideo();
  el.videoInput.value = '';
  goTo(2);
});

el.restart.addEventListener('click', () => {
  clearResult();
  clearVideo();
  clearFace();
  el.faceInput.value = '';
  el.videoInput.value = '';
  el.optWatermark.checked = true;
  goTo(1);
});

window.addEventListener('beforeunload', (e) => {
  if (state.job) {
    e.preventDefault();
    e.returnValue = '';
  }
});

window.addEventListener('unhandledrejection', (e) => console.error('[FaceOverlay]', e.reason));

/* =================================================================== PWA */

function setupServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) {
    el.offlineStatus.textContent = '';
    return;
  }
  let userAskedUpdate = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (userAskedUpdate) window.location.reload();
  });
  const offerUpdate = (worker) => {
    el.updateBanner.hidden = false;
    el.updateBtn.onclick = () => {
      if (state.job) {
        showMsg(el.processMsg, 'info', 'La actualización se aplicará cuando termine el procesamiento.');
        return;
      }
      userAskedUpdate = true;
      worker.postMessage({ type: 'SKIP_WAITING' });
    };
  };
  navigator.serviceWorker.register('./sw.js', { scope: './' }).then((reg) => {
    if (reg.waiting && navigator.serviceWorker.controller) offerUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      if (!w) return;
      w.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(w);
      });
    });
    return navigator.serviceWorker.ready;
  }).then(() => {
    el.offlineStatus.textContent = 'Lista para usarse sin conexión.';
  }).catch((e) => console.warn('[FaceOverlay] Service worker no registrado:', e));
}

/* =================================================================== inicio */

drawPlaceholder();
goTo(1, false);
setupServiceWorker();
loadMuxerLib().catch((e) => {
  if (caps.webcodecs) {
    el.engineStatus.textContent = friendlyError(e);
    el.engineStatus.classList.add('error');
  }
});
