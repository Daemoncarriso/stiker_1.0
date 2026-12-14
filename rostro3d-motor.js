/**
 * FaceOverlay — rostro3d-motor.js
 *
 * Motor de reconstrucción 3D del rostro. Es cálculo puro: no usa el DOM, la red ni librerías.
 * Se ejecuta como Web Worker de módulo (rostro3d.js) y también se puede importar.
 *
 * Idea general (estructura a partir del movimiento, especializada en caras):
 *   1. MediaPipe da 468 puntos de la cara en cada fotograma. Son los mismos puntos de la piel en
 *      todos ellos, así que hacen de correspondencias entre vistas (lo que COLMAP busca con SIFT).
 *   2. Se estima la cámara de cada fotograma y se triangula cada punto con todas las vistas,
 *      alternando ambas cosas (ajuste de haces). La profundidad que propone MediaPipe sirve de
 *      referencia suave para lo que los giros de la cabeza no llegan a determinar.
 *   3. La malla es la topología canónica de MediaPipe, subdividida. Trae su propio mapa UV, no
 *      tiene agujeros y solo cubre la cara.
 *   4. La textura se proyecta desde varios fotogramas, con control de visibilidad, igualación de
 *      luz y descarte de pelo y fondo.
 *   5. Con dos o más videos de la misma persona, cada uno se resuelve por separado y los modelos
 *      se superponen con una matriz de fusión (fuseVideos): en cada punto manda el video que
 *      mejor lo vio. Después, los fotogramas de todos votan la profundidad final (voteDepth).
 *
 * Ejes del modelo: centímetros, +X a la derecha de la imagen, +Y arriba, +Z hacia quien mira.
 * Ejes de cámara: +X derecha, +Y abajo, +Z hacia delante.
 */

import { completarRelieve } from './completado-relieve.js';
import { texturizarRostro } from './completado-texturizado.js';
import { triangleTree } from './completado-malla.js';

export const N_LM = 468; // puntos de la malla (MediaPipe añade 10 del iris, que no se usan)

/* =================================================================== regiones de la cara */

export const REGIONS = Object.freeze({
  oval: [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377,
    152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109],
  eyeR: [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246],
  eyeL: [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466],
  browR: [70, 63, 105, 66, 107, 55, 65, 52, 53, 46],
  browL: [300, 293, 334, 296, 336, 285, 295, 282, 283, 276],
  lipsOuter: [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185],
  lipsInner: [78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415, 310, 311, 312, 13, 82, 81, 80, 191],
  nose: [168, 6, 197, 195, 5, 4, 1, 19, 94, 2],
  nostrils: [98, 97, 2, 326, 327],
});

/* =================================================================== utilidades */

export function codedError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const luma = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

export function median(values) {
  if (!values.length) return 0;
  const a = Array.from(values).sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function quantile(values, q) {
  const a = Array.from(values).sort((x, y) => x - y);
  return a.length ? a[Math.round(q * (a.length - 1))] : 0;
}

/* =================================================================== malla canónica */

function* protoFields(b) {
  let i = 0;
  const varint = () => {
    let r = 0; let m = 1;
    for (;;) {
      const c = b[i++];
      r += (c & 127) * m;
      if (c < 128) return r;
      m *= 128;
    }
  };
  while (i < b.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) yield { field, wire, value: varint() };
    else if (wire === 5) { yield { field, wire, value: b.subarray(i, i + 4) }; i += 4; }
    else if (wire === 1) { yield { field, wire, value: b.subarray(i, i + 8) }; i += 8; }
    else if (wire === 2) { const n = varint(); yield { field, wire, value: b.subarray(i, i + n) }; i += n; }
    else throw codedError('MODEL_FORMAT', 'Formato interno del modelo no reconocido.');
  }
}

/** Busca un archivo sin comprimir dentro de un ZIP (face_landmarker.task es un ZIP). */
function zipEntry(bytes, test) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let e = bytes.length - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw codedError('MODEL_FORMAT', 'El modelo no es un paquete .task válido.');
  const count = dv.getUint16(e + 10, true);
  let p = dv.getUint32(e + 16, true);
  for (let k = 0; k < count; k++) {
    const method = dv.getUint16(p + 10, true);
    const size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const skip = dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = String.fromCharCode(...bytes.subarray(p + 46, p + 46 + nameLen));
    if (test(name)) {
      if (method !== 0) throw codedError('MODEL_FORMAT', 'La malla del modelo está comprimida.');
      const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
      return bytes.subarray(start, start + size);
    }
    p += 46 + nameLen + skip;
  }
  return null;
}

/**
 * Lee la malla canónica (posiciones, UV y triángulos) que viaja dentro de face_landmarker.task
 * (GeometryPipelineMetadata → canonical_mesh). Así no hace falta ningún archivo adicional.
 */
export function parseCanonicalMesh(taskBytes) {
  const meta = zipEntry(taskBytes, (n) => /geometry_pipeline_metadata/.test(n));
  if (!meta) throw codedError('MODEL_FORMAT', 'El modelo no incluye la malla canónica.');
  let mesh = null;
  for (const f of protoFields(meta)) if (f.field === 1 && f.wire === 2) mesh = f.value;
  if (!mesh) throw codedError('MODEL_FORMAT', 'El modelo no incluye la malla canónica.');
  const verts = [];
  const index = [];
  const float = (b) => new DataView(b.buffer, b.byteOffset, 4).getFloat32(0, true);
  for (const f of protoFields(mesh)) {
    if (f.field === 3) {
      if (f.wire === 5) verts.push(float(f.value));
      else for (let i = 0; i < f.value.length; i += 4) verts.push(float(f.value.subarray(i, i + 4)));
    } else if (f.field === 4) {
      if (f.wire === 0) index.push(f.value);
      else {
        let i = 0;
        while (i < f.value.length) {
          let r = 0; let m = 1; let c;
          do { c = f.value[i++]; r += (c & 127) * m; m *= 128; } while (c >= 128);
          index.push(r);
        }
      }
    }
  }
  if (verts.length !== N_LM * 5 || index.length % 3 || Math.max(...index) >= N_LM) {
    throw codedError('MODEL_FORMAT', 'La malla canónica del modelo no tiene el formato esperado.');
  }
  const positions = new Float64Array(N_LM * 3);
  const uvs = new Float32Array(N_LM * 2);
  for (let i = 0; i < N_LM; i++) {
    positions.set(verts.slice(i * 5, i * 5 + 3), i * 3);
    uvs.set(verts.slice(i * 5 + 3, i * 5 + 5), i * 2);
  }
  // glTF y las imágenes tienen v = 0 arriba: la frente (10) debe quedar por encima de la barbilla (152).
  if (uvs[10 * 2 + 1] > uvs[152 * 2 + 1]) for (let i = 0; i < N_LM; i++) uvs[i * 2 + 1] = 1 - uvs[i * 2 + 1];
  const faces = Uint32Array.from(index);
  // Orientación: caras hacia fuera en sentido antihorario.
  const nrm = vertexNormals(positions, faces);
  if (nrm[1 * 3 + 2] < 0) {
    for (let i = 0; i < faces.length; i += 3) { const a = faces[i + 1]; faces[i + 1] = faces[i + 2]; faces[i + 2] = a; }
  }
  return { positions, uvs, faces };
}

/* =================================================================== topología */

export function vertexNormals(X, F) {
  const N = new Float64Array(X.length);
  for (let i = 0; i < F.length; i += 3) {
    const a = F[i] * 3; const b = F[i + 1] * 3; const c = F[i + 2] * 3;
    const ux = X[b] - X[a]; const uy = X[b + 1] - X[a + 1]; const uz = X[b + 2] - X[a + 2];
    const vx = X[c] - X[a]; const vy = X[c + 1] - X[a + 1]; const vz = X[c + 2] - X[a + 2];
    const nx = uy * vz - uz * vy; const ny = uz * vx - ux * vz; const nz = ux * vy - uy * vx;
    for (const k of [a, b, c]) { N[k] += nx; N[k + 1] += ny; N[k + 2] += nz; }
  }
  for (let i = 0; i < N.length; i += 3) {
    const l = Math.hypot(N[i], N[i + 1], N[i + 2]) || 1;
    N[i] /= l; N[i + 1] /= l; N[i + 2] /= l;
  }
  return N;
}

/** Tangentes (xyz + signo) que siguen la dirección +U del mapa, como pide glTF para el relieve. */
export function vertexTangents(X, N, U, F) {
  const n = X.length / 3; const T = new Float64Array(n * 3); const B = new Float64Array(n * 3);
  for (let i = 0; i < F.length; i += 3) {
    const [a, b, c] = [F[i], F[i + 1], F[i + 2]];
    const u1 = U[b * 2] - U[a * 2]; const v1 = U[b * 2 + 1] - U[a * 2 + 1]; const u2 = U[c * 2] - U[a * 2]; const v2 = U[c * 2 + 1] - U[a * 2 + 1];
    const det = u1 * v2 - u2 * v1; if (Math.abs(det) < 1e-12) continue;
    for (let k = 0; k < 3; k++) {
      const p = X[b * 3 + k] - X[a * 3 + k]; const q = X[c * 3 + k] - X[a * 3 + k]; const s = Math.sign(det);
      const t = s * (p * v2 - q * v1); const w = -s * (q * u1 - p * u2); // w: hacia arriba de la imagen (−V)
      for (const i2 of [a, b, c]) { T[i2 * 3 + k] += t; B[i2 * 3 + k] += w; }
    }
  }
  const out = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const m = [N[i * 3], N[i * 3 + 1], N[i * 3 + 2]]; let t = [T[i * 3], T[i * 3 + 1], T[i * 3 + 2]];
    const d = m[0] * t[0] + m[1] * t[1] + m[2] * t[2]; t = t.map((v, k) => v - d * m[k]);
    let l = Math.hypot(...t);
    if (!(l > 1e-9)) { t = Math.abs(m[0]) < 0.9 ? [1 - m[0] * m[0], -m[0] * m[1], -m[0] * m[2]] : [-m[1] * m[0], 1 - m[1] * m[1], -m[1] * m[2]]; l = Math.hypot(...t); }
    t = t.map((v) => v / l);
    const c = [m[1] * t[2] - m[2] * t[1], m[2] * t[0] - m[0] * t[2], m[0] * t[1] - m[1] * t[0]];
    out.set([...t, c[0] * B[i * 3] + c[1] * B[i * 3 + 1] + c[2] * B[i * 3 + 2] < 0 ? -1 : 1], i * 4);
  }
  return out;
}

function neighborsOf(F, n) {
  const sets = Array.from({ length: n }, () => new Set());
  for (let i = 0; i < F.length; i += 3) {
    const [a, b, c] = [F[i], F[i + 1], F[i + 2]];
    sets[a].add(b).add(c); sets[b].add(a).add(c); sets[c].add(a).add(b);
  }
  return sets.map((s) => Array.from(s));
}

/** Un nivel de subdivisión 1→4. Guarda, por vértice nuevo, de qué vértices sale. */
function subdivideLevel(F, n) {
  const edges = new Map();
  const list = [];
  const edge = (a, b, opp) => {
    const key = a < b ? a * n + b : b * n + a;
    let e = edges.get(key);
    if (!e) { e = { a: Math.min(a, b), b: Math.max(a, b), opp: [], id: n + list.length }; edges.set(key, e); list.push(e); }
    e.opp.push(opp);
    return e.id;
  };
  const out = new Uint32Array(F.length * 4);
  for (let i = 0, o = 0; i < F.length; i += 3) {
    const [a, b, c] = [F[i], F[i + 1], F[i + 2]];
    const ab = edge(a, b, c); const bc = edge(b, c, a); const ca = edge(c, a, b);
    out.set([a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca], o);
    o += 12;
  }
  const border = new Map(); // vértice de borde → vecinos a lo largo del borde
  for (const e of list) {
    if (e.opp.length !== 1) continue;
    for (const [v, w] of [[e.a, e.b], [e.b, e.a]]) { if (!border.has(v)) border.set(v, []); border.get(v).push(w); }
  }
  return { n, edges: list, border, neighbors: neighborsOf(F, n), faces: out, total: n + list.length };
}

function loopEven(L, X) {
  const Y = new Float64Array(X.length);
  for (let v = 0; v < L.n; v++) {
    const b = L.border.get(v);
    const nb = b && b.length === 2 ? b : L.neighbors[v];
    const k = nb.length;
    const w = b && b.length === 2 ? 1 / 8 : (k === 3 ? 3 / 16 : 3 / (8 * k));
    for (let c = 0; c < 3; c++) {
      let s = 0;
      for (const u of nb) s += X[u * 3 + c];
      Y[v * 3 + c] = X[v * 3 + c] * (1 - w * k) + s * w;
    }
  }
  return Y;
}

export class Subdivider {
  constructor(faces, n, levels = 2) {
    this.levels = [];
    let F = faces;
    let count = n;
    for (let i = 0; i < levels; i++) {
      const L = subdivideLevel(F, count);
      this.levels.push(L);
      F = L.faces;
      count = L.total;
    }
    this.faces = F;
    this.count = count;
  }

  /** Interpolación lineal (UV, pesos, colores…). from: nivel del que parten los datos. */
  linear(A, dim, from = 0) {
    let cur = A;
    for (const L of this.levels.slice(from)) {
      const out = new Float64Array(L.total * dim);
      out.set(cur.subarray ? cur.subarray(0, L.n * dim) : cur);
      for (const e of L.edges) for (let c = 0; c < dim; c++) out[e.id * dim + c] = (cur[e.a * dim + c] + cur[e.b * dim + c]) / 2;
      cur = out;
    }
    return cur;
  }

  /**
   * Superficie suave (subdivisión de Loop). Se precorrige la malla de control para que la
   * superficie pase por los puntos medidos y la nariz no encoja.
   */
  smooth(X) {
    let cur = Float64Array.from(X);
    for (const L of this.levels) {
      const ctl = Float64Array.from(cur);
      for (let it = 0; it < 3; it++) {
        const S = loopEven(L, ctl);
        for (let i = 0; i < ctl.length; i++) ctl[i] += 0.8 * (cur[i] - S[i]);
      }
      const out = new Float64Array(L.total * 3);
      out.set(loopEven(L, ctl));
      for (const e of L.edges) {
        for (let c = 0; c < 3; c++) {
          const ab = ctl[e.a * 3 + c] + ctl[e.b * 3 + c];
          out[e.id * 3 + c] = e.opp.length === 2
            ? ab * 3 / 8 + (ctl[e.opp[0] * 3 + c] + ctl[e.opp[1] * 3 + c]) / 8
            : ab / 2;
        }
      }
      cur = out;
    }
    return cur;
  }
}

/* =================================================================== álgebra */

function solveLinear(A, b, n) {
  const M = Float64Array.from(A);
  const x = Float64Array.from(b);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r * n + c]) > Math.abs(M[p * n + c])) p = r;
    if (Math.abs(M[p * n + c]) < 1e-14) return null;
    if (p !== c) {
      for (let k = 0; k < n; k++) { const t = M[c * n + k]; M[c * n + k] = M[p * n + k]; M[p * n + k] = t; }
      const t = x[c]; x[c] = x[p]; x[p] = t;
    }
    for (let r = c + 1; r < n; r++) {
      const f = M[r * n + c] / M[c * n + c];
      if (!f) continue;
      for (let k = c; k < n; k++) M[r * n + k] -= f * M[c * n + k];
      x[r] -= f * x[c];
    }
  }
  for (let r = n - 1; r >= 0; r--) {
    for (let k = r + 1; k < n; k++) x[r] -= M[r * n + k] * x[k];
    x[r] /= M[r * n + r];
  }
  return x;
}

/** Vector propio del mayor valor propio de una matriz simétrica 4×4 (Jacobi). */
function topEigen4(S) {
  const A = S.map((r) => r.slice());
  const V = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  for (let sweep = 0; sweep < 30; sweep++) {
    let off = 0;
    for (let p = 0; p < 3; p++) {
      for (let q = p + 1; q < 4; q++) {
        off += A[p][q] ** 2;
        if (Math.abs(A[p][q]) < 1e-300) continue;
        const th = (A[q][q] - A[p][p]) / (2 * A[p][q]);
        const t = (th >= 0 ? 1 : -1) / (Math.abs(th) + Math.sqrt(th * th + 1));
        const c = 1 / Math.sqrt(t * t + 1); const s = t * c;
        for (let k = 0; k < 4; k++) { const a = A[k][p]; const b = A[k][q]; A[k][p] = c * a - s * b; A[k][q] = s * a + c * b; }
        for (let k = 0; k < 4; k++) { const a = A[p][k]; const b = A[q][k]; A[p][k] = c * a - s * b; A[q][k] = s * a + c * b; }
        for (let k = 0; k < 4; k++) { const a = V[k][p]; const b = V[k][q]; V[k][p] = c * a - s * b; V[k][q] = s * a + c * b; }
      }
    }
    if (off < 1e-20) break;
  }
  let best = 0;
  for (let i = 1; i < 4; i++) if (A[i][i] > A[best][best]) best = i;
  return V.map((r) => r[best]);
}

