/**
 * FaceOverlay — rostro3d.js
 *
 * Página «Rostro 3D»: lee el video, elige los mejores fotogramas, pide la reconstrucción al motor
 * (rostro3d-motor.js, en un Web Worker) y prepara los archivos:
 *   face_mesh.glb · face_texture.png · face_uv.png · reconstruction.json
 *
 * Es independiente de app.js: no comparte estado con el flujo de superposición.
 */
import { createEngine, installNetworkGuard, ASSETS } from './worker.js';
import {
  N_LM, REGIONS, codedError, parseCanonicalMesh, selectFrames, sharpnessOf, thumbOf, reconstruct, buildGlb, validateGlb, buildZip,
} from './rostro3d-motor.js';
import { FaceViewer } from './rostro3d-visor.js';

installNetworkGuard(window);

const MIN_S = 3;
const MAX_S = 180;
const ANALYSIS_SIDE = 960;  // lado mayor al analizar
const FULL_SIDE = 2560;     // lado mayor al releer los fotogramas elegidos
const CROP_SIDE = 1100;     // lado mayor de cada recorte para la textura
const VIDEO_TYPES = /^video\/(mp4|webm|quicktime|x-m4v)/i;
const VIDEO_EXT = /\.(mp4|m4v|webm|mov)$/i;
const PRIVACY = 'Este archivo describe un rostro, que es un dato biométrico. Úsalo solo con el consentimiento de la persona. Se generó en el dispositivo, sin enviar nada a ningún servidor.';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const nf = (v, d = 1) => new Intl.NumberFormat('es', { maximumFractionDigits: d }).format(v);
const round = (v, d = 2) => Number(v.toFixed(d));

const boot = $('boot-error');
if (boot) boot.remove();

/* =================================================================== interfaz básica */

function showMsg(box, kind, lines) {
  box.className = `msg${kind !== 'info' ? ` msg-${kind}` : ''}`;
  box.replaceChildren(...[].concat(lines).map((t) => Object.assign(document.createElement('p'), { textContent: t })));
  box.hidden = false;
}

function fillInfo(dl, rows) {
  dl.replaceChildren(...rows.flatMap(([k, v]) => [
    Object.assign(document.createElement('dt'), { textContent: k }), Object.assign(document.createElement('dd'), { textContent: v })]));
}

const urls = new Set();
const makeUrl = (blob) => { const u = URL.createObjectURL(blob); urls.add(u); return u; };
const freeUrl = (u) => { if (u && urls.delete(u)) URL.revokeObjectURL(u); };
window.addEventListener('pagehide', (e) => { if (!e.persisted) for (const u of Array.from(urls)) freeUrl(u); });

function friendly(e) {
  const msg = String((e && e.message) || e);
  switch (e && e.code) {
    case 'MODEL_MISSING': case 'VENDOR_MISSING': return 'Faltan el modelo o las librerías locales (models/ y vendor/). Comprueba que se subieron al repositorio.';
    case 'ENGINE_INIT': return 'No se pudo iniciar el detector de rostros en este navegador. Prueba con una versión reciente de Chrome, Edge o Safari.';
    case 'VIDEO': return 'Este navegador no puede leer el video. Prueba con un MP4 en H.264. En iPhone: Ajustes › Cámara › Formatos › «Más compatible».';
    default: break;
  }
  if (e && e.code) return msg;
  if (e instanceof RangeError || /memory|allocation/i.test(msg)) return 'Memoria insuficiente. Cierra otras pestañas o aplicaciones y vuelve a intentarlo, o usa un video de menor resolución.';
  return `Ocurrió un error inesperado: ${msg}`;
}

/* =================================================================== detector */

const detector = {
  worker: null, engine: null, seq: 0, pending: new Map(),
  async init() {
    if (typeof Worker === 'function' && typeof OffscreenCanvas === 'function') {
      try {
        this.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
        this.worker.onmessage = ({ data }) => { const p = this.pending.get(data.id); this.pending.delete(data.id); if (p) (data.ok ? p.resolve(data.result) : p.reject(codedError(data.error.code, data.error.message))); };
        this.worker.onerror = (ev) => { if (ev.preventDefault) ev.preventDefault(); const err = codedError('WORKER', ev.message || 'El Worker de detección falló.'); for (const p of this.pending.values()) p.reject(err); this.pending.clear(); };
        return await this.post('init');
      } catch (e) {
        this.worker.terminate(); this.worker = null;
        if (e.code === 'MODEL_MISSING' || e.code === 'VENDOR_MISSING') throw e;
        console.warn('[Rostro 3D] Worker no disponible; se usará el hilo principal.', e);
      }
    }
    this.engine = createEngine();
    return this.engine.init();
  },
  post(type, payload = {}, transfer = []) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.worker.postMessage({ id, type, ...payload }, transfer); });
  },
  async detect(canvas) {
    const bitmap = await createImageBitmap(canvas);
    if (this.worker) return this.post('face3d', { bitmap }, [bitmap]);
    try { return await this.engine.detectFace3D(bitmap); } finally { bitmap.close(); }
  },
};

