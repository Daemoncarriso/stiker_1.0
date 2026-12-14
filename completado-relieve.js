/**
 * FaceOverlay — completado-relieve.js
 * Parte A del módulo «Completado de relieve y texturizado del rostro».
 *
 * Ajusta un molde facial denso (casquete de elipsoide o una plantilla) a la captura por etapas, de
 * rígido a flexible (Optimal Step Nonrigid ICP, Amberg et al. 2007), y lo fusiona con el relieve
 * real donde la similitud es de al menos el 70 %. Entrega solo el rostro: un disco sin huecos, con
 * borde limpio, en el mismo sistema de coordenadas que la captura, y la similitud final por vértice.
 *
 * Sigue las etapas de referencia/completar_relieve.py (marco local, icp_rigido, nicp, similitud,
 * fusionar) con los cambios de alcance de la tarea: molde recortado al rostro, anclaje por s ≥ 0,70,
 * avance entre etapas controlado por el % anclado, recorte con borde limpio y control final.
 */
import {
  codedError, smoothstep, uniqueEdges, adjacency, borderLoops, checkDisk, cleanDisk, compactMesh, vertexNormals, faceNormals,
  meanEdgeLength, hops, sampleSurface, triangleTree, segmentTree, pointTree, jacobiEigen, similarityTransform, BlockCholesky, blockMatVec, pcg,
  insidePolygon, polygonDistance, inRegion, delaunay, readMesh, rng,
} from './completado-malla.js';
import { fitSymmetryPlane, reflectMesh, trustedFaces, planeEnMundo, rimCorrection } from './completado-simetria.js';

export const RELIEVE_DEFAULTS = Object.freeze({
  // Simetría (completado-simetria.js): donde falta lo medido y el otro lado sí se midió, el molde se
  // ajusta al reflejo de la propia cara (con la corrección del borde) en vez de quedarse con su forma.
  simetria: true,
  asimetriaMax: 0.015,     // diferencia mediana entre los dos lados, en anchos de cara (≈ 2 mm); más: no se usa
  pesoEspejo: 1,           // peso del reflejo en el ajuste, frente a 1 de lo medido (solo donde no hay medido)
  confMin: 0.25,           // con input.confianza: un triángulo cuenta como medido si sus 3 vértices llegan
  confMinArea: 0.4,        // si lo medido es menos de esta fracción de las caras, se ignora la confianza
  arriba: '+y',            // eje «arriba» de la captura (glTF usa +Y)
  margen: 0.03,            // margen alrededor del contorno, en anchos de cara
  verticesMolde: 8000,     // vértices del molde dentro del contorno + margen
  semiejes: [0.52, 0.76, 0.66],
  alfas: [20, 10, 5, 2.5, 1.2, 0.6, 0.3, 0.15],
  fusion: 'similitud', // o 'cobertura' (criterio del script de referencia, ver anchoredOf)
  aristaPlantilla: 0.022, // plantilla 'rostro': se parten las aristas más largas (en anchos de cara)
  iters: 6, tolCambio: 1e-4, tolPcg: 0, // tolPcg > 0: gradiente conjugado en vez de factorizar (más lento con mallas reales)
  beta: 0.03, gamma: 1,
  umbral: 0.70,            // similitud mínima para anclar un vértice al relieve real
  banda: 4, relajacion: 5,
  dMax: 0.25, angMax: 60, margenBorde: 0.6,
  cosRigido: 0.5, rechazoMediana: 2.5, escalaLim: [0.8, 1.25], itersRigido: 30, muestrasRigido: 6000,
  controlRadio: 0.01, controlMin: 0.70, muestrasControl: 5000,
  plantilla: null,         // { bytes, nombre, frente: '+z', arriba: '+y' }
  diagnostico: false,      // true: devuelve también los pasos intermedios (para las pruebas)
});

const AXES = { '+x': [1, 0, 0], '-x': [-1, 0, 0], '+y': [0, 1, 0], '-y': [0, -1, 0], '+z': [0, 0, 1], '-z': [0, 0, -1] };
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export function percentile(values, p) {
  const a = Float64Array.from(values).sort(); if (!a.length) return NaN;
  const r = (p / 100) * (a.length - 1); const i = Math.floor(r); const f = r - i;
  return i + 1 < a.length ? a[i] * (1 - f) + a[i + 1] * f : a[i];
}

/** Une los vértices con la misma posición (p. ej. los duplicados por costuras UV). */
export function weld(positions, faces) {
  const n0 = positions.length / 3; const key = new Map(); const map = new Int32Array(n0); const P = [];
  for (let i = 0; i < n0; i++) {
    const k = `${positions[i * 3]},${positions[i * 3 + 1]},${positions[i * 3 + 2]}`;
    let j = key.get(k); if (j === undefined) { j = P.length / 3; key.set(k, j); P.push(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]); }
    map[i] = j;
  }
  const F = []; for (let t = 0; t < faces.length / 3; t++) { const a = map[faces[t * 3]]; const b = map[faces[t * 3 + 1]]; const c = map[faces[t * 3 + 2]]; if (a !== b && b !== c && a !== c) F.push(a, b, c); }
  return { positions: Float64Array.from(P), faces: Uint32Array.from(F), n: P.length / 3, map };
}

/* =================================================================== 1) marco local */

/**
 * Marco local de la cara: x = derecha, y = arriba, z = frente; ancho de cara = 1. El frente es el eje
 * de menor varianza, con el signo que deja el centroide del contorno exterior detrás del de la superficie.
 */
export function localFrame(X, F, n, contour, up = '+y') {
  const c = [0, 0, 0]; let area = 0;
  for (let t = 0; t < F.length / 3; t++) {
    const a = F[t * 3]; const b = F[t * 3 + 1]; const d = F[t * 3 + 2];
    const ux = X[b * 3] - X[a * 3]; const uy = X[b * 3 + 1] - X[a * 3 + 1]; const uz = X[b * 3 + 2] - X[a * 3 + 2];
    const vx = X[d * 3] - X[a * 3]; const vy = X[d * 3 + 1] - X[a * 3 + 1]; const vz = X[d * 3 + 2] - X[a * 3 + 2];
    const ar = 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx); area += ar;
    for (let k = 0; k < 3; k++) c[k] += ar * (X[a * 3 + k] + X[b * 3 + k] + X[d * 3 + k]) / 3;
  }
  for (let k = 0; k < 3; k++) c[k] /= area;
  const C = new Float64Array(9);
  for (let i = 0; i < n; i++) { const d = [X[i * 3] - c[0], X[i * 3 + 1] - c[1], X[i * 3 + 2] - c[2]]; for (let r = 0; r < 3; r++) for (let s = 0; s < 3; s++) C[r * 3 + s] += d[r] * d[s]; }
  const { vectors } = jacobiEigen(C, 3);
  let front = vectors[2].slice();
  const cb = [0, 0, 0]; for (const v of contour) for (let k = 0; k < 3; k++) cb[k] += X[v * 3 + k] / contour.length;
  if ((c[0] - cb[0]) * front[0] + (c[1] - cb[1]) * front[1] + (c[2] - cb[2]) * front[2] < 0) front = front.map((x) => -x);
  const proj = (a) => { const d = a[0] * front[0] + a[1] * front[1] + a[2] * front[2]; return [a[0] - d * front[0], a[1] - d * front[1], a[2] - d * front[2]]; };
  let upv = proj(AXES[up] || AXES['+y']);
  if (Math.hypot(...upv) < 0.3) upv = proj(vectors[0]);
  const l = Math.hypot(...upv); upv = upv.map((x) => x / l);
  const right = [upv[1] * front[2] - upv[2] * front[1], upv[2] * front[0] - upv[0] * front[2], upv[0] * front[1] - upv[1] * front[0]];
  const R = [...right, ...upv, ...front];
  let lo = Infinity; let hi = -Infinity;
  for (let i = 0; i < n; i++) { const x = (X[i * 3] - c[0]) * right[0] + (X[i * 3 + 1] - c[1]) * right[1] + (X[i * 3 + 2] - c[2]) * right[2]; lo = Math.min(lo, x); hi = Math.max(hi, x); }
  return { c, R, ancho: hi - lo };
}