/** Semejanza B ≈ s·R·A + t por mínimos cuadrados ponderados (Horn). */
export function similarity(A, B, w, n = N_LM) {
  let sw = 0; const ca = [0, 0, 0]; const cb = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const wi = w ? w[i] : 1; sw += wi;
    for (let c = 0; c < 3; c++) { ca[c] += wi * A[i * 3 + c]; cb[c] += wi * B[i * 3 + c]; }
  }
  for (let c = 0; c < 3; c++) { ca[c] /= sw; cb[c] /= sw; }
  const H = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  let va = 0;
  for (let i = 0; i < n; i++) {
    const wi = w ? w[i] : 1;
    const a = [A[i * 3] - ca[0], A[i * 3 + 1] - ca[1], A[i * 3 + 2] - ca[2]];
    const b = [B[i * 3] - cb[0], B[i * 3 + 1] - cb[1], B[i * 3 + 2] - cb[2]];
    va += wi * (a[0] ** 2 + a[1] ** 2 + a[2] ** 2);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) H[r][c] += wi * a[r] * b[c];
  }
  const [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz]] = H;
  const q = topEigen4([
    [xx + yy + zz, yz - zy, zx - xz, xy - yx],
    [yz - zy, xx - yy - zz, xy + yx, zx + xz],
    [zx - xz, xy + yx, yy - xx - zz, yz + zy],
    [xy - yx, zx + xz, yz + zy, zz - xx - yy],
  ]);
  const l = Math.hypot(...q);
  const [a, b, c, d] = q.map((v) => v / l);
  const R = [
    a * a + b * b - c * c - d * d, 2 * (b * c - a * d), 2 * (b * d + a * c),
    2 * (b * c + a * d), a * a - b * b + c * c - d * d, 2 * (c * d - a * b),
    2 * (b * d - a * c), 2 * (c * d + a * b), a * a - b * b - c * c + d * d];
  let num = 0;
  for (let r = 0; r < 3; r++) for (let k = 0; k < 3; k++) num += R[r * 3 + k] * H[k][r];
  const s = num / va;
  const t = [0, 1, 2].map((r) => cb[r] - s * (R[r * 3] * ca[0] + R[r * 3 + 1] * ca[1] + R[r * 3 + 2] * ca[2]));
  return { s, R, t };
}

function expRot(w) {
  const th = Math.hypot(...w);
  if (th < 1e-12) return [1, -w[2], w[1], w[2], 1, -w[0], -w[1], w[0], 1];
  const [x, y, z] = w.map((v) => v / th);
  const c = Math.cos(th); const s = Math.sin(th); const k = 1 - c;
  return [c + x * x * k, x * y * k - z * s, x * z * k + y * s,
    y * x * k + z * s, c + y * y * k, y * z * k - x * s,
    z * x * k - y * s, z * y * k + x * s, c + z * z * k];
}

function mul3(A, B) {
  const C = new Array(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) C[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
  return C;
}

/* =================================================================== cámaras */

/** Giro aproximado de la cabeza en grados (0, 0 = mirando a la cámara). */
export function headAngles(R) {
  const [dx, dy, dz] = [R[2], R[5], R[8]]; // hacia dónde apunta la nariz, en ejes de cámara
  return {
    yaw: Math.atan2(dx, -dz) * 180 / Math.PI,
    pitch: Math.asin(clamp(-dy, -1, 1)) * 180 / Math.PI,
    roll: Math.atan2(R[3], R[0]) * 180 / Math.PI,
  };
}

/** Landmarks normalizados → puntos en píxeles (z con la misma escala que x). */
export function landmarksToPixels(lm, W, H) {
  const P = new Float64Array(N_LM * 3);
  for (let i = 0; i < N_LM; i++) { P[i * 3] = lm[i * 3] * W; P[i * 3 + 1] = lm[i * 3 + 1] * H; P[i * 3 + 2] = lm[i * 3 + 2] * W; }
  return P;
}

function initialPose(X, P, cam) {
  const { s, R, t } = similarity(X, P);
  const Z = cam.f / s;
  return { R, t: [(t[0] - cam.cx) * Z / cam.f, (t[1] - cam.cy) * Z / cam.f, Z] };
}

function project(X, i, pose, cam) {
  const { R, t } = pose;
  const x = X[i * 3]; const y = X[i * 3 + 1]; const z = X[i * 3 + 2];
  const Z = R[6] * x + R[7] * y + R[8] * z + t[2];
  return [cam.f * (R[0] * x + R[1] * y + R[2] * z + t[0]) / Z + cam.cx,
    cam.f * (R[3] * x + R[4] * y + R[5] * z + t[1]) / Z + cam.cy, Z];
}

/** Ajusta la pose de la cámara minimizando el error de reproyección (Gauss-Newton, robusto). */
function refinePose(X, P, w, pose, cam, sigma, iters = 8) {
  let { R, t } = pose;
  for (let it = 0; it < iters; it++) {
    const A = new Float64Array(36); const b = new Float64Array(6);
    for (let i = 0; i < N_LM; i++) {
      if (w[i] <= 0) continue;
      const x = X[i * 3]; const y = X[i * 3 + 1]; const z = X[i * 3 + 2];
      const rx = R[0] * x + R[1] * y + R[2] * z; const ry = R[3] * x + R[4] * y + R[5] * z; const rz = R[6] * x + R[7] * y + R[8] * z;
      const Xc = rx + t[0]; const Yc = ry + t[1]; const Zc = rz + t[2];
      const iz = 1 / Zc; const fz = cam.f * iz;
      const eu = P[i * 3] - (fz * Xc + cam.cx); const ev = P[i * 3 + 1] - (fz * Yc + cam.cy);
      const e = Math.hypot(eu, ev) / sigma;
      const wi = w[i] * (e > 2 ? 2 / e : 1);
      const du = [fz, 0, -fz * Xc * iz]; const dv = [0, fz, -fz * Yc * iz];
      // d(punto)/d(rotación) = −[R·X]×
      const ju = [du[2] * ry - du[1] * rz, du[0] * rz - du[2] * rx, du[1] * rx - du[0] * ry, ...du];
      const jv = [dv[2] * ry - dv[1] * rz, dv[0] * rz - dv[2] * rx, dv[1] * rx - dv[0] * ry, ...dv];
      for (let r = 0; r < 6; r++) {
        b[r] += wi * (ju[r] * eu + jv[r] * ev);
        for (let c = r; c < 6; c++) A[r * 6 + c] += wi * (ju[r] * ju[c] + jv[r] * jv[c]);
      }
    }
    for (let r = 0; r < 6; r++) { for (let c = 0; c < r; c++) A[r * 6 + c] = A[c * 6 + r]; A[r * 7] *= 1 + 1e-6; }
    const d = solveLinear(A, b, 6);
    if (!d) break;
    R = mul3(expRot([d[0], d[1], d[2]]), R);
    t = [t[0] + d[3], t[1] + d[4], t[2] + d[5]];
    if (Math.hypot(d[0], d[1], d[2]) < 1e-6) break;
  }
  return { R, t };
}

/** Coseno entre la normal de cada vértice y la dirección hacia la cámara. */
function facing(X, N, pose) {
  const { R, t } = pose;
  const C = [0, 1, 2].map((c) => -(R[c] * t[0] + R[3 + c] * t[1] + R[6 + c] * t[2]));
  const out = new Float64Array(X.length / 3);
  for (let i = 0; i < out.length; i++) {
    const d = [C[0] - X[i * 3], C[1] - X[i * 3 + 1], C[2] - X[i * 3 + 2]];
    out[i] = (N[i * 3] * d[0] + N[i * 3 + 1] * d[1] + N[i * 3 + 2] * d[2]) / Math.hypot(...d);
  }
  return out;
}

/** Autovalor más pequeño de una matriz simétrica 3×3 (fórmula trigonométrica). */
function minEigen3(A) {
  const a = A[0]; const b = A[1]; const c = A[2]; const d = A[4]; const e = A[5]; const f = A[8];
  const p1 = b * b + c * c + e * e; const q = (a + d + f) / 3;
  if (p1 < 1e-18) return Math.min(a, d, f);
  const p = Math.sqrt(((a - q) ** 2 + (d - q) ** 2 + (f - q) ** 2 + 2 * p1) / 6);
  const B = [(a - q) / p, b / p, c / p, (d - q) / p, e / p, (f - q) / p];
  const det = B[0] * (B[3] * B[5] - B[4] * B[4]) - B[1] * (B[1] * B[5] - B[4] * B[2]) + B[2] * (B[1] * B[4] - B[3] * B[2]);
  return q + 2 * p * Math.cos(Math.acos(clamp(det / 2, -1, 1)) / 3 + 2 * Math.PI / 3);
}

/**
 * Cuánto fijan las cámaras de un video cada punto en su dirección más débil: 0 si el punto sale de
 * la cara promedio (por ejemplo, la profundidad cuando la cabeza no gira), 1 si queda bien medido.
 */
export function rayConfidence(info, trust = null) {
  const lp = RAY_FULL / 0.45 ** 2;
  return Float64Array.from({ length: N_LM }, (_, i) => { const l = Math.max(0, minEigen3(info.subarray(i * 9, i * 9 + 9))); return (l / (l + lp)) * (trust ? trust[i] : 1); });
}
const RAY_FULL = 4; // información que cuenta como «bien medido», en veces la de la cara promedio

/* =================================================================== análisis y selección */

const dist3 = (P, a, b) => Math.hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2]);

/** Medidas de expresión a partir de los puntos (independientes del tamaño de la cara). */
export function expressionOf(P) {
  const size = dist3(P, 10, 152) || 1;
  const eye = (a, b, c, d, l, r) => (dist3(P, a, b) + dist3(P, c, d)) / (2 * (dist3(P, l, r) || 1));
  return {
    mouthOpen: dist3(P, 13, 14) / size,
    mouthWidth: dist3(P, 61, 291) / (dist3(P, 33, 263) || 1),
    eyes: (eye(160, 144, 158, 153, 33, 133) + eye(385, 380, 387, 373, 362, 263)) / 2,
  };
}

/**
 * Nitidez de la cara: varianza del laplaciano sobre luminancia de tamaño fijo, dividida por el
 * contraste para que no dependa de la iluminación.
 */
export function sharpnessOf(rgba, w, h) {
  const Y = new Float32Array(w * h);
  let m = 0;
  for (let i = 0; i < Y.length; i++) { Y[i] = luma(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]); m += Y[i]; }
  m /= Y.length;
  let va = 0; let s = 0; let s2 = 0; let n = 0;
  for (let i = 0; i < Y.length; i++) va += (Y[i] - m) ** 2;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const l = 4 * Y[i] - Y[i - 1] - Y[i + 1] - Y[i - w] - Y[i + w];
      s += l; s2 += l * l; n++;
    }
  }
  return (s2 / n - (s / n) ** 2) / (va / Y.length + 25);
}

/** Miniatura en gris 16×16 para reconocer fotogramas repetidos. */
export function thumbOf(rgba, w, h, S = 16) {
  const out = new Float32Array(S * S); const cnt = new Float32Array(S * S);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const k = Math.floor(y * S / h) * S + Math.floor(x * S / w);
      const i = (y * w + x) * 4;
      out[k] += luma(rgba[i], rgba[i + 1], rgba[i + 2]); cnt[k]++;
    }
  }
  for (let k = 0; k < out.length; k++) out[k] /= cnt[k] || 1;
  return out;
}

/**
 * Descarta fotogramas malos, elige el segmento de mejor calidad y, dentro de él, los fotogramas
 * para la geometría y para la textura.
 * frames: [{ t, found, faces, box, lm, W, H, sharp, thumb }]
 */
export function selectFrames(frames, canonical, { maxGeometry = 20, maxTexture = 8 } = {}) {
  const counts = { analyzed: frames.length, no_face: 0, blurry: 0, duplicate: 0, too_small: 0, valid: 0 };
  let cand = [];
  for (const f of frames) {
    if (!f.found) { counts.no_face++; continue; }
    if ((f.box[2] - f.box[0]) * f.W < 70) { counts.too_small++; continue; }
    const P = landmarksToPixels(f.lm, f.W, f.H);
    cand.push({ ...f, P, ...headAngles(similarity(canonical.positions, P).R), ...expressionOf(P) });
  }
  if (cand.length) {
    const ref = quantile(cand.map((f) => f.sharp), 0.75);
    cand = cand.filter((f) => { const ok = f.sharp >= 0.3 * ref; if (!ok) counts.blurry++; return ok; });
    let last = null;
    cand = cand.filter((f) => {
      if (last) {
        let d = 0;
        for (let i = 0; i < f.thumb.length; i++) d += Math.abs(f.thumb[i] - last.thumb[i]);
        const turn = Math.hypot(f.yaw - last.yaw, f.pitch - last.pitch);
        if (d / f.thumb.length < 0.6 && turn < 0.5) { counts.duplicate++; return false; }
      }
      last = f;
      return true;
    });
    // Calidad: nitidez, expresión neutra, tamaño y cara completa dentro del cuadro.
    const eyes = median(cand.map((f) => f.eyes));
    const mw = median(cand.map((f) => f.mouthWidth));
    const size = Math.max(...cand.map((f) => (f.box[3] - f.box[1]) * f.H));
    for (const f of cand) {
      const closed = smoothstep(0.55, 0.85, f.eyes / (eyes || 1));
      const open = 1 - smoothstep(0.02, 0.10, f.mouthOpen);
      const smile = 1 - 0.6 * smoothstep(0.06, 0.22, Math.abs(f.mouthWidth / (mw || 1) - 1));
      f.neutral = (0.15 + 0.85 * closed) * (0.15 + 0.85 * open) * smile;
      const inside = f.box[0] > 0.005 && f.box[1] > 0.005 && f.box[2] < 0.995 && f.box[3] < 0.995 ? 1 : 0.4;
      f.quality = Math.sqrt(clamp(f.sharp / ref, 0, 1)) * f.neutral * inside * Math.sqrt((f.box[3] - f.box[1]) * f.H / size);
    }
  }
  counts.valid = cand.length;
  if (!cand.length) return { counts, geometry: [], texture: [], main: null, segment: null, yawSpan: 0, pitchSpan: 0 };

  // Segmento: buena calidad media, giro amplio y sin movimientos bruscos.
  const t0 = cand[0].t; const t1 = cand[cand.length - 1].t;
  const span = (a, k) => quantile(a.map((f) => f[k]), 0.97) - quantile(a.map((f) => f[k]), 0.03);
  let best = null;
  const lengths = [10, 20, 30, 45].filter((l) => l < t1 - t0).concat([t1 - t0]);
  for (const len of lengths) {
    for (let s = t0; s <= t1 - len + 1e-6; s += Math.max(1, len / 8)) {
      const seg = cand.filter((f) => f.t >= s - 1e-6 && f.t <= s + len + 1e-6);
      if (seg.length < Math.min(8, cand.length)) continue;
      const good = seg.map((f) => f.quality);
      const speeds = [];
      for (let i = 1; i < seg.length; i++) speeds.push(Math.hypot(seg[i].yaw - seg[i - 1].yaw, seg[i].pitch - seg[i - 1].pitch) / Math.max(0.05, seg[i].t - seg[i - 1].t));
      const smooth = 1 - 0.5 * smoothstep(40, 120, quantile(speeds, 0.8));
      const turn = Math.min(1, (span(seg, 'yaw') + 0.5 * span(seg, 'pitch')) / 70);
      const score = quantile(good, 0.6) * (0.25 + 0.75 * turn) * smooth;
      if (!best || score > best.score + 1e-9) best = { score, seg, start: seg[0].t, end: seg[seg.length - 1].t };
      if (len === t1 - t0) break;
    }
  }
  const seg = best.seg;

  // Fotograma principal: el más frontal, nítido y neutro.
  const frontal = (f) => f.quality * Math.exp(-((f.yaw / 9) ** 2) - ((f.pitch / 14) ** 2) - ((f.roll / 25) ** 2));
  const main = seg.reduce((a, f) => (frontal(f) > frontal(a) ? f : a));

  // Reparte los elegidos por ángulo: el mejor de cada celda de giro, no los más parecidos.
  const spread = (max, cellYaw, cellPitch, floor) => {
    const cells = new Map();
    const limit = floor * quantile(seg.map((f) => f.quality), 0.9);
    for (const f of seg) {
      if (f !== main && f.quality < limit) continue;
      const k = `${Math.round((f.yaw - main.yaw) / cellYaw)},${Math.round((f.pitch - main.pitch) / cellPitch)}`;
      if (!cells.has(k)) cells.set(k, []);
      cells.get(k).push(f);
    }
    const lists = Array.from(cells.values(), (l) => l.sort((a, b) => b.quality - a.quality));
    const out = [main];
    for (let r = 0; out.length < max && lists.some((l) => l.length > r); r++) {
      const round = lists.filter((l) => l.length > r).map((l) => l[r]).filter((f) => f !== main);
      // Si no caben todas, primero las que más se alejan de las ya elegidas.
      while (round.length && out.length < max) {
        let bi = 0; let bd = -1;
        round.forEach((f, i) => {
          const d = Math.min(...out.map((o) => Math.hypot(f.yaw - o.yaw, f.pitch - o.pitch))) * (0.5 + f.quality);
          if (d > bd) { bd = d; bi = i; }
        });
        out.push(round.splice(bi, 1)[0]);
      }
    }
    return out;
  };
  const geometry = spread(maxGeometry, 7, 8, 0.35);
  const texture = spread(maxTexture, 16, 16, 0.45).filter((f, i) => i === 0 || Math.hypot(f.yaw - main.yaw, f.pitch - main.pitch) > 5);

  return {
    counts, geometry, texture, main,
    segment: { start: best.start, end: best.end },
    yawSpan: span(geometry, 'yaw'), pitchSpan: span(geometry, 'pitch'),
  };
}

