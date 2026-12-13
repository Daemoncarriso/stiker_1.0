/**
 * FaceOverlay — recorte.js
 *
 * Página «Recorte y stickers»: lee una foto o un fotograma de video, pide al recortador
 * (recorte-motor.js, en un Web Worker) la probabilidad de cada clase en cada píxel, afina el borde
 * con la propia imagen y monta un sticker de 512×512 con borde blanco y sombra.
 * Archivos: sticker.webp · sticker.png · recorte.png
 *
 * Es independiente de app.js y de Rostro 3D: no comparte estado con ellos.
 */
import { installNetworkGuard } from './worker.js';
import {
  createSegmenter, PARTS, STICKER, resample, alphaFrom, keepMain, refineAlpha, decontaminate, applyAlpha, boundsOf, fitBox, decorate,
} from './recorte-motor.js';

installNetworkGuard(window);

const WORK_SIDE = 1280; // lado mayor con el que se trabaja (el sticker mide 512)
const WEBP_QUALITIES = [0.92, 0.85, 0.78, 0.7, 0.6, 0.5, 0.4, 0.3];
const VIDEO_TYPES = /^video\//i;
const VIDEO_EXT = /\.(mp4|m4v|webm|mov)$/i;

const $ = (id) => document.getElementById(id);
const nf = (v, d = 1) => new Intl.NumberFormat('es', { maximumFractionDigits: d }).format(v);

const boot = $('boot-error');
if (boot) boot.remove();

/* =================================================================== interfaz básica */

function showMsg(box, kind, lines) {
  box.className = `msg${kind !== 'info' ? ` msg-${kind}` : ''}`;
  box.replaceChildren(...[].concat(lines).map((t) => Object.assign(document.createElement('p'), { textContent: t })));
  box.hidden = false;
}
const hideMsg = (box) => { box.hidden = true; box.replaceChildren(); };

function fillInfo(dl, rows) {
  dl.replaceChildren(...rows.flatMap(([k, v]) => [
    Object.assign(document.createElement('dt'), { textContent: k }), Object.assign(document.createElement('dd'), { textContent: v })]));
}

// Todas las URL blob: se liberan al reemplazarlas, al empezar de nuevo y al salir de la página.
const urls = new Set();
const makeUrl = (blob) => { const u = URL.createObjectURL(blob); urls.add(u); return u; };
const freeUrl = (u) => { if (u && urls.delete(u)) URL.revokeObjectURL(u); };
window.addEventListener('pagehide', (e) => { if (!e.persisted) for (const u of Array.from(urls)) freeUrl(u); });

function friendly(e) {
  const msg = String((e && e.message) || e);
  switch (e && e.code) {
    case 'MODEL_MISSING': case 'VENDOR_MISSING': return 'Faltan el modelo o las librerías locales (models/selfie_multiclass_256x256.tflite y vendor/). Comprueba que se subieron al repositorio.';
    case 'ENGINE_INIT': return 'No se pudo iniciar el recortador en este navegador. Prueba con una versión reciente de Chrome, Edge o Safari.';
    case 'IMAGE': return 'Este navegador no puede abrir esta imagen. Prueba con una foto JPG o PNG.';
    case 'VIDEO': return 'Este navegador no puede leer el video. Prueba con un MP4 en H.264.';
    default: break;
  }
  if (e && e.code) return msg;
  if (e instanceof RangeError || /memory|allocation/i.test(msg)) return 'Memoria insuficiente. Cierra otras pestañas o aplicaciones y vuelve a intentarlo.';
  return `Ocurrió un error inesperado: ${msg}`;
}
const coded = (code, message) => Object.assign(new Error(message), { code });

/* =================================================================== recortador */

const seg = {
  worker: null, engine: null, seq: 0, pending: new Map(), info: null,
  async init() {
    if (typeof Worker === 'function' && typeof OffscreenCanvas === 'function') {
      try {
        this.worker = new Worker(new URL('./recorte-motor.js', import.meta.url), { type: 'module' });
        this.worker.onmessage = ({ data }) => { const p = this.pending.get(data.id); this.pending.delete(data.id); if (p) (data.ok ? p.resolve(data.result) : p.reject(coded(data.error.code, data.error.message))); };
        this.worker.onerror = (ev) => { if (ev.preventDefault) ev.preventDefault(); const err = coded('WORKER', ev.message || 'El Worker del recorte falló.'); for (const p of this.pending.values()) p.reject(err); this.pending.clear(); };
        this.info = await this.post('init');
        return this.info;
      } catch (e) {
        this.worker.terminate(); this.worker = null;
        if (e.code === 'MODEL_MISSING' || e.code === 'VENDOR_MISSING') throw e;
        console.warn('[Recorte] Worker no disponible; se usará la página.', e);
      }
    }
    this.engine = createSegmenter();
    this.info = await this.engine.init();
    return this.info;
  },
  post(type, payload = {}, transfer = []) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.worker.postMessage({ id, type, ...payload }, transfer); });
  },
  async segment(canvas) {
    if (this.worker) { const bitmap = await createImageBitmap(canvas); return this.post('segment', { bitmap }, [bitmap]); }
    return this.engine.segment(canvas);
  },
};