export function toLocal(X, { c, R, ancho }) {
  const n = X.length / 3; const Y = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const d0 = X[i * 3] - c[0]; const d1 = X[i * 3 + 1] - c[1]; const d2 = X[i * 3 + 2] - c[2];
    for (let r = 0; r < 3; r++) Y[i * 3 + r] = (R[r * 3] * d0 + R[r * 3 + 1] * d1 + R[r * 3 + 2] * d2) / ancho;
  }
  return Y;
}
export function toWorld(Y, { c, R, ancho }) {
  const n = Y.length / 3; const X = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) X[i * 3 + k] = c[k] + ancho * (R[k] * Y[i * 3] + R[3 + k] * Y[i * 3 + 1] + R[6 + k] * Y[i * 3 + 2]);
  return X;
}
const rotateDirs = (N, { R }) => { const n = N.length / 3; const M = new Float64Array(n * 3); for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) M[i * 3 + k] = R[k] * N[i * 3] + R[3 + k] * N[i * 3 + 1] + R[6 + k] * N[i * 3 + 2]; return M; };

/* =================================================================== 2) la captura */

/** La captura en el marco local, con sus búsquedas: punto más cercano y distancia al borde. */
function captureTarget(Vl, F, n, loops) {
  const E = uniqueEdges(F, n);
  const Fn = faceNormals(Vl, F); let mz = 0; for (let t = 0; t < Fn.length / 3; t++) mz += Fn[t * 3 + 2];
  const flipped = mz < 0; if (flipped) for (let i = 0; i < Fn.length; i++) Fn[i] = -Fn[i];
  const segs = []; for (const L of loops) { const v = L.vertices; for (let i = 0; i < v.length; i++) segs.push(v[i], v[(i + 1) % v.length]); }
  return {
    V: Vl, F, n, Fn, flipped, paso: meanEdgeLength(Vl, E), tree: triangleTree(Vl, F),
    border: segs.length ? segmentTree(Vl, Int32Array.from(segs)) : null,
  };
}

/* =================================================================== 3) molde */

/** Muestreo Poisson-disk (por distancia 3D) de una lista de candidatos ya repartidos por área. */
function poissonDisk(cand, h) {
  const cell = h; const grid = new Map(); const keep = [];
  const key = (x, y, z) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
  for (let i = 0; i < cand.length / 6; i++) {
    const x = cand[i * 6]; const y = cand[i * 6 + 1]; const z = cand[i * 6 + 2];
    const gx = Math.floor(x / cell); const gy = Math.floor(y / cell); const gz = Math.floor(z / cell); let ok = true;
    for (let a = -1; a <= 1 && ok; a++) for (let b = -1; b <= 1 && ok; b++) for (let c = -1; c <= 1 && ok; c++) {
      const L = grid.get(`${gx + a},${gy + b},${gz + c}`); if (!L) continue;
      for (const j of L) if ((cand[j * 6] - x) ** 2 + (cand[j * 6 + 1] - y) ** 2 + (cand[j * 6 + 2] - z) ** 2 < h * h) { ok = false; break; }
    }
    if (!ok) continue;
    keep.push(i); const k = key(x, y, z); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i);
  }
  return keep;
}

/**
 * Casquete de elipsoide (proporciones antropométricas medias, ancho de cara = 1) con unos
 * verticesMolde vértices dentro del contorno + margen. Se colocan como molde_elipsoide() del script.
 * Se genera un poco más grande (extra) para recortarlo con borde limpio después del ajuste.
 */
export function ellipsoidMold(Vl, poly, o, extra = 0.06) {
  const [ax, ay, az] = o.semiejes; const n = Vl.length / 3;
  let ymax = -Infinity; const zs = new Float64Array(n);
  for (let i = 0; i < n; i++) { ymax = Math.max(ymax, Vl[i * 3 + 1]); zs[i] = Vl[i * 3 + 2]; }
  const cy = ymax + 0.30 - ay; const cz = percentile(zs, 60) - az + 0.03;
  const map = (dx, dy, dz, out, k) => { out[k] = ax * dx * (1 - 0.10 * Math.min(1, Math.max(0, dy)) ** 2); out[k + 1] = ay * dy + cy; out[k + 2] = az * dz + cz; };
  // Candidatos repartidos por área: direcciones uniformes en la esfera, aceptadas según cuánto
  // estira el elipsoide esa zona (ax·ay·az·|(dx/ax, dy/ay, dz/az)|).
  const R = rng(7); const maxS = Math.max(ay * az, ax * az, ax * ay);
  const target = o.verticesMolde; const want = target * 40; const cand = []; const tmp = new Float64Array(3);
  let tries = 0; let inner = 0;
  while (cand.length / 6 < want && tries < want * 60) {
    tries++;
    const z1 = R() * 2 - 1; const th = R() * 2 * Math.PI; const r = Math.sqrt(1 - z1 * z1);
    const dx = r * Math.cos(th); const dy = r * Math.sin(th); const dz = z1;
    if (dz <= 0.02) continue;
    const s = Math.hypot(ay * az * dx, ax * az * dy, ax * ay * dz) / maxS; if (R() > s) continue;
    map(dx, dy, dz, tmp, 0);
    if (!inRegion(poly, tmp[0], tmp[1], o.margen + extra)) continue;
    const isIn = inRegion(poly, tmp[0], tmp[1], o.margen); if (isIn) inner++;
    cand.push(tmp[0], tmp[1], tmp[2], dx / (1 + dz), dy / (1 + dz), isIn ? 1 : 0);
  }
  const C = Float64Array.from(cand); const m = C.length / 6;
  // Área de la zona interior: proporción de candidatos dentro × área total muestreada.
  let h = Math.sqrt((2 * (inner / m) * estimateArea(C, R)) / (Math.sqrt(3) * target)) * 1.08; let keep = [];
  for (let it = 0; it < 4; it++) {
    keep = poissonDisk(C, h); let cnt = 0; for (const i of keep) cnt += C[i * 6 + 5];
    if (Math.abs(cnt - target) / target < 0.04) break;
    h *= Math.sqrt(cnt / target);
  }
  const k = keep.length; const P = new Float64Array(k * 3); const u = new Float64Array(k); const v = new Float64Array(k);
  keep.forEach((i, j) => { P[j * 3] = C[i * 6]; P[j * 3 + 1] = C[i * 6 + 1]; P[j * 3 + 2] = C[i * 6 + 2]; u[j] = C[i * 6 + 3]; v[j] = C[i * 6 + 4]; });
  // Delaunay en la proyección estereográfica (conforme: conserva bien la forma de los triángulos).
  let F = delaunay(u, v);
  // Se pelan desde fuera los triángulos largos del contorno convexo (los interiores se conservan:
  // quitarlos abriría huecos).
  for (let pass = 0; pass < 200; pass++) {
    const E = uniqueEdges(F, k); const keepF = []; let removed = 0;
    for (let t = 0; t < F.length / 3; t++) {
      const a = F[t * 3]; const b = F[t * 3 + 1]; const c = F[t * 3 + 2];
      const onBorder = [[a, b], [b, c], [c, a]].some(([x, y]) => E.count[E.map.get((x < y ? x : y) * k + (x < y ? y : x))] === 1);
      if (onBorder && Math.max(dist(P, a, b), dist(P, b, c), dist(P, c, a)) > 2.2 * h) { removed++; continue; }
      keepF.push(a, b, c);
    }
    F = Uint32Array.from(keepF);
    if (!removed) break;
  }
  F = cleanDisk(P, F, k);
  const cm = compactMesh(k, F); const Pm = new Float64Array(cm.count * 3); cm.old.forEach((o2, i) => Pm.set(P.subarray(o2 * 3, o2 * 3 + 3), i * 3));
  return { positions: Pm, faces: cm.faces, spacing: h };
}