let canonicalPromise = null;
/** Malla canónica: viaja dentro del mismo modelo que usa el detector. */
function loadCanonical() {
  canonicalPromise = canonicalPromise || fetch(ASSETS.model).then(async (r) => {
    if (!r.ok) throw codedError('MODEL_MISSING', 'No se encontró el modelo.');
    return parseCanonicalMesh(new Uint8Array(await r.arrayBuffer()));
  });
  return canonicalPromise;
}

const ready = detector.init().then((info) => {
  $('engine-status').textContent = `Detector listo (${info.delegate === 'GPU' ? 'GPU' : 'CPU'}). Todo se procesa en tu dispositivo.`;
  $('engine-status').classList.add('ready');
});
ready.catch((e) => { console.error(e); $('engine-status').textContent = friendly(e); $('engine-status').classList.add('error'); });

/* =================================================================== video */

const video = $('video-el');
const state = { video: null, job: null, viewer: null, resultUrls: [], files: null };

function waitEvent(target, ok, { timeout = 15000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const end = (fn, v) => { clearTimeout(timer); target.removeEventListener(ok, good); target.removeEventListener('error', bad); if (signal) signal.removeEventListener('abort', stop); fn(v); };
    const good = () => end(resolve);
    const bad = () => end(reject, codedError('VIDEO', 'El reproductor no pudo leer el video.'));
    const stop = () => end(reject, signal.reason);
    const timer = setTimeout(() => end(reject, codedError('VIDEO', 'El video no respondió a tiempo.')), timeout);
    target.addEventListener(ok, good); target.addEventListener('error', bad);
    if (signal) { if (signal.aborted) stop(); else signal.addEventListener('abort', stop); }
  });
}

async function seek(t, signal) {
  for (let attempt = 0; ; attempt++) {
    try {
      signal.throwIfAborted ? signal.throwIfAborted() : signal.aborted && (() => { throw signal.reason; })();
      if (video.error) throw codedError('VIDEO', 'El reproductor está en error.');
      const done = waitEvent(video, 'seeked', { timeout: 12000, signal });
      video.currentTime = t;
      await done;
      return;
    } catch (e) {
      if (signal.aborted || attempt >= 2 || !e || e.code !== 'VIDEO') throw e;
      // En Android el decodificador puede fallar a mitad de camino: se reabre el video.
      console.warn('[Rostro 3D] Reabriendo el video tras un fallo de lectura.');
      video.removeAttribute('src'); video.load();
      await sleep(300);
      video.src = state.video.url; video.load();
      await waitEvent(video, 'loadeddata', { signal });
    }
  }
}

/** Con la pestaña oculta el navegador no entrega fotogramas: se espera a que vuelva. */
async function whenVisible(signal) {
  while (document.hidden) {
    $('progress-detail').textContent = 'En pausa: vuelve a esta pestaña para continuar.';
    await new Promise((resolve, reject) => {
      const off = () => { document.removeEventListener('visibilitychange', go); signal.removeEventListener('abort', stop); };
      const go = () => { off(); resolve(); }; const stop = () => { off(); reject(signal.reason); };
      document.addEventListener('visibilitychange', go); signal.addEventListener('abort', stop);
    });
  }
}