/* =================================================================== geometría multivista */

const DEFAULT_FOCAL = 1.2; // distancia focal / lado mayor de la imagen, si no se puede medir

/**
 * Ajuste de haces alternado. views: [{ P (468×3 px), W, H, quality }].
 * Devuelve la forma en cm, las cámaras y el error de reproyección.
 */
export function solveShape(views, canonical, opts = {}) {
  const SIGMA_OBS = 0.18; const SIGMA_PRIOR = 0.45; const SIGMA_SMOOTH = 0.10; // cm
  const X0 = canonical.positions;
  const F = canonical.faces;
  const n = N_LM;
  const nb = neighborsOf(F, n);
  const cams = views.map((v) => ({ f: (opts.f || DEFAULT_FOCAL) * Math.max(v.W, v.H), cx: v.W / 2, cy: v.H / 2 }));
  const poses = opts.start ? opts.start.poses.map((p) => ({ ...p })) : views.map((v, k) => initialPose(X0, v.P, cams[k]));

  // Referencia: promedio de las formas 3D que propone MediaPipe, llevadas a ejes del modelo.
  const prior = new Float64Array(n * 3); const pw = new Float64Array(n);
  const N0 = vertexNormals(X0, F);
  views.forEach((v, k) => {
    const { s, R, t } = similarity(X0, v.P);
    const c = facing(X0, N0, poses[k]);
    for (let i = 0; i < n; i++) {
      const w = v.quality * (0.05 + clamp(c[i], 0, 1));
      const d = [(v.P[i * 3] - t[0]) / s, (v.P[i * 3 + 1] - t[1]) / s, (v.P[i * 3 + 2] - t[2]) / s];
      for (let a = 0; a < 3; a++) prior[i * 3 + a] += w * (R[a] * d[0] + R[3 + a] * d[1] + R[6 + a] * d[2]);
      pw[i] += w;
    }
  });
  for (let i = 0; i < n; i++) for (let a = 0; a < 3; a++) prior[i * 3 + a] /= pw[i];

  if (opts.start) prior.set(opts.start.prior);
  let X = Float64Array.from(opts.start ? opts.start.positions : prior);
  // El error de los puntos es en parte sistemático: más vistas parecidas no lo reducen, así que el
  // peso total de las observaciones se limita.
  const sumQ = views.reduce((a, v) => a + v.quality, 0);
  const share = Math.min(1, 8 / views.length);
  let residual = 0; let info = null;

  for (let iter = 0; iter < 14; iter++) {
    const N = vertexNormals(X, F);
    const weights = views.map((v, k) => {
      const c = facing(X, N, poses[k]);
      return Float64Array.from(c, (x) => smoothstep(0.05, 0.45, x));
    });
    views.forEach((v, k) => {
      const sigmaPx = SIGMA_OBS * cams[k].f / poses[k].t[2];
      const pw = v.sure ? weights[k].map((w, i) => w * v.sure[i]) : weights[k];
      poses[k] = refinePose(X, v.P, pw, poses[k], cams[k], sigmaPx, iter ? 4 : 10);
    });
    // Puntos: cada vértice resuelve sus rayos + referencia + suavidad del desplazamiento.
    const A = new Float64Array(n * 9); const B = new Float64Array(n * 3);
    let e2 = 0; let ew = 0;
    views.forEach((v, k) => {
      const { R, t } = poses[k]; const cam = cams[k];
      const q = share * v.quality * views.length / sumQ;
      for (let i = 0; i < n; i++) {
        const w0 = weights[k][i];
        if (w0 <= 0) continue;
        const sure = v.sure ? v.sure[i] : 1; // punto confirmado comparando la imagen
        const a = (v.P[i * 3] - cam.cx) / cam.f; const b = (v.P[i * 3 + 1] - cam.cy) / cam.f;
        const Z = R[6] * X[i * 3] + R[7] * X[i * 3 + 1] + R[8] * X[i * 3 + 2] + t[2];
        const r1 = [R[0] - a * R[6], R[1] - a * R[7], R[2] - a * R[8]]; const c1 = a * t[2] - t[0];
        const r2 = [R[3] - b * R[6], R[4] - b * R[7], R[5] - b * R[8]]; const c2 = b * t[2] - t[1];
        const d1 = r1[0] * X[i * 3] + r1[1] * X[i * 3 + 1] + r1[2] * X[i * 3 + 2] - c1;
        const d2 = r2[0] * X[i * 3] + r2[1] * X[i * 3 + 1] + r2[2] * X[i * 3 + 2] - c2;
        const d = Math.hypot(d1, d2);
        e2 += w0 * (d / Z * cam.f) ** 2 / ((v.box ? (v.box[3] - v.box[1]) * v.H : cam.f) ** 2); ew += w0;
        const w = sure * q * w0 * (d > 2 * SIGMA_OBS ? 2 * SIGMA_OBS / d : 1) / (SIGMA_OBS ** 2);
        for (let r = 0; r < 3; r++) {
          B[i * 3 + r] += w * (r1[r] * c1 + r2[r] * c2);
          for (let c = 0; c < 3; c++) A[i * 9 + r * 3 + c] += w * (r1[r] * r1[c] + r2[r] * r2[c]);
        }
      }
    });
    residual = Math.sqrt(e2 / Math.max(ew, 1e-9)); info = A;
    const lp = 1 / SIGMA_PRIOR ** 2; const ls = 1 / SIGMA_SMOOTH ** 2;
    for (let sweep = 0; sweep < 12; sweep++) {
      for (let i = 0; i < n; i++) {
        const m = [0, 0, 0];
        for (const j of nb[i]) for (let c = 0; c < 3; c++) m[c] += (X[j * 3 + c] - prior[j * 3 + c]) / nb[i].length;
        const M = new Float64Array(9); const rhs = new Float64Array(3);
        for (let r = 0; r < 3; r++) {
          for (let c = 0; c < 3; c++) M[r * 3 + c] = A[i * 9 + r * 3 + c];
          M[r * 4] += lp + ls;
          rhs[r] = B[i * 3 + r] + lp * prior[i * 3 + r] + ls * (prior[i * 3 + r] + m[r]);
        }
        const x = solveLinear(M, rhs, 3);
        if (x) X.set(x, i * 3);
      }
    }
    // Fija posición, giro y tamaño (una cámara sola no los determina) con la malla canónica.
    const g = similarity(X, X0);
    X = movePoints(X, g);
    poses.forEach((p, k) => { poses[k] = movePose(p, g); });
  }
  if (!X.every(Number.isFinite)) throw codedError('GEOMETRY', 'El ajuste de la forma 3D no convergió.');
  return { positions: X, poses, cams, residual, prior, info };
}

/** Aplica una semejanza g = { s, R, t } a una lista de puntos. */
function movePoints(X, g) {
  const Y = new Float64Array(X.length);
  for (let i = 0; i < X.length; i += 3) for (let r = 0; r < 3; r++) Y[i + r] = g.s * (g.R[r * 3] * X[i] + g.R[r * 3 + 1] * X[i + 1] + g.R[r * 3 + 2] * X[i + 2]) + g.t[r];
  return Y;
}

/** La misma cámara, expresada en los ejes del modelo movido con g. */
function movePose(p, g) {
  const R = mul3(p.R, [g.R[0], g.R[3], g.R[6], g.R[1], g.R[4], g.R[7], g.R[2], g.R[5], g.R[8]]);
  return { R, t: [0, 1, 2].map((r) => g.s * p.t[r] - (R[r * 3] * g.t[0] + R[r * 3 + 1] * g.t[1] + R[r * 3 + 2] * g.t[2])) };
}

/* =================================================================== correspondencia por imagen */

/** Imagen en gris (Float32) con un desenfoque de caja de radio r, aplicado dos veces. */
function blurGray(src, w, h, r) {
  let a = Float32Array.from(src);
  for (let pass = 0; pass < 2; pass++) {
    const b = new Float32Array(a.length);
    for (let y = 0; y < h; y++) {
      let s = 0;
      for (let x = -r; x <= r; x++) s += a[y * w + clamp(x, 0, w - 1)];
      for (let x = 0; x < w; x++) { b[y * w + x] = s / (2 * r + 1); s += a[y * w + Math.min(w - 1, x + r + 1)] - a[y * w + Math.max(0, x - r)]; }
    }
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let y = -r; y <= r; y++) s += b[clamp(y, 0, h - 1) * w + x];
      for (let y = 0; y < h; y++) { a[y * w + x] = s / (2 * r + 1); s += b[Math.min(h - 1, y + r + 1) * w + x] - b[Math.max(0, y - r) * w + x]; }
    }
  }
  return a;
}

/**
 * Corrige los puntos del detector comparando la piel entre fotogramas. Al girar la cabeza,
 * MediaPipe arrastra los puntos hacia una cara promedio; aquí, el parche de piel que rodea cada
 * punto en la vista que mejor lo ve se busca en las demás (Lucas-Kanade sobre el plano tangente,
 * con brillo y contraste normalizados). Donde no hay detalle que seguir, el punto no se mueve.
 * views[k].gray = { x, y, scale, w, h, data }.
 */
export function refineMatches(views, canonical, shape, onProgress = () => {}) {
  const { positions: X, poses, cams } = shape;
  const N = vertexNormals(X, canonical.faces);
  const nb = neighborsOf(canonical.faces, N_LM);
  const cos = views.map((v, k) => facing(X, N, poses[k]));
  const levels = [{ r: 3, step: 0.26, half: 5 }, { r: 1, step: 0.14, half: 5 }];
  const imgs = views.map((v) => v.gray && levels.map((l) => blurGray(v.gray.data, v.gray.w, v.gray.h, l.r)));
  const moved = views.map(() => ({ d: new Float64Array(N_LM * 2), ok: new Uint8Array(N_LM) }));
  const ref = new Int32Array(N_LM).fill(-1);
  const at = (I, g, x, y) => {
    const x0 = Math.floor(x); const y0 = Math.floor(y);
    if (x0 < 1 || y0 < 1 || x0 >= g.w - 2 || y0 >= g.h - 2) return NaN;
    const fx = x - x0; const fy = y - y0; const i = y0 * g.w + x0;
    return (I[i] * (1 - fx) + I[i + 1] * fx) * (1 - fy) + (I[i + g.w] * (1 - fx) + I[i + g.w + 1] * fx) * fy;
  };
  const normalize = (A) => {
    let m = 0; let s = 0;
    for (const a of A) { if (Number.isNaN(a)) return 0; m += a; }
    m /= A.length;
    for (const a of A) s += (a - m) ** 2;
    s = Math.sqrt(s / A.length);
    if (s > 0.8) for (let i = 0; i < A.length; i++) A[i] = (A[i] - m) / s;
    return s;
  };
  for (let i = 0; i < N_LM; i++) {
    if (i % 30 === 0) onProgress(i / N_LM);
    let best = 0.45;
    views.forEach((v, k) => { const c = cos[k][i] * (0.6 + 0.4 * v.quality) * (k === 0 ? 1.1 : 1); if (v.gray && c > best) { best = c; ref[i] = k; } });
    const r = ref[i];
    if (r < 0) continue;
    const n = [N[i * 3], N[i * 3 + 1], N[i * 3 + 2]];
    const l = Math.hypot(n[0], n[2]) || 1;
    const e1 = [n[2] / l, 0, -n[0] / l]; const e2 = [n[1] * e1[2], n[2] * e1[0] - n[0] * e1[2], -n[1] * e1[0]];
    const Y = new Float64Array(3);
    const grid = (k, lv) => { // posiciones del parche en la vista k, en píxeles de su recorte
      const g = views[k].gray; const c0 = project(X, i, poses[k], cams[k]); const out = [];
      for (let a = -lv.half; a <= lv.half; a++) {
        for (let b = -lv.half; b <= lv.half; b++) {
          for (let c = 0; c < 3; c++) Y[c] = X[i * 3 + c] + lv.step * (a * e1[c] + b * e2[c]);
          const q = project(Y, 0, poses[k], cams[k]);
          out.push((q[0] - c0[0] + views[k].P[i * 3] - g.x) * g.scale, (q[1] - c0[1] + views[k].P[i * 3 + 1] - g.y) * g.scale);
        }
      }
      return out;
    };
    const tmpl = levels.map((lv, li) => {
      const G = grid(r, lv); const A = new Float64Array(G.length / 2);
      for (let j = 0; j < A.length; j++) A[j] = at(imgs[r][li], views[r].gray, G[j * 2], G[j * 2 + 1]);
      return normalize(A) > 1.2 ? A : null;
    });
    if (!tmpl[0]) continue;
    for (let k = 0; k < views.length; k++) {
      if (k === r || !views[k].gray || cos[k][i] < 0.3) continue;
      const g = views[k].gray; const cm = cams[k].f / poses[k].t[2] * g.scale; // píxeles por cm
      let dx = 0; let dy = 0; let ncc = 0;
      for (let li = 0; li < 2; li++) {
        const A = tmpl[li];
        if (!A) break;
        const G = grid(k, levels[li]); const I = imgs[k][li]; const m = A.length; const B = new Float64Array(m); const gx = new Float64Array(m); const gy = new Float64Array(m);
        const reg = m * 0.1 / ((0.3 * cm) ** 2); // frena los desplazamientos sin apoyo en la imagen
        for (let it = 0; it < 8; it++) {
          for (let j = 0; j < m; j++) {
            const x = G[j * 2] + dx; const y = G[j * 2 + 1] + dy;
            B[j] = at(I, g, x, y); gx[j] = (at(I, g, x + 1, y) - at(I, g, x - 1, y)) / 2; gy[j] = (at(I, g, x, y + 1) - at(I, g, x, y - 1)) / 2;
          }
          const s = normalize(B);
          if (s <= 1.2) { ncc = 0; break; }
          let hxx = reg; let hyy = reg; let hxy = 0; let bx = -reg * dx; let by = -reg * dy; ncc = 0;
          for (let j = 0; j < m; j++) { const ux = gx[j] / s; const uy = gy[j] / s; const e = A[j] - B[j]; hxx += ux * ux; hyy += uy * uy; hxy += ux * uy; bx += ux * e; by += uy * e; ncc += A[j] * B[j] / m; }
          const det = hxx * hyy - hxy * hxy;
          const sx = (hyy * bx - hxy * by) / det; const sy = (hxx * by - hxy * bx) / det;
          if (!Number.isFinite(sx + sy)) { ncc = 0; break; }
          dx += sx; dy += sy;
          if (Math.hypot(sx, sy) < 0.02) break;
        }
        if (ncc < 0.6) break;
      }
      if (ncc > 0.85 && Math.hypot(dx, dy) < 0.8 * cm) { moved[k].ok[i] = 1; moved[k].d[i * 2] = dx / g.scale; moved[k].d[i * 2 + 1] = dy / g.scale; }
    }
  }
  // Un punto que se mueve muy distinto de sus vecinos es una coincidencia falsa.
  let matched = 0;
  const out = views.map((v, k) => {
    const { d, ok } = moved[k]; const P = Float64Array.from(v.P); const sure = new Float64Array(N_LM).fill(1);
    const lim = 0.25 * cams[k].f / poses[k].t[2];
    for (let i = 0; i < N_LM; i++) {
      if (ref[i] === k) { sure[i] = 6; continue; }
      if (!ok[i]) continue;
      const near = nb[i].filter((j) => ok[j]);
      if (near.length >= 2 && Math.hypot(d[i * 2] - median(near.map((j) => d[j * 2])), d[i * 2 + 1] - median(near.map((j) => d[j * 2 + 1]))) > lim) continue;
      P[i * 3] += d[i * 2]; P[i * 3 + 1] += d[i * 2 + 1]; sure[i] = 6; matched++;
    }
    return { ...v, P, sure };
  });
  return { views: out, matched };
}