function estimateArea(C, R) {
  // Área del casquete muestreado = media del área de los triángulos de un Delaunay grueso no es
  // necesaria: basta el área de la envolvente estereográfica corregida. Se aproxima con una rejilla.
  const m = C.length / 6; let lo = [Infinity, Infinity]; let hi = [-Infinity, -Infinity];
  for (let i = 0; i < m; i++) { lo[0] = Math.min(lo[0], C[i * 6]); hi[0] = Math.max(hi[0], C[i * 6]); lo[1] = Math.min(lo[1], C[i * 6 + 1]); hi[1] = Math.max(hi[1], C[i * 6 + 1]); }
  // Celdas de 2 % del ancho: cada celda ocupada aporta su área inclinada (por el rango de z).
  const g = 0.02; const cells = new Map();
  for (let i = 0; i < m; i++) {
    const k = `${Math.floor(C[i * 6] / g)},${Math.floor(C[i * 6 + 1] / g)}`;
    const e = cells.get(k); if (!e) cells.set(k, [C[i * 6 + 2], C[i * 6 + 2], 1]); else { e[0] = Math.min(e[0], C[i * 6 + 2]); e[1] = Math.max(e[1], C[i * 6 + 2]); e[2]++; }
  }
  let A = 0; for (const [, e] of cells) { const dz = e[1] - e[0]; A += g * Math.sqrt(g * g + dz * dz); }
  void R; return A;
}

const dist = (P, a, b) => Math.hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2]);

/**
 * Plantilla propia (frente +Z y arriba +Y), recortada al rostro. tpl: { bytes, nombre } de un
 * .obj/.ply/.glb, o { positions, faces } ya cargada. colocacion 'cabeza' (por defecto, como
 * molde_archivo() del script: una cabeza entera, 1,03 anchos de cara) o 'rostro' (una cara sola, como
 * la cara promedio de MediaPipe: mismo ancho, mismo centro y misma punta de la nariz que la captura).
 */
export function templateMold(tpl, Vl, poly, o, extra = 0.06) {
  const m = tpl.positions ? { positions: tpl.positions, faces: Uint32Array.from(tpl.faces) } : readMesh(tpl.bytes, tpl.nombre || '');
  if (tpl.colocacion === 'rostro') return faceTemplate(m, AXES[tpl.frente || '+z'], AXES[tpl.arriba || '+y'], Vl, poly, o, extra);
  const f = AXES[tpl.frente || '+z']; const u = AXES[tpl.arriba || '+y'];
  const r = [u[1] * f[2] - u[2] * f[1], u[2] * f[0] - u[0] * f[2], u[0] * f[1] - u[1] * f[0]];
  const n = m.positions.length / 3; const mean = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) mean[k] += m.positions[i * 3 + k] / n;
  const V = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) { const d = [0, 1, 2].map((k) => m.positions[i * 3 + k] - mean[k]); V[i * 3] = d[0] * r[0] + d[1] * r[1] + d[2] * r[2]; V[i * 3 + 1] = d[0] * u[0] + d[1] * u[1] + d[2] * u[2]; V[i * 3 + 2] = d[0] * f[0] + d[1] * f[1] + d[2] * f[2]; }
  const ext = (k) => { let lo = Infinity; let hi = -Infinity; for (let i = 0; i < n; i++) { lo = Math.min(lo, V[i * 3 + k]); hi = Math.max(hi, V[i * 3 + k]); } return [lo, hi]; };
  const [x0, x1] = ext(0); const s = 1.03 / (x1 - x0); for (let i = 0; i < V.length; i++) V[i] *= s;
  let mx = 0; for (let i = 0; i < n; i++) mx += V[i * 3] / n;
  let ymax = -Infinity; let zmax = -Infinity; for (let i = 0; i < Vl.length / 3; i++) { ymax = Math.max(ymax, Vl[i * 3 + 1]); zmax = Math.max(zmax, Vl[i * 3 + 2]); }
  const [, y1] = ext(1); const [, z1] = ext(2);
  for (let i = 0; i < n; i++) { V[i * 3] -= mx; V[i * 3 + 1] += ymax + 0.30 - y1; V[i * 3 + 2] += zmax - z1; }
  return cropTemplate(V, m.faces, n, poly, o, extra);
}

function faceTemplate(m, f, u, Vl, poly, o, extra) {
  const r = [u[1] * f[2] - u[2] * f[1], u[2] * f[0] - u[0] * f[2], u[0] * f[1] - u[1] * f[0]];
  const n = m.positions.length / 3; const V = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) { const p = [0, 1, 2].map((k) => m.positions[i * 3 + k]); V[i * 3] = p[0] * r[0] + p[1] * r[1] + p[2] * r[2]; V[i * 3 + 1] = p[0] * u[0] + p[1] * u[1] + p[2] * u[2]; V[i * 3 + 2] = p[0] * f[0] + p[1] * f[1] + p[2] * f[2]; }
  const box = (A, cnt) => { const lo = [Infinity, Infinity, Infinity]; const hi = [-Infinity, -Infinity, -Infinity]; for (let i = 0; i < cnt; i++) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], A[i * 3 + k]); hi[k] = Math.max(hi[k], A[i * 3 + k]); } return { lo, hi }; };
  const t = box(V, n); const c = box(Vl, Vl.length / 3);
  // Ancho y alto por separado: la cara promedio y la de la persona no tienen la misma proporción.
  const s = (c.hi[0] - c.lo[0]) / (t.hi[0] - t.lo[0]); const sy = (c.hi[1] - c.lo[1]) / (t.hi[1] - t.lo[1]);
  for (let i = 0; i < n; i++) {
    V[i * 3] = (V[i * 3] - (t.lo[0] + t.hi[0]) / 2) * s + (c.lo[0] + c.hi[0]) / 2;
    V[i * 3 + 1] = (V[i * 3 + 1] - (t.lo[1] + t.hi[1]) / 2) * sy + (c.lo[1] + c.hi[1]) / 2;
    V[i * 3 + 2] = (V[i * 3 + 2] - t.hi[2]) * s + c.hi[2];
  }
  // Una malla de densidad desigual (la canónica subdividida tiene triángulos grandes en la frente y las
  // mejillas) deja puntos medidos sin vértice cerca y el control final falla aunque el ajuste sea
  // bueno: se parten las aristas más largas que la separación media del molde de elipsoide.
  const R = refineLongEdges(V, m.faces, o.aristaPlantilla, 1);
  return cropTemplate(R.positions, R.faces, R.positions.length / 3, poly, o, extra, true);
}