let token = 0;
async function handleVideo(file) {
  if (state.job || !file) return;
  const mine = ++token;
  clearResult();
  if (state.video) freeUrl(state.video.url);
  state.video = null;
  $('sec-run').hidden = true; $('video-preview').hidden = true; $('run-msg').hidden = true; $('fail-actions').hidden = true;
  for (const c of ['c-own', 'c-use']) $(c).checked = false;
  updateStart();
  const msg = $('video-msg');
  if (!VIDEO_TYPES.test(file.type) && !VIDEO_EXT.test(file.name)) { showMsg(msg, 'error', 'Formato no soportado. Elige un video MP4 o MOV.'); return; }
  showMsg(msg, 'info', 'Leyendo el video…');
  const url = makeUrl(file);
  try {
    const meta = waitEvent(video, 'loadedmetadata', { timeout: 20000 });
    video.preload = 'auto'; video.src = url;
    await meta;
    if (!Number.isFinite(video.duration)) { // algunos WebM no declaran su duración
      const d = waitEvent(video, 'durationchange', { timeout: 8000 }).catch(() => {});
      video.currentTime = 1e101; await d; video.currentTime = 0;
    }
    const { duration, videoWidth: width, videoHeight: height } = video;
    if (!Number.isFinite(duration) || duration <= 0 || !width || !height) throw codedError('VIDEO', 'El archivo no tiene una pista de video legible.');
    if (duration < MIN_S) throw codedError('TOO_SHORT', `El video dura ${nf(duration)} s. Hacen falta al menos ${MIN_S} s; lo ideal es 1 minuto.`);
    if (duration > MAX_S + 1) throw codedError('TOO_LONG', `El video dura ${nf(duration / 60)} min. El máximo es de 3 minutos: recórtalo a 1 minuto, aproximadamente.`);
    if (mine !== token) { freeUrl(url); return; }
    state.video = { file, url, duration, width, height };
    fillInfo($('video-info'), [['Archivo', file.name], ['Duración', `${nf(duration, 0)} s`], ['Resolución', `${width}×${height}`]]);
    $('video-preview').hidden = false; $('sec-run').hidden = false;
    if (duration < 20) showMsg(msg, 'warn', 'El video es corto. Funcionará si la cabeza gira lo suficiente, aunque con 1 minuto suele salir mejor.');
    else msg.hidden = true;
  } catch (e) {
    freeUrl(url);
    if (mine !== token) return;
    console.error(e);
    video.removeAttribute('src'); video.load();
    showMsg(msg, 'error', friendly(e));
  } finally {
    $('video-input').value = '';
  }
}

/* =================================================================== lectura de fotogramas */

function canvasOf(w, h, read = false) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return { c, ctx: c.getContext('2d', { alpha: false, willReadFrequently: read }) };
}

function drawScan(source, lm, W, H) {
  const c = $('scan');
  const w = 480; const h = Math.round(w * H / W);
  if (c.height !== h) { c.width = w; c.height = h; }
  const ctx = c.getContext('2d');
  ctx.drawImage(source, 0, 0, w, h);
  if (!lm) return;
  ctx.fillStyle = '#22d3ee';
  for (let i = 0; i < N_LM; i += 2) ctx.fillRect(lm[i * 3] * w - 0.75, lm[i * 3 + 1] * h - 0.75, 1.5, 1.5);
}

/** Paso 1: muestrea el video entero a baja resolución. */
async function analyze(signal, progress) {
  const { duration, width, height } = state.video;
  const n = clamp(Math.round(duration * 3), 40, 180);
  const k = Math.min(1, ANALYSIS_SIDE / Math.max(width, height));
  const W = Math.round(width * k); const H = Math.round(height * k);
  const frame = canvasOf(W, H); const face = canvasOf(192, 192, true);
  const out = [];
  let lastDraw = 0;
  for (let i = 0; i < n; i++) {
    await whenVisible(signal);
    const t = (i + 0.5) * duration / n;
    await seek(t, signal);
    frame.ctx.drawImage(video, 0, 0, W, H);
    const r = await detector.detect(frame.c);
    const f = { t, found: r.found, faces: r.faces, W, H };
    if (r.found) {
      const [x0, y0, x1, y1] = r.box;
      face.ctx.fillRect(0, 0, 192, 192);
      face.ctx.drawImage(frame.c, x0 * W, y0 * H, (x1 - x0) * W, (y1 - y0) * H, 0, 0, 192, 192);
      const d = face.ctx.getImageData(0, 0, 192, 192).data;
      Object.assign(f, { box: r.box, lm: r.landmarks, sharp: sharpnessOf(d, 192, 192), thumb: thumbOf(d, 192, 192) });
    }
    out.push(f);
    if (performance.now() - lastDraw > 100) { lastDraw = performance.now(); drawScan(frame.c, f.lm, W, H); }
    progress((i + 1) / n, `Analizando el video: fotograma ${i + 1} de ${n}`);
  }
  return out;
}

