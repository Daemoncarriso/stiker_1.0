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

/* ------------------------------------------------------------------ rastreo → espacio del video */

/**
 * Pasa las poses del compositor (lienzo de salida) a píxeles del video original.
 * Cada cuadro: centro de la imagen (x, y), k = píxeles de video por píxel original de la
 * imagen, rot = giro en radianes (sentido horario, Y hacia abajo) y on = cara visible.
 */
export function buildTrack(samples, { rect, face, videoW, videoH }) {
  const sorted = samples.filter((s) => Number.isFinite(s.t)).sort((a, b) => a.t - b.t);
  const uniq = [];
  for (const s of sorted) {
    if (uniq.length && Math.abs(uniq[uniq.length - 1].t - s.t) < 1e-4) uniq[uniq.length - 1] = s;
    else uniq.push(s);
  }
  const sx = videoW / rect.w;
  const sy = videoH / rect.h;
  const u = face.width / 2 - face.centroid[0];
  const v = face.height / 2 - face.centroid[1];
  const frames = uniq.map((s) => {
    if (!s.on) return { t: s.t, on: false };
    const c = Math.cos(s.th) * s.s;
    const n = Math.sin(s.th) * s.s;
    const X = c * u - n * v + s.cx;
    const Y = n * u + c * v + s.cy;
    return {
      t: s.t,
      on: true,
      x: (X - rect.x) * sx,
      y: (Y - rect.y) * sy,
      k: s.s * face.scale * sx,
      rot: s.th,
    };
  });
  const firstOn = frames.find((f) => f.on);
  if (!firstOn) return null;
  // Sin cara: se mantiene la última pose (oculta con opacidad 0) para que no salte.
  let last = firstOn;
  for (const f of frames) {
    if (f.on) last = f;
    else Object.assign(f, { x: last.x, y: last.y, k: last.k, rot: last.rot });
  }
  const visible = frames.filter((f) => f.on).length;
  return {
    frames,
    coverage: visible / frames.length,
    image: { width: face.naturalWidth, height: face.naturalHeight },
    video: { width: videoW, height: videoH },
  };
}

/* ------------------------------------------------------------------ keyframes */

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
  for (const f of track.frames) {
    const us = Math.round(mapping.timeUs(f.t));
    if (!(us >= 0) || us > mapping.durUs || us <= lastUs) continue;
    lastUs = us;
    const [X, Y] = mapping.toCanvas(f.x, f.y);
    series.x.push([us, (X - W / 2) / (W / 2)]);
    series.y.push([us, -(Y - H / 2) / (H / 2)]);
    series.s.push([us, ((f.k * mapping.pxScale) / mapping.imgFit) * calib]);
    series.rot.push([us, (f.rot * 180) / Math.PI * (flipRot ? -1 : 1)]);
    series.alpha.push([us, f.on ? 1 : 0]);
  }
  if (!series.x.length) return null;

  const meanScale = series.s.reduce((a, p) => a + p[1], 0) / series.s.length;
  const scale = simplify(series.s, Math.max(1e-4, meanScale * TOL_SCALE_REL));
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
    [PROPS.x]: simplify(series.x, TOL_POS),
    [PROPS.y]: simplify(series.y, TOL_POS),
    [PROPS.sx]: scale,
    [PROPS.sy]: scale,
    [PROPS.rot]: simplify(series.rot, TOL_ROT),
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