/**
 * Parte por la mitad las aristas de más de L (rojo-verde: un triángulo con dos aristas marcadas se
 * parte en 4, para no dejar uniones en T). Conserva la orientación. passes: rondas.
 */
export function refineLongEdges(V0, F0, L, passes = 2) {
  let V = Array.from(V0); let F = Array.from(F0);
  const len = (a, b) => Math.hypot(V[a * 3] - V[b * 3], V[a * 3 + 1] - V[b * 3 + 1], V[a * 3 + 2] - V[b * 3 + 2]);
  for (let pass = 0; pass < passes; pass++) {
    const nT = F.length / 3; const n = V.length / 3; const key = (a, b) => (a < b ? a * n + b : b * n + a);
    const marked = new Set();
    for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) { const a = F[t * 3 + k]; const b = F[t * 3 + (k + 1) % 3]; if (len(a, b) > L) marked.add(key(a, b)); }
    if (!marked.size) break;
    for (let changed = true; changed;) {
      changed = false;
      for (let t = 0; t < nT; t++) {
        const ks = [0, 1, 2].map((k) => key(F[t * 3 + k], F[t * 3 + (k + 1) % 3]));
        if (ks.filter((x) => marked.has(x)).length === 2) { for (const x of ks) marked.add(x); changed = true; }
      }
    }
    const mid = new Map();
    const midOf = (a, b) => { const k = key(a, b); let m = mid.get(k); if (m === undefined) { m = V.length / 3; for (let c = 0; c < 3; c++) V.push((V[a * 3 + c] + V[b * 3 + c]) / 2); mid.set(k, m); } return m; };
    const out = [];
    for (let t = 0; t < nT; t++) {
      const a = F[t * 3]; const b = F[t * 3 + 1]; const c = F[t * 3 + 2];
      const mab = marked.has(key(a, b)); const mbc = marked.has(key(b, c)); const mca = marked.has(key(c, a));
      const cnt = mab + mbc + mca;
      if (cnt === 0) out.push(a, b, c);
      else if (cnt === 3) { const x = midOf(a, b); const y = midOf(b, c); const z = midOf(c, a); out.push(a, x, z, x, b, y, z, y, c, x, y, z); }
      else if (mab) { const x = midOf(a, b); out.push(a, x, c, x, b, c); }
      else if (mbc) { const y = midOf(b, c); out.push(a, b, y, a, y, c); }
      else { const z = midOf(c, a); out.push(a, b, z, z, b, c); }
    }
    F = out;
  }
  return { positions: Float64Array.from(V), faces: Uint32Array.from(F) };
}

function cropTemplate(V, F0, n, poly, o, extra, soloCara = false) {
  // Solo la parte que se ve de frente y cae en el rostro (+ margen + extra). Una plantilla que ya es
  // solo una cara se recorta únicamente por el contorno: bajo la nariz hay triángulos que miran abajo.
  const { faces } = weldFaces(V, F0); const Fn = faceNormals(V, faces); const zbuf = new Map(); const g = 0.01;
  for (let i = 0; i < n; i++) { const k = `${Math.floor(V[i * 3] / g)},${Math.floor(V[i * 3 + 1] / g)}`; zbuf.set(k, Math.max(zbuf.get(k) ?? -Infinity, V[i * 3 + 2])); }
  const front = (x, y) => { let z = -Infinity; const gx = Math.floor(x / g); const gy = Math.floor(y / g); for (let a = -2; a <= 2; a++) for (let b = -2; b <= 2; b++) z = Math.max(z, zbuf.get(`${gx + a},${gy + b}`) ?? -Infinity); return z; };
  const keep = [];
  for (let t = 0; t < faces.length / 3; t++) {
    const [a, b, c] = [faces[t * 3], faces[t * 3 + 1], faces[t * 3 + 2]];
    const cx = (V[a * 3] + V[b * 3] + V[c * 3]) / 3; const cy = (V[a * 3 + 1] + V[b * 3 + 1] + V[c * 3 + 1]) / 3; const czz = (V[a * 3 + 2] + V[b * 3 + 2] + V[c * 3 + 2]) / 3;
    if ((soloCara || (Fn[t * 3 + 2] > 0.05 && czz > front(cx, cy) - 0.05)) && inRegion(poly, cx, cy, o.margen + extra)) keep.push(a, b, c);
  }
  const F = cleanDisk(V, Uint32Array.from(keep), n, { removeEars: 1 });
  const cm = compactMesh(n, F); const P = new Float64Array(cm.count * 3); cm.old.forEach((v, i) => P.set(V.subarray(v * 3, v * 3 + 3), i * 3));
  const chk = checkDisk(P, cm.faces, cm.count);
  if (chk.loops !== 1) throw codedError('BAD_TEMPLATE', `La plantilla tiene ${chk.loops - 1} hueco(s) en la zona del rostro: el molde no debe tener huecos.`);
  return { positions: P, faces: cm.faces, spacing: meanEdgeLength(P, uniqueEdges(cm.faces, cm.count)) };
}

function weldFaces(V, F) { const w = weld(V, F); return w.n === V.length / 3 ? { faces: F } : { faces: Uint32Array.from(F) }; }

/* =================================================================== 4) ICP rígido con escala */

function rigidICP(Vm, Fm, cap, o) {
  const n = Vm.length / 3; const V = Float64Array.from(Vm); let N = vertexNormals(V, Fm);
  const smp = sampleSurface(cap.V, cap.F, o.muestrasRigido, 3); const m = smp.tri.length; const Q = smp.P; const Qn = new Float64Array(m * 3);
  for (let s = 0; s < m; s++) for (let k = 0; k < 3; k++) Qn[s * 3 + k] = cap.Fn[smp.tri[s] * 3 + k];
  let sTot = 1; const idx = new Int32Array(m); const d = new Float64Array(m); let iters = 0;
  for (let it = 0; it < o.itersRigido; it++) {
    iters++;
    const tree = pointTree(V);
    for (let s = 0; s < m; s++) { const r = tree.nearest(Q[s * 3], Q[s * 3 + 1], Q[s * 3 + 2]); idx[s] = r.v; d[s] = Math.sqrt(r.d2); }
    const okN = []; for (let s = 0; s < m; s++) { const i = idx[s]; if (Qn[s * 3] * N[i * 3] + Qn[s * 3 + 1] * N[i * 3 + 1] + Qn[s * 3 + 2] * N[i * 3 + 2] > o.cosRigido) okN.push(s); }
    if (!okN.length) break;
    const med = percentile(okN.map((s) => d[s]), 50);
    const ok = okN.filter((s) => d[s] < o.rechazoMediana * med);
    if (ok.length < 20) break;
    const A = new Float64Array(ok.length * 3); const B = new Float64Array(ok.length * 3);
    ok.forEach((s, j) => { for (let k = 0; k < 3; k++) { A[j * 3 + k] = V[idx[s] * 3 + k]; B[j * 3 + k] = Q[s * 3 + k]; } });
    let { s, R, t } = similarityTransform(A, B, ok.length);
    s = Math.min(o.escalaLim[1], Math.max(o.escalaLim[0], s * sTot)) / sTot; sTot *= s;
    // Con la escala recortada, la traslación se recalcula para los centroides.
    const ma = [0, 0, 0]; const mb = [0, 0, 0]; for (let j = 0; j < ok.length; j++) for (let k = 0; k < 3; k++) { ma[k] += A[j * 3 + k] / ok.length; mb[k] += B[j * 3 + k] / ok.length; }
    t = [0, 1, 2].map((r) => mb[r] - s * (R[r * 3] * ma[0] + R[r * 3 + 1] * ma[1] + R[r * 3 + 2] * ma[2]));
    for (let i = 0; i < n; i++) {
      const x = V[i * 3]; const y = V[i * 3 + 1]; const z = V[i * 3 + 2];
      for (let r = 0; r < 3; r++) V[i * 3 + r] = s * (R[r * 3] * x + R[r * 3 + 1] * y + R[r * 3 + 2] * z) + t[r];
      const a = N[i * 3]; const b = N[i * 3 + 1]; const c = N[i * 3 + 2];
      for (let r = 0; r < 3; r++) N[i * 3 + r] = R[r * 3] * a + R[r * 3 + 1] * b + R[r * 3 + 2] * c;
    }
    if (Math.abs(s - 1) < 1e-5 && Math.hypot(...t) < 1e-5) break;
  }
  return { V, escala: sTot, iteraciones: iters };
}