/**
 * Forma inicial con los puntos del detector, corrección con la imagen y calibración del zoom de
 * la cámara: se prueban varias distancias focales y se elige la de menor error de reproyección.
 */
export function solveWithImages(views, canonical, onProgress = () => {}) {
  let shape = solveShape(views, canonical);
  onProgress(0.15);
  let matched = 0; let current = views;
  if (views.length >= 4 && views.some((v) => v.gray)) {
    const r = refineMatches(views, canonical, shape, (p) => onProgress(0.15 + 0.55 * p));
    matched = r.matched; current = r.views;
  }
  const yaws = shape.poses.map((p) => headAngles(p.R).yaw);
  let focal = DEFAULT_FOCAL;
  if (views.length >= 8 && Math.max(...yaws) - Math.min(...yaws) >= 25) { // sin giro no se puede medir
    const list = [0.75, 0.95, 1.2, 1.5, 1.9];
    const err = list.map((f, i) => { onProgress(0.7 + 0.05 * i); return solveShape(current, canonical, { f, start: shape }).residual; });
    const i = err.indexOf(Math.min(...err));
    focal = list[i];
    if (i > 0 && i < list.length - 1) { // vértice de la parábola en escala logarítmica
      const [x0, x1, x2] = [i - 1, i, i + 1].map((k) => Math.log(list[k])); const [y0, y1, y2] = [err[i - 1], err[i], err[i + 1]];
      const num = (x1 - x0) ** 2 * (y1 - y2) - (x1 - x2) ** 2 * (y1 - y0); const den = (x1 - x0) * (y1 - y2) - (x1 - x2) * (y1 - y0);
      if (Math.abs(den) > 1e-12) focal = Math.exp(clamp(x1 - 0.5 * num / den, x0, x2));
    }
  }
  if (current !== views || focal !== DEFAULT_FOCAL) shape = solveShape(current, canonical, { f: focal, start: shape });
  return { ...shape, views: current, matched, focal };
}

/* =================================================================== fusión de varios videos */

/**
 * Matriz de fusión. Cada fila es un video y cada columna, un punto de la cara; la celda guarda la
 * posición 3D que ese video calcula y su matriz de información 3×3: cuánto determinan sus cámaras
 * ese punto y en qué dirección (un video de perfil fija la profundidad; uno frontal, el ancho).
 * Las filas se superponen y cada punto se resuelve con (Σ Mᵥ)·x = Σ Mᵥ·xᵥ. Donde un video se
 * aparta de los demás (un gesto, un mechón de pelo) pierde peso.
 */
export function fuseShapes(shapes) {
  const V = shapes.length;
  const base = 1 / 0.45 ** 2; // peso mínimo de una celda: el de la referencia de MediaPipe
  let moved = shapes.map((s) => Float64Array.from(s.positions));
  const g = shapes.map(() => ({ s: 1, R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] }));
  const trust = shapes.map(() => new Float64Array(N_LM).fill(1));
  const X = new Float64Array(N_LM * 3);
  for (let it = 0; it < 8; it++) {
    for (let i = 0; i < N_LM; i++) {
      const M = new Float64Array(9); const b = new Float64Array(3);
      for (let v = 0; v < V; v++) {
        const A = shapes[v].info.subarray(i * 9, i * 9 + 9);
        const RA = mul3(mul3(g[v].R, A), [g[v].R[0], g[v].R[3], g[v].R[6], g[v].R[1], g[v].R[4], g[v].R[7], g[v].R[2], g[v].R[5], g[v].R[8]]);
        for (let r = 0; r < 3; r++) {
          for (let c = 0; c < 3; c++) {
            const m = trust[v][i] * (RA[r * 3 + c] / g[v].s ** 2 + (r === c ? base : 0));
            M[r * 3 + c] += m; b[r] += m * moved[v][i * 3 + c];
          }
        }
      }
      const x = solveLinear(M, b, 3);
      X.set(x || moved[0].subarray(i * 3, i * 3 + 3), i * 3);
    }
    for (let v = 0; v < V; v++) {
      g[v] = similarity(shapes[v].positions, X, trust[v]);
      moved[v] = movePoints(shapes[v].positions, g[v]);
      for (let i = 0; i < N_LM; i++) {
        const d = Math.hypot(moved[v][i * 3] - X[i * 3], moved[v][i * 3 + 1] - X[i * 3 + 1], moved[v][i * 3 + 2] - X[i * 3 + 2]);
        trust[v][i] = d > 0.2 ? Math.max(0.05, (0.2 / d) ** 2) : 1;
      }
    }
  }
  return { positions: X, transforms: g, trust };
}

/** Diferencia mediana de forma (mm) entre dos modelos, sin contar la boca ni los ojos, que gesticulan. */
export function shapeDistance(A, B) {
  const moving = new Set([...REGIONS.lipsOuter, ...REGIONS.lipsInner, ...REGIONS.eyeR, ...REGIONS.eyeL]);
  const w = Float64Array.from({ length: N_LM }, (_, i) => (moving.has(i) ? 0 : 1));
  const Y = movePoints(A, similarity(A, B, w)); const d = [];
  for (let i = 0; i < N_LM; i++) if (w[i]) d.push(10 * Math.hypot(Y[i * 3] - B[i * 3], Y[i * 3 + 1] - B[i * 3 + 1], Y[i * 3 + 2] - B[i * 3 + 2]));
  return median(d);
}

/**
 * Votación de profundidad entre todos los fotogramas de todos los videos (estéreo multivista).
 * El detector acerca los rasgos marcados a una cara promedio. Aquí cada punto de la superficie se
 * mueve hacia dentro y hacia fuera; a la profundidad correcta, el parche de piel se ve igual desde
 * todos los ángulos. Cada fila de la matriz de votos es un punto y cada columna, una profundidad;
 * los videos suman sus votos en la misma matriz. Donde la piel es lisa no hay votos claros y manda
 * la suavidad con los vecinos. En la última pasada se anota qué videos confirman cada punto.
 */
export function voteDepth(views, canonical, shape, passes, movePoses, onProgress = () => {}) {
  const sub = new Subdivider(canonical.faces, N_LM, 1);
  const F = sub.faces; const nb = neighborsOf(F, sub.count);
  const use = views.map((v, k) => k).filter((k) => views[k].gray);
  const ids = Array.from(new Set(use.map((k) => views[k].video)));
  let X = Float64Array.from(shape.positions);
  let poses = shape.poses.slice(); const { cams } = shape;
  const half = 3; const m = (2 * half + 1) ** 2;
  let voted = 0; const support = new Float64Array(sub.count * ids.length);
  passes.forEach((ps, pi) => {
    const last = pi === passes.length - 1;
    const S = sub.smooth(X); const N = vertexNormals(S, F);
    const img = new Map(use.map((k) => [k, blurGray(views[k].gray.data, views[k].gray.w, views[k].gray.h, ps.blur)]));
    const see = new Map(use.map((k) => {
      const px = new Float64Array(sub.count * 2); const Z = new Float64Array(sub.count); let box = [Infinity, Infinity, -Infinity, -Infinity];
      for (let i = 0; i < sub.count; i++) { const [x, y, z] = project(S, i, poses[k], cams[k]); px[i * 2] = x; px[i * 2 + 1] = y; Z[i] = z; box = [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)]; }
      const vis = occlusion(px, Z, F, box); const cos = facing(S, N, poses[k]);
      return [k, cos.map((c, i) => c * vis[i])];
    }));
    const center = new Map(use.map((k) => { const { R, t } = poses[k]; return [k, [0, 1, 2].map((c) => -(R[c] * t[0] + R[3 + c] * t[1] + R[6 + c] * t[2]))]; }));
    const D = 2 * Math.round(ps.range / ps.step) + 1; const mid = (D - 1) / 2;
    const votes = new Float64Array(sub.count * D); const conf = new Float64Array(sub.count);
    const a = new Float64Array(m); const b = new Float64Array(m);
    const read = (k, P, out) => { // parche normalizado; false si se sale o no tiene detalle
      const g = views[k].gray; const I = img.get(k); const { R, t } = poses[k]; const cam = cams[k]; let mean = 0;
      for (let j = 0; j < m; j++) {
        const x = P[j * 3]; const y = P[j * 3 + 1]; const z = P[j * 3 + 2]; const iz = cam.f / (R[6] * x + R[7] * y + R[8] * z + t[2]);
        const u = ((R[0] * x + R[1] * y + R[2] * z + t[0]) * iz + cam.cx - g.x) * g.scale; const v = ((R[3] * x + R[4] * y + R[5] * z + t[1]) * iz + cam.cy - g.y) * g.scale;
        const x0 = Math.floor(u); const y0 = Math.floor(v);
        if (!(x0 >= 0 && y0 >= 0 && x0 < g.w - 1 && y0 < g.h - 1)) return false;
        const fx = u - x0; const fy = v - y0; const q = y0 * g.w + x0;
        out[j] = (I[q] * (1 - fx) + I[q + 1] * fx) * (1 - fy) + (I[q + g.w] * (1 - fx) + I[q + g.w + 1] * fx) * fy; mean += out[j] / m;
      }
      let s = 0; for (let j = 0; j < m; j++) { out[j] -= mean; s += out[j] ** 2; }
      s = Math.sqrt(s); if (s < 0.9 * (2 * half + 1)) return false;
      for (let j = 0; j < m; j++) out[j] /= s;
      return true;
    };
    const P = new Float64Array(m * 3);
    for (let i = 0; i < sub.count; i++) {
      if (i % 100 === 0) onProgress((pi + i / sub.count) / passes.length);
      const n = [N[i * 3], N[i * 3 + 1], N[i * 3 + 2]]; const l = Math.hypot(n[0], n[2]) || 1;
      const e1 = [n[2] / l, 0, -n[0] / l]; const e2 = [n[1] * e1[2], n[2] * e1[0] - n[0] * e1[2], -n[1] * e1[0]];
      const pairs = [];
      ids.forEach((id, gi) => {
        const mine = use.filter((k) => views[k].video === id && see.get(k)[i] > 0.4);
        if (mine.length < 2) return;
        const ref = mine.reduce((p, k) => (see.get(k)[i] * (0.6 + 0.4 * views[k].quality) > see.get(p)[i] * (0.6 + 0.4 * views[p].quality) ? k : p));
        const dir = (k) => { const c = center.get(k); const d = [c[0] - S[i * 3], c[1] - S[i * 3 + 1], c[2] - S[i * 3 + 2]]; const h = Math.hypot(...d); return d.map((v) => v / h); };
        const r = dir(ref); const others = [];
        for (const k of mine) { if (k === ref) continue; const d = dir(k); const sin = Math.sqrt(Math.max(0, 1 - (r[0] * d[0] + r[1] * d[1] + r[2] * d[2]) ** 2)); if (sin > 0.08) others.push([k, see.get(k)[i] * Math.min(1, sin / 0.3)]); }
        if (others.length) pairs.push([ref, others.sort((p, q) => q[1] - p[1]).slice(0, 6), gi]);
      });
      if (!pairs.length) continue;
      const total = pairs.reduce((s, [, os]) => s + os.reduce((q, [, w]) => q + w, 0), 0);
      const own = new Float64Array(D);
      for (const [ref, others, gi] of pairs) {
        own.fill(0); const gw = others.reduce((q, [, w]) => q + w, 0);
        for (let d = 0; d < D; d++) {
          const off = (d - mid) * ps.step; let j = 0;
          for (let u = -half; u <= half; u++) for (let v = -half; v <= half; v++) { for (let c = 0; c < 3; c++) P[j * 3 + c] = S[i * 3 + c] + off * n[c] + ps.gap * (u * e1[c] + v * e2[c]); j++; }
          if (!read(ref, P, a)) continue;
          for (const [k, w] of others) { if (!read(k, P, b)) continue; let ncc = 0; for (let q = 0; q < m; q++) ncc += a[q] * b[q]; own[d] += w * Math.max(0, ncc - 0.5) * 2; }
        }
        // Un video «confirma» el punto si sus propios votos marcan una profundidad clara.
        let gt = 0; let gm = 0;
        for (let d = 0; d < D; d++) { votes[i * D + d] += own[d]; gt = Math.max(gt, own[d] / gw); gm += own[d] / gw / D; }
        if (last && gt > 0.25 && gt - gm > 0.03) support[i * ids.length + gi] = Math.min(1, gw);
      }
      let top = 0; let mean = 0;
      for (let d = 0; d < D; d++) { votes[i * D + d] /= total; top = Math.max(top, votes[i * D + d]); mean += votes[i * D + d] / D; }
      conf[i] = Math.min(1, total / 2) * (top > 0.25 ? 1 : 0); if (conf[i] && top - mean > 0.03) voted++;
    }
    // Profundidad de cada punto: votos + suavidad con los vecinos + no alejarse sin motivo.
    const u = new Float64Array(sub.count); const val = new Float64Array(D);
    for (let it = 0; it < 60; it++) {
      for (let i = 0; i < sub.count; i++) {
        let avg = 0; for (const j of nb[i]) avg += u[j] / nb[i].length;
        let best = 0; let bs = -Infinity;
        for (let d = 0; d < D; d++) { const x = (d - mid) * ps.step; val[d] = conf[i] * votes[i * D + d] - 10 * (x - avg) ** 2 - 0.15 * x * x; if (val[d] > bs) { bs = val[d]; best = d; } }
        let x = (best - mid) * ps.step;
        if (best > 0 && best < D - 1) { const den = val[best - 1] - 2 * val[best] + val[best + 1]; if (den < -1e-9) x += ps.step * clamp(0.5 * (val[best - 1] - val[best + 1]) / den, -0.5, 0.5); }
        u[i] += 0.8 * (x - u[i]);
      }
    }
    const Y = new Float64Array(N_LM * 3);
    for (let i = 0; i < N_LM * 3; i++) Y[i] = X[i] + u[Math.floor(i / 3)] * N[i];
    const g = similarity(Y, canonical.positions); X = movePoints(Y, g);

    const NX = vertexNormals(X, canonical.faces);
    poses = poses.map((p, k) => {
      const q = movePose(p, g);
      if (!movePoses) return q;
      const c = facing(X, NX, q);
      const w = Float64Array.from(c, (x, i) => smoothstep(0.05, 0.45, x) * (views[k].sure ? views[k].sure[i] : 1) * (views[k].trust ? views[k].trust[i] : 1));
      return refinePose(X, views[k].P, w, q, cams[k], 0.08 * cams[k].f / q.t[2], 6);
    });
  });
  return { ...shape, positions: X, poses, voted: voted / (passes.length * sub.count), support, supportIds: ids };
}
/**
 * Votación en tres pasadas, de gruesa a fina, y dos rondas más en las que las cámaras se reajustan
 * buscando en cada imagen los puntos del modelo ya corregido (no los del detector).
 */
function refineSurface(shape, canonical, onProgress) {
  const coarse = { range: 0.9, step: 0.15, gap: 0.2, blur: 3 }; const mid = { range: 0.5, step: 0.1, gap: 0.16, blur: 2 }; const fine = { range: 0.3, step: 0.06, gap: 0.12, blur: 1 };
  if (shape.views.filter((v) => v.gray).length < 4) return { ...shape, voted: 0 };
  let r = voteDepth(shape.views, canonical, shape, [coarse, mid, fine], false, (p) => onProgress(0.4 * p));
  for (let round = 0; round < 2; round++) {
    const at = shape.views.map((v, k) => {
      const P = Float64Array.from(v.P);
      for (let i = 0; i < N_LM; i++) { const q = project(r.positions, i, r.poses[k], r.cams[k]); P[i * 3] = q[0]; P[i * 3 + 1] = q[1]; }
      return { ...v, P };
    });
    const m = refineMatches(at, canonical, r, (p) => onProgress(0.4 + 0.3 * round + 0.1 * p));
    r = voteDepth(m.views, canonical, r, [mid, fine], true, (p) => onProgress(0.5 + 0.3 * round + 0.2 * p));
  }
  if (!r.positions.every(Number.isFinite)) return { ...shape, voted: 0 };
  return r; // conserva las vistas de shape: sus puntos del detector colocan bien ojos y boca en la textura
}

