/**
 * FaceOverlay — completado-simetria.js
 * Simetría densa para el completado del rostro: donde falta un dato y el lado contrario sí se midió,
 * se usa el reflejo de la propia cara en vez de la cara promedio.
 *
 *   1. Plano de simetría: se refleja la superficie medida, se busca la pareja de cada punto en el otro
 *      lado y se reajusta el plano con las parejas (el plano pasa por el punto medio de cada pareja y
 *      su normal sigue la dirección que las une). Se repite hasta que no cambia.
 *   2. Asimetría: mediana de la distancia entre cada punto reflejado y su pareja. Si es grande (gesto,
 *      cabeza ladeada, pelo de un lado), no se usa la simetría.
 *   3. Corrección del borde: ninguna cara es simétrica del todo, así que en el borde del hueco el reflejo
 *      no coincide con lo medido. La diferencia «medido − reflejo» se reparte hacia el interior del
 *      hueco por difusión armónica y se suma al reflejo: en el borde coincide con lo medido y hacia el
 *      centro manda la forma del otro lado. Lo mismo se hace con el color.
 *
 * Todo en el marco local del relieve (x derecha, y arriba, z frente; ancho de la cara = 1), salvo
 * planeEnMundo, que pasa el plano a las coordenadas de la captura.
 */
import { faceNormals, sampleSurface, triangleTree, segmentTree, borderLoops, uniqueEdges, meanEdgeLength, harmonicFill } from './completado-malla.js';

export const SIMETRIA_DEFAULTS = Object.freeze({
  muestras: 4000,       // puntos de la superficie medida para ajustar el plano
  iteraciones: 40,
  cosPareja: 0.7,       // las normales de una pareja (una reflejada) deben coincidir a menos de ~45°
  rechazo: 3,           // una pareja vale si su distancia es < rechazo × la mediana (y < 0,05 anchos)
  asimetriaMax: 0.015,  // mediana de la distancia entre parejas, en anchos de cara (≈ 2 mm con 15 cm; una captura real da ~0,4 %)
  parejasMin: 0.25,     // fracción mínima de muestras con pareja: si no, hay poco de los dos lados
  giroMax: 25,          // grados entre el plano y el eje «derecha» del marco local
});

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; a[0] /= l; a[1] /= l; a[2] /= l; return a; };
/** Resuelve el sistema 3×3 A·x = b (Cramer); null si es singular. */
function solve3(A, b) {
  const det = (m) => m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
  const D = det(A); if (!(Math.abs(D) > 1e-300)) return null;
  return [0, 1, 2].map((k) => { const M = Float64Array.from(A); for (let r = 0; r < 3; r++) M[r * 3 + k] = b[r]; return det(M) / D; });
}
const median = (a) => { const s = Float64Array.from(a).sort(); const m = s.length; return m ? (m % 2 ? s[(m - 1) / 2] : 0.5 * (s[m / 2 - 1] + s[m / 2])) : NaN; };

/** Refleja un punto (o una dirección, con d = 0) en el plano n·x = d. */
export function reflectPoint(p, plano, out = [0, 0, 0]) {
  const { n, d } = plano; const s = 2 * (n[0] * p[0] + n[1] * p[1] + n[2] * p[2] - d);
  out[0] = p[0] - s * n[0]; out[1] = p[1] - s * n[1]; out[2] = p[2] - s * n[2]; return out;
}

/** Copia reflejada de una malla, con el orden de los triángulos invertido para que sus normales sigan hacia fuera. */
export function reflectMesh(V, F, plano) {
  const n = V.length / 3; const R = new Float64Array(n * 3); const p = [0, 0, 0]; const q = [0, 0, 0];
  for (let i = 0; i < n; i++) { p[0] = V[i * 3]; p[1] = V[i * 3 + 1]; p[2] = V[i * 3 + 2]; reflectPoint(p, plano, q); R[i * 3] = q[0]; R[i * 3 + 1] = q[1]; R[i * 3 + 2] = q[2]; }
  const G = new Uint32Array(F.length); for (let t = 0; t < F.length / 3; t++) { G[t * 3] = F[t * 3]; G[t * 3 + 1] = F[t * 3 + 2]; G[t * 3 + 2] = F[t * 3 + 1]; }
  return { positions: R, faces: G };
}