/* =================================================================== 5) similitud por vértice */

/**
 * s = clip(cos(n_molde, n_cara), 0, 1) / (1 + (d/σ)²), con σ = max(2·p75(d), arista media).
 * s = 0 si el punto más cercano cae a menos de margenBorde aristas de cualquier borde, si el ángulo
 * entre normales pasa de angMax o si d > dMax.
 */
export function similarityOf(Vd, Fm, cap, o, mask = null) {
  const n = Vd.length / 3; const N = vertexNormals(Vd, Fm);
  const P = new Float64Array(n * 3); const d = new Float64Array(n).fill(Infinity); const cos = new Float64Array(n); const valid = new Uint8Array(n); const tri = new Int32Array(n).fill(-1);
  const cosMax = Math.cos((o.angMax * Math.PI) / 180); const bMin = o.margenBorde * cap.paso;
  const dv = [];
  for (let i = 0; i < n; i++) {
    if (mask && !mask[i]) continue; // mask: solo estos vértices (el resto, no válidos)
    const r = cap.tree.nearest(Vd[i * 3], Vd[i * 3 + 1], Vd[i * 3 + 2]);
    P[i * 3] = r.x; P[i * 3 + 1] = r.y; P[i * 3 + 2] = r.z; d[i] = Math.sqrt(r.d2); tri[i] = r.i;
    const t = r.i; cos[i] = N[i * 3] * cap.Fn[t * 3] + N[i * 3 + 1] * cap.Fn[t * 3 + 1] + N[i * 3 + 2] * cap.Fn[t * 3 + 2];
    let ok = d[i] < o.dMax && cos[i] > cosMax;
    if (ok && cap.border) { const b = cap.border.nearest(P[i * 3], P[i * 3 + 1], P[i * 3 + 2], bMin * bMin); if (b) ok = false; }
    valid[i] = ok ? 1 : 0; if (ok) dv.push(d[i]);
  }
  const sigma = dv.length ? Math.max(2 * percentile(dv, 75), cap.paso, 1e-4) : o.dMax;
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = valid[i] ? Math.min(1, Math.max(0, cos[i])) / (1 + (d[i] / sigma) ** 2) : 0;
  return { P, d, cos, valid, w, tri, sigma, N };
}

/* =================================================================== 6) ICP no rígido */

/**
 * Reflejo como objetivo: similitud de cada vértice con la cara reflejada (solo donde mask) y la
 * corrección del borde (medido − reflejo, repartido por difusión armónica desde los vértices anclados
 * que también tienen reflejo).
 */
function mirrorField(Vd, Fm, cap, mir, o, inside, adj, S) {
  const n = Vd.length / 3;
  const Sm = similarityOf(Vd, Fm, mir, o, inside);
  const known = new Uint8Array(n); const vals = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) if (S.w[i] >= o.umbral && Sm.valid[i]) { known[i] = 1; for (let k = 0; k < 3; k++) vals[i * 3 + k] = S.P[i * 3 + k] - Sm.P[i * 3 + k]; }
  return { Sm, corr: rimCorrection(adj, n, vals, 3, known, Vd) };
}

/** Objetivo de cada vértice: lo medido si es válido; si no, el reflejo corregido (si lo hay). */
function combinedTarget(S, Sm, corr, o) {
  if (!Sm) return { w: S.w, P: S.P };
  const n = S.w.length; const w = Float64Array.from(S.w); const P = Float64Array.from(S.P);
  for (let i = 0; i < n; i++) if (!S.valid[i] && Sm.valid[i]) { w[i] = o.pesoEspejo * Sm.w[i]; for (let k = 0; k < 3; k++) P[i * 3 + k] = Sm.P[i * 3 + k] + corr[i * 3 + k]; }
  return { w, P };
}