/** Resuelve cada video por separado, superpone los modelos y afina la superficie con todos a la vez. */
export function fuseVideos(views, canonical, onProgress = () => {}) {
  const ids = Array.from(new Set(views.map((v) => v.video)));
  if (ids.length < 2) { const s = solveWithImages(views, canonical, (p) => onProgress(0.45 * p)); s.rays = new Map([[ids[0], rayConfidence(s.info)]]); return { ...refineSurface(s, canonical, (p) => onProgress(0.45 + 0.55 * p)), focals: [s.focal], differences: [], shapes: [s] }; }
  const rows = ids.map((id) => views.map((v, k) => k).filter((k) => views[k].video === id));
  let done = 0;
  const shapes = rows.map((row) => {
    const s = solveWithImages(row.map((k) => views[k]), canonical, (p) => onProgress(0.4 * (done + p * row.length) / views.length));
    done += row.length;
    return s;
  });
  const differences = [];
  for (let a = 0; a < ids.length; a++) for (let b = a + 1; b < ids.length; b++) differences.push({ a: ids[a], b: ids[b], mm: shapeDistance(shapes[a].positions, shapes[b].positions) });
  const fused = fuseShapes(shapes);
  const prior = new Float64Array(N_LM * 3);
  shapes.forEach((s, v) => { movePoints(s.prior, fused.transforms[v]).forEach((x, i) => { prior[i] += x / shapes.length; }); });
  const all = new Array(views.length); const poses = new Array(views.length); const cams = new Array(views.length);
  rows.forEach((row, v) => row.forEach((k, j) => {
    all[k] = { ...shapes[v].views[j], trust: fused.trust[v] };
    cams[k] = shapes[v].cams[j];
    poses[k] = movePose(shapes[v].poses[j], fused.transforms[v]);
  }));
  const rays = new Map(ids.map((id, v) => [id, rayConfidence(shapes[v].info, fused.trust[v])]));
  const start = { positions: fused.positions, poses, cams, prior, views: all, rays, residual: Math.max(...shapes.map((s) => s.residual)) };
  const shape = refineSurface(start, canonical, (p) => onProgress(0.42 + 0.58 * p));
  return { ...shape, views: all, matched: shapes.reduce((a, s) => a + s.matched, 0), focal: shapes[0].focal, focals: shapes.map((s) => s.focal), differences, shapes, fused: fused.positions };
}

/**
 * Confianza de cada punto de la malla subdividida una vez (0–1). Cada video aporta hasta dos
 * pruebas: sus cámaras fijan el punto (rayos) y sus fotogramas confirman la profundidad comparando
 * la piel (votos). Dos pruebas, del mismo video o de dos, dan 1; una, 0,5; ninguna, 0: el punto
 * sale de la cara promedio.
 */
function confidenceOf(shape, sub1) {
  const out = new Float64Array(sub1.count); const ids = shape.supportIds || [];
  for (const [id, ray] of shape.rays) {
    const r1 = sub1.linear(ray, 1); const g = ids.indexOf(id);
    for (let i = 0; i < sub1.count; i++) out[i] += r1[i] + (g >= 0 ? shape.support[i * ids.length + g] : 0);
  }
  // Se suaviza con los vecinos: lo que interesa son zonas, no puntos sueltos.
  return smoothOver(out.map((v) => clamp(v / 2, 0, 1)), neighborsOf(sub1.faces, sub1.count), 1, 4);
}

/** Pareja simétrica de cada punto (su reflejo izquierda-derecha en la malla canónica). */
function mirrorPairs(canonical) {
  const P = canonical.positions;
  return Int32Array.from({ length: N_LM }, (_, i) => {
    let b = i; let bd = Infinity;
    for (let j = 0; j < N_LM; j++) { const e = (P[j * 3] + P[i * 3]) ** 2 + (P[j * 3 + 1] - P[i * 3 + 1]) ** 2 + (P[j * 3 + 2] - P[i * 3 + 2]) ** 2; if (e < bd) { bd = e; b = j; } }
    return b;
  });
}

/**
 * Completa con la otra mitad de la cara los puntos que no se pudieron medir y cuya pareja
 * simétrica sí. Ninguna cara es del todo simétrica (1 o 2 mm de diferencia), pero se parece más a
 * su propio reflejo que a una cara promedio. conf: confianza de cada uno de los 468 puntos.
 */
export function borrowSymmetric(X, conf, canonical, nb) {
  const pair = mirrorPairs(canonical);
  const Mi = new Float64Array(N_LM * 3);
  for (let i = 0; i < N_LM; i++) { const j = pair[i]; Mi[i * 3] = -X[j * 3]; Mi[i * 3 + 1] = X[j * 3 + 1]; Mi[i * 3 + 2] = X[j * 3 + 2]; }
  // El plano de simetría se ajusta con los puntos bien medidos en los dos lados.
  const both = Float64Array.from({ length: N_LM }, (_, i) => conf[i] * conf[pair[i]] + 1e-3);
  const R = movePoints(Mi, similarity(Mi, X, both));
  let b = Float64Array.from({ length: N_LM }, (_, i) => smoothstep(0.1, 0.4, conf[pair[i]] - conf[i]) * (1 - smoothstep(0.2, 0.6, conf[i])));
  for (let it = 0; it < 2; it++) b = b.map((v, i) => 0.5 * v + 0.5 * nb[i].reduce((a, j) => a + b[j], 0) / nb[i].length);
  const Y = Float64Array.from(X); let moved = 0;
  for (let i = 0; i < N_LM; i++) { if (b[i] > 0.5) moved++; for (let c = 0; c < 3; c++) Y[i * 3 + c] += b[i] * (R[i * 3 + c] - X[i * 3 + c]); }
  return { positions: Y, share: moved / N_LM };
}

/* =================================================================== rasterizado */

/** Recorre los píxeles de un triángulo 2D: cb(x, y, wa, wb, wc). Incluye los bordes. */
function rasterTriangle(ax, ay, bx, by, cx, cy, W, H, cb) {
  const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  if (Math.abs(area) < 1e-9) return;
  const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx) - 0.5)); const x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx, cx) - 0.5));
  const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy) - 0.5)); const y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy) - 0.5));
  const eps = -1e-4;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const px = x + 0.5; const py = y + 0.5;
      const wa = ((bx - px) * (cy - py) - (by - py) * (cx - px)) / area;
      const wb = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) / area;
      const wc = 1 - wa - wb;
      if (wa >= eps && wb >= eps && wc >= eps) cb(x, y, wa, wb, wc);
    }
  }
}

/** Visibilidad por vértice con un búfer de profundidad (p. ej. la nariz tapa la mejilla). tol: en unidades de Z. */
function occlusion(px, Z, F, box, S = 200, tol = 0.7) {
  const k = S / Math.max(box[2] - box[0], box[3] - box[1]);
  const buf = new Float32Array(S * S).fill(Infinity);
  const n = Z.length;
  const q = new Float64Array(n * 2);
  for (let i = 0; i < n; i++) { q[i * 2] = (px[i * 2] - box[0]) * k; q[i * 2 + 1] = (px[i * 2 + 1] - box[1]) * k; }
  for (let i = 0; i < F.length; i += 3) {
    const [a, b, c] = [F[i], F[i + 1], F[i + 2]];
    rasterTriangle(q[a * 2], q[a * 2 + 1], q[b * 2], q[b * 2 + 1], q[c * 2], q[c * 2 + 1], S, S, (x, y, wa, wb, wc) => {
      const z = wa * Z[a] + wb * Z[b] + wc * Z[c];
      if (z < buf[y * S + x]) buf[y * S + x] = z;
    });
  }
  const vis = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const x = clamp(Math.floor(q[i * 2]), 0, S - 1); const y = clamp(Math.floor(q[i * 2 + 1]), 0, S - 1);
    vis[i] = Z[i] <= buf[y * S + x] + tol ? 1 : 0;
  }
  return vis;
}

/* =================================================================== luz: sombras de contacto y brillo */

/**
 * Sombras de contacto (oclusión ambiental) de cada vértice. Desde 40 direcciones del lado de la cara
 * se mira qué vértices quedan a la vista con un búfer de profundidad: un vértice en una cavidad
 * (cuenca del ojo, fosa nasal, comisura, bajo la nariz) recibe luz de menos direcciones.
 * 1: al aire; 0: cerrado del todo.
 */
export function ambientOcclusion(X, N, F, dirs = 40) {
  const n = X.length / 3; const sum = new Float64Array(n); const wsum = new Float64Array(n);
  const px = new Float64Array(n * 2); const Z = new Float64Array(n);
  const lim = 1 - Math.cos(80 * Math.PI / 180);
  for (let k = 0; k < dirs; k++) {
    const t = (k + 0.5) / dirs; const ct = 1 - t * lim; const st = Math.sqrt(1 - ct * ct); const ph = k * 2.399963; // espiral de Fibonacci
    const d = [st * Math.cos(ph), st * Math.sin(ph), ct];
    const a = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    const u = [a[1] * d[2] - a[2] * d[1], a[2] * d[0] - a[0] * d[2], a[0] * d[1] - a[1] * d[0]]; const ul = Math.hypot(...u); for (let c = 0; c < 3; c++) u[c] /= ul;
    const v = [d[1] * u[2] - d[2] * u[1], d[2] * u[0] - d[0] * u[2], d[0] * u[1] - d[1] * u[0]];
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < n; i++) {
      const x = X[i * 3]; const y = X[i * 3 + 1]; const z = X[i * 3 + 2];
      px[i * 2] = u[0] * x + u[1] * y + u[2] * z; px[i * 2 + 1] = v[0] * x + v[1] * y + v[2] * z; Z[i] = -(d[0] * x + d[1] * y + d[2] * z);
      box[0] = Math.min(box[0], px[i * 2]); box[1] = Math.min(box[1], px[i * 2 + 1]); box[2] = Math.max(box[2], px[i * 2]); box[3] = Math.max(box[3], px[i * 2 + 1]);
    }
    const vis = occlusion(px, Z, F, box, 160, 0.15);
    for (let i = 0; i < n; i++) { const w = Math.max(0, N[i * 3] * d[0] + N[i * 3 + 1] * d[1] + N[i * 3 + 2] * d[2]); sum[i] += w * vis[i]; wsum[i] += w; }
  }
  // Pliegues finos (párpado, comisura, aleta de la nariz): la curvatura cóncava también apaga la luz.
  const nb = neighborsOf(F, n);
  const ao = Float64Array.from(sum, (s, i) => {
    const horizon = wsum[i] > 1e-6 ? s / wsum[i] : 1;
    let m0 = 0; let m1 = 0; let m2 = 0; let len = 0;
    for (const j of nb[i]) { m0 += X[j * 3] - X[i * 3]; m1 += X[j * 3 + 1] - X[i * 3 + 1]; m2 += X[j * 3 + 2] - X[i * 3 + 2]; len += Math.hypot(X[j * 3] - X[i * 3], X[j * 3 + 1] - X[i * 3 + 1], X[j * 3 + 2] - X[i * 3 + 2]); }
    const k = nb[i].length || 1; const L = len / k || 1;
    const bend = (m0 * N[i * 3] + m1 * N[i * 3 + 1] + m2 * N[i * 3 + 2]) / k / (L * L); // > 0: hundido
    const t = clamp((bend - 0.1) / 0.9, 0, 1);
    return Math.max(0.25, horizon * horizon * (1 - 0.35 * t * t * (3 - 2 * t)));
  });
  return Float32Array.from(smoothOver(ao, nb, 1, 2));
}

/**
 * Rugosidad de la piel por zonas (0 brillante, 1 mate), para los 468 puntos: la zona T (frente,
 * nariz y mentón) brilla más que las mejillas; los labios y los ojos, más todavía.
 */
export function skinRoughness(canonical) {
  const zone = zoneOf(canonical); const X = canonical.positions;
  const lips = new Set([...REGIONS.lipsOuter, ...REGIONS.lipsInner]); const eyes = new Set([...REGIONS.eyeR, ...REGIONS.eyeL]);
  let r = Float64Array.from({ length: N_LM }, (_, i) => {
    if (eyes.has(i)) return 0.3;
    if (lips.has(i)) return 0.38;
    const x = Math.abs(X[i * 3]);
    return [x < 2.2 ? 0.46 : 0.56, 0.52, 0.44, 0.62, 0.62, x < 2 ? 0.5 : 0.6][zone[i]];
  });
  r = smoothOver(r, neighborsOf(canonical.faces, N_LM), 1, 2, 0.6);
  return r;
}

/**
 * Textura ORM de glTF: R = sombras de contacto, G = rugosidad, B = metal (0). Así cualquier visor
 * (Blender, three.js…) dibuja las cavidades y el brillo igual que el visor de la app.
 */
export function ormTexture(uvs, faces, ao, rough, size = 512) {
  const tex = new Uint8ClampedArray(size * size * 4);
  for (let t = 0; t < faces.length; t += 3) {
    const [a, b, c] = [faces[t], faces[t + 1], faces[t + 2]];
    rasterTriangle(uvs[a * 2] * size, uvs[a * 2 + 1] * size, uvs[b * 2] * size, uvs[b * 2 + 1] * size, uvs[c * 2] * size, uvs[c * 2 + 1] * size, size, size, (x, y, wa, wb, wc) => {
      const p = (y * size + x) * 4;
      tex[p] = 255 * (wa * ao[a] + wb * ao[b] + wc * ao[c]); tex[p + 1] = 255 * (wa * rough[a] + wb * rough[b] + wc * rough[c]); tex[p + 2] = 0; tex[p + 3] = 255;
    });
  }
  padTexture(tex, size, 6);
  for (let p = 0; p < tex.length; p += 4) if (!tex[p + 3]) { tex[p] = 255; tex[p + 1] = 150; tex[p + 3] = 255; }
  return { data: tex, size };
}

/* =================================================================== textura */

function diffuse(values, known, nb, dim, iters) {
  // Rellena los vértices sin dato con la media de sus vecinos (ecuación de Laplace).
  const n = nb.length;
  const V = Float64Array.from(values);
  const mean = new Float64Array(dim); let k = 0;
  for (let i = 0; i < n; i++) if (known[i]) { k++; for (let c = 0; c < dim; c++) mean[c] += V[i * dim + c]; }
  if (!k) return null;
  for (let i = 0; i < n; i++) if (!known[i]) for (let c = 0; c < dim; c++) V[i * dim + c] = mean[c] / k;
  for (let it = 0; it < iters; it++) {
    for (let i = 0; i < n; i++) {
      if (known[i]) continue;
      for (let c = 0; c < dim; c++) { let s = 0; for (const j of nb[i]) s += V[j * dim + c]; V[i * dim + c] = s / nb[i].length; }
    }
  }
  return V;
}

function smoothOver(values, nb, dim, iters, keep = 0.5) {
  let V = Float64Array.from(values);
  for (let it = 0; it < iters; it++) {
    const W = new Float64Array(V.length);
    for (let i = 0; i < nb.length; i++) {
      for (let c = 0; c < dim; c++) { let s = 0; for (const j of nb[i]) s += V[j * dim + c]; W[i * dim + c] = keep * V[i * dim + c] + (1 - keep) * s / nb[i].length; }
    }
    V = W;
  }
  return V;
}

/** Zonas donde puede colarse pelo, gorra, ropa o fondo: 1 = vigilar mucho, 0 = interior de la cara. */
function borderMap(canonical, nb) {
  const X = canonical.positions;
  const ring = new Int32Array(N_LM).fill(99);
  let front = REGIONS.oval.slice();
  front.forEach((i) => { ring[i] = 0; });
  for (let r = 1; r <= 3; r++) {
    const next = [];
    for (const i of front) for (const j of nb[i]) if (ring[j] > r) { ring[j] = r; next.push(j); }
    front = next;
  }
  const browTop = Math.max(...[...REGIONS.browR, ...REGIONS.browL].map((i) => X[i * 3 + 1]));
  const noseY = X[1 * 3 + 1];
  return Float64Array.from({ length: N_LM }, (_, i) => {
    const y = X[i * 3 + 1];
    if (y > browTop + 0.4) return 1;
    if (y > noseY) return ring[i] <= 2 ? 1 : 0;
    // Bajo la barbilla la sombra es normal; a los lados de la mandíbula puede verse el fondo.
    return ring[i] <= 1 ? 0.35 + 0.55 * smoothstep(3, 5, Math.abs(X[i * 3])) : 0;
  });
}

/**
 * Parte de la cara que parece tapada en una vista de frente (pelo, mano, gafas oscuras): compara
 * cada punto con su simétrico del otro lado. Sirve para no elegir como principal, que es la que pone
 * los ojos y la boca, una vista con medio ojo cubierto.
 */
export function coveredShare(view, canonical) {
  const { crop, lm, W, H } = view; const X = canonical.positions;
  if (!crop) return 0;
  const border = borderMap(canonical, neighborsOf(canonical.faces, N_LM));
  const tone = Float64Array.from({ length: N_LM }, (_, i) => {
    const x = (lm[i * 3] * W - crop.x) * crop.scale; const y = (lm[i * 3 + 1] * H - crop.y) * crop.scale; const r = Math.max(1, Math.round(crop.w / 120));
    let s = 0; let n = 0;
    for (let b = -r; b <= r; b++) for (let a = -r; a <= r; a++) { const u = Math.round(x) + a; const v = Math.round(y) + b; if (u >= 0 && v >= 0 && u < crop.w && v < crop.h) { const p = (v * crop.w + u) * 4; s += luma(crop.data[p], crop.data[p + 1], crop.data[p + 2]); n++; } }
    return n ? Math.log(s / n + 8) : NaN;
  });
  const pairs = [];
  for (let i = 0; i < N_LM; i++) {
    if (X[i * 3] < 0.8 || border[i] > 0) continue;
    let j = 0; let best = Infinity;
    for (let k = 0; k < N_LM; k++) { const d = (X[k * 3] + X[i * 3]) ** 2 + (X[k * 3 + 1] - X[i * 3 + 1]) ** 2 + (X[k * 3 + 2] - X[i * 3 + 2]) ** 2; if (d < best) { best = d; j = k; } }
    const d = tone[i] - tone[j]; if (Number.isFinite(d)) pairs.push(d);
  }
  const mid = median(pairs); // la luz de lado aclara toda una mitad por igual
  return pairs.length ? pairs.filter((d) => Math.abs(d - mid) > 0.6).length / pairs.length : 0;
}
/**
 * Proyecta la textura. views: las de solveShape, y las de textura llevan además
 * crop = { x, y, scale, w, h, data } (recorte RGBA de la cara; scale = px del recorte por px del cuadro).
 */
