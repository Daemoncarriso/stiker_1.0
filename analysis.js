/**
 * FaceOverlay — analysis.js
 *
 * Análisis del movimiento de la cara ANTES de generar el video. Recibe los puntos de la
 * cara detectados en cada cuadro (fase 1) y devuelve una trayectoria limpia descrita con
 * keyframes. El video (fase 2) y la exportación a CapCut usan exactamente esos keyframes,
 * así que lo que ves en el resultado es lo que obtendrás en CapCut.
 *
 * Pasos:
 *  1. Pose por cuadro: centro de la imagen, escala y giro (transformación de similitud
 *     entre los ojos y la boca de la imagen y los de la cara del video).
 *  2. Limpieza: se descartan detecciones atípicas (saltos de un cuadro) y se rellenan los
 *     huecos cortos (≤ 0,4 s) por interpolación; los huecos largos ocultan la imagen.
 *  3. Suavizado sin retraso: filtro One Euro aplicado hacia delante y hacia atrás. Suaviza
 *     mucho cuando la cara está quieta (quita el temblor) y poco cuando se mueve rápido
 *     (no se queda atrás).
 *  4. Puntos críticos: cambios de dirección, de inclinación o de distancia, arranques,
 *     frenadas, movimientos bruscos y momentos en que la cara aparece o se pierde.
 *  5. Keyframes adaptativos: siempre hay uno en cada punto crítico y se añaden más solo
 *     donde la interpolación lineal (la que hace CapCut) se separa de la trayectoria real
 *     más de una tolerancia proporcional al tamaño de la imagen. Resultado: muchos
 *     keyframes en los tramos complejos y muy pocos en los tranquilos.
 */

export const LEVELS = {
  smooth: { label: 'Suave y natural', minCutoff: 0.6, beta: 1.5, tolRel: 0.02 },
  balanced: { label: 'Equilibrado', minCutoff: 1.2, beta: 3, tolRel: 0.012 },
  precise: { label: 'Máxima precisión', minCutoff: 2.5, beta: 6, tolRel: 0.006 },
};

const MAX_GAP_S = 0.4;        // huecos sin cara más cortos se rellenan
const MIN_RUN_FRAMES = 3;     // apariciones más cortas se consideran ruido
const MIN_TOL_PX = 0.75;      // tolerancia mínima de los keyframes (px del video)
const OUTLIER_K = 6;          // umbral de dato atípico (en desviaciones robustas)

export const CRITICAL_TYPES = {
  appear: { label: 'La cara aparece', color: '#22c55e' },
  disappear: { label: 'La cara se pierde', color: '#ef4444' },
  occlusion: { label: 'Detección perdida un momento (se interpoló)', color: '#a855f7' },
  turn: { label: 'Cambio de dirección', color: '#f59e0b' },
  tilt: { label: 'Cambio de inclinación', color: '#38bdf8' },
  zoom: { label: 'Cambio de distancia (acercamiento/alejamiento)', color: '#14b8a6' },
  start: { label: 'Empieza a moverse', color: '#84cc16' },
  stop: { label: 'Se detiene', color: '#94a3b8' },
  jerk: { label: 'Movimiento brusco', color: '#f43f5e' },
};

/* ------------------------------------------------------------------ geometría */

/** Transformación de similitud (mínimos cuadrados) que lleva los puntos src a dst. */
export function estimateSimilarity(src, dst) {
  const n = src.length;
  let psx = 0; let psy = 0; let qsx = 0; let qsy = 0;
  for (let i = 0; i < n; i++) {
    psx += src[i][0]; psy += src[i][1];
    qsx += dst[i][0]; qsy += dst[i][1];
  }
  psx /= n; psy /= n; qsx /= n; qsy /= n;
  let a = 0; let b = 0; let norm = 0;
  for (let i = 0; i < n; i++) {
    const px = src[i][0] - psx; const py = src[i][1] - psy;
    const qx = dst[i][0] - qsx; const qy = dst[i][1] - qsy;
    a += px * qx + py * qy;
    b += px * qy - py * qx;
    norm += px * px + py * py;
  }
  const s = norm > 0 ? Math.hypot(a, b) / norm : 1;
  return { cx: qsx, cy: qsy, s, th: Math.atan2(b, a) };
}