function nonrigidICP(V0, Fm, cap, o, inside, onStage, mir = null) {
  const n = V0.length / 3; const adj = adjacency(Fm, n); const { off, list } = adj;
  const chol = new BlockCholesky(n, 4, off, list, V0);
  const esc = n / 2562; const g2 = o.gamma * o.gamma;
  const X0 = new Float64Array(n * 12); for (let i = 0; i < n; i++) { X0[i * 12] = 1; X0[i * 12 + 4] = 1; X0[i * 12 + 8] = 1; }
  let X = Float64Array.from(X0);
  const apply = (Xa) => { const V = new Float64Array(n * 3); for (let i = 0; i < n; i++) { const v = [V0[i * 3], V0[i * 3 + 1], V0[i * 3 + 2], 1]; for (let c = 0; c < 3; c++) { let a = 0; for (let r = 0; r < 4; r++) a += v[r] * Xa[i * 12 + r * 3 + c]; V[i * 3 + c] = a; } } return V; };
  const stageMetrics = (Vd) => {
    const S = similarityOf(Vd, Fm, cap, o); let sq = 0; let nv = 0; let sw = 0; let inn = 0; let anc = 0;
    for (let i = 0; i < n; i++) { if (S.valid[i]) { sq += S.d[i] ** 2; nv++; sw += S.w[i]; } if (inside[i]) { inn++; if (S.w[i] >= o.umbral) anc++; } }
    return { S, rms: nv ? Math.sqrt(sq / nv) : NaN, cobertura: nv / n, similitudMedia: nv ? sw / nv : 0, pctAnclados: inn ? anc / inn : 0 };
  };
  const diag = new Float64Array(n * 16); const offv = new Float64Array(list.length * 16); const rhs = new Float64Array(n * 12);
  let prev = stageMetrics(apply(X)); const etapas = []; let factorizaciones = 0; let pcgIters = 0;
  let tSim = 0; let tArm = 0; let tFac = 0; let tSol = 0; // ms: similitud, armado, factorización, resolución (incluye tFac)
  let tMir = 0;
  for (const alfa of o.alfas) {
    const t0 = now(); const Xstart = Float64Array.from(X); let it = 0;
    const k = alfa * alfa * esc;
    for (let q = 0; q < list.length; q++) { offv.fill(0, q * 16, q * 16 + 16); offv[q * 16] = -k; offv[q * 16 + 5] = -k; offv[q * 16 + 10] = -k; offv[q * 16 + 15] = -k * g2; }
    // La corrección del borde del reflejo se recalcula una vez por etapa.
    let corr = null;
    if (mir) { const tm = now(); const Vd = apply(X); corr = mirrorField(Vd, Fm, cap, mir, o, inside, adj, similarityOf(Vd, Fm, cap, o)).corr; tMir += now() - tm; }
    for (; it < o.iters; it++) {
      let tq = now();
      const Vd = apply(X); const S = similarityOf(Vd, Fm, cap, o);
      let Sm = null;
      if (mir) { const mask = new Uint8Array(n); for (let i = 0; i < n; i++) mask[i] = inside[i] && !S.valid[i] ? 1 : 0; Sm = similarityOf(Vd, Fm, mir, o, mask); }
      const T = combinedTarget(S, Sm, corr, o);
      tSim += now() - tq; tq = now();
      let nv = 0; for (let i = 0; i < n; i++) nv += S.valid[i];
      if (nv < 10) break;
      diag.fill(0); rhs.fill(0);
      for (let i = 0; i < n; i++) {
        const deg = off[i + 1] - off[i]; const o16 = i * 16; const w2 = T.w[i] * T.w[i];
        const v = [V0[i * 3], V0[i * 3 + 1], V0[i * 3 + 2], 1];
        const bm = T.w[i] === 0 ? o.beta * o.beta * esc : 0;
        for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) diag[o16 + r * 4 + c] = w2 * v[r] * v[c];
        for (let r = 0; r < 4; r++) diag[o16 + r * 5] += k * deg * (r === 3 ? g2 : 1) + bm + 1e-9;
        for (let r = 0; r < 4; r++) for (let c = 0; c < 3; c++) rhs[i * 12 + r * 3 + c] = w2 * v[r] * T.P[i * 3 + c] + (r === c ? bm : 0);
      }
      // Solución exacta en cada iteración: la estructura simbólica ya está hecha y factorizar cuesta lo
      // mismo que 4 o 5 vueltas de gradiente conjugado, que aquí necesitaría 12 o más (medido con la
      // malla real: 0,54 s por factorización frente a 0,12 s por vuelta).
      let Xn; tArm += now() - tq; tq = now();
      if (o.tolPcg > 0 && it > 0) {
        const r = pcg((x, y) => blockMatVec(n, 4, off, list, diag, offv, x, y, 3), (v) => chol.solve(v, 3), rhs, X, 3, o.tolPcg, 60);
        pcgIters += r.iteraciones; if (r.convergio) Xn = r.x;
      }
      if (!Xn) { const tf = now(); chol.factor(diag, offv); tFac += now() - tf; factorizaciones++; Xn = chol.solve(Float64Array.from(rhs), 3); }
      tSol += now() - tq;
      let ch = 0; for (let i = 0; i < X.length; i++) ch += (Xn[i] - X[i]) ** 2;
      X = Xn;
      if (Math.sqrt(ch) / Math.sqrt(n) < o.tolCambio) { it++; break; }
    }
    const m = stageMetrics(apply(X));
    const conservada = m.pctAnclados + 1e-12 >= prev.pctAnclados;
    if (!conservada) X = Xstart; // esta etapa empeoró el % anclado: se sigue desde la anterior
    const fila = { alfa, iteraciones: it, rms: m.rms * cap.ancho, cobertura: m.cobertura, similitudMedia: m.similitudMedia, pctAnclados: m.pctAnclados, conservada, segundos: (now() - t0) / 1000 };
    etapas.push(fila); onStage(fila, etapas.length);
    if (conservada) prev = m;
  }
  const s3 = (ms) => +(ms / 1000).toFixed(3);
  return { Vd: apply(X), etapas, adj, solver: { factorizaciones, iteraciones_pcg: pcgIters, bloques_L: chol.nnz, segundos: { similitud: s3(tSim), armado: s3(tArm), factorizacion: s3(tFac), resolucion: s3(tSol), reflejo: s3(tMir) } } };
}

/* =================================================================== 7) fusión, 8) recorte */

/**
 * Qué vértices del molde toman el relieve medido. 'similitud' (la tarea): s ≥ umbral.
 * 'cobertura' (el script de referencia, `cub`): normal a menos de angMax, lejos del borde de la captura
 * y d < max(5·mediana(d), 0,02); es más permisivo en pliegues finos (aletas de la nariz, lagrimal).
 */
export function anchoredOf(S, n, o) {
  const a = new Uint8Array(n);
  if (o.fusion === 'cobertura') {
    const lim = Math.max(5 * percentile(Array.from(S.d), 50), 0.02);
    for (let i = 0; i < n; i++) a[i] = S.valid[i] && S.d[i] < lim ? 1 : 0;
  } else for (let i = 0; i < n; i++) a[i] = S.w[i] >= o.umbral ? 1 : 0;
  return a;
}

/**
 * Fusión en tres categorías: medido (s ≥ umbral con la captura), espejo (sin medido, pero s ≥ umbral
 * con el reflejo corregido) y molde (el resto). Medido y espejo toman su punto; el molde queda, con la
 * transición de `banda` aristas y `relajacion` pasadas en la banda.
 */
function fuse(Vd, n, adj, S, o, M = null, inside = null) {
  const anchored = anchoredOf(S, n, o); const espejo = new Uint8Array(n); const T = Float64Array.from(S.P);
  if (M) {
    for (let i = 0; i < n; i++) {
      if (anchored[i] || !inside[i] || !M.Sm.valid[i]) continue;
      // Similitud con el reflejo ya corregido (el que de verdad se va a usar).
      let d2 = 0; for (let k = 0; k < 3; k++) { const t = M.Sm.P[i * 3 + k] + M.corr[i * 3 + k]; T[i * 3 + k] = t; d2 += (t - Vd[i * 3 + k]) ** 2; }
      const s = Math.min(1, Math.max(0, M.Sm.cos[i])) / (1 + d2 / (M.Sm.sigma * M.Sm.sigma));
      if (s >= o.umbral) espejo[i] = 1;
    }
  }
  const free = Uint8Array.from(anchored, (a, i) => (a || espejo[i] ? 0 : 1));
  let any = false; for (const f of free) if (f) { any = true; break; }
  const sal = any ? hops(adj, n, free) : new Float64Array(n).fill(99);
  const peso = new Float64Array(n); for (let i = 0; i < n; i++) peso[i] = smoothstep(Math.min(1, sal[i] / o.banda));
  const Vf = new Float64Array(n * 3); for (let i = 0; i < n * 3; i++) Vf[i] = Vd[i] + peso[(i / 3) | 0] * (T[i] - Vd[i]);
  const zone = []; for (let i = 0; i < n; i++) if (sal[i] > 0 && sal[i] <= o.banda + 1) zone.push(i);
  for (let pass = 0; pass < (zone.length ? o.relajacion : 0); pass++) {
    const avg = new Float64Array(zone.length * 3);
    zone.forEach((i, j) => { const a = adj.off[i]; const b = adj.off[i + 1]; for (let q = a; q < b; q++) for (let k = 0; k < 3; k++) avg[j * 3 + k] += Vf[adj.list[q] * 3 + k] / (b - a); });
    zone.forEach((i, j) => { for (let k = 0; k < 3; k++) { let x = 0.5 * Vf[i * 3 + k] + 0.5 * avg[j * 3 + k]; x += peso[i] * (T[i * 3 + k] - x); Vf[i * 3 + k] = x; } });
  }
  return { Vf, anchored, espejo, saltos: sal, peso };
}