const ready = seg.init().then((info) => {
  $('engine-status').textContent = `Recortador listo (${info.delegate === 'GPU' ? 'GPU' : 'CPU'}). Todo se procesa en tu dispositivo.`;
  $('engine-status').classList.add('ready');
  updateStart();
});
ready.catch((e) => { console.error(e); $('engine-status').textContent = friendly(e); $('engine-status').classList.add('error'); });

/* =================================================================== estado */

const photo = $('photo');
const video = $('video-el');
const sticker = $('sticker');
const state = {
  w: 0, h: 0, rgba: null, masks: null, engineReady: false, busy: false, cuts: new Map(), cut: null, seconds: 0,
  videoUrl: null, outUrls: [], files: null, token: 0,
};
ready.then(() => { state.engineReady = true; updateStart(); }, () => {});

function updateStart() {
  $('start').disabled = !(state.rgba && $('c-own').checked && state.engineReady && !state.busy);
}

function clearOutputs() {
  state.outUrls.forEach(freeUrl); state.outUrls = []; state.files = null;
  for (const id of ['dl-webp', 'dl-png', 'dl-cut']) $(id).setAttribute('href', '#');
}

function resetResult() {
  state.token++; state.masks = null; state.cuts.clear(); state.cut = null; clearOutputs();
  $('sec-result').hidden = true; hideMsg($('run-msg')); hideMsg($('result-msg')); $('run-detail').textContent = '';
}

/* =================================================================== 1. imagen */

/** Copia la imagen (o el fotograma) a un lienzo de trabajo de hasta WORK_SIDE px de lado. */
function useSource(src, sw, sh) {
  const scale = Math.min(1, WORK_SIDE / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale)); const h = Math.max(1, Math.round(sh * scale));
  photo.width = w; photo.height = h;
  const ctx = photo.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, w, h);
  state.w = w; state.h = h; state.rgba = ctx.getImageData(0, 0, w, h).data;
  $('photo-box').hidden = false; $('sec-run').hidden = false;
  $('c-own').checked = false; // puede ser otra persona: se vuelve a confirmar
  resetResult(); updateStart();
}

async function decodeImage(file) {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    // Respaldo: el elemento <img> entiende algunos formatos que createImageBitmap no.
    const url = makeUrl(file);
    try {
      const img = new Image(); img.src = url; await img.decode();
      return img;
    } catch { throw coded('IMAGE', 'No se pudo abrir la imagen.'); } finally { freeUrl(url); }
  }
}

$('file-input').addEventListener('change', async (ev) => {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  hideMsg($('pick-msg')); resetResult();
  freeUrl(state.videoUrl); state.videoUrl = null; video.removeAttribute('src'); video.load();
  $('video-box').hidden = true; $('photo-box').hidden = true; $('sec-run').hidden = true; state.rgba = null; updateStart();
  try {
    if (VIDEO_TYPES.test(file.type) || VIDEO_EXT.test(file.name)) {
      state.videoUrl = makeUrl(file); video.src = state.videoUrl; $('video-box').hidden = false;
      await new Promise((resolve, reject) => {
        video.addEventListener('loadeddata', resolve, { once: true });
        video.addEventListener('error', () => reject(coded('VIDEO', 'No se pudo leer el video.')), { once: true });
      });
    } else {
      const img = await decodeImage(file);
      useSource(img, img.naturalWidth || img.width, img.naturalHeight || img.height);
      if (img.close) img.close();
      $('h-run').focus();
    }
  } catch (e) {
    console.error(e); showMsg($('pick-msg'), 'error', friendly(e));
  }
});