/** Recorte pequeño en gris de la cara: el motor compara la piel entre fotogramas con él. */
function grayCrop(source, box, W, H) {
  const x = clamp(Math.floor(box[0] * W - 8), 0, W - 8); const y = clamp(Math.floor(box[1] * H - 8), 0, H - 8);
  const w = clamp(Math.ceil(box[2] * W + 8), x + 8, W) - x; const h = clamp(Math.ceil(box[3] * H + 8), y + 8, H) - y;
  const scale = Math.min(1, 420 / Math.max(w, h));
  const { c, ctx } = canvasOf(Math.max(8, Math.round(w * scale)), Math.max(8, Math.round(h * scale)), true);
  ctx.drawImage(source, x, y, w, h, 0, 0, c.width, c.height);
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  const data = new Float32Array(c.width * c.height);
  for (let i = 0; i < data.length; i++) data[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  return { x, y, scale, w: c.width, h: c.height, data };
}

/** Paso 2: relee los fotogramas elegidos a máxima resolución y recorta la cara para la textura. */
async function readSelected(sel, signal, progress) {
  const { width, height } = state.video;
  const k = Math.min(1, FULL_SIDE / Math.max(width, height));
  const W = Math.round(width * k); const H = Math.round(height * k);
  const frame = canvasOf(W, H);
  const texture = new Set(sel.texture);
  const all = [sel.main, ...new Set([...sel.geometry, ...sel.texture].filter((f) => f !== sel.main))];
  const views = [];
  for (let i = 0; i < all.length; i++) {
    const f = all[i];
    await whenVisible(signal);
    await seek(f.t, signal);
    frame.ctx.drawImage(video, 0, 0, W, H);
    const r = await detector.detect(frame.c);
    const view = { gray: null, t: f.t, W, H, quality: f.quality, lm: r.found ? r.landmarks : f.lm, box: r.found ? r.box : f.box };
    view.gray = grayCrop(frame.c, view.box, W, H);
    if (texture.has(f)) {
      const [bx0, by0, bx1, by1] = view.box;
      const mx = (bx1 - bx0) * W * 0.08 + 4; const my = (by1 - by0) * H * 0.08 + 4;
      const x = clamp(Math.floor(bx0 * W - mx), 0, W - 2); const y = clamp(Math.floor(by0 * H - my), 0, H - 2);
      const w = clamp(Math.ceil(bx1 * W + mx), x + 2, W) - x; const h = clamp(Math.ceil(by1 * H + my), y + 2, H) - y;
      const scale = Math.min(1, CROP_SIDE / Math.max(w, h));
      const cw = Math.max(4, Math.round(w * scale)); const ch = Math.max(4, Math.round(h * scale));
      const crop = canvasOf(cw, ch, true);
      crop.ctx.imageSmoothingQuality = 'high';
      crop.ctx.drawImage(frame.c, x, y, w, h, 0, 0, cw, ch);
      view.crop = { x, y, w: cw, h: ch, scale, data: crop.ctx.getImageData(0, 0, cw, ch).data };
      crop.c.width = 0;
    }
    drawScan(frame.c, view.lm, W, H);
    views.push(view);
    progress((i + 1) / all.length, `Leyendo los mejores fotogramas: ${i + 1} de ${all.length}`);
  }
  frame.c.width = 0;
  return views;
}

/** Ejecuta el motor en un Worker; si el navegador no lo admite, en la página. */
function runEngine(input, signal, progress) {
  const labels = { shape: 'Calculando la forma 3D…', mesh: 'Construyendo la malla…', texture: 'Proyectando la textura…' };
  const report = (stage, p) => progress({ shape: 0.6 * p, mesh: 0.6, texture: 0.62 + 0.38 * p }[stage], labels[stage]);
  return new Promise((resolve, reject) => {
    let worker; let alive = false;
    const local = async () => { report('shape', 0); await sleep(30); try { resolve(reconstruct(input)); } catch (e) { reject(e); } };
    try { worker = new Worker(new URL('./rostro3d-motor.js', import.meta.url), { type: 'module' }); } catch { local(); return; }
    const stop = () => { worker.terminate(); reject(signal.reason); };
    signal.addEventListener('abort', stop);
    const end = () => { worker.terminate(); signal.removeEventListener('abort', stop); };
    worker.onmessage = ({ data }) => {
      alive = true;
      if (data.type === 'progress') report(data.stage, data.p);
      else if (data.type === 'done') { end(); resolve(data.result); } else { end(); reject(codedError(data.error.code, data.error.message)); }
    };
    worker.onerror = (ev) => { if (ev.preventDefault) ev.preventDefault(); end(); if (alive) reject(new Error(ev.message || 'El cálculo falló.')); else local(); };
    worker.postMessage(input);
  });
}

/* =================================================================== imágenes */

const toBlob = (c, type, q) => new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(codedError('IMAGE', 'El navegador no pudo crear la imagen.'))), type, q));
const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());