/** Recorta al contorno + margen, deja un disco limpio y suaviza solo el lazo del borde. */
function cropToFace(Vf, Vd, Fm, n, w, poly, o) {
  // Un triángulo se queda solo si sus tres vértices caen dentro del contorno + margen.
  const inside = new Uint8Array(n); for (let i = 0; i < n; i++) inside[i] = inRegion(poly, Vf[i * 3], Vf[i * 3 + 1], o.margen) ? 1 : 0;
  const keep = [];
  for (let t = 0; t < Fm.length / 3; t++) {
    const a = Fm[t * 3]; const b = Fm[t * 3 + 1]; const c = Fm[t * 3 + 2];
    if (inside[a] && inside[b] && inside[c]) keep.push(a, b, c);
  }
  const F0 = cleanDisk(Vf, Uint32Array.from(keep), n);
  const cm = compactMesh(n, F0); const m = cm.count;
  const pick = (A, d) => { const B = new Float64Array(m * d); cm.old.forEach((v, i) => { for (let k = 0; k < d; k++) B[i * d + k] = A[v * d + k]; }); return B; };
  const X = pick(Vf, 3); const Xd = pick(Vd, 3); const s = pick(w, 1); const F = cm.faces;
  // Borde: tres pasadas de suavizado 1D a lo largo del lazo, reproyectadas sobre la superficie.
  const { loops } = borderLoops(X, F, m); const loop = loops[0] ? loops[0].vertices : new Int32Array(0);
  const surf = triangleTree(Float64Array.from(X), F);
  for (let pass = 0; pass < 3; pass++) {
    const L = loop.length; const nx = new Float64Array(L * 3);
    for (let i = 0; i < L; i++) { const a = loop[(i + L - 1) % L]; const b = loop[i]; const c = loop[(i + 1) % L]; for (let k = 0; k < 3; k++) nx[i * 3 + k] = 0.5 * X[b * 3 + k] + 0.25 * (X[a * 3 + k] + X[c * 3 + k]); }
    for (let i = 0; i < L; i++) {
      const r = surf.nearest(nx[i * 3], nx[i * 3 + 1], nx[i * 3 + 2]);
      if (!inRegion(poly, r.x, r.y, o.margen)) continue; // el suavizado no saca ningún vértice del contorno + margen
      X[loop[i] * 3] = r.x; X[loop[i] * 3 + 1] = r.y; X[loop[i] * 3 + 2] = r.z;
    }
  }
  return { X, Xd, s, F, m, old: cm.old, loop };
}

/* =================================================================== principal */

/**
 * Completa el relieve del rostro. input: { positions, faces } en cualquier unidad (la app usa metros).
 * Devuelve el rostro (solo la cara) en el mismo sistema de coordenadas, su similitud por vértice, el
 * molde ajustado antes de la fusión y las métricas. estado = 'calidad_insuficiente' si menos del 70 %
 * de los puntos de la captura queda cerca de un vértice anclado.
 */