export function bakeTexture({ views, poses, cams, mainIndex, fine, coarse, sub, uvFine, canonical, size, onProgress }) {
  const nb = neighborsOf(canonical.faces, N_LM);
  const n = fine.length / 3;
  const F = sub.faces;
  const normals = vertexNormals(fine, F);
  const use = views.map((v, k) => k).filter((k) => views[k].crop);
  const eyeLip = new Uint8Array(N_LM);
  for (const r of ['eyeR', 'eyeL', 'lipsOuter', 'lipsInner']) for (const i of REGIONS[r]) { eyeLip[i] = 1; if (r !== 'lipsOuter') for (const j of nb[i]) eyeLip[j] = 1; }
  const feature = Uint8Array.from(eyeLip);
  for (const r of ['browR', 'browL', 'nostrils']) for (const i of REGIONS[r]) feature[i] = 1;
  const border = borderMap(canonical, nb);
  const fineFeature = sub.linear(Float64Array.from(eyeLip), 1);

  // 1. Posición en la imagen y visibilidad de cada vértice en cada vista.
  const info = use.map((k) => {
    const v = views[k]; const { crop } = v;
    const res = new Float64Array(N_LM * 2);
    for (let i = 0; i < N_LM; i++) {
      const [x, y] = project(coarse, i, poses[k], cams[k]);
      res[i * 2] = v.P[i * 3] - x; res[i * 2 + 1] = v.P[i * 3 + 1] - y;
    }
    const fix = sub.linear(res, 2); // lleva cada punto exactamente a donde lo vio MediaPipe
    const px = new Float64Array(n * 2); const Z = new Float64Array(n);
    let box = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < n; i++) {
      const [x, y, z] = project(fine, i, poses[k], cams[k]);
      px[i * 2] = (x + fix[i * 2] - crop.x) * crop.scale; px[i * 2 + 1] = (y + fix[i * 2 + 1] - crop.y) * crop.scale; Z[i] = z;
      box = [Math.min(box[0], px[i * 2]), Math.min(box[1], px[i * 2 + 1]), Math.max(box[2], px[i * 2]), Math.max(box[3], px[i * 2 + 1])];
    }
    const vis = occlusion(px, Z, F, box);
    const cos = facing(fine, normals, poses[k]);
    const raw = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const inside = px[i * 2] > 1 && px[i * 2 + 1] > 1 && px[i * 2] < crop.w - 2 && px[i * 2 + 1] < crop.h - 2;
      raw[i] = inside ? vis[i] * smoothstep(0.12, 0.8, cos[i]) : 0;
    }
    return { k, crop, px, raw, main: k === mainIndex, quality: v.quality };
  });
  const sample = (c, x, y, out) => {
    const x0 = clamp(Math.floor(x - 0.5), 0, c.w - 2); const y0 = clamp(Math.floor(y - 0.5), 0, c.h - 2);
    const fx = clamp(x - 0.5 - x0, 0, 1); const fy = clamp(y - 0.5 - y0, 0, 1);
    const i = (y0 * c.w + x0) * 4; const j = i + c.w * 4; const d = c.data;
    for (let ch = 0; ch < 3; ch++) out[ch] = (d[i + ch] * (1 - fx) + d[i + 4 + ch] * fx) * (1 - fy) + (d[j + ch] * (1 - fx) + d[j + 4 + ch] * fx) * fy;
  };

  // 2. Color medio alrededor de cada punto, para igualar la luz entre vistas.
  const patch = info.map(({ crop, px }) => {
    const C = new Float64Array(N_LM * 3); const o = [0, 0, 0];
    const r = Math.max(1, crop.w / 90);
    for (let i = 0; i < N_LM; i++) {
      for (let a = -2; a <= 2; a++) for (let b = -2; b <= 2; b++) { sample(crop, px[i * 2] + a * r, px[i * 2 + 1] + b * r, o); for (let c = 0; c < 3; c++) C[i * 3 + c] += o[c] / 25; }
    }
    return C;
  });
  const m = info.findIndex((v) => v.main);
  const gains = info.map((v, k) => {
    if (k === m) return null;
    const g = new Float64Array(N_LM * 3); const known = new Uint8Array(N_LM); let cnt = 0;
    for (let i = 0; i < N_LM; i++) {
      if (feature[i] || border[i] > 0 || v.raw[i] < 0.3 || info[m].raw[i] < 0.3) continue;
      known[i] = 1; cnt++;
      for (let c = 0; c < 3; c++) g[i * 3 + c] = clamp(Math.log((patch[m][i * 3 + c] + 4) / (patch[k][i * 3 + c] + 4)), -0.7, 0.7);
    }
    if (cnt < 12) return null;
    // Donde una vista tiene pelo y la otra piel, la diferencia no es de luz: ese punto no cuenta.
    const mean = (i) => (g[i * 3] + g[i * 3 + 1] + g[i * 3 + 2]) / 3;
    const typical = median(Array.from(known.keys()).filter((i) => known[i]).map(mean));
    for (let i = 0; i < N_LM; i++) if (known[i] && Math.abs(mean(i) - typical) > 0.3) known[i] = 0;
    return sub.linear(smoothOver(diffuse(g, known, nb, 3, 150), nb, 3, 10), 3);
  });

  // 3. Color de piel esperado en cada zona (para descartar pelo y fondo, y para rellenar).
  const skin = new Float64Array(N_LM * 3); const trusted = new Uint8Array(N_LM);
  const gainAt = (k, i, c) => (gains[k] ? Math.exp(gains[k][i * 3 + c]) : 1);
  for (let i = 0; i < N_LM; i++) {
    let w = 0;
    info.forEach((v, k) => { const a = v.raw[i] ** 2; w += a; for (let c = 0; c < 3; c++) skin[i * 3 + c] += a * patch[k][i * 3 + c] * gainAt(k, i, c); });
    if (w > 0.05) for (let c = 0; c < 3; c++) skin[i * 3 + c] /= w;
    trusted[i] = w > 0.05 && !feature[i] && border[i] === 0 ? 1 : 0;
  }
  const ys = []; for (let i = 0; i < N_LM; i++) if (trusted[i]) ys.push(luma(skin[i * 3], skin[i * 3 + 1], skin[i * 3 + 2]));
  const yMed = median(ys);
  for (let i = 0; i < N_LM; i++) { // quita barba, lunares y sombras muy marcadas de la referencia
    if (trusted[i] && Math.abs(Math.log((luma(skin[i * 3], skin[i * 3 + 1], skin[i * 3 + 2]) + 4) / (yMed + 4))) > 0.55) trusted[i] = 0;
  }
  const fair = trusted.map((t, i) => (t && Math.abs(Math.log((luma(skin[i * 3], skin[i * 3 + 1], skin[i * 3 + 2]) + 4) / (yMed + 4))) < 0.35 ? 1 : 0));
  let expectedCoarse = diffuse(skin, fair, nb, 3, 400);
  if (!expectedCoarse) throw codedError('TEXTURE', 'No se encontró una zona de piel visible para la textura.');
  // La zona fiable crece hacia el borde: se aceptan la frente y los lados donde alguna vista
  // muestra un color compatible con la piel vecina, y el relleno toma el tono de ahí.
  for (let round = 0; round < 4; round++) {
    for (let i = 0; i < N_LM; i++) {
      if (fair[i] || feature[i] || !nb[i].some((j) => fair[j])) continue;
      const e = [expectedCoarse[i * 3], expectedCoarse[i * 3 + 1], expectedCoarse[i * 3 + 2]]; const eY = luma(...e) + 4; const sum = [0, 0, 0]; let w = 0;
      info.forEach((v, k) => {
        if (v.raw[i] < 0.2) return;
        const c = [0, 1, 2].map((ch) => patch[k][i * 3 + ch] * gainAt(k, i, ch)); const Y = luma(...c) + 4; const t = eY / Y;
        const tone = Math.log(Y / eY); const chroma = Math.hypot(c[0] * t - e[0], (c[1] * t - e[1]) * 1.2, c[2] * t - e[2]) / eY;
        if (tone < -0.2 || tone > 0.3 || chroma > 0.14) return;
        w += v.raw[i]; for (let ch = 0; ch < 3; ch++) sum[ch] += v.raw[i] * c[ch];
      });
      if (w > 0) { fair[i] = 2; for (let ch = 0; ch < 3; ch++) skin[i * 3 + ch] = sum[ch] / w; }
    }
    expectedCoarse = diffuse(skin, fair, nb, 3, 400);
  }
  for (let i = 0; i < N_LM; i++) { // el relleno no debe heredar la sombra del pelo que tiene al lado
    if (fair[i]) continue;
    const d = Math.log((luma(expectedCoarse[i * 3], expectedCoarse[i * 3 + 1], expectedCoarse[i * 3 + 2]) + 4) / (yMed + 4));
    for (let c = 0; c < 3; c++) expectedCoarse[i * 3 + c] *= Math.exp(clamp(d, -0.12, 0.12) - d);
  }
  const expected = sub.linear(smoothOver(expectedCoarse, nb, 3, 6), 3);
  const borderFine = sub.linear(border, 1);
  const fineNb = neighborsOf(F, n);
  const agree = consensus({ info, m, gains, expected, borderFine, fineFeature: sub.linear(Float64Array.from(feature), 1), sample, n, fineNb });

  // Luz: se quita la mayor parte del sombreado suave (un lado más oscuro que el otro) que quedó
  // grabado en la piel, para que el visor o Blender puedan iluminar el modelo a su manera.
  const relight = unshade(skin, trusted, vertexNormals(coarse, canonical.faces), normals);
  for (let k = 0; k < info.length; k++) {
    const g = gains[k] || new Float64Array(n * 3);
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) g[i * 3 + c] += relight[i * 3 + c];
    gains[k] = g;
  }
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) expected[i * 3 + c] = Math.min(255, expected[i * 3 + c] * Math.exp(relight[i * 3 + c]));

  // 4. Pesos: manda la vista que mejor ve cada zona; los ojos y la boca salen de una sola.
  const weights = info.map((v, k) => {
    const w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = v.raw[i] * agree[k][i] * (0.4 + 0.6 * v.quality) * (v.main ? 1.12 + 1.5 * fineFeature[i] : 1);
    return w;
  });
  const cover = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const top = Math.max(...weights.map((w) => w[i]));
    cover[i] = Math.max(fineFeature[i] > 0.3 ? 1 : 0, ...info.map((v) => v.raw[i]));
    for (const w of weights) w[i] = top > 1e-4 ? (w[i] / top) ** 10 : 0;
  }
  for (let k = 0; k < weights.length; k++) {
    const s = smoothOver(weights[k], fineNb, 1, 3);
    for (let i = 0; i < n; i++) weights[k][i] = info[k].raw[i] > 0.01 ? s[i] : 0;
  }

  // 5. Rasterizado en el espacio UV: mezcla de las vistas.
  const tex = new Uint8ClampedArray(size * size * 4);
  let area = 0; let covered = 0;
  const o = [0, 0, 0]; const V = info.length;
  const mixer = (a, b, c) => (A, d, j, wa, wb, wc) => A[a * d + j] * wa + A[b * d + j] * wb + A[c * d + j] * wc;
  const eachTexel = (S, cb) => {
    for (let f = 0; f < F.length; f += 3) {
      const a = F[f]; const b = F[f + 1]; const c = F[f + 2]; const mix = mixer(a, b, c);
      rasterTriangle(uvFine[a * 2] * S, uvFine[a * 2 + 1] * S, uvFine[b * 2] * S, uvFine[b * 2 + 1] * S, uvFine[c * 2] * S, uvFine[c * 2 + 1] * S, S, S, (x, y, wa, wb, wc) => cb(y * S + x, mix, wa, wb, wc));
      if (S === size && onProgress && f % 3000 === 0) onProgress(0.9 * f / F.length);
    }
  };
  eachTexel(size, (i, mix, wa, wb, wc) => {
    const p = i * 4;
    if (tex[p + 3]) return;
    let R = 0; let G = 0; let B = 0; let W = 0;
    for (let k = 0; k < V; k++) {
      const w = mix(weights[k], 1, 0, wa, wb, wc);
      if (w < 1e-3) continue;
      const { px, crop } = info[k];
      sample(crop, mix(px, 2, 0, wa, wb, wc), mix(px, 2, 1, wa, wb, wc), o);
      if (gains[k]) for (let ch = 0; ch < 3; ch++) o[ch] *= Math.exp(mix(gains[k], 3, ch, wa, wb, wc));
      W += w; R += w * o[0]; G += w * o[1]; B += w * o[2];
    }
    area++;
    if (W > 0) { covered++; tex[p] = R / W; tex[p + 1] = G / W; tex[p + 2] = B / W; }
    else if (mix(fineFeature, 1, 0, wa, wb, wc) > 0.3) { // pliegue entre los labios o del párpado
      sample(info[m].crop, mix(info[m].px, 2, 0, wa, wb, wc), mix(info[m].px, 2, 1, wa, wb, wc), o);
      for (let ch = 0; ch < 3; ch++) tex[p + ch] = o[ch] * Math.exp(mix(gains[m], 3, ch, wa, wb, wc));
    } else for (let ch = 0; ch < 3; ch++) tex[p + ch] = mix(expected, 3, ch, wa, wb, wc);
    tex[p + 3] = 255;
  });

  // 6. Máscara de lo que no es piel (o no se ve), a baja resolución para que su borde sea suave.
  const S = 256; const step = size / S;
  const exp = new Float32Array(S * S * 3); const bad = new Float32Array(S * S); const inside = new Uint8Array(S * S);
  eachTexel(S, (i, mix, wa, wb, wc) => {
    if (inside[i]) return;
    inside[i] = 1;
    const e = [0, 1, 2].map((ch) => mix(expected, 3, ch, wa, wb, wc));
    exp.set(e, i * 3);
    const hidden = 1 - smoothstep(0.02, 0.15, mix(cover, 1, 0, wa, wb, wc));
    const bd = mix(borderFine, 1, 0, wa, wb, wc);
    let odd = 0;
    if (bd > 0.05) {
      const x0 = (i % S) * step; const y0 = Math.floor(i / S) * step; const m3 = [0, 0, 0]; let k = 0;
      for (let y = y0; y < y0 + step; y++) for (let x = x0; x < x0 + step; x++) { const q = (y * size + x) * 4; if (tex[q + 3]) { k++; for (let ch = 0; ch < 3; ch++) m3[ch] += tex[q + ch]; } }
      if (k) {
        for (let ch = 0; ch < 3; ch++) m3[ch] /= k;
        const eY = luma(...e) + 4; const Y = luma(...m3) + 4; const s = eY / Y;
        const tone = Math.abs(Math.log(Y / eY)) / 0.42;
        const chroma = Math.hypot(m3[0] * s - e[0], (m3[1] * s - e[1]) * 1.2, m3[2] * s - e[2]) / (0.30 * eY);
        odd = smoothstep(0.8, 1.1, Math.hypot(tone, chroma) * bd);
      }
    }
    bad[i] = Math.max(hidden, odd);
  });
  const blur = (src, r) => {
    const out = new Float32Array(S * S);
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
      let v = 0; let k = 0;
      for (let b = -r; b <= r; b++) for (let a = -r; a <= r; a++) { const X = x + a; const Y = y + b; if (X >= 0 && Y >= 0 && X < S && Y < S && inside[Y * S + X]) { v += src[Y * S + X]; k++; } }
      out[y * S + x] = k ? v / k : 0;
    }
    return out;
  };
  // Ignora motas sueltas, ensancha un poco la zona descartada y difumina el borde.
  const core = blur(bad, 1).map((v) => smoothstep(0.2, 0.45, v));
  const mask = blur(blur(core, 2).map((v) => smoothstep(0.02, 0.4, v)), 2);
  let cleaned = 0; let cells = 0;
  for (let i = 0; i < mask.length; i++) if (inside[i]) { cells++; if (mask[i] > 0.5) cleaned++; }
  // El color de relleno se extiende fuera de la cara para poder interpolarlo en el borde.
  for (let r = 0; r < 3; r++) {
    const add = [];
    for (let i = S + 1; i < S * S - S - 1; i++) if (!inside[i]) for (const j of [i - 1, i + 1, i - S, i + S]) if (inside[j]) { add.push([i, j]); break; }
    for (const [i, j] of add) { inside[i] = 1; exp.copyWithin(i * 3, j * 3, j * 3 + 3); mask[i] = mask[j]; }
  }
  // measured: 1 donde el color salió de los videos (dentro de la cara y sin relleno de piel). Lo usa
  // el completado del rostro para no tomar como real lo que aquí se rellenó con color liso.
  const measured = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    const gy = clamp((y + 0.5) / step - 0.5, 0, S - 1.001); const y0 = Math.floor(gy); const fy = gy - y0;
    for (let x = 0; x < size; x++) {
      const p = (y * size + x) * 4;
      if (!tex[p + 3]) continue;
      const gx = clamp((x + 0.5) / step - 0.5, 0, S - 1.001); const x0 = Math.floor(gx); const fx = gx - x0;
      const i = y0 * S + x0;
      const bil = (A, d, j) => (A[i * d + j] * (1 - fx) + A[(i + 1) * d + j] * fx) * (1 - fy) + (A[(i + S) * d + j] * (1 - fx) + A[(i + S + 1) * d + j] * fx) * fy;
      const m1 = bil(mask, 1, 0);
      if (m1 > 0.002) for (let ch = 0; ch < 3; ch++) tex[p + ch] += (bil(exp, 3, ch) - tex[p + ch]) * m1;
      if (m1 <= 0.5) measured[y * size + x] = 1;
    }
  }
  const detail = detailMap(tex, size, mask, S, eachTexel, fineFeature);
  padTexture(tex, size, 8);
  let sr = 0; let sg = 0; let sb = 0;
  for (let i = 0; i < N_LM; i++) { sr += expectedCoarse[i * 3]; sg += expectedCoarse[i * 3 + 1]; sb += expectedCoarse[i * 3 + 2]; }
  return {
    data: tex, size, measured, coverage: covered / Math.max(1, area), cleaned: cleaned / Math.max(1, cells),
    skin: [sr / N_LM, sg / N_LM, sb / N_LM].map(Math.round), views: use.length, detail,
    matrix: coverageMatrix(info, views, agree, canonical),
  };
}

