/**
 * FaceOverlay — rostro3d.js
 *
 * Página «Rostro 3D»: lee uno o varios videos de la misma persona, elige los mejores fotogramas de
 * cada uno, pide la reconstrucción al motor (rostro3d-motor.js, en un Web Worker), que superpone
 * los resultados, y prepara los archivos:
 *   face_mesh.glb · face_texture.png · face_uv.png · reconstruction.json
 * Si se pide, completa el relieve y la textura del rostro (completado-*.js) y añade:
 *   rostro_texturizado.glb · rostro_color_vertice.glb · rostro_textura.png · rostro_mapa_metodos.png ·
 *   rostro_molde_ajustado.glb · rostro_informe.json
 *
 * Es independiente de app.js: no comparte estado con el flujo de superposición.
 */
import { createEngine, installNetworkGuard, ASSETS } from './worker.js';
import {
  N_LM, REGIONS, ZONES, codedError, parseCanonicalMesh, selectFrames, sharpnessOf, thumbOf, coveredShare, reconstruct, completeFace, vertexNormals, buildGlb, validateGlb, buildZip,
} from './rostro3d-motor.js';
import { FaceViewer } from './rostro3d-visor.js';

installNetworkGuard(window);

const MIN_S = 3;
const MAX_S = 180;
const MAX_VIDEOS = 4;
// Según cuántos videos haya (1 a 4): fotogramas que se analizan, y los que se usan para la forma y
// para la textura, por video. Así el tiempo y la memoria no crecen sin límite en el celular.
const ANALYZED = [180, 120, 90, 70];
const GEOMETRY = [20, 14, 10, 8];
const TEXTURE = [8, 6, 4, 3];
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
const state = { videos: [], video: null, job: null, reading: false, viewer: null, resultUrls: [], files: null };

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

/** Pone un video de la lista en el reproductor y espera a que se pueda leer. */
async function openVideo(v, signal) {
  state.video = v;
  if (video.src !== v.url) { video.preload = 'auto'; video.src = v.url; video.load(); }
  if (video.readyState >= 2) return;
  try { await waitEvent(video, 'loadeddata', { timeout: 8000, signal }); } catch (e) { if (signal.aborted || video.error) throw e; } // iOS a veces no carga nada hasta el primer salto
}

/** Comprueba que el archivo se puede leer y devuelve sus datos. */
async function probe(file) {
  if (!VIDEO_TYPES.test(file.type) && !VIDEO_EXT.test(file.name)) throw codedError('TYPE', 'Formato no soportado. Elige videos MP4 o MOV.');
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
    if (duration < MIN_S) throw codedError('TOO_SHORT', `Dura ${nf(duration)} s. Hacen falta al menos ${MIN_S} s; lo ideal es 1 minuto.`);
    if (duration > MAX_S + 1) throw codedError('TOO_LONG', `Dura ${nf(duration / 60)} min. El máximo es de 3 minutos: recórtalo a 1 minuto, aproximadamente.`);
    return { file, url, duration, width, height };
  } catch (e) { freeUrl(url); throw e; }
}

async function handleVideos(list) {
  const files = Array.from(list || []);
  if (state.job || state.reading || !files.length) return;
  state.reading = true;
  clearResult();
  $('run-msg').hidden = true; $('fail-actions').hidden = true;
  for (const c of ['c-own', 'c-use']) $(c).checked = false; // la confirmación vale para estos videos, no para otros
  updateStart();
  const problems = [];
  for (const file of files) {
    if (state.videos.length >= MAX_VIDEOS) { problems.push(`Se pueden fusionar hasta ${MAX_VIDEOS} videos: los demás no se añadieron.`); break; }
    if (state.videos.some((v) => v.file.name === file.name && v.file.size === file.size && v.file.lastModified === file.lastModified)) { problems.push(`«${file.name}» ya está en la lista. Elige otra grabación: repetir la misma no añade información.`); continue; }
    showMsg($('video-msg'), 'info', `Leyendo «${file.name}»…`);
    try { state.videos.push(await probe(file)); } catch (e) { console.error(e); problems.push(`«${file.name}»: ${friendly(e)}`); }
  }
  state.reading = false;
  $('video-input').value = '';
  showVideo(state.videos[state.videos.length - 1]);
  renderVideos(problems);
}

function showVideo(v) {
  state.video = v || null;
  if (!v) { video.removeAttribute('src'); video.load(); } else if (video.src !== v.url) { video.src = v.url; video.load(); }
}

