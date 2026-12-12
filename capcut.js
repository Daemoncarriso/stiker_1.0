/**
 * FaceOverlay — capcut.js
 *
 * Convierte el rastreo de la cara en keyframes del formato de proyecto de CapCut
 * (draft_content.json / draft_info.json, campo `common_keyframes` de cada segmento) y
 * los inserta en un proyecto existente. Todo ocurre en memoria, en este dispositivo.
 *
 * Convenciones de CapCut usadas (según la estructura conocida del borrador):
 *  - time_offset: microsegundos desde el inicio del segmento que recibe los keyframes.
 *  - KFTypePositionX / KFTypePositionY: centro de la imagen normalizado al lienzo,
 *    origen en el centro, -1..1, Y hacia arriba.
 *  - KFTypeScaleX / KFTypeScaleY: 1 = la imagen ajustada al lienzo.
 *  - KFTypeRotation: grados.  KFTypeAlpha: 0..1.
 * La escala y el sentido de la rotación no se han verificado con un proyecto real:
 * por eso la interfaz ofrece un factor de calibración y la opción de invertir el giro.
 */

export const PROPS = {
  x: 'KFTypePositionX',
  y: 'KFTypePositionY',
  sx: 'KFTypeScaleX',
  sy: 'KFTypeScaleY',
  rot: 'KFTypeRotation',
  alpha: 'KFTypeAlpha',
};
const OUR_TYPES = new Set(Object.values(PROPS));

// Tolerancias de la simplificación (Ramer–Douglas–Peucker) por propiedad
const TOL_POS = 0.002;       // en unidades de medio lienzo (~0,1 % del ancho)
const TOL_SCALE_REL = 0.004; // 0,4 % de la escala media
const TOL_ROT = 0.25;        // grados

/* ------------------------------------------------------------------ utilidades */

const round6 = (v) => Math.round(v * 1e6) / 1e6;