$('use-frame').addEventListener('click', () => {
  if (video.readyState < 2 || !video.videoWidth) { showMsg($('pick-msg'), 'warn', 'El video aún no muestra ningún fotograma. Dale a reproducir y detenlo donde quieras.'); return; }
  video.pause(); hideMsg($('pick-msg'));
  useSource(video, video.videoWidth, video.videoHeight);
  $('h-run').focus();
});

$('c-own').addEventListener('change', updateStart);

/* =================================================================== 2. recorte */

$('start').addEventListener('click', async () => {
  state.busy = true; updateStart(); hideMsg($('run-msg'));
  const token = ++state.token; state.cuts.clear();
  $('run-detail').textContent = 'Recortando…';
  try {
    await ready;
    const t0 = performance.now();
    const res = await seg.segment(photo);
    if (token !== state.token) return;
    const n = state.w * state.h; const k = res.masks.length / (res.width * res.height);
    if (res.width === state.w && res.height === state.h) state.masks = res.masks;
    else {
      // Por si el modelo devuelve las máscaras a otro tamaño: se llevan al de la imagen.
      state.masks = new Uint8Array(n * k); const plane = new Float32Array(res.width * res.height);
      for (let c = 0; c < k; c++) {
        for (let i = 0; i < plane.length; i++) plane[i] = res.masks[c * plane.length + i];
        const up = resample(plane, res.width, res.height, state.w, state.h);
        for (let i = 0; i < n; i++) state.masks[c * n + i] = up[i];
      }
    }
    state.seconds = (performance.now() - t0) / 1000;
    $('run-detail').textContent = '';
    await render(true);
  } catch (e) {
    console.error(e); $('run-detail').textContent = ''; showMsg($('run-msg'), 'error', friendly(e));
  } finally {
    state.busy = false; updateStart();
  }
});

const part = () => document.querySelector('input[name="part"]:checked').value;

/** Recorte de una opción (persona, cabeza o cara), afinado y con el color del borde limpio. */
function cutFor(which) {
  if (state.cuts.has(which)) return state.cuts.get(which);
  const { w, h, rgba, masks } = state; const n = w * h;
  const t0 = performance.now();
  const kept = keepMain(alphaFrom(masks, n, PARTS[which]), w, h);
  let cut = { found: kept.share > 0.002, share: kept.share, touches: kept.touches };
  if (cut.found) {
    const alpha = refineAlpha(rgba, kept.alpha, w, h);
    const bounds = boundsOf(alpha, w, h);
    if (!bounds) cut = { ...cut, found: false };
    else {
      const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
      canvas.getContext('2d').putImageData(new ImageData(applyAlpha(decontaminate(rgba, alpha, w, h), alpha), w, h), 0, 0);
      cut = { ...cut, canvas, bounds, seconds: (performance.now() - t0) / 1000 };
    }
  }
  state.cuts.set(which, cut);
  return cut;
}

/** Monta el sticker de 512×512 con las opciones de estilo. */
function compose(cut) {
  const S = STICKER.size; const b = cut.bounds; const fit = fitBox(b.w, b.h);
  const tmp = document.createElement('canvas'); tmp.width = S; tmp.height = S;
  const t = tmp.getContext('2d', { willReadFrequently: true });
  t.imageSmoothingQuality = 'high';
  t.drawImage(cut.canvas, b.x, b.y, b.w, b.h, fit.x, fit.y, fit.w, fit.h);
  const img = t.getImageData(0, 0, S, S);
  const out = decorate(img.data, S, { stroke: $('o-stroke').checked ? STICKER.stroke : 0, shadow: $('o-shadow').checked });
  sticker.getContext('2d').putImageData(new ImageData(out, S, S), 0, 0);
}

const toBlob = (canvas, type, q) => new Promise((resolve) => canvas.toBlob(resolve, type, q));

/** WebP de hasta 100 KB: baja la calidad hasta que quepa. Safari puede no saber crearlo. */
async function encodeWebp(canvas) {
  let last = null;
  for (const q of WEBP_QUALITIES) {
    const blob = await toBlob(canvas, 'image/webp', q);
    if (!blob || blob.type !== 'image/webp') return { supported: false };
    last = { supported: true, blob, quality: q, fits: blob.size <= STICKER.maxBytes };
    if (last.fits) return last;
  }
  return last;
}

const SIDES = { top: 'arriba', left: 'a la izquierda', right: 'a la derecha', bottom: 'abajo' };