function textureCanvases(tex) {
  const png = document.createElement('canvas');
  png.width = png.height = tex.size;
  png.getContext('2d').putImageData(new ImageData(tex.data, tex.size, tex.size), 0, 0);
  // Para el GLB: sin transparencia, con color de piel fuera de la cara.
  const flat = canvasOf(tex.size, tex.size);
  flat.ctx.fillStyle = `rgb(${tex.skin.join(',')})`;
  flat.ctx.fillRect(0, 0, tex.size, tex.size);
  flat.ctx.drawImage(png, 0, 0);
  return { png, flat: flat.c };
}

/** Mapa UV plano: malla de control sobre blanco, con las partes de la cara en color. */
function drawUvMap(canonical, size = 2048) {
  const { c, ctx } = canvasOf(size, size);
  const { uvs, faces } = canonical;
  const P = (i) => [uvs[i * 2] * size, uvs[i * 2 + 1] * size];
  const path = (ids, close = true) => { ctx.beginPath(); ids.forEach((i, k) => (k ? ctx.lineTo(...P(i)) : ctx.moveTo(...P(i)))); if (close) ctx.closePath(); };
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, size, size);
  path(REGIONS.oval); ctx.fillStyle = '#f3f6f9'; ctx.fill();
  const parts = [
    ['Ojos', '#0369a1', ['eyeR', 'eyeL'], true], ['Cejas', '#7c3aed', ['browR', 'browL'], true],
    ['Nariz', '#b45309', ['nose', 'nostrils'], false], ['Boca', '#be123c', ['lipsOuter', 'lipsInner'], true], ['Contorno', '#0f172a', ['oval'], true],
  ];
  for (const [, color, regions, closed] of parts) {
    if (!closed || color === '#0f172a') continue;
    ctx.fillStyle = `${color}22`;
    path(REGIONS[regions[0]]); ctx.fill();
    if (regions[1] !== 'lipsInner') { path(REGIONS[regions[1]]); ctx.fill(); }
  }
  ctx.strokeStyle = '#7b8da3'; ctx.lineWidth = size / 1400; ctx.lineJoin = 'round';
  ctx.beginPath();
  for (let i = 0; i < faces.length; i += 3) { ctx.moveTo(...P(faces[i])); ctx.lineTo(...P(faces[i + 1])); ctx.lineTo(...P(faces[i + 2])); ctx.closePath(); }
  ctx.stroke();
  ctx.lineWidth = size / 340;
  for (const [, color, regions, closed] of parts) { ctx.strokeStyle = color; for (const r of regions) { path(REGIONS[r], closed); ctx.stroke(); } }
  // Leyenda en la esquina superior izquierda, fuera de la cara.
  const u = size / 2048;
  ctx.font = `600 ${38 * u}px system-ui, sans-serif`; ctx.textBaseline = 'middle';
  parts.forEach(([name, color], i) => { const y = (50 + i * 54) * u; ctx.fillStyle = color; ctx.fillRect(36 * u, y - 14 * u, 28 * u, 28 * u); ctx.fillStyle = '#0f172a'; ctx.fillText(name, 80 * u, y); });
  return c;
}

/* =================================================================== informe */

function baseReport() {
  const v = state.video;
  return {
    module: 'face-reconstruction', version: 1, status: 'failed', error: null, warnings: [],
    method: 'multiview-landmarks', model: 'MediaPipe Face Landmarker',
    video: { duration_s: round(v.duration), width: v.width, height: v.height },
    frames_analyzed: 0, frames_used: 0, frames_used_texture: 0, frames_discarded: null, segment: null, main_frame: null,
    mesh: { vertices: 0, triangles: 0 }, texture: null, quality: null, files: ['reconstruction.json'], privacy_notice: PRIVACY,
  };
}