/**
 * Acuerdo entre vistas, de 0 a 1, por vértice. Una vista pierde peso donde no muestra piel (pelo,
 * gorra, fondo) o donde tiene un brillo o una sombra que las demás no ven. Así, lo que tapa la
 * piel en un video se toma de otro.
 */
function consensus({ info, m, gains, expected, borderFine, fineFeature, sample, n, fineNb }) {
  const o = [0, 0, 0];
  const colors = info.map(({ crop, px }, k) => {
    const C = new Float64Array(n * 3); const r = Math.max(1, crop.w / 160);
    for (let i = 0; i < n; i++) {
      for (const [a, b] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) { sample(crop, px[i * 2] + a * r, px[i * 2 + 1] + b * r, o); for (let c = 0; c < 3; c++) C[i * 3 + c] += o[c] / 5; }
      if (gains[k]) for (let c = 0; c < 3; c++) C[i * 3 + c] *= Math.exp(gains[k][i * 3 + c]);
    }
    return C;
  });
  const out = info.map(() => new Float64Array(n).fill(1));
  for (let i = 0; i < n; i++) {
    const seen = info.map((v, k) => k).filter((k) => info[k].raw[i] > (k === m && fineFeature[i] > 0.05 ? 0.04 : 0.15));
    if (seen.length < 2) continue;
    const Y = seen.map((k) => Math.log(luma(colors[k][i * 3], colors[k][i * 3 + 1], colors[k][i * 3 + 2]) + 4));
    if (fineFeature[i] > 0.05) { // ojos, cejas, nariz y boca no tienen color de piel: se comparan con la vista principal
      const j = seen.indexOf(m);
      if (j >= 0) { seen.forEach((k, q) => { if (q !== j) out[k][i] = 1 - 0.998 * smoothstep(0.2, 0.45, Math.abs(Y[q] - Y[j])); }); continue; }
      if (fineFeature[i] > 0.7) continue;
    }
    const e = [expected[i * 3], expected[i * 3 + 1], expected[i * 3 + 2]]; const eY = luma(...e) + 4;
    // Si las vistas se parecen, la referencia es la mediana. Si no (unas ven pelo y otras piel), la
    // mediana no es de nadie: se toma la vista más cercana al color de piel esperado.
    const split = Math.max(...Y) - Math.min(...Y) > 0.3; const skinY = Math.log(eY);
    const ref = split ? Y.reduce((a, y) => (Math.abs(y - skinY) < Math.abs(a - skinY) ? y : a)) : median(Y);
    seen.forEach((k, j) => {
      let bad = 0;
      if (borderFine[i] > 0.05) {
        const s = eY / Math.exp(Y[j]); const c = colors[k];
        const chroma = Math.hypot(c[i * 3] * s - e[0], (c[i * 3 + 1] * s - e[1]) * 1.2, c[i * 3 + 2] * s - e[2]) / (0.30 * eY);
        bad = smoothstep(0.75, 1.1, Math.hypot((Y[j] - Math.log(eY)) / 0.42, chroma) * borderFine[i]);
      }
      if (split || seen.length >= 3) bad = Math.max(bad, smoothstep(0.16, 0.4, Y[j] - ref), smoothstep(0.3, 0.6, ref - Y[j]));
      out[k][i] = 1 - 0.998 * bad;
    });
  }
  // Se ensancha la zona descartada para que no asome el borde del pelo, y se suaviza.
  const widen = (a) => a.map((v, i) => fineNb[i].reduce((q, j) => Math.min(q, a[j]), v));
  return out.map((a) => smoothOver(widen(widen(a)), fineNb, 1, 2));
}

/**
 * Corrección de luz por vértice y canal (en logaritmo): ajusta color = a + b·normal sobre la piel y
 * quita parte de b. Va por canal porque el lado con más luz suele ser también más pálido.
 */
function unshade(skin, trusted, coarseNormals, fineNormals) {
  const n = fineNormals.length / 3; const out = new Float64Array(n * 3);
  const ids = Array.from({ length: N_LM }, (_, i) => i).filter((i) => trusted[i]);
  for (let ch = 0; ch < 3; ch++) {
    let w = new Float64Array(N_LM).fill(1); let x = null;
    const y = (i) => Math.log(skin[i * 3 + ch] + 4);
    const at = (N, i) => x[1] * N[i * 3] + x[2] * N[i * 3 + 1] + x[3] * N[i * 3 + 2];
    for (let it = 0; it < 5; it++) {
      const A = new Float64Array(16); const b = new Float64Array(4);
      for (const i of ids) {
        const r = [1, coarseNormals[i * 3], coarseNormals[i * 3 + 1], coarseNormals[i * 3 + 2]];
        for (let p = 0; p < 4; p++) { b[p] += w[i] * r[p] * y(i); for (let q = 0; q < 4; q++) A[p * 4 + q] += w[i] * r[p] * r[q]; }
      }
      for (let p = 1; p < 4; p++) A[p * 5] += 2; // con poca piel visible casi no se corrige
      x = solveLinear(A, b, 4);
      if (!x) return new Float64Array(n * 3);
      w = w.map((_, i) => { const e = Math.abs(x[0] + at(coarseNormals, i) - y(i)); return e > 0.12 ? 0.12 / e : 1; });
    }
    const ref = median(ids.map((i) => at(coarseNormals, i)));
    for (let i = 0; i < n; i++) out[i * 3 + ch] = clamp(-0.55 * (at(fineNormals, i) - ref), -0.3, 0.3);
  }
  return out;
}
/**
 * Relieve fino (mapa de normales, espacio tangente) estimado del detalle de la textura: lo más
 * oscuro que su alrededor se trata como hundido. Da aspecto de piel; no es una medida.
 */
function detailMap(tex, size, mask, S, eachTexel, fineFeature) {
  const D = Math.min(1024, size); const k = size / D; const Y = new Float32Array(D * D); const inside = new Uint8Array(D * D);
  let sum = 0; let cnt = 0;
  for (let i = 0; i < D * D; i++) {
    const x0 = (i % D) * k; const y0 = Math.floor(i / D) * k; let v = 0; let c = 0;
    for (let y = y0; y < y0 + k; y++) for (let x = x0; x < x0 + k; x++) { const p = (y * size + x) * 4; if (tex[p + 3]) { v += luma(tex[p], tex[p + 1], tex[p + 2]); c++; } }
    if (c) { Y[i] = v / c; inside[i] = 1; sum += Y[i]; cnt++; }
  }
  for (let i = 0; i < Y.length; i++) if (!inside[i]) Y[i] = sum / Math.max(1, cnt);
  const near = blurGray(Y, D, D, 1); const far = blurGray(Y, D, D, 9);
  const keep = new Float32Array(D * D);
  eachTexel(D, (i, mix, wa, wb, wc) => { keep[i] = 1 - smoothstep(0, 0.5, mix(fineFeature, 1, 0, wa, wb, wc)); });
  const soft = blurGray(keep, D, D, 6); const h = new Float32Array(D * D);
  for (let i = 0; i < h.length; i++) {
    const hidden = mask[Math.floor(Math.floor(i / D) * S / D) * S + Math.floor((i % D) * S / D)];
    h[i] = clamp((near[i] - far[i]) / (far[i] + 20), -0.12, 0.12) * soft[i] * keep[i] * (1 - hidden);
  }
  const out = new Uint8ClampedArray(D * D * 4);
  for (let y = 0; y < D; y++) {
    for (let x = 0; x < D; x++) {
      const i = y * D + x; const gx = (h[y * D + Math.min(D - 1, x + 1)] - h[y * D + Math.max(0, x - 1)]) * 5; const gy = (h[Math.min(D - 1, y + 1) * D + x] - h[Math.max(0, y - 1) * D + x]) * 5;
      const l = Math.hypot(gx, gy, 1); // +X a la derecha y +Y hacia arriba de la imagen, como pide glTF
      out.set([128 - 127 * gx / l, 128 + 127 * gy / l, 128 + 127 / l, 255], i * 4);
    }
  }
  return { data: out, size: D };
}

export const CONF_FIRM = 0.75; export const CONF_SOME = 0.25; // límites de verde / amarillo / rojo
export const ZONES = Object.freeze(['Frente', 'Ojos', 'Nariz', 'Mejilla izquierda', 'Mejilla derecha', 'Boca y mentón']);

/** Zona de la cara de cada punto de control (izquierda y derecha, como se ven en la imagen). */
export function zoneOf(canonical) {
  const X = canonical.positions; const y = (i) => X[i * 3 + 1];
  const brow = Math.min(...[...REGIONS.browR, ...REGIONS.browL].map(y)); const eyeLow = Math.min(...[...REGIONS.eyeR, ...REGIONS.eyeL].map(y)); const mouth = y(0) + 0.3;
  const wing = Math.max(...REGIONS.nostrils.map((i) => Math.abs(X[i * 3]))) + 0.5;
  return Uint8Array.from({ length: N_LM }, (_, i) => {
    const x = X[i * 3];
    if (y(i) > brow + 0.5) return 0;
    if (Math.abs(x) < (y(i) < eyeLow ? wing : 0.9) && y(i) > mouth) return 2;
    if (y(i) > eyeLow - 0.3) return 1;
    if (y(i) < mouth && Math.abs(x) < 3.4) return 5;
    return x < 0 ? 3 : 4;
  });
}

/** Matriz para el informe: porcentaje de cada zona que se ve bien y sin tapar en cada video. */
function coverageMatrix(info, views, agree, canonical) {
  const zone = zoneOf(canonical); const ids = Array.from(new Set(views.map((v) => v.video || 0))).sort((a, b) => a - b);
  const good = ids.map((id) => Uint8Array.from({ length: N_LM }, (_, i) => (info.some((v, k) => (views[v.k].video || 0) === id && v.raw[i] * agree[k][i] > 0.35) ? 1 : 0)));
  const count = new Float64Array(ZONES.length); zone.forEach((z) => { count[z]++; });
  const row = (test) => { const r = new Float64Array(ZONES.length); zone.forEach((z, i) => { if (test(i)) r[z]++; }); return Array.from(r, (v, z) => v / count[z]); };
  return { zones: ZONES.slice(), videos: ids.map((id, v) => ({ video: id, seen: row((i) => good[v][i]) })), combined: row((i) => good.some((g) => g[i])) };
}

/** Extiende el borde unos píxeles para que el filtrado del visor no muestre una costura. */
function padTexture(tex, size, steps) {
  let edge = [];
  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const i = y * size + x;
      if (tex[i * 4 + 3] && !(tex[i * 4 - 1] && tex[i * 4 + 7] && tex[(i - size) * 4 + 3] && tex[(i + size) * 4 + 3])) edge.push(i);
    }
  }
  for (let s = 0; s < steps; s++) {
    const next = [];
    for (const i of edge) {
      const x = i % size; const y = (i - x) / size;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        if (x + dx < 0 || y + dy < 0 || x + dx >= size || y + dy >= size) continue;
        const j = i + dx + dy * size;
        if (tex[j * 4 + 3]) continue;
        tex[j * 4] = tex[i * 4]; tex[j * 4 + 1] = tex[i * 4 + 1]; tex[j * 4 + 2] = tex[i * 4 + 2]; tex[j * 4 + 3] = 255;
        next.push(j);
      }
    }
    edge = next;
  }
}

/* =================================================================== reconstrucción completa */

/** Superficie degenerada o invertida respecto a la malla canónica (el pliegue de los labios es normal). */
export function checkMesh(X, F, X0) {
  let degenerate = 0; let flipped = 0; let total = 0;
  const normal = (V, i) => {
    const [a, b, c] = [F[i] * 3, F[i + 1] * 3, F[i + 2] * 3];
    const u = [V[b] - V[a], V[b + 1] - V[a + 1], V[b + 2] - V[a + 2]]; const v = [V[c] - V[a], V[c + 1] - V[a + 1], V[c + 2] - V[a + 2]];
    return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  };
  for (let i = 0; i < F.length; i += 3) {
    const p = normal(X, i); const q = normal(X0, i); const a = Math.hypot(...p);
    total += a;
    if (a < 1e-9) degenerate++;
    else if (p[0] * q[0] + p[1] * q[1] + p[2] * q[2] < 0) flipped += a;
  }
  return { degenerate, flippedArea: flipped / (total || 1) };
}
/**
 * views: [{ video, lm (normalizado, ≥468×3), W, H, box, quality, gray?, crop? }]; views[mainIndex] es
 * el principal y video, el número del video del que sale (con uno solo se puede omitir).
 */
export function reconstruct({ views, mainIndex = 0, canonical, textureSize = 2048 }, onProgress = () => {}) {
  if (!views.length) throw codedError('NO_FRAMES', 'No hay fotogramas válidos.');
  const V = views.map((v) => ({ ...v, quality: Math.max(0.05, v.quality || 0.05), P: landmarksToPixels(v.lm, v.W, v.H) }));
  onProgress('shape', 0);
  const shape = fuseVideos(V, canonical, (p) => onProgress('shape', p));
  onProgress('mesh', 0);
  const sub = new Subdivider(canonical.faces, N_LM, 2);
  const conf1 = confidenceOf(shape, new Subdivider(canonical.faces, N_LM, 1));
  const confidence = Float32Array.from(sub.linear(conf1, 1, 1));
  // Lo que no se pudo medir en un lado se toma, si se puede, del otro lado de la cara.
  const mirrored = borrowSymmetric(shape.positions, conf1.subarray(0, N_LM), canonical, neighborsOf(canonical.faces, N_LM));
  shape.positions = mirrored.positions;
  const fine = sub.smooth(shape.positions);
  const uvs = sub.linear(canonical.uvs, 2);
  const check = checkMesh(fine, sub.faces, sub.smooth(canonical.positions));
  onProgress('texture', 0);
  const texture = bakeTexture({
    views: shape.views, poses: shape.poses, cams: shape.cams, mainIndex, fine, coarse: shape.positions, sub,
    uvFine: uvs, canonical, size: textureSize, onProgress: (p) => onProgress('texture', p),
  });
  const normals = vertexNormals(fine, sub.faces);
  onProgress('light', 0);
  const ao = ambientOcclusion(fine, normals, sub.faces);
  const roughness = Float32Array.from(sub.linear(skinRoughness(canonical), 1));
  const orm = ormTexture(uvs, sub.faces, ao, roughness);
  const ang = shape.poses.map((p) => headAngles(p.R));
  const spanOf = (k) => Math.max(...ang.map((a) => a[k])) - Math.min(...ang.map((a) => a[k]));
  const share = (lo, hi) => confidence.reduce((a, c) => a + (c >= lo && c < hi ? 1 : 0), 0) / confidence.length;
  const zone = zoneOf(canonical); const byZone = ZONES.map((_, z) => { let s = 0; let n = 0; zone.forEach((q, i) => { if (q === z) { s += confidence[i]; n++; } }); return s / n; });
  return {
    ao, roughness, orm, confidence, symmetryShare: mirrored.share, confidenceShares: { firm: share(CONF_FIRM, 2), single: share(CONF_SOME, CONF_FIRM), estimated: share(-1, CONF_SOME) }, confidenceByZone: byZone,
    positions: Float32Array.from(fine), normals: Float32Array.from(normals), tangents: vertexTangents(fine, normals, uvs, sub.faces),
    uvs: Float32Array.from(uvs), faces: sub.faces, control: Float32Array.from(shape.positions),
    texture, check, residual: shape.residual, focal: shape.focal, matched: shape.matched, voted: shape.voted, differences: shape.differences, yawSpan: spanOf('yaw'), pitchSpan: spanOf('pitch'), angles: ang,
  };
}