function uuid() {
  if (globalThis.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID().toUpperCase();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`.toUpperCase();
}

function codedError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/** Ramer–Douglas–Peucker iterativo sobre una serie [[t, v], ...] (t monótono). */
function simplify(points, tol) {
  const n = points.length;
  if (n <= 2) return points.slice();
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b - a < 2) continue;
    const [ta, va] = points[a];
    const [tb, vb] = points[b];
    const dt = tb - ta || 1;
    let worst = -1;
    let idx = -1;
    for (let i = a + 1; i < b; i++) {
      const [t, v] = points[i];
      const err = Math.abs(v - (va + ((vb - va) * (t - ta)) / dt));
      if (err > worst) { worst = err; idx = i; }
    }
    if (worst > tol) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/* ------------------------------------------------------------------ keyframes del análisis → pista */

/**
 * Convierte los keyframes del análisis (analysis.js: centro X, Y en px del video, s = px de
 * video por px de trabajo de la imagen, th en radianes) en la pista que usa este módulo:
 * x, y = centro de la imagen; k = px de video por px ORIGINAL de la imagen; rot; on.
 */
export function trackFromKeys(keys, { face, videoW, videoH, coverage = 1 }) {
  if (!keys || !keys.length) return null;
  return {
    frames: keys.map((k) => ({ t: k.t, on: !!k.on, x: k.X, y: k.Y, k: k.s * face.scale, rot: k.th })),
    coverage,
    presimplified: true,
    image: { width: face.naturalWidth, height: face.naturalHeight },
    video: { width: videoW, height: videoH },
  };
}

/* ------------------------------------------------------------------ keyframes */

const lerpFrame = (A, B, f) => ({
  t: A.t + (B.t - A.t) * f,
  on: A.on,
  x: A.x + (B.x - A.x) * f,
  y: A.y + (B.y - A.y) * f,
  k: A.k + (B.k - A.k) * f,
  rot: A.rot + (B.rot - A.rot) * f,
});

/**
 * Recorta la pista al segmento [0, durUs] interpolando en los bordes, para que el clip
 * empiece y termine en la pose correcta aunque caiga entre dos keyframes.
 */
function clipFrames(frames, timeUs, durUs) {
  const list = frames.map((f) => ({ us: timeUs(f.t), f })).filter((p) => Number.isFinite(p.us));
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    const prev = list[i - 1];
    if (prev && prev.us < 0 && p.us > 0) {
      out.push({ us: 0, f: lerpFrame(prev.f, p.f, (0 - prev.us) / (p.us - prev.us)) });
    }
    if (prev && prev.us < durUs && p.us > durUs && Number.isFinite(durUs)) {
      out.push({ us: durUs, f: lerpFrame(prev.f, p.f, (durUs - prev.us) / (p.us - prev.us)) });
    }
    if (p.us >= 0 && p.us <= durUs) out.push(p);
  }
  return out.sort((p, q) => p.us - q.us);
}

/**
 * mapping: { canvasW, canvasH, toCanvas(x, y) → [X, Y], pxScale (px de lienzo por px de video),
 *            imgFit (px de lienzo por px de la imagen a escala 1), timeUs(t) → µs del segmento,
 *            durUs (duración del segmento o Infinity) }
 * opts: { calib, flipRot }
 */
export function buildKeyframes(track, mapping, { calib = 1, flipRot = false } = {}) {
  const { canvasW: W, canvasH: H } = mapping;
  const series = { x: [], y: [], s: [], rot: [], alpha: [] };
  let lastUs = -1;
  for (const { us: rawUs, f } of clipFrames(track.frames, mapping.timeUs, mapping.durUs)) {
    const us = Math.round(rawUs);
    if (us <= lastUs) continue;
    lastUs = us;
    const [X, Y] = mapping.toCanvas(f.x, f.y);
    series.x.push([us, (X - W / 2) / (W / 2)]);
    series.y.push([us, -(Y - H / 2) / (H / 2)]);
    series.s.push([us, ((f.k * mapping.pxScale) / mapping.imgFit) * calib]);
    series.rot.push([us, (f.rot * 180) / Math.PI * (flipRot ? -1 : 1)]);
    series.alpha.push([us, f.on ? 1 : 0]);
  }  if (!series.x.length) return null;

  // Si la pista ya viene del análisis (keyframes elegidos por puntos críticos y error),
  // solo se quitan los puntos redundantes de cada propiedad (casi alineados).
  const f = track.presimplified ? 0.05 : 1;
  const meanScale = series.s.reduce((a, p) => a + p[1], 0) / series.s.length;
  const scale = simplify(series.s, Math.max(1e-6, meanScale * TOL_SCALE_REL * f));
  // Opacidad: solo los cambios (dos keyframes por transición para que el corte sea seco)
  const a = series.alpha;
  const alpha = [a[0]];
  for (let i = 1; i < a.length; i++) {
    if (a[i][1] !== a[i - 1][1]) {
      if (alpha[alpha.length - 1] !== a[i - 1]) alpha.push(a[i - 1]);
      alpha.push(a[i]);
    }
  }
  if (alpha[alpha.length - 1] !== a[a.length - 1]) alpha.push(a[a.length - 1]);

  const out = {
    [PROPS.x]: simplify(series.x, TOL_POS * f),
    [PROPS.y]: simplify(series.y, TOL_POS * f),
    [PROPS.sx]: scale,
    [PROPS.sy]: scale,
    [PROPS.rot]: simplify(series.rot, TOL_ROT * f),
    [PROPS.alpha]: alpha,
  };
  const initial = {
    x: series.x[0][1],
    y: series.y[0][1],
    scale: series.s[0][1],
    rot: series.rot[0][1],
    alpha: series.alpha[0][1],
  };
  const count = Object.values(out).reduce((n, list) => n + list.length, 0);
  return { props: out, initial, count, samples: series.x.length, firstUs: series.x[0][0], lastUs };
}

/** Plantillas: si el proyecto ya tiene keyframes se copia su forma exacta. */
function findTemplates(draft) {
  for (const track of draft.tracks || []) {
    for (const seg of track.segments || []) {
      for (const item of seg.common_keyframes || []) {
        const kf = item && item.keyframe_list && item.keyframe_list[0];
        if (kf) return { item, kf };
      }
    }
  }
  return null;
}

function toCommonKeyframes(props, templates) {
  const list = [];
  for (const [type, points] of Object.entries(props)) {
    const keyframe_list = points.map(([us, v]) => {
      const base = templates
        ? JSON.parse(JSON.stringify(templates.kf))
        : { curveType: 'Line', graphID: '', left_control: { x: 0, y: 0 }, right_control: { x: 0, y: 0 } };
      return Object.assign(base, { id: uuid(), curveType: 'Line', time_offset: us, values: [round6(v)] });
    });
    const item = templates ? JSON.parse(JSON.stringify(templates.item)) : {};
    list.push(Object.assign(item, { id: uuid(), keyframe_list, material_id: '', property_type: type }));
  }
  return list;
}

/** Archivo JSON independiente (lienzo = proporción del video, la imagen empieza con el video). */
export function keyframesJson(track, { calib = 1, flipRot = false, duration = Infinity } = {}) {
  const { width: W, height: H } = track.video;
  const { width: iw, height: ih } = track.image;
  const kf = buildKeyframes(track, {
    canvasW: W,
    canvasH: H,
    toCanvas: (x, y) => [x, y],
    pxScale: 1,
    imgFit: Math.min(W / iw, H / ih),
    timeUs: (t) => t * 1e6,
    durUs: Number.isFinite(duration) ? Math.round(duration * 1e6) + 1e5 : Infinity,
  }, { calib, flipRot });
  if (!kf) return null;
  const data = {
    generator: 'FaceOverlay',
    format: 'capcut-common-keyframes',
    version: 1,
    note: 'time_offset en microsegundos desde el inicio del video. Posiciones normalizadas al lienzo (-1..1, origen en el centro, Y hacia arriba) suponiendo que el lienzo tiene la proporción del video y que la imagen empieza a la vez que el video. Escala 1 = imagen ajustada al lienzo.',
    video: { width: W, height: H, duration_us: Number.isFinite(duration) ? Math.round(duration * 1e6) : null },
    image: { width: iw, height: ih },
    settings: { scale_calibration: calib, rotation_inverted: flipRot },
    clip: {
      alpha: kf.initial.alpha,
      rotation: round6(kf.initial.rot),
      scale: { x: round6(kf.initial.scale), y: round6(kf.initial.scale) },
      transform: { x: round6(kf.initial.x), y: round6(kf.initial.y) },
    },
    common_keyframes: toCommonKeyframes(kf.props, null),
  };
  return { text: JSON.stringify(data, null, 2), count: kf.count };
}

/* ------------------------------------------------------------------ proyecto de CapCut */

const fmtT = (us) => {
  const s = Math.max(0, us / 1e6);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, '0')}`;
};

/** Lee el texto de draft_content.json y lista sus segmentos. */
export function readDraft(text) {
  let draft;
  try {
    draft = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    throw codedError('DRAFT_PARSE', 'JSON no válido.');
  }
  if (!draft || typeof draft !== 'object' || !Array.isArray(draft.tracks)) {
    throw codedError('DRAFT_SCHEMA', 'El archivo es JSON pero no parece un proyecto de CapCut (no tiene «tracks»). Elige draft_content.json o draft_info.json de la carpeta del proyecto.');
  }
  const materials = new Map();
  for (const [group, arr] of Object.entries(draft.materials || {})) {
    if (!Array.isArray(arr)) continue;
    for (const m of arr) if (m && m.id) materials.set(m.id, { m, group });
  }
  const segments = [];
  draft.tracks.forEach((track, ti) => {
    (track.segments || []).forEach((seg) => {
      if (!seg || !seg.id || !seg.target_timerange) return;
      const found = materials.get(seg.material_id);
      const mat = found ? found.m : null;
      const kind = (mat && mat.type) || (found && found.group) || track.type || 'clip';
      const rawName = (mat && (mat.material_name || mat.name || (mat.path && String(mat.path).split(/[\\/]/).pop()))) || kind;
      const start = Number(seg.target_timerange.start) || 0;
      const dur = Number(seg.target_timerange.duration) || 0;
      segments.push({
        id: seg.id,
        track: ti,
        trackType: track.type || '',
        kind,
        name: rawName,
        mat,
        start,
        dur,
        label: `Pista ${ti + 1} · ${rawName} (${kind}) · ${fmtT(start)}–${fmtT(start + dur)}`,
      });
    });
  });
  if (!segments.length) throw codedError('DRAFT_SCHEMA', 'El proyecto no tiene clips en la línea de tiempo.');
  const canvas = draft.canvas_config || {};
  return { draft, segments, canvas: { width: Number(canvas.width) || 0, height: Number(canvas.height) || 0 } };
}

/** Sugiere qué clip es la imagen y cuál el video rastreado. */
export function guessSegments(parsed, { videoName, videoW, videoH }) {
  const segs = parsed.segments;
  const base = (s) => String(s || '').toLowerCase();
  const video = segs.find((s) => s.kind === 'video' && base(s.name) === base(videoName))
    || segs.find((s) => s.kind === 'video' && s.mat && s.mat.width === videoW && s.mat.height === videoH)
    || segs.find((s) => s.kind === 'video')
    || segs[0];
  const target = segs.find((s) => s.kind === 'photo' && s !== video)
    || segs.find((s) => s !== video && s.track !== video.track)
    || segs.find((s) => s !== video)
    || video;
  return { targetId: target.id, videoId: video.id };
}

function findSegment(draft, id) {
  for (const track of draft.tracks) {
    for (const seg of track.segments || []) if (seg.id === id) return seg;
  }
  return null;
}

/**
 * Inserta los keyframes en una copia del proyecto y devuelve el nuevo texto JSON.
 * opts: { targetId, videoId, calib, flipRot }
 */
export function injectIntoDraft(parsed, track, { targetId, videoId, calib = 1, flipRot = false }) {
  if (targetId === videoId) throw codedError('DRAFT_SCHEMA', 'El clip de la imagen y el del video no pueden ser el mismo.');
  const draft = JSON.parse(JSON.stringify(parsed.draft));
  const target = findSegment(draft, targetId);
  const video = findSegment(draft, videoId);
  if (!target || !video) throw codedError('DRAFT_SCHEMA', 'No se encontró el clip elegido en el proyecto.');
  const info = (id) => parsed.segments.find((s) => s.id === id);
  const vMat = info(videoId).mat || {};
  const tMat = info(targetId).mat || {};
  const warnings = [];

  const Vw = track.video.width;
  const Vh = track.video.height;
  const mw = Number(vMat.width) || Vw;
  const mh = Number(vMat.height) || Vh;
  const W = parsed.canvas.width || mw;
  const H = parsed.canvas.height || mh;
  if (Math.abs(mw / mh - Vw / Vh) > 0.02) {
    warnings.push('La proporción del video en CapCut no coincide con la del video rastreado: comprueba que elegiste el clip correcto.');
  }

  const vc = video.clip || {};
  const vScale = (vc.scale && Number(vc.scale.x)) || 1;
  const vtx = (vc.transform && Number(vc.transform.x)) || 0;
  const vty = (vc.transform && Number(vc.transform.y)) || 0;
  if (vc.rotation) warnings.push('El clip de video está girado en CapCut; ese giro no se tiene en cuenta.');
  if (vc.flip && (vc.flip.horizontal || vc.flip.vertical)) warnings.push('El clip de video está volteado en CapCut; el volteo no se tiene en cuenta.');
  if ((video.common_keyframes || []).some((k) => k && k.keyframe_list && k.keyframe_list.length)) {
    warnings.push('El clip de video tiene sus propios keyframes; el rastreo supone que el video no se mueve ni cambia de escala.');
  }
  const fv = Math.min(W / mw, H / mh) * vScale;
  const rx = mw / Vw;
  const ry = mh / Vh;

  const iw = Number(tMat.width) || track.image.width;
  const ih = Number(tMat.height) || track.image.height;
  if (Math.abs(iw / ih - track.image.width / track.image.height) > 0.02) {
    warnings.push('La imagen del clip elegido no tiene la misma proporción que la imagen subida aquí: usa el mismo archivo en los dos sitios.');
  }

  const A = Number(target.target_timerange.start) || 0;
  const Ad = Number(target.target_timerange.duration) || 0;
  const B = Number(video.target_timerange.start) || 0;
  const S = Number(video.source_timerange && video.source_timerange.start) || 0;
  const speed = Number(video.speed) || 1;

  const kf = buildKeyframes(track, {
    canvasW: W,
    canvasH: H,
    toCanvas: (x, y) => [
      W / 2 + (vtx * W) / 2 + (x * rx - mw / 2) * fv,
      H / 2 - (vty * H) / 2 + (y * ry - mh / 2) * fv,
    ],
    pxScale: rx * fv,
    imgFit: Math.min(W / iw, H / ih),
    timeUs: (t) => B + (t * 1e6 - S) / speed - A,
    durUs: Ad || Infinity,
  }, { calib, flipRot });
  if (!kf) {
    throw codedError('DRAFT_RANGE', 'El clip de la imagen no coincide en el tiempo con la parte rastreada del video. Colócalo encima del video, en el mismo tramo, y vuelve a intentarlo.');
  }
  if (kf.firstUs > 100000) warnings.push('El clip de la imagen empieza antes que el rastreo: al principio no tendrá movimiento.');

  const templates = findTemplates(draft);
  const kept = (target.common_keyframes || []).filter((k) => !(k && OUR_TYPES.has(k.property_type)));
  target.common_keyframes = [...kept, ...toCommonKeyframes(kf.props, templates)];
  target.clip = target.clip || {};
  Object.assign(target.clip, {
    alpha: kf.initial.alpha,
    rotation: round6(kf.initial.rot),
    scale: { ...(target.clip.scale || {}), x: round6(kf.initial.scale), y: round6(kf.initial.scale) },
    transform: { ...(target.clip.transform || {}), x: round6(kf.initial.x), y: round6(kf.initial.y) },
  });

  return { text: JSON.stringify(draft), count: kf.count, warnings, usedTemplate: !!templates };
}