export function completarRelieve(input, opciones = {}, onProgress = () => {}) {
  const o = { ...RELIEVE_DEFAULTS, ...opciones }; const tiempos = {}; const avisos = []; const T0 = now();
  let t = now(); const lap = (k) => { tiempos[k] = +((now() - t) / 1000).toFixed(3); t = now(); };
  const W = weld(input.positions, input.faces); const { n } = W; const Fc = W.faces;
  if (n < 30 || Fc.length < 90) throw codedError('FEW_VERTICES', 'La captura tiene muy pocos vértices para ajustar el molde.');
  const E = uniqueEdges(Fc, n); const { loops } = borderLoops(W.positions, Fc, n, E);
  if (!loops.length) throw codedError('NO_BORDER', 'La captura no tiene borde: no parece una máscara facial.');
  // 1) Orientación y escala.
  const marco = localFrame(W.positions, Fc, n, loops[0].vertices, o.arriba);
  const Vl = toLocal(W.positions, marco);
  // Lo medido: con input.confianza (por vértice), solo los triángulos de confianza suficiente. El resto
  // (lo que la reconstrucción estimó) cuenta como hueco: lo rellenan el reflejo o el molde.
  let Ft = Fc; let confUsada = false;
  if (input.confianza) {
    const cw = new Float64Array(n).fill(Infinity); for (let i = 0; i < W.map.length; i++) cw[W.map[i]] = Math.min(cw[W.map[i]], input.confianza[i]);
    const T = trustedFaces(Fc, cw, o.confMin);
    if (T.length >= o.confMinArea * Fc.length) { Ft = T; confUsada = true; } else avisos.push(`Solo el ${Math.round((100 * T.length) / Fc.length)} % de la captura tiene confianza suficiente: se usa entera.`);
  }
  const tLoops = Ft === Fc ? loops : borderLoops(Vl, Ft, n).loops;
  const cap = captureTarget(Vl, Ft, n, tLoops); cap.ancho = marco.ancho;
  if (cap.flipped) avisos.push('Las normales de la captura apuntaban hacia adentro: se invirtieron.');
  // 2) Contorno exterior y huecos interiores.
  const contour = loops[0].vertices; const poly = new Float64Array(contour.length * 2);
  contour.forEach((v, i) => { poly[i * 2] = Vl[v * 3]; poly[i * 2 + 1] = Vl[v * 3 + 1]; });
  const huecos = loops.length - 1;
  // 2b) Plano de simetría y la captura reflejada.
  let mir = null; let plano = null;
  if (o.simetria) {
    // Con las normales al revés, las dos de cada pareja también lo están: la comparación sigue valiendo.
    plano = fitSymmetryPlane(Vl, Ft, { asimetriaMax: o.asimetriaMax });
    if (plano.usable) {
      const R = reflectMesh(Vl, cap.F, plano);
      mir = captureTarget(R.positions, R.faces, n, borderLoops(R.positions, R.faces, n).loops);
    } else avisos.push(`No se usó la simetría: ${plano.motivo}.`);
  }
  lap('preparacion'); onProgress('molde', 0);
  // 3) Molde denso recortado al rostro.
  const mold = o.plantilla ? templateMold(o.plantilla, Vl, poly, o) : ellipsoidMold(Vl, poly, o);
  lap('molde'); onProgress('rigido', 0);
  // 4) Alineación rígida con escala.
  const rig = rigidICP(mold.positions, mold.faces, cap, o);
  lap('rigido');
  // 5–6) Moldeado no rígido por etapas, con memoria del molde.
  const nm = rig.V.length / 3; const inside = new Uint8Array(nm);
  for (let i = 0; i < nm; i++) inside[i] = insidePolygon(poly, rig.V[i * 3], rig.V[i * 3 + 1]) ? 1 : 0;
  const nr = nonrigidICP(rig.V, mold.faces, cap, o, inside, (fila, k) => onProgress('ajuste', k / o.alfas.length, fila), mir);
  lap('noRigido'); onProgress('fusion', 0);
  // 7) Fusión con el relieve real (anclados: s ≥ umbral) y, donde no lo hay, con el reflejo.
  const S = similarityOf(nr.Vd, mold.faces, cap, o);
  const M = mir ? mirrorField(nr.Vd, mold.faces, cap, mir, o, inside, nr.adj, S) : null;
  const fu = fuse(nr.Vd, nm, nr.adj, S, o, M, inside);
  // 8) Recorte al contorno + margen y borde limpio.
  let cr = cropToFace(fu.Vf, nr.Vd, mold.faces, nm, S.w, poly, o);
  let chk = checkDisk(cr.X, cr.F, cr.m, cr.Xd); let unsnapped = 0;
  for (let round = 0; round < 6 && chk.ok === false && (chk.flipped > 0 || chk.degenerate > 0); round++) {
    // Triángulos volteados o aplastados (dos vértices pegados al mismo punto de la captura) al pegar el
    // molde a la captura: esos vértices vuelven a la forma del molde.
    const bad = new Uint8Array(cr.m); const c3 = [0, 0, 0]; const d3 = [0, 0, 0];
    for (let q = 0; q < cr.F.length / 3; q++) {
      const [a, b, c] = [cr.F[q * 3], cr.F[q * 3 + 1], cr.F[q * 3 + 2]];
      const la = normalOf(cr.X, a, b, c, c3); normalOf(cr.Xd, a, b, c, d3);
      if (la < 1e-14 || c3[0] * d3[0] + c3[1] * d3[1] + c3[2] * d3[2] <= 0) { bad[a] = bad[b] = bad[c] = 1; }
    }
    for (let i = 0; i < cr.m; i++) if (bad[i]) { for (let k = 0; k < 3; k++) cr.X[i * 3 + k] = cr.Xd[i * 3 + k]; unsnapped++; }
    chk = checkDisk(cr.X, cr.F, cr.m, cr.Xd);
  }
  if (!chk.ok) throw codedError('NOT_DISK', `El rostro no quedó como un disco válido (bordes: ${chk.loops}, Euler: ${chk.euler}, no-manifold: ${chk.nonManifoldEdges + chk.nonManifoldVerts}, volteados: ${chk.flipped}, aplastados: ${chk.degenerate}, inconsistentes: ${chk.inconsistent}, piezas: ${chk.components}).`);
  let outside = 0; for (const v of cr.loop) if (!inRegion(poly, cr.X[v * 3], cr.X[v * 3 + 1], o.margen + 1e-3)) outside++;
  lap('fusion'); onProgress('control', 0);
  // 9) Control final: puntos de la captura con un vértice anclado a menos de controlRadio.
  const anchoredIds = []; for (let i = 0; i < cr.m; i++) if (cr.s[i] >= o.umbral) anchoredIds.push(i);
  const smp = sampleSurface(Vl, cap.F, o.muestrasControl, 11); let near = 0; // solo la superficie medida
  if (anchoredIds.length) {
    const tree = pointTree(cr.X, Int32Array.from(anchoredIds));
    for (let q = 0; q < smp.tri.length; q++) if (tree.nearest(smp.P[q * 3], smp.P[q * 3 + 1], smp.P[q * 3 + 2], o.controlRadio * o.controlRadio)) near++;
  }
  const control = near / smp.tri.length;
  const estado = control >= o.controlMin ? 'ok' : 'calidad_insuficiente';
  lap('control');
  // Área rellenada: triángulos con algún vértice sin anclar.
  const espejo = Uint8Array.from(cr.old, (v) => fu.espejo[v]); let nEsp = 0; for (const e of espejo) nEsp += e;
  let aT = 0; let aF = 0; let aE = 0; const c3 = [0, 0, 0];
  for (let q = 0; q < cr.F.length / 3; q++) {
    const [a, b, c] = [cr.F[q * 3], cr.F[q * 3 + 1], cr.F[q * 3 + 2]]; const ar = 0.5 * normalOf(cr.X, a, b, c, c3); aT += ar;
    if (cr.s[a] < o.umbral || cr.s[b] < o.umbral || cr.s[c] < o.umbral) {
      aF += ar;
      // Rellenado con el reflejo: sus tres vértices son medidos o espejo, y alguno es espejo.
      const ok = (v) => cr.s[v] >= o.umbral || espejo[v]; if (ok(a) && ok(b) && ok(c)) aE += ar;
    }
  }
  let inAnch = 0; let inTot = 0; for (let i = 0; i < cr.m; i++) if (insidePolygon(poly, cr.X[i * 3], cr.X[i * 3 + 1])) { inTot++; if (cr.s[i] >= o.umbral) inAnch++; }
  const positions = toWorld(cr.X, marco);
  const normals = rotateDirs(vertexNormals(cr.X, cr.F), marco);
  const metricas = {
    estado, etapas: nr.etapas,
    rigido: { escala: rig.escala, iteraciones: rig.iteraciones }, solver: nr.solver,
    captura: { vertices: n, triangulos: Fc.length / 3, huecos_interiores: huecos, normales_invertidas: cap.flipped, ancho: marco.ancho },
    molde: { tipo: o.plantilla ? 'plantilla' : 'elipsoide', vertices: nm, espaciado: mold.spacing },
    resultado: { vertices: cr.m, triangulos: cr.F.length / 3, borde_vertices: cr.loop.length, fuera_del_margen: outside, despegados_por_volteo: unsnapped },
    pct_anclados_contorno: inTot ? inAnch / inTot : 0, pct_anclados: anchoredIds.length / cr.m,
    control: { fraccion: control, radio: o.controlRadio, minimo: o.controlMin },
    area_rellenada: aT ? aF / aT : 0,
    simetria: {
      usada: !!mir, motivo: plano && !plano.usable ? plano.motivo : (o.simetria ? null : 'desactivada'),
      asimetria_pct_ancho: plano ? +(100 * plano.asimetria).toFixed(2) : null, parejas: plano ? +plano.parejas.toFixed(3) : null,
      giro_grados: plano ? +plano.giro.toFixed(1) : null,
      pct_espejo: nEsp / cr.m, area_espejo: aT ? aE / aT : 0,
      confianza: input.confianza ? { usada: confUsada, minimo: o.confMin, caras_medidas: Ft.length / Fc.length } : null,
    },
    tiempos: { ...tiempos, total: +((now() - T0) / 1000).toFixed(3) },
  };
  onProgress('listo', 1);
  const out = {
    estado, positions, faces: cr.F, normals, similitud: Float32Array.from(cr.s),
    // Vértices que tomaron el relieve medido en la fusión (con fusion 'similitud' coincide con s ≥ umbral).
    anclados: Uint8Array.from(cr.old, (v) => fu.anchored[v]),
    // Vértices que tomaron el reflejo de la otra mitad (no cuentan como medidos en ningún control).
    espejo,
    // Plano de simetría en coordenadas de la captura (null si no se usó), para la textura.
    simetria: mir ? { plano: planeEnMundo(plano, marco), planoLocal: { n: plano.n, d: plano.d }, asimetria: plano.asimetria } : null,
    molde: { positions: toWorld(nr.Vd, marco), faces: mold.faces },
    marco, local: { positions: cr.X, contorno: poly }, metricas, avisos,
  };
  // Solo para comparar con los scripts de referencia: los pasos intermedios en el marco local.
  if (o.diagnostico) out.diagnostico = { capturaLocal: Vl, capturaCaras: Fc, moldeInicial: mold.positions, moldeRigido: rig.V, moldeAjustado: nr.Vd, dentro: inside, similitudMolde: S.w, validosMolde: S.valid, distMolde: S.d, cosMolde: S.cos, sigma: S.sigma, paso: cap.paso };
  return out;
}

function normalOf(X, a, b, c, out) {
  const ux = X[b * 3] - X[a * 3]; const uy = X[b * 3 + 1] - X[a * 3 + 1]; const uz = X[b * 3 + 2] - X[a * 3 + 2];
  const vx = X[c * 3] - X[a * 3]; const vy = X[c * 3 + 1] - X[a * 3 + 1]; const vz = X[c * 3 + 2] - X[a * 3 + 2];
  out[0] = uy * vz - uz * vy; out[1] = uz * vx - ux * vz; out[2] = ux * vy - uy * vx; return Math.hypot(out[0], out[1], out[2]);
}