function judge(report, sel, r) {
  const w = report.warnings;
  let partial = false;
  const flag = (bad, text) => { if (bad) { partial = true; w.push(text); } };
  flag(r.yawSpan < 25, `La cabeza gira solo ${nf(r.yawSpan, 0)}° de lado a lado: la profundidad se apoya en una cara promedio. Con 60° o más se calcula mejor.`);
  flag(sel.geometry.length < 8, `Solo hay ${sel.geometry.length} fotogramas útiles y distintos; lo recomendable son 8 o más.`);
  flag(r.texture.coverage < 0.9, `El ${nf((1 - r.texture.coverage) * 100, 0)} % de la textura no se ve en el video y se rellenó con color de piel.`);
  flag(sel.main.sharp < 0.005, 'El video entero se ve borroso: la forma y la textura tendrán poco detalle. Limpia la lente, graba con más luz y deja que la cámara enfoque la cara.');
  flag(r.residual > 0.03, 'Los puntos no encajan bien entre fotogramas (gestos o movimiento rápido): la forma puede ser menos fiel.');
  flag(r.check.flippedArea > 0.01 || r.check.degenerate > 0, 'La malla tiene algunos triángulos deformados.');
  if (r.texture.cleaned > 0.12) w.push(`El ${nf(r.texture.cleaned * 100, 0)} % de la textura estaba tapado (pelo, sombra o accesorios) y se rellenó con color de piel.`);
  if (r.faceHeight < 250) w.push('La cara se ve pequeña en el video: la textura tendrá poco detalle.');
  if (sel.counts.severalFaces) w.push('Hay más de una cara en algunos fotogramas: se usó la más grande.');
  return partial ? 'partial' : 'success';
}

function whyNoFace(c) {
  if (c.no_face >= c.analyzed * 0.8) return 'No se detectó ningún rostro en el video. Comprueba que la cara se ve de frente y con luz suficiente.';
  if (c.too_small) return 'La cara se ve demasiado pequeña. Graba más de cerca, con la cara ocupando al menos un tercio del alto.';
  return 'No quedó ningún fotograma útil: todos salen borrosos o sin rostro. Graba con más luz y mueve la cabeza más despacio.';
}

/* =================================================================== proceso */

let wake = null;
const lockScreen = async () => { try { wake = 'wakeLock' in navigator && !document.hidden ? await navigator.wakeLock.request('screen') : null; } catch { wake = null; } };
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.job) lockScreen(); });

function setProgress(p, text) {
  const pct = Math.round(clamp(p, 0, 1) * 100);
  $('progress').value = pct; $('progress-pct').textContent = `${pct} %`;
  if (text) $('progress-detail').textContent = text;
  if (pct % 25 === 0 && state.spoken !== pct) { state.spoken = pct; $('progress-sr').textContent = `${pct} %. ${text || ''}`; }
}

function updateStart() { $('start').disabled = !(state.video && !state.job && $('c-own').checked && $('c-use').checked); }