/** Esquinas de la imagen colocada con una pose (X, Y = centro; s; th). */
function corners(P, hw, hh, out) {
  const c = Math.cos(P.th) * P.s;
  const n = Math.sin(P.th) * P.s;
  let k = 0;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      const u = sx * hw;
      const v = sy * hh;
      out[k++] = P.X + c * u - n * v;
      out[k++] = P.Y + n * u + c * v;
    }
  }
  return out;
}

const lerp = (a, b, f) => a + (b - a) * f;

function lerpPose(A, B, f) {
  return { X: lerp(A.X, B.X, f), Y: lerp(A.Y, B.Y, f), s: lerp(A.s, B.s, f), th: lerp(A.th, B.th, f) };
}

/* ------------------------------------------------------------------ filtros */

const euroAlpha = (fc, dt) => 1 / (1 + 1 / (2 * Math.PI * fc * dt));

function oneEuro(ts, xs, { minCutoff, beta }) {
  const n = xs.length;
  const out = new Float64Array(n);
  if (!n) return out;
  let x = xs[0];
  let dx = 0;
  out[0] = x;
  for (let i = 1; i < n; i++) {
    const dt = Math.max(1e-3, ts[i] - ts[i - 1]);
    const rawD = (xs[i] - x) / dt;
    dx += euroAlpha(1, dt) * (rawD - dx);
    const a = euroAlpha(minCutoff + beta * Math.abs(dx), dt);
    x += a * (xs[i] - x);
    out[i] = x;
  }
  return out;
}

/** One Euro hacia delante y hacia atrás, promediados: sin retraso. */
function zeroPhase(ts, xs, params) {
  const n = xs.length;
  if (n < 3) return Float64Array.from(xs);
  const fwd = oneEuro(ts, xs, params);
  const T = ts[n - 1];
  const tsR = new Float64Array(n);
  const xsR = new Float64Array(n);
  for (let i = 0; i < n; i++) { tsR[i] = T - ts[n - 1 - i]; xsR[i] = xs[n - 1 - i]; }
  const bwdR = oneEuro(tsR, xsR, params);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = (fwd[i] + bwdR[n - 1 - i]) / 2;
  return out;
}