/** Triángulos cuyos tres vértices tienen confianza ≥ minimo (lo «medido»). Sin confianza, todos. */
export function trustedFaces(F, confianza, minimo) {
  if (!confianza) return F;
  const keep = [];
  for (let t = 0; t < F.length / 3; t++) { const a = F[t * 3]; const b = F[t * 3 + 1]; const c = F[t * 3 + 2]; if (confianza[a] >= minimo && confianza[b] >= minimo && confianza[c] >= minimo) keep.push(a, b, c); }
  return Uint32Array.from(keep);
}

/**
 * Plano de simetría de la superficie (V, F) en el marco local. Devuelve { n, d, asimetria, parejas,
 * giro, usable, motivo }. asimetria: mediana de la distancia entre cada punto reflejado y su pareja.
 */
export function fitSymmetryPlane(V, F, opciones = {}) {
  const o = { ...SIMETRIA_DEFAULTS, ...opciones };
  const nV = V.length / 3; const E = uniqueEdges(F, nV); const paso = meanEdgeLength(V, E);
  const tree = triangleTree(V, F); const Fn = faceNormals(V, F);
  const segs = []; for (const L of borderLoops(V, F, nV, E).loops) { const v = L.vertices; for (let i = 0; i < v.length; i++) segs.push(v[i], v[(i + 1) % v.length]); }
  const border = segs.length ? segmentTree(V, Int32Array.from(segs)) : null; const bMin2 = (1.5 * paso) ** 2;
  const smp = sampleSurface(V, F, o.muestras, 17); const m = smp.tri.length;
  let plano = { n: [1, 0, 0], d: 0 }; let dist = []; const q = [0, 0, 0]; const nr = [0, 0, 0]; const p = [0, 0, 0];
  for (let it = 0; it < o.iteraciones; it++) {
    const lim = it === 0 ? 0.08 : Math.min(0.05, Math.max(o.rechazo * median(dist), 2 * paso));
    // Punto a plano (Gauss-Newton): con el punto más cercano, la pareja de un punto «resbala» por la
    // superficie y la de punto a punto se queda en el plano de partida; la distancia a lo largo de la
    // normal de la pareja sí dice hacia dónde girar y mover el plano. Incógnitas: giro de la normal en
    // las dos direcciones perpendiculares (t1, t2) y cambio de d.
    const n0 = plano.n; const t1 = Math.abs(n0[1]) < 0.9 ? cross(n0, [0, 1, 0]) : cross(n0, [1, 0, 0]); norm(t1); const t2 = cross(n0, t1);
    const A = new Float64Array(9); const b = new Float64Array(3); let nP = 0; const dd = [];
    for (let s = 0; s < m; s++) {
      p[0] = smp.P[s * 3]; p[1] = smp.P[s * 3 + 1]; p[2] = smp.P[s * 3 + 2];
      reflectPoint(p, plano, q);
      const r = tree.nearest(q[0], q[1], q[2], lim * lim); if (!r) continue;
      if (border && border.nearest(r.x, r.y, r.z, bMin2)) continue;
      const t = smp.tri[s]; const fn = [Fn[t * 3], Fn[t * 3 + 1], Fn[t * 3 + 2]];
      reflectPoint(fn, { n: plano.n, d: 0 }, nr);
      const N = [Fn[r.i * 3], Fn[r.i * 3 + 1], Fn[r.i * 3 + 2]];
      if (nr[0] * N[0] + nr[1] * N[1] + nr[2] * N[2] < o.cosPareja) continue;
      const sd = dot(n0, p) - plano.d; const Nn = dot(N, n0);
      const J = [-2 * (dot(t1, p) * Nn + sd * dot(N, t1)), -2 * (dot(t2, p) * Nn + sd * dot(N, t2)), 2 * Nn];
      const e = (q[0] - r.x) * N[0] + (q[1] - r.y) * N[1] + (q[2] - r.z) * N[2];
      for (let a = 0; a < 3; a++) { b[a] -= J[a] * e; for (let c = 0; c < 3; c++) A[a * 3 + c] += J[a] * J[c]; }
      nP++; dd.push(Math.sqrt(r.d2));
    }
    dist = dd;
    if (nP < 30) break;
    for (let a = 0; a < 3; a++) A[a * 4] += 1e-6 * nP; // amortiguación pequeña
    const x = solve3(A, b); if (!x) break;
    const nn = [0, 1, 2].map((k) => n0[k] + x[0] * t1[k] + x[1] * t2[k]); const l = Math.hypot(...nn);
    const nuevo = { n: nn.map((v) => v / l), d: (plano.d + x[2]) / l };
    if (nuevo.n[0] < 0) { nuevo.n = nuevo.n.map((v) => -v); nuevo.d = -nuevo.d; }
    const cambio = Math.hypot(x[0], x[1]) + Math.abs(x[2]);
    plano = nuevo;
    if (cambio < 1e-6) break;
  }
  // Medida final con el plano ya ajustado.
  const dd = []; for (let s = 0; s < m; s++) {
    p[0] = smp.P[s * 3]; p[1] = smp.P[s * 3 + 1]; p[2] = smp.P[s * 3 + 2]; reflectPoint(p, plano, q);
    const r = tree.nearest(q[0], q[1], q[2], 0.05 * 0.05); if (!r || (border && border.nearest(r.x, r.y, r.z, bMin2))) continue;
    dd.push(Math.sqrt(r.d2));
  }
  const asimetria = median(dd); const parejas = dd.length / Math.max(1, m);
  const giro = (Math.acos(Math.min(1, Math.abs(plano.n[0]))) * 180) / Math.PI;
  let motivo = null;
  if (parejas < o.parejasMin) motivo = `solo el ${Math.round(100 * parejas)} % de la superficie medida tiene pareja en el otro lado`;
  else if (!(asimetria <= o.asimetriaMax)) motivo = `la cara es poco simétrica (diferencia mediana del ${(100 * asimetria).toFixed(1)} % del ancho)`;
  else if (giro > o.giroMax) motivo = `el plano de simetría sale girado ${Math.round(giro)}°`;
  return { n: plano.n, d: plano.d, asimetria, parejas, giro, paso, usable: !motivo, motivo };
}

/** El plano n·Y = d del marco local en coordenadas de la captura (Y = R(X − c)/ancho). */
export function planeEnMundo(plano, { c, R, ancho }) {
  const n = [0, 1, 2].map((k) => R[k] * plano.n[0] + R[3 + k] * plano.n[1] + R[6 + k] * plano.n[2]);
  return { n, d: plano.d * ancho + n[0] * c[0] + n[1] * c[1] + n[2] * c[2] };
}

/**
 * Corrección del borde: values (n × dim) es «medido − reflejo» donde known = 1. Devuelve el campo
 * repartido a todos los vértices por difusión armónica (coords: posiciones, para ordenar el sistema).
 * Sin ningún vértice conocido, devuelve ceros.
 */
export function rimCorrection(adj, n, values, dim, known, coords) {
  let any = false; for (let i = 0; i < n; i++) if (known[i]) { any = true; break; }
  if (!any) return new Float64Array(n * dim);
  const v = Float64Array.from(values); for (let i = 0; i < n; i++) if (!known[i]) for (let k = 0; k < dim; k++) v[i * dim + k] = 0;
  return harmonicFill(adj, n, v, dim, known, coords);
}