async function start() {
  if (!state.video || state.job) return;
  const job = new AbortController();
  state.job = job;
  const { signal } = job;
  const report = baseReport();
  const t0 = performance.now();
  clearResult();
  $('run-idle').hidden = true; $('run-active').hidden = false; $('run-msg').hidden = true; $('fail-actions').hidden = true;
  document.querySelector('.run-consent').disabled = true; $('video-input').disabled = true;
  video.pause(); video.controls = false;
  setProgress(0, 'Preparando…');
  await lockScreen();
  try {
    await ready;
    const canonical = await loadCanonical();
    if (video.readyState < 2) await waitEvent(video, 'loadeddata', { timeout: 10000, signal }).catch((e) => { if (signal.aborted) throw e; });

    const frames = await analyze(signal, (p, t) => setProgress(0.6 * p, t));
    const sel = selectFrames(frames, canonical);
    sel.counts.severalFaces = frames.filter((f) => f.faces > 1).length;
    const c = sel.counts;
    report.frames_analyzed = c.analyzed;
    report.frames_discarded = { no_face: c.no_face, blurry: c.blurry, duplicate: c.duplicate, too_small: c.too_small };
    if (!sel.main) throw codedError('NO_FACE', whyNoFace(c));

    const views = await readSelected(sel, signal, (p, t) => setProgress(0.6 + 0.2 * p, t));
    const main = views[0];
    const [bx0, by0, bx1, by1] = main.box;
    const sx = state.video.width; const sy = state.video.height;
    report.segment = { start_s: round(sel.segment.start), end_s: round(sel.segment.end) };
    report.main_frame = {
      time_s: round(main.t), width: sx, height: sy,
      face_box: { x: Math.round(bx0 * sx), y: Math.round(by0 * sy), width: Math.round((bx1 - bx0) * sx), height: Math.round((by1 - by0) * sy) },
    };
    const faceHeight = (by1 - by0) * main.H;
    const textureSize = faceHeight >= 450 ? 2048 : 1024; // más resolución no añadiría detalle
    const r = await runEngine({ views: views.map(({ t, ...v }) => v), mainIndex: 0, canonical, textureSize }, signal, (p, t) => setProgress(0.8 + 0.16 * p, t));
    r.faceHeight = faceHeight;

    setProgress(0.97, 'Creando los archivos…');
    await sleep(0);
    const { png, flat } = textureCanvases(r.texture);
    const jpeg = await toBlob(flat, 'image/jpeg', 0.93);
    const glb = buildGlb({ ...r, image: await bytesOf(jpeg), mime: 'image/jpeg' });
    const checked = validateGlb(glb);
    const texturePng = await bytesOf(await toBlob(png, 'image/png'));
    const uvPng = await bytesOf(await toBlob(drawUvMap(canonical), 'image/png'));
    png.width = 0;

    report.status = judge(report, sel, r);
    report.frames_used = views.length;
    report.frames_used_texture = r.texture.views;
    report.mesh = { vertices: checked.vertices, triangles: checked.triangles, units: 'm', up_axis: 'Y' };
    report.texture = { width: r.texture.size, height: r.texture.size, coverage: round(r.texture.coverage, 3), occluded_filled: round(r.texture.cleaned, 3) };
    report.quality = { yaw_range_deg: round(r.yawSpan, 1), pitch_range_deg: round(r.pitchSpan, 1), reprojection_error_pct_of_face: round(r.residual * 100, 2), image_matched_points: r.matched, focal_length_ratio: round(r.focal) };
    report.files = ['face_mesh.glb', 'face_texture.png', 'face_uv.png', 'reconstruction.json'];
    report.processing_time_s = round((performance.now() - t0) / 1000, 1);
    const json = new TextEncoder().encode(JSON.stringify(report, null, 2));
    signal.throwIfAborted && signal.throwIfAborted();
    setProgress(1, 'Listo');
    showResult({ report, mesh: r, flat, files: { 'face_mesh.glb': [glb, 'model/gltf-binary'], 'face_texture.png': [texturePng, 'image/png'], 'face_uv.png': [uvPng, 'image/png'], 'reconstruction.json': [json, 'application/json'] } });
  } catch (e) {
    if (signal.aborted) {
      showMsg($('run-msg'), 'info', 'Reconstrucción cancelada. Puedes volver a intentarlo cuando quieras.');
    } else {
      console.error('[Rostro 3D]', e);
      report.status = 'failed';
      report.error = friendly(e);
      report.processing_time_s = round((performance.now() - t0) / 1000, 1);
      const url = makeUrl(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
      state.resultUrls.push(url);
      $('fail-json').href = url; $('fail-actions').hidden = false;
      showMsg($('run-msg'), 'error', ['No se pudo reconstruir el rostro.', report.error]);
    }
  } finally {
    state.job = null;
    try { if (wake) await wake.release(); } catch { /* ya liberado */ }
    wake = null;
    video.controls = true;
    document.querySelector('.run-consent').disabled = false; $('video-input').disabled = false;
    $('run-idle').hidden = false; $('run-active').hidden = true;
    updateStart();
  }
}

/* =================================================================== resultado */

function clearResult() {
  if (state.viewer) { state.viewer.destroy(); state.viewer = null; }
  // Un lienzo conserva su contexto WebGL: se cambia por uno nuevo para el próximo modelo.
  const old = $('viewer'); old.replaceWith(old.cloneNode(false));
  for (const u of state.resultUrls.splice(0)) freeUrl(u);
  for (const id of ['img-texture', 'img-uv']) $(id).removeAttribute('src');
  state.files = null;
  $('sec-result').hidden = true;
}

function showResult({ report, mesh, flat, files }) {
  const link = (id, blob) => { const u = makeUrl(blob); state.resultUrls.push(u); $(id).href = u; return u; };
  const blobs = Object.fromEntries(Object.entries(files).map(([n, [b, type]]) => [n, new Blob([b], { type })]));
  link('dl-glb', blobs['face_mesh.glb']); link('dl-json', blobs['reconstruction.json']);
  $('img-texture').src = link('dl-texture', blobs['face_texture.png']);
  $('img-uv').src = link('dl-uv', blobs['face_uv.png']);
  const zip = new Blob(buildZip(Object.entries(files).map(([n, [bytes]]) => ({ name: `salida_3d/${n}`, bytes }))), { type: 'application/zip' });
  link('dl-zip', zip);
  state.files = blobs;
  const shareable = Object.entries(blobs).filter(([n]) => n.endsWith('.png')).map(([n, b]) => new File([b], n, { type: b.type }));
  $('share').hidden = !(navigator.canShare && navigator.canShare({ files: shareable }));
  $('share').onclick = async () => {
    const all = Object.entries(blobs).map(([n, b]) => new File([b], n, { type: b.type }));
    try { await navigator.share({ files: navigator.canShare({ files: all }) ? all : shareable }); } catch (e) { if (e.name !== 'AbortError') showMsg($('result-msg'), 'warn', 'No se pudo compartir. Usa los botones de descarga.'); }
  };

  const ok = report.status === 'success';
  showMsg($('result-msg'), ok ? 'ok' : 'warn', [
    ok ? 'Reconstrucción completa. Los archivos se generaron en tu dispositivo.' : 'Reconstrucción parcial: el modelo se puede usar, con estas limitaciones.', ...report.warnings]);
  fillInfo($('result-info'), [
    ['Estado', ok ? 'Completa (success)' : 'Parcial (partial)'],
    ['Fotogramas', `${report.frames_analyzed} analizados · ${report.frames_used} usados`],
    ['Giro de la cabeza', `${nf(report.quality.yaw_range_deg, 0)}° de lado a lado · ${nf(report.quality.pitch_range_deg, 0)}° arriba y abajo`],
    ['Malla', `${nf(report.mesh.vertices, 0)} vértices · ${nf(report.mesh.triangles, 0)} triángulos`],
    ['Textura', `${report.texture.width}×${report.texture.height} · ${nf(report.texture.coverage * 100, 0)} % visible en el video`],
    ['Tiempo de proceso', `${nf(report.processing_time_s, 0)} s`],
  ]);
  $('sec-result').hidden = false;
  const viewer = new FaceViewer($('viewer'));
  let shown = false;
  try { shown = viewer.load({ ...mesh, image: flat }); } catch (e) { console.warn('[Rostro 3D] Visor no disponible:', e); }
  state.viewer = viewer;
  $('viewer').closest('figure').hidden = !shown; document.querySelector('.viewer-actions').hidden = !shown;
  $('view-relief').setAttribute('aria-pressed', 'false');
  $('h-result').focus({ preventScroll: true });
  $('sec-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* =================================================================== eventos */

$('video-input').addEventListener('change', (e) => handleVideo(e.target.files[0]));
const drop = document.querySelector('label[for="video-input"]');
for (const t of ['dragover', 'drop']) window.addEventListener(t, (e) => e.preventDefault());
drop.addEventListener('dragover', () => drop.classList.add('dragover'));
drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
drop.addEventListener('drop', (e) => { drop.classList.remove('dragover'); handleVideo(e.dataTransfer.files[0]); });
for (const c of ['c-own', 'c-use']) $(c).addEventListener('change', updateStart);
$('start').addEventListener('click', start);
$('cancel').addEventListener('click', () => state.job && state.job.abort(new DOMException('Cancelado', 'AbortError')));
$('view-front').addEventListener('click', () => state.viewer && state.viewer.front());
$('view-relief').addEventListener('click', (e) => {
  const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
  e.currentTarget.setAttribute('aria-pressed', String(on));
  if (state.viewer) state.viewer.setRelief(on);
});
$('restart').addEventListener('click', () => {
  clearResult();
  if (state.video) freeUrl(state.video.url);
  state.video = null;
  video.removeAttribute('src'); video.load();
  $('video-preview').hidden = true; $('sec-run').hidden = true; $('video-msg').hidden = true;
  window.scrollTo({ top: 0 });
  $('h-video').focus({ preventScroll: true });
});
window.addEventListener('beforeunload', (e) => { if (state.job) { e.preventDefault(); e.returnValue = ''; } });

if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((e) => console.warn('[Rostro 3D] Service worker no registrado:', e));