/** Lista de videos elegidos y consejo sobre lo que falta. */
function renderVideos(problems = []) {
  const n = state.videos.length;
  $('video-list').replaceChildren(...state.videos.map((v, i) => {
    const li = document.createElement('li'); li.className = v === state.video ? 'current' : '';
    const info = document.createElement('span'); info.className = 'video-name';
    info.append(Object.assign(document.createElement('strong'), { textContent: `Video ${i + 1}` }), Object.assign(document.createElement('small'), { textContent: `${v.file.name} · ${nf(v.duration, 0)} s · ${v.width}×${v.height}` }));
    const button = (text, label, fn) => { const b = Object.assign(document.createElement('button'), { type: 'button', className: 'btn btn-small', textContent: text }); b.setAttribute('aria-label', `${label} el video ${i + 1}`); b.addEventListener('click', fn); return b; };
    const see = button('Ver', 'Ver', () => { if (state.job) return; showVideo(v); renderVideos(); });
    const drop = button('Quitar', 'Quitar', () => {
      if (state.job) return;
      state.videos.splice(state.videos.indexOf(v), 1);
      if (state.video === v) showVideo(state.videos[0]);
      freeUrl(v.url); clearResult(); $('run-msg').hidden = true; $('fail-actions').hidden = true;
      renderVideos(); $('h-video').focus({ preventScroll: true });
    });
    see.hidden = n < 2 || v === state.video;
    li.append(info, see, drop);
    return li;
  }));
  $('video-preview').hidden = !n; $('sec-run').hidden = !n;
  $('pick-label').textContent = n ? 'Añadir otro video' : 'Elegir videos';
  $('video-pick').hidden = n >= MAX_VIDEOS;
  $('start').textContent = n > 1 ? `Fusionar ${n} videos en 3D` : 'Reconstruir con 1 video';
  const tips = [...problems];
  if (n === 1) tips.push('Añade al menos un video más de la misma persona para fusionarlos. Con uno solo también se puede crear el modelo, pero saldrá menos completo.');
  if (state.videos.some((v) => v.duration < 20)) tips.push('Hay algún video corto. Funcionará si la cabeza gira lo suficiente.');
  if (tips.length) showMsg($('video-msg'), problems.length ? 'error' : n === 1 ? 'info' : 'warn', tips); else $('video-msg').hidden = true;
  updateStart();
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
async function analyze(limit, signal, progress) {
  const { duration, width, height } = state.video;
  const n = clamp(Math.round(duration * 3), 40, limit);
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
    progress((i + 1) / n, `fotograma ${i + 1} de ${n}`);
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
    progress((i + 1) / all.length, `mejores fotogramas, ${i + 1} de ${all.length}`);
  }
  frame.c.width = 0;
  return views;
}