/* =================================================================== completado del rostro */

/**
 * Completado de relieve y texturizado del rostro (completado-relieve.js y completado-texturizado.js)
 * sobre el resultado de reconstruct. Añade lo que el visor y los archivos necesitan (normales,
 * tangentes, sombras de contacto, rugosidad, precisión, ORM y relieve fino en las UV nuevas).
 * Nunca rompe la reconstrucción: si falla o la calidad no alcanza, devuelve el estado y el motivo,
 * y la app se queda con la captura original.
 */
/**
 * Molde para el completado: la cara promedio de MediaPipe (la misma de la que parte la malla), suavizada
 * y subdividida igual. El casquete de elipsoide no tiene nariz y el ICP no rígido, que solo acerca cada
 * vértice del molde a su punto más cercano, no llega a la punta (con una captura real se quedaba 2 cm
 * corto); con la cara promedio, la nariz ya está en su sitio.
 */
export function faceTemplateOf(canonical) {
  const sub = new Subdivider(canonical.faces, N_LM, 2);
  return { positions: sub.smooth(canonical.positions), faces: sub.faces, colocacion: 'rostro' };
}

export function completeFace(r, canonical, onProgress = () => {}) {
  const t0 = Date.now();
  try {
    const opciones = canonical ? { plantilla: faceTemplateOf(canonical) } : {};
    // La confianza por vértice marca lo medido: lo estimado (rojo en «Ver precisión») se rellena con el
    // reflejo de la otra mitad si se midió, o con la cara promedio.
    const rel = completarRelieve({ positions: r.positions, faces: r.faces, confianza: r.confidence }, { ...opciones, confMin: CONF_SOME }, (stage, p) => onProgress(stage === 'ajuste' ? 0.05 + 0.55 * p : stage === 'listo' ? 0.62 : { molde: 0.01, rigido: 0.03, fusion: 0.6, control: 0.61 }[stage] ?? 0));
    const out = { estado: rel.estado, relieve: rel.metricas, avisos: rel.avisos.slice(), similitud: rel.similitud, molde: rel.molde };
    if (rel.estado !== 'ok') { out.segundos = (Date.now() - t0) / 1000; return out; }
    const tex = texturizarRostro({
      rostro: rel,
      captura: {
        positions: r.positions, faces: r.faces, uvs: r.uvs, texture: r.texture, measured: r.texture.measured,
        extras: [{ data: r.texture.detail.data, size: r.texture.detail.size, neutro: [128, 128, 255, 255], tipo: 'normales' }],
      },
    }, { resolucion: r.texture.size }, (stage, p) => onProgress(0.63 + 0.32 * p));
    if (tex.omitido) { out.estado = 'sin_textura'; out.avisos.push(tex.aviso); out.segundos = (Date.now() - t0) / 1000; return out; }
    onProgress(0.96);
    const positions = Float32Array.from(rel.positions); const faces = Uint32Array.from(rel.faces); const n = positions.length / 3;
    const N = vertexNormals(positions, faces); const uvs = Float32Array.from(tex.uvs);
    const ao = ambientOcclusion(positions, N, faces);
    // Rugosidad y precisión: las del punto más cercano de la captura; lo rellenado cuenta como estimado (0).
    const tree = triangleTree(Float64Array.from(r.positions), r.faces); const rough = new Float32Array(n); const conf = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const q = tree.nearest(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]); const [a, b, c] = [r.faces[q.i * 3], r.faces[q.i * 3 + 1], r.faces[q.i * 3 + 2]];
      rough[i] = q.u * r.roughness[a] + q.v * r.roughness[b] + q.w * r.roughness[c];
      conf[i] = rel.similitud[i] >= 0.7 ? q.u * r.confidence[a] + q.v * r.confidence[b] + q.w * r.confidence[c] : 0;
    }
    Object.assign(out, {
      positions, normals: Float32Array.from(N), tangents: vertexTangents(positions, N, uvs, faces), uvs, faces, ao, roughness: rough, confidence: conf,
      colors: tex.colors, texture: { data: tex.textura.data, size: tex.textura.size, skin: r.texture.skin }, mapa: tex.mapa,
      detail: tex.extras[0], orm: ormTexture(uvs, faces, ao, rough), textura: tex.metricas,
    });
    out.avisos.push(...tex.avisos);
    out.segundos = (Date.now() - t0) / 1000;
    return out;
  } catch (e) {
    return { estado: 'error', error: { code: e.code || 'COMPLETION', message: String(e.message || e) }, avisos: [], segundos: (Date.now() - t0) / 1000 };
  }
}

/** Búferes que se pueden transferir del Worker a la página sin copiarlos. */
function transferables(r) {
  const list = [r.texture.data.buffer, r.texture.detail.data.buffer, r.orm.data.buffer];
  const c = r.completion;
  if (c && c.texture) list.push(c.texture.data.buffer, c.mapa.data.buffer, c.detail.data.buffer, c.orm.data.buffer);
  return list;
}

/* =================================================================== archivos */

/**
 * GLB (glTF 2.0 binario) con malla, normales, UV y textura; si se dan, relieve fino (normalTexture)
 * y textura ORM (sombras de contacto y rugosidad). Unidades: metros.
 * Con colors (RGB 0–1 por vértice) y sin image se crea un GLB de color por vértice (COLOR_0), sin UV
 * ni texturas: en glTF, COLOR_0 multiplica la textura, así que no se ponen los dos a la vez.
 */
export function buildGlb({ positions, normals, uvs = null, faces, image = null, mime, tangents = null, relief = null, reliefMime = 'image/png', ormImage = null, ormMime = 'image/png', colors = null, name = 'face' }) {
  const n = positions.length / 3;
  const pos = Float32Array.from(positions, (v) => v * 0.01);
  const idx = n < 65535 ? Uint16Array.from(faces) : Uint32Array.from(faces);
  const min = [Infinity, Infinity, Infinity]; const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i++) { const c = i % 3; if (pos[i] < min[c]) min[c] = pos[i]; if (pos[i] > max[c]) max[c] = pos[i]; }
  const textured = !!image; const vcol = !textured && !!colors;
  const bump = textured && !!(relief && tangents);
  const imgs = textured ? [{ name: 'face_texture', bytes: image, mime }, ...(bump ? [{ name: 'face_relief', bytes: relief, mime: reliefMime }] : []), ...(ormImage ? [{ name: 'face_orm', bytes: ormImage, mime: ormMime }] : [])] : [];
  // Atributos en orden: POSITION, NORMAL, [TEXCOORD_0 | COLOR_0], índices, [TANGENT], imágenes.
  const third = textured ? Float32Array.from(uvs) : vcol ? Float32Array.from(colors) : null;
  const attrs = [pos, normals, ...(third ? [third] : [])];
  const iIdx = attrs.length; const iTan = bump ? iIdx + 1 : -1; const first = iIdx + 1 + (bump ? 1 : 0); // vista del búfer de la primera imagen
  const parts = [...attrs, idx, ...(bump ? [tangents] : []), ...imgs.map((m) => m.bytes)];
  const views = []; let off = 0;
  parts.forEach((p, i) => {
    views.push({ buffer: 0, byteOffset: off, byteLength: p.byteLength, ...(i < iIdx || i === iTan ? { target: 34962 } : i === iIdx ? { target: 34963 } : {}) });
    off += Math.ceil(p.byteLength / 4) * 4;
  });
  const ormIndex = imgs.findIndex((m) => m.name === 'face_orm');
  const pbr = textured
    ? { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: ormImage ? 1 : bump ? 0.6 : 0.85, ...(ormImage ? { metallicRoughnessTexture: { index: ormIndex } } : {}) }
    : { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.8 };
  const attributes = { POSITION: 0, NORMAL: 1, ...(textured ? { TEXCOORD_0: 2 } : vcol ? { COLOR_0: 2 } : {}), ...(bump ? { TANGENT: iTan } : {}) };
  const json = {
    asset: { version: '2.0', generator: 'FaceOverlay Rostro 3D' },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name }],
    meshes: [{ name: `${name}_mesh`, primitives: [{ attributes, indices: iIdx, material: 0, mode: 4 }] }],
    materials: [{ name: 'face_skin', doubleSided: true, pbrMetallicRoughness: pbr, ...(bump ? { normalTexture: { index: 1, scale: 1 } } : {}), ...(ormImage && textured ? { occlusionTexture: { index: ormIndex, strength: 1 } } : {}) }],
    ...(textured ? {
      textures: imgs.map((_, k) => ({ source: k, sampler: 0 })),
      samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }],
      images: imgs.map((m, k) => ({ name: m.name, bufferView: first + k, mimeType: m.mime })),
    } : {}),
    accessors: [
      { bufferView: 0, componentType: 5126, count: n, type: 'VEC3', min, max },
      { bufferView: 1, componentType: 5126, count: n, type: 'VEC3' },
      ...(third ? [{ bufferView: 2, componentType: 5126, count: n, type: textured ? 'VEC2' : 'VEC3' }] : []),
      { bufferView: iIdx, componentType: idx.BYTES_PER_ELEMENT === 2 ? 5123 : 5125, count: idx.length, type: 'SCALAR' },
      ...(bump ? [{ bufferView: iTan, componentType: 5126, count: n, type: 'VEC4' }] : []),
    ],
    bufferViews: views, buffers: [{ byteLength: off }],
  };
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jl = Math.ceil(text.length / 4) * 4;
  const out = new Uint8Array(12 + 8 + jl + 8 + off);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
  dv.setUint32(12, jl, true); dv.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + jl); out.set(text, 20);
  dv.setUint32(20 + jl, off, true); dv.setUint32(24 + jl, 0x004e4942, true);
  parts.forEach((p, i) => out.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), 28 + jl + views[i].byteOffset));
  return out;
}

/** Comprueba la estructura de un GLB. Devuelve sus datos o lanza un error que dice qué falla. */
export function validateGlb(bytes) {
  const fail = (m) => { throw codedError('GLB', `GLB no válido: ${m}.`); };
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 28 || dv.getUint32(0, true) !== 0x46546c67) fail('falta la cabecera glTF');
  if (dv.getUint32(4, true) !== 2) fail('versión distinta de 2');
  if (dv.getUint32(8, true) !== bytes.length) fail('la longitud declarada no coincide');
  const jl = dv.getUint32(12, true);
  if (jl % 4 || dv.getUint32(16, true) !== 0x4e4f534a) fail('bloque JSON incorrecto');
  const g = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jl)));
  const bl = dv.getUint32(20 + jl, true);
  if (dv.getUint32(24 + jl, true) !== 0x004e4942 || 28 + jl + bl !== bytes.length) fail('bloque binario incorrecto');
  const base = 28 + jl;
  const read = (i) => {
    const a = g.accessors[i]; const v = g.bufferViews[a.bufferView];
    const T = { 5126: Float32Array, 5123: Uint16Array, 5125: Uint32Array }[a.componentType];
    const len = a.count * { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[a.type];
    if (v.byteOffset % T.BYTES_PER_ELEMENT || v.byteOffset + v.byteLength > bl || v.byteLength !== len * T.BYTES_PER_ELEMENT) fail('accesor fuera del búfer');
    return new T(bytes.slice(base + v.byteOffset, base + v.byteOffset + v.byteLength).buffer);
  };
  const prim = g.meshes[0].primitives[0];
  const P = read(prim.attributes.POSITION); const N = read(prim.attributes.NORMAL); const I = read(prim.indices);
  const n = P.length / 3;
  const hasUv = prim.attributes.TEXCOORD_0 !== undefined; const U = hasUv ? read(prim.attributes.TEXCOORD_0) : new Float32Array(0);
  const C = prim.attributes.COLOR_0 !== undefined ? read(prim.attributes.COLOR_0) : null;
  if (!hasUv && !C) fail('no tiene UV ni color por vértice');
  if (N.length !== P.length || (hasUv && U.length !== n * 2)) fail('atributos de distinto tamaño');
  if (C && C.length !== n * 3 && C.length !== n * 4) fail('colores por vértice de distinto tamaño');
  for (const A of [P, N, U, ...(C ? [C] : [])]) for (const x of A) if (!Number.isFinite(x)) fail('hay valores no numéricos');
  if (C) for (const x of C) if (x < -1e-4 || x > 1.0001) fail('color por vértice fuera de 0–1');
  for (const i of I) if (i >= n) fail('índice fuera de rango');
  for (const u of U) if (u < -1e-4 || u > 1.0001) fail('coordenada UV fuera de 0–1');
  for (let i = 0; i < N.length; i += 3) if (Math.abs(Math.hypot(N[i], N[i + 1], N[i + 2]) - 1) > 1e-2) fail('normal sin normalizar');
  if (prim.attributes.TANGENT !== undefined) {
    const T = read(prim.attributes.TANGENT);
    if (T.length !== n * 4) fail('tangentes de distinto tamaño');
    for (let i = 0; i < T.length; i += 4) if (!(Math.abs(Math.hypot(T[i], T[i + 1], T[i + 2]) - 1) < 1e-2) || Math.abs(T[i + 3]) !== 1) fail('tangente incorrecta');
  }
  const images = g.images || [];
  if (hasUv && !images.length) fail('tiene UV pero no textura');
  const iv = images.length ? g.bufferViews[images[0].bufferView] : null;
  const img = iv ? bytes.slice(base + iv.byteOffset, base + iv.byteOffset + iv.byteLength) : null;
  const named = (name) => images.findIndex((m) => m.name === name);
  const mat = g.materials[0];
  if (named('face_orm') >= 0) {
    const k = named('face_orm');
    if (!mat.occlusionTexture || g.textures[mat.occlusionTexture.index].source !== k || g.textures[mat.pbrMetallicRoughness.metallicRoughnessTexture.index].source !== k) fail('la textura de sombras y brillo no está enlazada');
  }
  return { vertices: n, triangles: I.length / 3, image: img, mime: images.length ? images[0].mimeType : null, positions: P, relief: named('face_relief') >= 0, orm: named('face_orm') >= 0, colors: !!C };
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[i] = c >>> 0; }
  return t;
})();

/** ZIP sin compresión (los PNG y el GLB ya van comprimidos). files: [{ name, bytes }] */
export function buildZip(files, date = new Date()) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const parts = []; const central = []; let off = 0;
  for (const { name, bytes } of files) {
    const nm = new TextEncoder().encode(name);
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) crc = CRC[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
    crc = (crc ^ 0xffffffff) >>> 0;
    const common = (dv, o) => {
      dv.setUint16(o, 20, true); dv.setUint16(o + 2, 0x0800, true); dv.setUint16(o + 4, 0, true); dv.setUint16(o + 6, time, true); dv.setUint16(o + 8, day, true);
      dv.setUint32(o + 10, crc, true); dv.setUint32(o + 14, bytes.length, true); dv.setUint32(o + 18, bytes.length, true); dv.setUint16(o + 22, nm.length, true);
    };
    const lh = new Uint8Array(30 + nm.length); const l = new DataView(lh.buffer);
    l.setUint32(0, 0x04034b50, true); common(l, 4); lh.set(nm, 30);
    const ch = new Uint8Array(46 + nm.length); const c = new DataView(ch.buffer);
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); common(c, 6); c.setUint32(42, off, true); ch.set(nm, 46);
    parts.push(lh, bytes); central.push(ch); off += lh.length + bytes.length;
  }
  const size = central.reduce((a, c) => a + c.length, 0);
  const end = new Uint8Array(22); const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, size, true); e.setUint32(16, off, true);
  return [...parts, ...central, end];
}

/* =================================================================== modo Worker */

if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) {
  globalThis.onmessage = (ev) => {
    try {
      const r = reconstruct(ev.data, (stage, p) => globalThis.postMessage({ type: 'progress', stage, p }));
      if (ev.data.completar) r.completion = completeFace(r, ev.data.canonical, (p) => globalThis.postMessage({ type: 'progress', stage: 'complete', p }));
      globalThis.postMessage({ type: 'done', result: r }, transferables(r));
    } catch (e) {
      globalThis.postMessage({ type: 'error', error: { code: e.code || 'ENGINE', message: String(e.message || e) } });
    }
  };
}