async function render(first = false) {
  if (!state.masks) return;
  const token = state.token; const which = part();
  const cut = cutFor(which);
  if (!cut.found) {
    $('sec-result').hidden = true;
    showMsg($('run-msg'), 'warn', which === 'person'
      ? 'No se encontró ninguna persona en la imagen. Prueba con otra en la que se vea entera y con buena luz.'
      : 'No se encontró esa parte en la imagen. Prueba con «Persona entera» o con otra foto.');
    if (which !== 'person') $('sec-result').hidden = false;
    clearOutputs(); sticker.getContext('2d').clearRect(0, 0, STICKER.size, STICKER.size);
    return;
  }
  hideMsg($('run-msg'));
  compose(cut);
  clearOutputs();
  const b = cut.bounds; const crop = document.createElement('canvas'); crop.width = b.w; crop.height = b.h;
  crop.getContext('2d').drawImage(cut.canvas, b.x, b.y, b.w, b.h, 0, 0, b.w, b.h);
  const [png, cutPng, webp] = await Promise.all([toBlob(sticker, 'image/png'), toBlob(crop, 'image/png'), encodeWebp(sticker)]);
  if (token !== state.token) return;
  const link = (id, blob) => { const u = makeUrl(blob); state.outUrls.push(u); $(id).href = u; };
  link('dl-png', png); link('dl-cut', cutPng);
  state.files = [];
  if (webp.supported) { link('dl-webp', webp.blob); state.files.push(new File([webp.blob], 'sticker.webp', { type: 'image/webp' })); }
  state.files.push(new File([png], 'sticker.png', { type: 'image/png' }));
  $('dl-webp').hidden = !webp.supported;

  const warnings = [];
  const sides = Object.keys(SIDES).filter((s) => cut.touches[s] && (s !== 'bottom' || which !== 'person'));
  if (Math.max(b.w, b.h) < 256) warnings.push('Esa parte ocupa poco en la imagen y se amplió para llenar el sticker, así que se verá algo borrosa. Una foto más cercana saldrá más nítida.');
  if (sides.length) warnings.push(`El recorte toca el borde de la imagen (${sides.map((s) => SIDES[s]).join(', ')}): ahí queda cortado en línea recta.`);
  if (!webp.supported) warnings.push('Este navegador no sabe crear WebP. Descarga el PNG: WhatsApp en iPhone lo acepta; en Android puedes convertirlo con otra app.');
  else if (!webp.fits) warnings.push(`El WebP ocupa ${nf(webp.blob.size / 1024, 0)} KB, más de los 100 KB que admite WhatsApp. Prueba sin sombra o con un fondo más sencillo.`);
  if (warnings.length) showMsg($('result-msg'), 'warn', warnings); else hideMsg($('result-msg'));

  fillInfo($('result-info'), [
    ['Recorte', `${nf(cut.share * 100, 0)} % de la imagen · ${b.w}×${b.h} px`],
    ['Sticker WebP', webp.supported ? `${nf(webp.blob.size / 1024, 0)} KB (calidad ${nf(webp.quality * 100, 0)} %)` : 'no disponible en este navegador'],
    ['Sticker PNG', `${nf(png.size / 1024, 0)} KB`],
    ['Tiempo', `${nf(state.seconds + cut.seconds, 1)} s (${seg.info && seg.info.delegate === 'GPU' ? 'GPU' : 'CPU'})`],
  ]);
  $('share').hidden = !(navigator.canShare && navigator.canShare({ files: state.files }));
  $('sec-result').hidden = false;
  if (first) $('h-result').focus();
}

for (const el of document.querySelectorAll('input[name="part"], #o-stroke, #o-shadow')) {
  el.addEventListener('change', () => { render().catch((e) => { console.error(e); showMsg($('run-msg'), 'error', friendly(e)); }); });
}

$('share').addEventListener('click', async () => {
  try { await navigator.share({ files: state.files }); } catch (e) { if (e.name !== 'AbortError') showMsg($('result-msg'), 'warn', 'No se pudo compartir. Usa los botones de descarga.'); }
});

$('restart').addEventListener('click', () => {
  resetResult(); freeUrl(state.videoUrl); state.videoUrl = null; video.removeAttribute('src'); video.load();
  state.rgba = null; $('file-input').value = '';
  for (const id of ['video-box', 'photo-box', 'sec-run']) $(id).hidden = true;
  updateStart(); $('h-pick').focus(); window.scrollTo({ top: 0, behavior: 'smooth' });
});

// Funcionar sin conexión: el mismo service worker que el resto de la app (el modelo se guarda al usarlo).
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((e) => console.warn('[Recorte] Service worker no registrado:', e));