/** Ejecuta el motor en un Worker; si el navegador no lo admite, en la página. */
function runEngine(input, signal, progress) {
  const many = new Set(input.views.map((v) => v.video)).size > 1;
  const label = {
    shape: (p) => (p > 0.42 ? (many ? 'Superponiendo los modelos y afinando la superficie…' : 'Afinando la superficie…') : many ? 'Calculando la forma de cada video…' : 'Calculando la forma 3D…'),
    mesh: () => 'Construyendo la malla…', texture: () => 'Combinando la piel de todos los fotogramas…', light: () => 'Calculando sombras y brillo de la piel…',
    complete: (p) => (p < 0.05 ? 'Completando el rostro: preparando el molde…' : p < 0.6 ? 'Completando el rostro: ajustando el molde a tu cara…' : p < 0.63 ? 'Completando el rostro: uniendo lo medido con el molde…' : 'Completando el rostro: creando la textura nueva…'),
  };
  // Con el completado, la reconstrucción ocupa el 70 % de la barra y el completado el resto.
  const k = input.completar ? 0.7 : 1;
  const at = { shape: (p) => 0.75 * k * p, mesh: () => 0.75 * k, texture: (p) => (0.76 + 0.2 * p) * k, light: () => 0.97 * k, complete: (p) => 0.7 + 0.29 * p };
  const report = (stage, p) => progress(at[stage](p), label[stage](p));
  return new Promise((resolve, reject) => {
    let worker; let alive = false;
    const local = async () => {
      report('shape', 0); await sleep(30);
      try {
        const r = reconstruct(input);
        if (input.completar) { report('complete', 0); await sleep(30); r.completion = completeFace(r, input.canonical); }
        resolve(r);
      } catch (e) { reject(e); }
    };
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

/** Relieve fino (mapa de normales) o sombras y rugosidad (ORM) como lienzo. */
function reliefCanvas({ data, size }) {
  const { c, ctx } = canvasOf(size, size);
  ctx.putImageData(new ImageData(data, size, size), 0, 0);
  return c;
}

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

/* =================================================================== completado del rostro */

const COMPLETION_NOTICE = {
  calidad_insuficiente: (c) => `No se completó el rostro: solo el ${nf((c.relieve.control?.fraccion || 0) * 100, 0)} % de la captura quedó bien anclado al molde (hace falta el 70 %). Se muestra la captura original.`,
  sin_textura: () => 'Se completó el relieve, pero no la textura. Se muestra la captura original.',
  error: (c) => `No se pudo completar el rostro (${c.error.message}). Se muestra la captura original.`,
};

/** RGBA → lienzo, para crear PNG con el navegador. */
function rgbaCanvas({ data, size }) {
  const { c, ctx } = canvasOf(size, size);
  ctx.putImageData(new ImageData(data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), size, size), 0, 0);
  return c;
}

/**
 * Archivos del rostro completado. Si el completado no alcanzó la calidad (o falló), solo hay informe
 * y molde, y el visor se queda con la captura original.
 */
async function completionFiles(c) {
  const ok = c.estado === 'ok';
  const files = {}; const enc = (o) => new TextEncoder().encode(JSON.stringify(o, null, 2));
  let view = null;
  if (c.molde) {
    const mp = Float32Array.from(c.molde.positions); const mf = Uint32Array.from(c.molde.faces);
    const mold = buildGlb({ positions: mp, normals: Float32Array.from(vertexNormals(mp, mf)), faces: mf, colors: new Float32Array(mp.length).fill(0.72), name: 'mold' });
    validateGlb(mold); files['rostro_molde_ajustado.glb'] = [mold, 'model/gltf-binary'];
  }
  if (ok) {
    const { png, flat } = textureCanvases(c.texture);
    const bump = rgbaCanvas(c.detail);
    const glb = buildGlb({
      ...c, image: await bytesOf(await toBlob(flat, 'image/jpeg', 0.93)), mime: 'image/jpeg',
      relief: await bytesOf(await toBlob(bump, 'image/jpeg', 0.9)), reliefMime: 'image/jpeg',
      ormImage: await bytesOf(await toBlob(rgbaCanvas(c.orm), 'image/png')), ormMime: 'image/png', name: 'face_completed',
    });
    validateGlb(glb);
    const vcol = buildGlb({ positions: c.positions, normals: c.normals, faces: c.faces, colors: c.colors, name: 'face_completed' });
    validateGlb(vcol);
    files['rostro_texturizado.glb'] = [glb, 'model/gltf-binary'];
    files['rostro_color_vertice.glb'] = [vcol, 'model/gltf-binary'];
    files['rostro_textura.png'] = [await bytesOf(await toBlob(png, 'image/png')), 'image/png'];
    files['rostro_mapa_metodos.png'] = [await bytesOf(await toBlob(rgbaCanvas(c.mapa), 'image/png')), 'image/png'];
    png.width = 0;
    view = { mesh: c, flat, bump };
  }
  const t = c.textura; const rel = c.relieve;
  const summary = {
    status: c.estado, error: c.error || null, time_s: round(c.segundos || 0, 1),
    ...(rel ? {
      anchored_ratio: round(rel.pct_anclados, 3), anchored_ratio_inside_contour: round(rel.pct_anclados_contorno, 3),
      capture_control_ratio: round(rel.control.fraccion, 3), filled_area_ratio: round(rel.area_rellenada, 3),
      vertices: rel.resultado.vertices, triangles: rel.resultado.triangulos,
      symmetry: rel.simetria ? { used: rel.simetria.usada, reason: rel.simetria.motivo, asymmetry_pct_of_width: rel.simetria.asimetria_pct_ancho, mirrored_vertex_ratio: round(rel.simetria.pct_espejo, 3), mirrored_area_ratio: round(rel.simetria.area_espejo, 3) } : null,
    } : {}),
    ...(t ? { texture_methods_pct: { transfer: t.pct_transferencia, mirror: t.pct_espejo || 0, inpainting: t.pct_inpainting, triplanar: t.pct_triplanar }, texture_size: t.resolucion } : {}),
  };
  const informe = {
    module: 'face-completion', version: 1, estado: c.estado, error: c.error || null, avisos: c.avisos || [],
    unidades: 'Distancias del relieve en fracciones del ancho de la cara (ancho = 1). Texturas en píxeles.',
    umbral_similitud: 0.7, relieve: rel || null, textura: t || null, segundos: round(c.segundos || 0, 1),
    archivos: [...Object.keys(files), 'rostro_informe.json'], privacy_notice: PRIVACY,
  };
  files['rostro_informe.json'] = [enc(informe), 'application/json'];
  summary.files = Object.keys(files);
  return { files, summary, view, notice: ok ? null : (COMPLETION_NOTICE[c.estado] || COMPLETION_NOTICE.error)(c) };
}

/* =================================================================== informe */

function baseReport() {
  return {
    module: 'face-reconstruction', version: 2, status: 'failed', error: null, warnings: [],
    method: 'multiview-landmarks + multiview-depth-voting', model: 'MediaPipe Face Landmarker',
    videos: state.videos.map((v, i) => ({ video: i + 1, duration_s: round(v.duration), width: v.width, height: v.height, used: false, reason: null })),
    frames_analyzed: 0, frames_used: 0, frames_used_texture: 0, main_frame: null, fusion: null,
    mesh: { vertices: 0, triangles: 0 }, texture: null, quality: null, files: ['reconstruction.json'], privacy_notice: PRIVACY,
  };
}

function judge(report, picked, r) {
  const w = report.warnings;
  let partial = false;
  const flag = (bad, text) => { if (bad) { partial = true; w.push(text); } };
  const used = picked.reduce((a, p) => a + p.sel.geometry.length, 0);
  for (const v of report.videos) flag(!v.used, `El video ${v.video} no se usó. ${v.reason}`);
  flag(report.videos.length > 1 && picked.length < 2, 'Solo sirvió un video, así que no hubo fusión.');
  const far = Math.max(0, ...r.differences.map((d) => d.mm));
  flag(far > 3.5, `Las formas calculadas en cada video se diferencian bastante (${nf(far)} mm). Comprueba que en todos aparece la misma persona y con la misma expresión.`);
  if (far > 2.5 && far <= 3.5) w.push(`Las formas de los videos se diferencian en ${nf(far)} mm. Puede ser normal si muestran lados distintos; asegúrate de que es la misma persona.`);
  flag(r.yawSpan < 25, `La cabeza gira solo ${nf(r.yawSpan, 0)}° de lado a lado: la profundidad se apoya en una cara promedio. Con 60° o más se calcula mejor.`);
  flag(used < 8, `Solo hay ${used} fotogramas útiles y distintos; lo recomendable son 8 o más.`);
  flag(r.texture.coverage < 0.9, `El ${nf((1 - r.texture.coverage) * 100, 0)} % de la textura no se ve en ningún video y se rellenó con color de piel.`);
  flag(picked.every((p) => p.sel.main.sharp < 0.005), 'Todo se ve borroso: la forma y la textura tendrán poco detalle. Limpia la lente, graba con más luz y deja que la cámara enfoque la cara.');
  flag(r.residual > 0.03, 'Los puntos no encajan bien entre fotogramas (gestos o movimiento rápido): la forma puede ser menos fiel.');
  flag(r.check.flippedArea > 0.01 || r.check.degenerate > 0, 'La malla tiene algunos triángulos deformados.');
  const est = r.confidenceShares.estimated;
  if (est > 0.2) {
    const weakest = ZONES[r.confidenceByZone.indexOf(Math.min(...r.confidenceByZone))].toLowerCase();
    w.push(`El ${nf(est * 100, 0)} % de la superficie no se pudo medir, sobre todo en la zona «${weakest}» (en rojo con «Ver precisión»). Se completó con el otro lado de la cara o con una cara promedio. Graba otro video que la muestre bien.`);
  }
  if (r.texture.cleaned > 0.12) w.push(`El ${nf(r.texture.cleaned * 100, 0)} % de la textura estaba tapado en todos los videos (pelo, sombra o accesorios) y se rellenó con color de piel.`);
  if (r.faceHeight < 250) w.push('La cara se ve pequeña: la textura tendrá poco detalle.');
  if (picked.some((p) => p.severalFaces)) w.push('Hay más de una cara en algunos fotogramas: se usó la más grande.');
  return partial ? 'partial' : 'success';
}
function whyNoFace(c) {
  if (c.no_face >= c.analyzed * 0.8) return 'No se detectó ningún rostro. Comprueba que la cara se ve de frente y con luz suficiente.';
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

function updateStart() { $('start').disabled = !(state.videos.length && !state.job && !state.reading && $('c-own').checked && $('c-use').checked); }

async function start() {
  if (!state.videos.length || state.job || state.reading) return;
  const job = new AbortController();
  state.job = job;
  const { signal } = job;
  const report = baseReport();
  const t0 = performance.now();
  clearResult();
  $('run-idle').hidden = true; $('run-active').hidden = false; $('run-msg').hidden = true; $('fail-actions').hidden = true;
  document.querySelector('.run-consent').disabled = true; document.querySelector('.run-options').disabled = true; $('video-input').disabled = true; $('video-list').classList.add('locked');
  video.pause(); video.controls = false;
  setProgress(0, 'Preparando…');
  await lockScreen();
  try {
    await ready;
    const canonical = await loadCanonical();
    // 1. Cada video por separado: analizar, elegir y releer sus mejores fotogramas.
    const total = state.videos.length; const picked = [];
    for (let v = 0; v < total; v++) {
      const row = report.videos[v]; const prefix = total > 1 ? `Video ${v + 1} de ${total}` : 'Analizando el video';
      const step = (p, t) => setProgress(0.6 * (v + p) / total, `${prefix}: ${t}`);
      try {
        await openVideo(state.videos[v], signal);
        const frames = await analyze(ANALYZED[total - 1], signal, (p, t) => step(0.75 * p, t));
        const sel = selectFrames(frames, canonical, { maxGeometry: GEOMETRY[total - 1], maxTexture: TEXTURE[total - 1] });
        const c = sel.counts;
        report.frames_analyzed += c.analyzed;
        row.frames_analyzed = c.analyzed;
        row.frames_discarded = { no_face: c.no_face, blurry: c.blurry, duplicate: c.duplicate, too_small: c.too_small };
        if (!sel.main) throw codedError('NO_FACE', whyNoFace(c));
        const views = await readSelected(sel, signal, (p, t) => step(0.75 + 0.25 * p, t));
        Object.assign(row, { used: true, frames_used: views.length, segment: { start_s: round(sel.segment.start), end_s: round(sel.segment.end) }, yaw_range_deg: round(sel.yawSpan, 1), pitch_range_deg: round(sel.pitchSpan, 1) });
        picked.push({ index: v, sel, views, severalFaces: frames.some((f) => f.faces > 1), faceHeight: (views[0].box[3] - views[0].box[1]) * views[0].H });
      } catch (e) {
        if (signal.aborted || total === 1 || (e.code !== 'NO_FACE' && e.code !== 'VIDEO')) throw e;
        row.reason = friendly(e); // un video malo no impide usar los demás
      }
    }
    if (!picked.length) throw codedError('NO_FACE', total > 1 ? `Ninguno de los videos sirvió. ${report.videos.map((r) => `Video ${r.video}: ${r.reason}`).join(' ')}` : report.videos[0].reason);

    // 2. Los videos más nítidos y con la cara más grande pesan más; el mejor de frente es el principal.
    const sharpest = Math.max(...picked.map((p) => p.sel.main.sharp)); const tallest = Math.max(...picked.map((p) => p.faceHeight));
    for (const p of picked) {
      p.grade = clamp(Math.sqrt(p.sel.main.sharp / sharpest) * Math.sqrt(p.faceHeight / tallest), 0.3, 1);
      p.front = p.grade * p.sel.main.quality * Math.exp(-((p.sel.main.yaw / 12) ** 2) - ((p.sel.main.pitch / 18) ** 2)) * Math.exp(-12 * coveredShare(p.views[0], canonical));
      for (const v of p.views) { v.video = p.index; v.quality *= p.grade; }
    }
    picked.sort((a, b) => b.front - a.front);
    const views = picked.flatMap((p) => p.views);
    const main = views[0]; const source = state.videos[main.video];
    const [bx0, by0, bx1, by1] = main.box;
    report.main_frame = {
      video: main.video + 1, time_s: round(main.t), width: source.width, height: source.height,
      face_box: { x: Math.round(bx0 * source.width), y: Math.round(by0 * source.height), width: Math.round((bx1 - bx0) * source.width), height: Math.round((by1 - by0) * source.height) },
    };
    const faceHeight = picked[0].faceHeight;
    const textureSize = faceHeight >= 450 ? 2048 : 1024; // más resolución no añadiría detalle
    const completar = $('c-complete').checked;
    const r = await runEngine({ views: views.map(({ t, ...v }) => v), mainIndex: 0, canonical, textureSize, completar }, signal, (p, t) => setProgress(0.6 + 0.36 * p, t));
    r.faceHeight = faceHeight;
    setProgress(0.97, 'Creando los archivos…');
    await sleep(0);
    const { png, flat } = textureCanvases(r.texture);
    const jpeg = await toBlob(flat, 'image/jpeg', 0.93);
    const bump = reliefCanvas(r.texture.detail);
    const ormImage = await bytesOf(await toBlob(reliefCanvas(r.orm), 'image/png'));
    const glb = buildGlb({ ...r, image: await bytesOf(jpeg), mime: 'image/jpeg', relief: await bytesOf(await toBlob(bump, 'image/jpeg', 0.9)), reliefMime: 'image/jpeg', ormImage, ormMime: 'image/png' });
    const checked = validateGlb(glb);
    const texturePng = await bytesOf(await toBlob(png, 'image/png'));
    const uvPng = await bytesOf(await toBlob(drawUvMap(canonical), 'image/png'));
    png.width = 0;

    report.status = judge(report, picked, r);
    report.frames_used = views.length;
    report.frames_used_texture = r.texture.views;
    report.mesh = { vertices: checked.vertices, triangles: checked.triangles, units: 'm', up_axis: 'Y' };
    report.texture = { width: r.texture.size, height: r.texture.size, coverage: round(r.texture.coverage, 3), occluded_filled: round(r.texture.cleaned, 3) };
    report.quality = { yaw_range_deg: round(r.yawSpan, 1), pitch_range_deg: round(r.pitchSpan, 1), reprojection_error_pct_of_face: round(r.residual * 100, 2), image_matched_points: r.matched, depth_voted_ratio: round(r.voted), focal_length_ratio: round(r.focal),
      symmetry_filled: round(r.symmetryShare),
      confidence: { measured_twice: round(r.confidenceShares.firm), measured_once: round(r.confidenceShares.single), estimated: round(r.confidenceShares.estimated) },
      confidence_by_zone: Object.fromEntries(ZONES.map((z, i) => [z, round(r.confidenceByZone[i])])) };
    const m = r.texture.matrix;
    report.fusion = {
      videos_used: picked.length, zones: m.zones,
      visible_by_video: m.videos.map((v) => ({ video: v.video + 1, ratio: v.seen.map((x) => round(x)) })), visible_combined: m.combined.map((x) => round(x)),
      shape_difference_mm: r.differences.map((d) => ({ videos: [d.a + 1, d.b + 1], median: round(d.mm) })),
    };
    report.files = ['face_mesh.glb', 'face_texture.png', 'face_uv.png', 'reconstruction.json'];
    const extra = r.completion ? await completionFiles(r.completion) : null;
    if (extra) {
      report.completion = extra.summary;
      report.files.push(...Object.keys(extra.files));
      if (extra.summary.status !== 'ok') report.warnings.push(extra.notice);
    }
    report.processing_time_s = round((performance.now() - t0) / 1000, 1);
    const json = new TextEncoder().encode(JSON.stringify(report, null, 2));
    signal.throwIfAborted && signal.throwIfAborted();
    setProgress(1, 'Listo');
    showResult({
      report, original: { mesh: r, flat, bump }, completed: extra && extra.view,
      files: { 'face_mesh.glb': [glb, 'model/gltf-binary'], 'face_texture.png': [texturePng, 'image/png'], 'face_uv.png': [uvPng, 'image/png'], 'reconstruction.json': [json, 'application/json'], ...(extra ? extra.files : {}) },
    });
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
    document.querySelector('.run-consent').disabled = false; document.querySelector('.run-options').disabled = false; $('video-input').disabled = false; $('video-list').classList.remove('locked');
    renderVideos();
    $('run-idle').hidden = false; $('run-active').hidden = true;
    updateStart();
  }
}

/* =================================================================== resultado */

function completionLine(c) {
  if (c.status === 'ok') {
    const sym = c.symmetry && c.symmetry.used && c.symmetry.mirrored_area_ratio > 0.0005 ? ` (${nf(c.symmetry.mirrored_area_ratio * 100, 0)} % con la otra mitad de tu cara)` : '';
    const mir = c.texture_methods_pct.mirror >= 0.5 ? `, ${nf(c.texture_methods_pct.mirror, 0)} % de la otra mitad` : '';
    return `Sí · ${nf(c.anchored_ratio * 100, 0)} % anclado a lo medido · ${nf(c.filled_area_ratio * 100, 0)} % del área rellenado${sym} · textura: ${nf(c.texture_methods_pct.transfer, 0)} % medida${mir}, ${nf(c.texture_methods_pct.inpainting, 0)} % rellenada, ${nf(c.texture_methods_pct.triplanar, 0)} % piel copiada`;
  }
  if (c.status === 'calidad_insuficiente') return `No: calidad insuficiente (${nf((c.capture_control_ratio || 0) * 100, 0)} % anclado; hace falta el 70 %)`;
  return c.status === 'sin_textura' ? 'Solo el relieve (sin textura): se muestra la captura original' : 'No: falló el cálculo';
}

function clearResult() {
  if (state.viewer) { state.viewer.destroy(); state.viewer = null; }
  state.meshes = null;
  // Un lienzo conserva su contexto WebGL: se cambia por uno nuevo para el próximo modelo.
  const old = $('viewer'); old.replaceWith(old.cloneNode(false));
  for (const u of state.resultUrls.splice(0)) freeUrl(u);
  for (const id of ['img-texture', 'img-uv']) $(id).removeAttribute('src');
  state.files = null;
  $('sec-result').hidden = true;
}

/** Matriz de fusión: una fila por zona de la cara y una columna por video. */
function drawMatrix({ zones, visible_by_video: rows, visible_combined: all }) {
  const cell = (tag, text, v) => { const c = Object.assign(document.createElement(tag), { textContent: text }); if (v !== undefined) c.style.setProperty('--v', v); return c; };
  const line = (cells) => { const tr = document.createElement('tr'); tr.append(...cells); return tr; };
  const pct = (v) => `${nf(v * 100, 0)} %`;
  const head = [cell('th', 'Zona'), ...rows.map((r) => cell('th', `Video ${r.video}`)), cell('th', 'Fusión')];
  head.forEach((c) => c.setAttribute('scope', 'col'));
  $('matrix-head').replaceChildren(line(head));
  $('matrix-body').replaceChildren(...zones.map((z, i) => { const th = cell('th', z); th.setAttribute('scope', 'row'); const total = cell('td', pct(all[i]), all[i]); total.className = 'total'; return line([th, ...rows.map((r) => cell('td', pct(r.ratio[i]), r.ratio[i])), total]); }));
  $('matrix-box').hidden = rows.length < 2;
}

/**
 * Pone una malla en el visor. Con keep, conserva el giro, el zoom y el modo del visor anterior: al
 * cambiar entre el rostro completado y la captura original no cambian ni la cámara ni la luz.
 */
function mountViewer({ mesh, flat, bump }, keep = null) {
  if (state.viewer) state.viewer.destroy();
  const old = $('viewer'); const canvas = old.cloneNode(false); old.replaceWith(canvas);
  const viewer = new FaceViewer(canvas);
  if (keep) Object.assign(viewer, keep);
  let shown = false;
  try { shown = viewer.load({ ...mesh, image: flat, reliefImage: bump }); } catch (e) { console.warn('[Rostro 3D] Visor no disponible:', e); }
  state.viewer = viewer;
  return shown;
}

function showResult({ report, original, completed, files }) {
  const link = (id, blob) => { const u = makeUrl(blob); state.resultUrls.push(u); $(id).href = u; return u; };
  const blobs = Object.fromEntries(Object.entries(files).map(([n, [b, type]]) => [n, new Blob([b], { type })]));
  link('dl-glb', blobs['face_mesh.glb']); link('dl-json', blobs['reconstruction.json']);
  const extra = [['dl-c-glb', 'rostro_texturizado.glb'], ['dl-c-vcol', 'rostro_color_vertice.glb'], ['dl-c-tex', 'rostro_textura.png'], ['dl-c-map', 'rostro_mapa_metodos.png'], ['dl-c-mold', 'rostro_molde_ajustado.glb'], ['dl-c-json', 'rostro_informe.json']];
  for (const [id, name] of extra) { const a = $(id); a.hidden = !blobs[name]; if (blobs[name]) link(id, blobs[name]); else a.removeAttribute('href'); }
  $('completion-files').hidden = !extra.some(([, n]) => blobs[n]);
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
    ['Videos', report.fusion.videos_used > 1 ? `${report.fusion.videos_used} fusionados` : '1 (sin fusión)'],
    ['Fotogramas', `${report.frames_analyzed} analizados · ${report.frames_used} usados`],
    ['Giro de la cabeza', `${nf(report.quality.yaw_range_deg, 0)}° de lado a lado · ${nf(report.quality.pitch_range_deg, 0)}° arriba y abajo`],
    ['Malla', `${nf(report.mesh.vertices, 0)} vértices · ${nf(report.mesh.triangles, 0)} triángulos`],
    ['Textura', `${report.texture.width}×${report.texture.height} · ${nf(report.texture.coverage * 100, 0)} % visible en los videos`],
    ...(report.completion ? [['Rostro completado', completionLine(report.completion)]] : []),
    ['Tiempo de proceso', `${nf(report.processing_time_s, 0)} s`],
  ]);
  drawMatrix(report.fusion);
  $('sec-result').hidden = false;
  state.meshes = { original, completed: completed || null };
  $('mesh-choice').hidden = !completed;
  document.querySelector('input[name="mesh-choice"][value="completed"]').checked = true;
  const shown = mountViewer(completed || original);
  const q = report.quality.confidence;
  $('share-firm').textContent = `(${nf(q.measured_twice * 100, 0)} %)`;
  $('share-single').textContent = `(${nf(q.measured_once * 100, 0)} %)`;
  $('share-est').textContent = `(${nf(q.estimated * 100, 0)} %)`;
  const weakest = Object.entries(report.quality.confidence_by_zone).sort((a, b) => a[1] - b[1])[0];
  $('precision-tip').textContent = weakest[1] < 0.5
    ? `La zona menos medida es «${weakest[0].toLowerCase()}». Para mejorarla, graba otro video en el que se vea bien, girando la cabeza hacia ese lado.`
    : 'Todas las zonas tienen al menos una medida. Las amarillas mejoran con otro video que las muestre desde otro ángulo.';
  $('viewer').closest('figure').hidden = !shown; document.querySelector('.viewer-actions').hidden = !shown;
  if (!shown) $('mesh-choice').hidden = true;
  for (const id of ['view-relief', 'view-precision']) $(id).setAttribute('aria-pressed', 'false');
  $('precision-box').hidden = true;
  $('h-result').focus({ preventScroll: true });
  $('sec-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* =================================================================== eventos */

$('video-input').addEventListener('change', (e) => handleVideos(e.target.files));
const drop = document.querySelector('label[for="video-input"]');
for (const t of ['dragover', 'drop']) window.addEventListener(t, (e) => e.preventDefault());
drop.addEventListener('dragover', () => drop.classList.add('dragover'));
drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
drop.addEventListener('drop', (e) => { drop.classList.remove('dragover'); handleVideos(e.dataTransfer.files); });
for (const c of ['c-own', 'c-use']) $(c).addEventListener('change', updateStart);
$('start').addEventListener('click', start);
$('cancel').addEventListener('click', () => state.job && state.job.abort(new DOMException('Cancelado', 'AbortError')));
$('view-front').addEventListener('click', () => state.viewer && state.viewer.front());
for (const r of document.querySelectorAll('input[name="mesh-choice"]')) {
  r.addEventListener('change', (e) => {
    const m = state.meshes; if (!m || !m.completed || !e.target.checked) return;
    const v = state.viewer; const keep = v ? { yaw: v.yaw, pitch: v.pitch, zoom: v.zoom, mode: v.mode, auto: false } : null;
    mountViewer(e.target.value === 'original' ? m.original : m.completed, keep);
  });
}
/** «Ver solo el relieve» y «Ver precisión» se excluyen: pulsar uno apaga el otro. */
for (const [id, mode] of [['view-relief', 1], ['view-precision', 2]]) {
  $(id).addEventListener('click', (e) => {
    const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
    for (const other of ['view-relief', 'view-precision']) $(other).setAttribute('aria-pressed', String(on && other === id));
    $('precision-box').hidden = !(on && mode === 2);
    if (state.viewer) state.viewer.setMode(on ? mode : 0);
  });
}
$('restart').addEventListener('click', () => {
  clearResult();
  for (const v of state.videos.splice(0)) freeUrl(v.url);
  for (const c of ['c-own', 'c-use']) $(c).checked = false;
  $('run-msg').hidden = true; $('fail-actions').hidden = true;
  showVideo(null); renderVideos();
  window.scrollTo({ top: 0 });
  $('h-video').focus({ preventScroll: true });
});
window.addEventListener('beforeunload', (e) => { if (state.job) { e.preventDefault(); e.returnValue = ''; } });

if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((e) => console.warn('[Rostro 3D] Service worker no registrado:', e));