function median(arr) {
  if (!arr.length) return 0;
  const s = Float64Array.from(arr).sort();
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/* ------------------------------------------------------------------ análisis */

/**
 * samples: [{ t (s), anchors: [[x,y] ×3] en px del video | null, mean: [r,g,b] | null }]
 * face: { width, height, anchors, centroid } de la imagen preparada (px de trabajo)
 * Devuelve null si la cara no aparece en ningún momento.
 */
export function analyzeMotion(samples, { face, level = 'balanced' }) {
  const L = LEVELS[level] || LEVELS.balanced;

  // Cuadros ordenados y sin duplicados
  const sorted = samples.filter((s) => Number.isFinite(s.t)).sort((a, b) => a.t - b.t);
  const fr = [];
  for (const s of sorted) {
    if (fr.length && Math.abs(fr[fr.length - 1].t - s.t) < 1e-4) fr[fr.length - 1] = s;
    else fr.push(s);
  }
  const n = fr.length;
  if (!n) return null;
  const t = Float64Array.from(fr, (f) => f.t);
  const dtMed = median(Array.from({ length: Math.max(0, n - 1) }, (_, i) => t[i + 1] - t[i])) || 1 / 30;

  // 1. Pose por cuadro (centro de la imagen, escala, giro)
  const u = face.width / 2 - face.centroid[0];
  const v = face.height / 2 - face.centroid[1];
  const found = new Uint8Array(n);
  const X = new Float64Array(n);
  const Y = new Float64Array(n);
  const S = new Float64Array(n);
  const TH = new Float64Array(n);
  let prevTh = null;
  for (let i = 0; i < n; i++) {
    const a = fr[i].anchors;
    if (!a) continue;
    const m = estimateSimilarity(face.anchors, a);
    if (!(m.s > 0) || !Number.isFinite(m.cx)) continue;
    let th = m.th;
    if (prevTh !== null) { while (th - prevTh > Math.PI) th -= 2 * Math.PI; while (th - prevTh < -Math.PI) th += 2 * Math.PI; }
    prevTh = th;
    const c = Math.cos(th) * m.s;
    const sn = Math.sin(th) * m.s;
    X[i] = m.cx + c * u - sn * v;
    Y[i] = m.cy + sn * u + c * v;
    S[i] = m.s;
    TH[i] = th;
    found[i] = 1;
  }
  const foundIdx = [];
  for (let i = 0; i < n; i++) if (found[i]) foundIdx.push(i);
  if (!foundIdx.length) return null;

  const diagWork = Math.hypot(face.width, face.height);
  const F = median(foundIdx.map((i) => S[i] * diagWork)) || 1; // tamaño típico de la imagen (px)

  // 2a. Detecciones atípicas: se comparan con la mediana de sus vecinas
  let outliers = 0;
  {
    const comps = [
      { get: (i) => X[i] / F, floor: 0.01 },
      { get: (i) => Y[i] / F, floor: 0.01 },
      { get: (i) => Math.log(S[i]), floor: 0.01 },
      { get: (i) => TH[i], floor: 0.01 },
    ];
    const bad = new Uint8Array(n);
    for (const comp of comps) {
      const vals = foundIdx.map(comp.get);
      const res = vals.map((val, k) => {
        const win = vals.slice(Math.max(0, k - 2), k + 3);
        return Math.abs(val - median(win));
      });
      const scale = Math.max(comp.floor, 1.4826 * median(res));
      res.forEach((r, k) => { if (r > OUTLIER_K * scale && r > 3 * comp.floor) bad[foundIdx[k]] = 1; });
    }
    for (let i = 0; i < n; i++) if (bad[i] && found[i]) { found[i] = 0; outliers++; }
  }

  // 2b. Huecos cortos: se rellenan; largos: la imagen se oculta
  const on = new Uint8Array(n);
  const filled = new Uint8Array(n);
  for (let i = 0; i < n; i++) on[i] = found[i];
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (!found[i]) continue;
    if (last >= 0 && i - last > 1 && t[i] - t[last] <= MAX_GAP_S + 1e-6) {
      for (let j = last + 1; j < i; j++) {
        const f = (t[j] - t[last]) / (t[i] - t[last]);
        X[j] = lerp(X[last], X[i], f);
        Y[j] = lerp(Y[last], Y[i], f);
        S[j] = Math.exp(lerp(Math.log(S[last]), Math.log(S[i]), f));
        TH[j] = lerp(TH[last], TH[i], f);
        on[j] = 1;
        filled[j] = 1;
      }
    }
    last = i;
  }
  // Tramos visibles
  let runs = [];
  for (let i = 0; i < n;) {
    if (!on[i]) { i++; continue; }
    let j = i;
    while (j + 1 < n && on[j + 1]) j++;
    runs.push([i, j]);
    i = j + 1;
  }
  runs = runs.filter(([a, b]) => {
    if (b - a + 1 >= MIN_RUN_FRAMES) return true;
    for (let k = a; k <= b; k++) { on[k] = 0; filled[k] = 0; }
    return false;
  });
  if (!runs.length) return null;

  // 3. Suavizado sin retraso, tramo a tramo (en unidades del tamaño de la imagen)
  const sm = { X: new Float64Array(n), Y: new Float64Array(n), S: new Float64Array(n), TH: new Float64Array(n) };
  for (const [a, b] of runs) {
    const ts = t.subarray(a, b + 1);
    const xs = zeroPhase(ts, Array.from(X.subarray(a, b + 1), (x) => x / F), L);
    const ys = zeroPhase(ts, Array.from(Y.subarray(a, b + 1), (y) => y / F), L);
    const ls = zeroPhase(ts, Array.from(S.subarray(a, b + 1), (s) => Math.log(s)), L);
    const hs = zeroPhase(ts, Array.from(TH.subarray(a, b + 1)), L);
    for (let k = 0; k <= b - a; k++) {
      sm.X[a + k] = xs[k] * F;
      sm.Y[a + k] = ys[k] * F;
      sm.S[a + k] = Math.exp(ls[k]);
      sm.TH[a + k] = hs[k];
    }
  }
  // Sin cara: se mantiene la pose del cuadro visible siguiente (o del anterior al final)
  {
    let next = -1;
    for (let i = n - 1; i >= 0; i--) {
      if (on[i]) { next = i; continue; }
      const src = next >= 0 ? next : -1;
      if (src >= 0) { sm.X[i] = sm.X[src]; sm.Y[i] = sm.Y[src]; sm.S[i] = sm.S[src]; sm.TH[i] = sm.TH[src]; }
    }
    let prev = -1;
    for (let i = 0; i < n; i++) {
      if (on[i]) { prev = i; continue; }
      if (sm.S[i] === 0 && prev >= 0) { sm.X[i] = sm.X[prev]; sm.Y[i] = sm.Y[prev]; sm.S[i] = sm.S[prev]; sm.TH[i] = sm.TH[prev]; }
    }
  }
  const pose = (i) => ({ X: sm.X[i], Y: sm.Y[i], s: sm.S[i], th: sm.TH[i] });

  // 4. Velocidades (sobre una ventana de ~0,1 s para no amplificar el ruido) y puntos críticos
  const intensity = new Float32Array(n);
  const vx = new Float64Array(n); const vy = new Float64Array(n);
  const vw = new Float64Array(n); const vs = new Float64Array(n);
  const hv = Math.max(1, Math.round(0.05 / dtMed));
  for (const [a, b] of runs) {
    for (let i = a; i <= b; i++) {
      const i0 = Math.max(a, i - hv); const i1 = Math.min(b, i + hv);
      const dt = t[i1] - t[i0];
      if (dt <= 0) continue;
      vx[i] = (sm.X[i1] - sm.X[i0]) / F / dt;
      vy[i] = (sm.Y[i1] - sm.Y[i0]) / F / dt;
      vw[i] = (sm.TH[i1] - sm.TH[i0]) / dt;
      vs[i] = (Math.log(sm.S[i1]) - Math.log(sm.S[i0])) / dt;
    }
    // Intensidad del movimiento: media móvil de ~0,2 s
    const hw2 = Math.max(1, Math.round(0.1 / dtMed));
    for (let i = a; i <= b; i++) {
      let sum = 0; let cnt = 0;
      for (let k = Math.max(a, i - hw2); k <= Math.min(b, i + hw2); k++) {
        sum += Math.hypot(vx[k], vy[k]) + 0.6 * Math.abs(vw[k]) + Math.abs(vs[k]);
        cnt++;
      }
      intensity[i] = sum / cnt;
    }
  }

  const critical = [];
  const add = (i, type, strength = 1) => critical.push({ i, t: t[i], type, strength });
  // Prominencia de un extremo: cuánto se aleja la señal antes de volver a superarlo
  // (busca como máximo 3 s a cada lado). Así se detectan también los giros lentos.
  const maxSpan = Math.max(3, Math.round(3 / dtMed));
  const prominence = (arr, i, a, b) => {
    const isMax = arr[i] > arr[i - 1];
    let left = 0;
    for (let k = i - 1; k >= Math.max(a, i - maxSpan); k--) {
      if (isMax ? arr[k] > arr[i] : arr[k] < arr[i]) break;
      left = Math.max(left, Math.abs(arr[i] - arr[k]));
    }
    let right = 0;
    for (let k = i + 1; k <= Math.min(b, i + maxSpan); k++) {
      if (isMax ? arr[k] > arr[i] : arr[k] < arr[i]) break;
      right = Math.max(right, Math.abs(arr[i] - arr[k]));
    }
    return Math.min(left, right);
  };
  const series = [
    { arr: Array.from(sm.X, (x) => x / F), thr: 0.03, type: 'turn' },
    { arr: Array.from(sm.Y, (y) => y / F), thr: 0.03, type: 'turn' },
    { arr: Array.from(sm.TH), thr: 0.035, type: 'tilt' },
    { arr: Array.from(sm.S, (s) => Math.log(s || 1)), thr: 0.03, type: 'zoom' },
  ];
  for (const [a, b] of runs) {
    if (a > 0) add(a, 'appear');
    if (b < n - 1) add(b, 'disappear');
    for (let i = a; i <= b; i++) if (filled[i] && (i === a || !filled[i - 1])) add(i, 'occlusion');
    // Extremos (cambios de dirección, inclinación o distancia) con prominencia suficiente
    for (const { arr, thr, type } of series) {
      for (let i = a + 1; i < b; i++) {
        const d1 = arr[i] - arr[i - 1];
        const d2 = arr[i + 1] - arr[i];
        if (!(d1 * d2 < 0)) continue;
        const prom = prominence(arr, i, a, b);
        if (prom > thr) add(i, type, prom / thr);
      }
    }
    // Arranques y frenadas (histéresis)
    let moving = intensity[a] > 0.35;
    for (let i = a + 1; i <= b; i++) {
      if (!moving && intensity[i] > 0.35) { moving = true; add(i, 'start'); }
      else if (moving && intensity[i] < 0.2) { moving = false; add(i, 'stop'); }
    }
    // Movimientos bruscos: picos de aceleración
    const acc = new Float64Array(b - a + 1);
    for (let i = a + hv; i <= b - hv; i++) {
      const dt = t[i + hv] - t[i - hv];
      if (dt > 0) acc[i - a] = Math.hypot(vx[i + hv] - vx[i - hv], vy[i + hv] - vy[i - hv]) / dt;
    }
    for (let k = 2; k < acc.length - 2; k++) {
      const val = acc[k];
      if (val > 10 && val >= acc[k - 1] && val >= acc[k + 1] && val >= acc[k - 2] && val >= acc[k + 2]) add(a + k, 'jerk', val / 10);
    }
  }
  critical.sort((p, q) => p.i - q.i);
  const crit = [];
  for (const c of critical) {
    const prev = crit.find((d) => d.type === c.type && Math.abs(d.i - c.i) <= 2);
    if (prev) { prev.strength = Math.max(prev.strength, c.strength); continue; }
    crit.push(c);
  }

  // 5. Keyframes: puntos críticos + refinamiento por error de las esquinas
  const isKey = new Uint8Array(n);
  isKey[0] = 1;
  isKey[n - 1] = 1;
  for (const [a, b] of runs) { isKey[a] = 1; isKey[b] = 1; if (a > 0) isKey[a - 1] = 1; if (b < n - 1) isKey[b + 1] = 1; }
  for (const c of crit) isKey[c.i] = 1;

  const hw = face.width / 2;
  const hh = face.height / 2;
  const cA = new Float64Array(8);
  const cB = new Float64Array(8);
  const errAt = (i, a, b) => {
    const f = (t[i] - t[a]) / (t[b] - t[a] || 1);
    corners(lerpPose(pose(a), pose(b), f), hw, hh, cA);
    corners(pose(i), hw, hh, cB);
    let e = 0;
    for (let k = 0; k < 8; k += 2) e = Math.max(e, Math.hypot(cA[k] - cB[k], cA[k + 1] - cB[k + 1]));
    return e;
  };
  const tolAt = (i) => Math.max(MIN_TOL_PX, L.tolRel * sm.S[i] * diagWork);
  const keyIdx = () => { const k = []; for (let i = 0; i < n; i++) if (isKey[i]) k.push(i); return k; };
  const stack = [];
  const ks = keyIdx();
  for (let k = 0; k + 1 < ks.length; k++) stack.push([ks[k], ks[k + 1]]);
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b - a < 2 || !on[a] || !on[b]) continue; // los tramos ocultos no necesitan más
    let worst = 0; let wi = -1;
    for (let i = a + 1; i < b; i++) {
      if (!on[i]) continue;
      const r = errAt(i, a, b) / tolAt(i);
      if (r > worst) { worst = r; wi = i; }
    }
    if (worst > 1) { isKey[wi] = 1; stack.push([a, wi], [wi, b]); }
  }
  const keysI = keyIdx();
  const keys = keysI.map((i) => ({ t: t[i], on: !!on[i], ...pose(i) }));

  // Error final (para el informe)
  let maxErr = 0;
  for (let k = 0; k + 1 < keysI.length; k++) {
    const a = keysI[k]; const b = keysI[k + 1];
    if (!on[a] || !on[b]) continue;
    for (let i = a + 1; i < b; i++) if (on[i]) maxErr = Math.max(maxErr, errAt(i, a, b));
  }

  // Color medio de la piel suavizado (para igualar el tono de una foto de cara)
  const color = [];
  {
    let cur = null;
    for (let i = 0; i < n; i++) {
      const mtx = found[i] && fr[i].mean;
      if (mtx) cur = cur ? cur.map((c, k) => c + 0.25 * (mtx[k] - c)) : mtx.slice();
      color.push(cur);
    }
  }

  const visible = on.reduce((acc, x) => acc + x, 0);
  const duration = t[n - 1] - t[0];
  const perSecond = new Map();
  for (const k of keys) { const sec = Math.floor(k.t); perSecond.set(sec, (perSecond.get(sec) || 0) + 1); }

  return {
    level,
    levelLabel: L.label,
    keys,
    evaluate: makeEvaluator(keys),
    colorAt: (time) => color[nearestIndex(t, time)] || null,
    report: {
      frames: n,
      visible,
      coverage: visible / n,
      filled: filled.reduce((acc, x) => acc + x, 0),
      outliers,
      keys: keys.length,
      maxKeysPerSecond: Math.max(0, ...perSecond.values()),
      avgKeysPerSecond: duration > 0 ? keys.length / duration : keys.length,
      maxErrorPx: maxErr,
      faceSizePx: F,
      critical: crit.map((c) => ({ t: c.t, type: c.type, label: CRITICAL_TYPES[c.type].label, strength: c.strength })),
      chart: { t, intensity, on },
      keyTimes: keys.map((k) => k.t),
    },
  };
}

function nearestIndex(t, time) {
  let lo = 0; let hi = t.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid] < time) lo = mid + 1; else hi = mid;
  }
  if (lo > 0 && Math.abs(t[lo - 1] - time) < Math.abs(t[lo] - time)) return lo - 1;
  return lo;
}

/**
 * Pose en cualquier instante, interpolando linealmente entre keyframes (igual que CapCut).
 * Devuelve { on, X, Y, s, th } en px del video.
 */
export function makeEvaluator(keys) {
  const ts = keys.map((k) => k.t);
  return (time) => {
    if (!keys.length) return null;
    if (time <= ts[0]) return { ...keys[0] };
    const last = keys[keys.length - 1];
    if (time >= last.t) return { ...last };
    let lo = 0; let hi = keys.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (ts[mid] <= time) lo = mid; else hi = mid;
    }
    const A = keys[lo]; const B = keys[hi];
    const f = (time - A.t) / (B.t - A.t || 1);
    return { on: A.on && (B.on || f < 0.5), ...lerpPose(A, B, f) };
  };
}
