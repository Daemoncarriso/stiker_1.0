/**
 * FaceOverlay — completado-malla.js
 * Herramientas de geometría e imagen del módulo «Completado de relieve y texturizado del rostro».
 * Son funciones puras, sin DOM: se usan en el Web Worker de Rostro 3D y en las pruebas.
 *
 *   - Topología: aristas, lazos de borde, validación y limpieza de un disco, adyacencia.
 *   - Búsquedas: BVH genérico (punto más cercano exacto sobre triángulos, segmentos o puntos).
 *   - Álgebra: Cholesky disperso por bloques con orden de disección anidada, difusión armónica,
 *     autovalores de Jacobi, transformación de semejanza (Horn/Umeyama).
 *   - Imagen: transformada de distancia con el píxel conocido más cercano, desenfoque gaussiano,
 *     rasterizado en espacio UV, muestreo bilineal e inpainting de Telea (como cv2.inpaint).
 *   - Delaunay 2D (Bowyer–Watson) y lectura de mallas .obj / .ply / .glb.
 */

export function codedError(code, message) { const e = new Error(message); e.code = code; return e; }
export const smoothstep = (t) => { const x = Math.min(1, Math.max(0, t)); return x * x * (3 - 2 * x); };

/** Generador pseudoaleatorio con semilla (mulberry32): mismos resultados en cada ejecución. */
export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/* =================================================================== topología */

/** Aristas únicas (a < b) y cuántos triángulos usan cada una. */
export function uniqueEdges(F, n) {
  const map = new Map(); const ea = []; const eb = []; const count = [];
  for (let t = 0; t < F.length / 3; t++) {
    for (let k = 0; k < 3; k++) {
      const a = F[t * 3 + k]; const b = F[t * 3 + (k + 1) % 3];
      const lo = a < b ? a : b; const hi = a < b ? b : a; const key = lo * n + hi;
      let e = map.get(key);
      if (e === undefined) { e = ea.length; map.set(key, e); ea.push(lo); eb.push(hi); count.push(0); }
      count[e]++;
    }
  }
  return { a: Int32Array.from(ea), b: Int32Array.from(eb), count: Int32Array.from(count), map, n };
}

/** Vecinos de cada vértice en formato CSR (off, list). */
export function adjacency(F, n, E = uniqueEdges(F, n)) {
  const deg = new Int32Array(n);
  for (let e = 0; e < E.a.length; e++) { deg[E.a[e]]++; deg[E.b[e]]++; }
  const off = new Int32Array(n + 1); for (let i = 0; i < n; i++) off[i + 1] = off[i] + deg[i];
  const fill = off.slice(0, n); const list = new Int32Array(off[n]);
  for (let e = 0; e < E.a.length; e++) { const a = E.a[e]; const b = E.b[e]; list[fill[a]++] = b; list[fill[b]++] = a; }
  return { off, list, edges: E };
}

/** Lazos de borde, recorridos en el sentido de los triángulos, del más largo al más corto. */
export function borderLoops(X, F, n, E = uniqueEdges(F, n)) {
  const next = new Map(); let bad = 0;
  for (let t = 0; t < F.length / 3; t++) {
    for (let k = 0; k < 3; k++) {
      const a = F[t * 3 + k]; const b = F[t * 3 + (k + 1) % 3];
      const key = (a < b ? a : b) * n + (a < b ? b : a);
      if (E.count[E.map.get(key)] === 1) { if (next.has(a)) bad++; next.set(a, b); }
    }
  }
  const seen = new Set(); const loops = [];
  for (const s of next.keys()) {
    if (seen.has(s)) continue;
    const verts = []; let v = s; let length = 0;
    while (!seen.has(v)) {
      seen.add(v); verts.push(v);
      const w = next.get(v);
      if (w === undefined) { bad++; break; }
      length += Math.hypot(X[w * 3] - X[v * 3], X[w * 3 + 1] - X[v * 3 + 1], X[w * 3 + 2] - X[v * 3 + 2]);
      v = w;
    }
    if (v !== s) bad++;
    loops.push({ vertices: Int32Array.from(verts), length });
  }
  loops.sort((p, q) => q.length - p.length);
  return { loops, bad };
}

function unionFind(n) {
  const p = new Int32Array(n); for (let i = 0; i < n; i++) p[i] = i;
  const find = (x) => { while (p[x] !== x) { p[x] = p[p[x]]; x = p[x]; } return x; };
  return { find, union: (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) p[ra] = rb; } };
}

/** Triángulos que usa cada vértice (CSR). */
function vertexFaces(F, n) {
  const off = new Int32Array(n + 1);
  for (let i = 0; i < F.length; i++) off[F[i] + 1]++;
  for (let i = 0; i < n; i++) off[i + 1] += off[i];
  const fill = off.slice(0, n); const list = new Int32Array(F.length);
  for (let i = 0; i < F.length; i++) list[fill[F[i]]++] = (i / 3) | 0;
  return { off, list };
}

/** Grupos de triángulos alrededor de un vértice (más de uno = vértice no-manifold). */
function fansOf(v, F, vf) {
  const faces = vf.list.subarray(vf.off[v], vf.off[v + 1]);
  const uf = unionFind(faces.length);
  for (let i = 0; i < faces.length; i++) {
    for (let j = i + 1; j < faces.length; j++) {
      // Dos triángulos del mismo vértice están en el mismo abanico si comparten otra arista.
      let shared = 0;
      for (let a = 0; a < 3; a++) { const x = F[faces[i] * 3 + a]; if (x === v) continue; for (let b = 0; b < 3; b++) if (F[faces[j] * 3 + b] === x) shared++; }
      if (shared) uf.union(i, j);
    }
  }
  const groups = new Map();
  for (let i = 0; i < faces.length; i++) { const r = uf.find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(faces[i]); }
  return [...groups.values()];
}

const triNormal = (X, a, b, c, out) => {
  const ux = X[b * 3] - X[a * 3]; const uy = X[b * 3 + 1] - X[a * 3 + 1]; const uz = X[b * 3 + 2] - X[a * 3 + 2];
  const vx = X[c * 3] - X[a * 3]; const vy = X[c * 3 + 1] - X[a * 3 + 1]; const vz = X[c * 3 + 2] - X[a * 3 + 2];
  out[0] = uy * vz - uz * vy; out[1] = uz * vx - ux * vz; out[2] = ux * vy - uy * vx;
  return Math.hypot(out[0], out[1], out[2]);
};

/**
 * Comprueba que la malla sea un disco topológico: un solo borde, característica de Euler 1, una sola
 * pieza, aristas y vértices manifold, orientación coherente y (si se da ref) ningún triángulo volteado.
 */
export function checkDisk(X, F, n, ref = null) {
  const nF = F.length / 3; const E = uniqueEdges(F, n);
  let nonManifoldEdges = 0; for (const c of E.count) if (c > 2) nonManifoldEdges++;
  const dir = new Set(); let inconsistent = 0;
  for (let t = 0; t < nF; t++) for (let k = 0; k < 3; k++) { const key = F[t * 3 + k] * n + F[t * 3 + (k + 1) % 3]; if (dir.has(key)) inconsistent++; else dir.add(key); }
  const used = new Uint8Array(n); for (const v of F) used[v] = 1;
  let nUsed = 0; for (const u of used) nUsed += u;
  const vf = vertexFaces(F, n); let nonManifoldVerts = 0;
  for (let v = 0; v < n; v++) if (used[v] && fansOf(v, F, vf).length > 1) nonManifoldVerts++;
  const uf = unionFind(n); for (let e = 0; e < E.a.length; e++) uf.union(E.a[e], E.b[e]);
  const roots = new Set(); for (let v = 0; v < n; v++) if (used[v]) roots.add(uf.find(v));
  const { loops, bad } = borderLoops(X, F, n, E);
  let flipped = 0; let degenerate = 0;
  if (ref) {
    const a = [0, 0, 0]; const b = [0, 0, 0];
    for (let t = 0; t < nF; t++) {
      const la = triNormal(X, F[t * 3], F[t * 3 + 1], F[t * 3 + 2], a); triNormal(ref, F[t * 3], F[t * 3 + 1], F[t * 3 + 2], b);
      if (la < 1e-14) degenerate++; else if (a[0] * b[0] + a[1] * b[1] + a[2] * b[2] <= 0) flipped++;
    }
  }
  const euler = nUsed - E.a.length + nF;
  const ok = loops.length === 1 && bad === 0 && euler === 1 && nonManifoldEdges === 0 && nonManifoldVerts === 0 && inconsistent === 0 && roots.size === 1 && flipped === 0 && degenerate === 0;
  return { ok, loops: loops.length, euler, nonManifoldEdges, nonManifoldVerts, inconsistent, components: roots.size, flipped, degenerate, border: loops[0] ? loops[0].vertices : new Int32Array(0) };
}

/**
 * Limpia una malla recortada hasta dejarla como disco: se queda la pieza más grande, separa los
 * vértices con dos abanicos (se queda el mayor), quita los triángulos sueltos del borde y cierra
 * huecos pequeños. Devuelve los triángulos que quedan.
 */
export function cleanDisk(X, F0, n, { removeEars = 2 } = {}) {
  let F = Uint32Array.from(F0);
  for (let pass = 0; pass < 30; pass++) {
    const nF = F.length / 3; const keep = new Uint8Array(nF).fill(1); let changed = false;
    const E = uniqueEdges(F, n);
    // 1) Aristas usadas por más de dos triángulos: se quitan los sobrantes.
    const seenEdge = new Int32Array(E.a.length);
    for (let t = 0; t < nF; t++) for (let k = 0; k < 3; k++) {
      const a = F[t * 3 + k]; const b = F[t * 3 + (k + 1) % 3]; const e = E.map.get((a < b ? a : b) * n + (a < b ? b : a));
      if (++seenEdge[e] > 2 && keep[t]) { keep[t] = 0; changed = true; }
    }
    // 2) Pieza más grande (por triángulos que comparten arista).
    const uf = unionFind(nF); const owner = new Int32Array(E.a.length).fill(-1);
    for (let t = 0; t < nF; t++) for (let k = 0; k < 3; k++) {
      const a = F[t * 3 + k]; const b = F[t * 3 + (k + 1) % 3]; const e = E.map.get((a < b ? a : b) * n + (a < b ? b : a));
      if (owner[e] < 0) owner[e] = t; else uf.union(owner[e], t);
    }
    const size = new Map(); for (let t = 0; t < nF; t++) { const r = uf.find(t); size.set(r, (size.get(r) || 0) + 1); }
    let best = -1; let bestN = 0; for (const [r, c] of size) if (c > bestN) { best = r; bestN = c; }
    for (let t = 0; t < nF; t++) if (keep[t] && uf.find(t) !== best) { keep[t] = 0; changed = true; }
    // 3) Puntas del borde: triángulos con dos aristas de borde.
    if (pass < removeEars) {
      for (let t = 0; t < nF; t++) {
        if (!keep[t]) continue;
        let border = 0;
        for (let k = 0; k < 3; k++) { const a = F[t * 3 + k]; const b = F[t * 3 + (k + 1) % 3]; if (E.count[E.map.get((a < b ? a : b) * n + (a < b ? b : a))] === 1) border++; }
        if (border >= 2) { keep[t] = 0; changed = true; }
      }
    }
    if (changed) { F = F.filter((_, i) => keep[(i / 3) | 0]); continue; }
    // 4) Vértices con dos abanicos: se conserva el abanico con más triángulos.
    const vf = vertexFaces(F, n); const drop = new Uint8Array(nF);
    const used = new Uint8Array(n); for (const v of F) used[v] = 1;
    for (let v = 0; v < n; v++) {
      if (!used[v]) continue;
      const fans = fansOf(v, F, vf);
      if (fans.length > 1) { fans.sort((p, q) => q.length - p.length); for (const g of fans.slice(1)) for (const t of g) drop[t] = 1; changed = true; }
    }
    if (changed) { F = F.filter((_, i) => !drop[(i / 3) | 0]); continue; }
    // 5) Huecos interiores pequeños: se cierran en abanico desde su primer vértice.
    const { loops } = borderLoops(X, F, n, E);
    if (loops.length > 1) {
      const add = [];
      for (const L of loops.slice(1)) {
        if (L.vertices.length > 12) throw codedError('NOT_DISK', `Quedó un hueco de ${L.vertices.length} vértices al recortar el rostro.`);
        const v = L.vertices; // el borde va en el sentido de los triángulos: el relleno va al revés
        for (let i = 1; i + 1 < v.length; i++) add.push(v[0], v[i + 1], v[i]);
      }
      const G = new Uint32Array(F.length + add.length); G.set(F); G.set(add, F.length); F = G;
      continue;
    }
    break;
  }
  return F;
}

/** Quita los vértices sin triángulos. Devuelve el índice nuevo de cada vértice viejo (−1 si se quitó). */
export function compactMesh(n, F) {
  const map = new Int32Array(n).fill(-1); let m = 0;
  for (const v of F) if (map[v] < 0) map[v] = m++;
  // Conserva el orden original de los vértices.
  const order = []; for (let v = 0; v < n; v++) if (map[v] >= 0) order.push(v);
  const remap = new Int32Array(n).fill(-1); order.forEach((v, i) => { remap[v] = i; });
  return { map: remap, count: order.length, old: Int32Array.from(order), faces: Uint32Array.from(F, (v) => remap[v]) };
}

/** Normales por vértice ponderadas por área. */
export function vertexNormals(X, F, n = X.length / 3) {
  const N = new Float64Array(n * 3); const c = [0, 0, 0];
  for (let t = 0; t < F.length / 3; t++) {
    const a = F[t * 3]; const b = F[t * 3 + 1]; const d = F[t * 3 + 2]; triNormal(X, a, b, d, c);
    for (const v of [a, b, d]) { N[v * 3] += c[0]; N[v * 3 + 1] += c[1]; N[v * 3 + 2] += c[2]; }
  }
  for (let i = 0; i < n; i++) { const l = Math.hypot(N[i * 3], N[i * 3 + 1], N[i * 3 + 2]) || 1; N[i * 3] /= l; N[i * 3 + 1] /= l; N[i * 3 + 2] /= l; }
  return N;
}

/** Normal unitaria de cada triángulo. */
export function faceNormals(X, F) {
  const nF = F.length / 3; const N = new Float64Array(nF * 3); const c = [0, 0, 0];
  for (let t = 0; t < nF; t++) { const l = triNormal(X, F[t * 3], F[t * 3 + 1], F[t * 3 + 2], c) || 1; N[t * 3] = c[0] / l; N[t * 3 + 1] = c[1] / l; N[t * 3 + 2] = c[2] / l; }
  return N;
}

export function meanEdgeLength(X, E) {
  let s = 0; for (let e = 0; e < E.a.length; e++) { const a = E.a[e]; const b = E.b[e]; s += Math.hypot(X[a * 3] - X[b * 3], X[a * 3 + 1] - X[b * 3 + 1], X[a * 3 + 2] - X[b * 3 + 2]); }
  return s / Math.max(1, E.a.length);
}

/** Saltos de arista hasta el conjunto de partida más cercano (BFS). Infinity si no se llega. */
export function hops(adj, n, sources) {
  const d = new Float64Array(n).fill(Infinity); const q = new Int32Array(n); let h = 0; let tl = 0;
  for (let i = 0; i < n; i++) if (sources[i]) { d[i] = 0; q[tl++] = i; }
  while (h < tl) { const v = q[h++]; for (let k = adj.off[v]; k < adj.off[v + 1]; k++) { const w = adj.list[k]; if (d[w] === Infinity) { d[w] = d[v] + 1; q[tl++] = w; } } }
  return d;
}

/** Muestras repartidas por área sobre la superficie: posición y triángulo de cada una. */
export function sampleSurface(X, F, count, seed = 1) {
  const nF = F.length / 3; const cum = new Float64Array(nF); const c = [0, 0, 0]; let tot = 0;
  for (let t = 0; t < nF; t++) { tot += 0.5 * triNormal(X, F[t * 3], F[t * 3 + 1], F[t * 3 + 2], c); cum[t] = tot; }
  const R = rng(seed); const P = new Float64Array(count * 3); const tri = new Int32Array(count);
  for (let s = 0; s < count; s++) {
    const r = R() * tot; let lo = 0; let hi = nF - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] < r) lo = m + 1; else hi = m; }
    let u = R(); let v = R(); if (u + v > 1) { u = 1 - u; v = 1 - v; }
    const a = F[lo * 3]; const b = F[lo * 3 + 1]; const d = F[lo * 3 + 2];
    for (let k = 0; k < 3; k++) P[s * 3 + k] = X[a * 3 + k] + u * (X[b * 3 + k] - X[a * 3 + k]) + v * (X[d * 3 + k] - X[a * 3 + k]);
    tri[s] = lo;
  }
  return { P, tri, area: tot };
}

/* =================================================================== búsquedas */

/**
 * BVH genérico. boxOf(i, out6) da la caja de la primitiva i; closestOf(i, qx, qy, qz, res) devuelve la
 * distancia al cuadrado y rellena res con los datos del punto más cercano.
 */
export class BVH {
  constructor(count, boxOf, closestOf, leaf = 4) {
    this.closestOf = closestOf; this.count = count;
    const box = new Float64Array(count * 6); const cen = new Float64Array(count * 3); const b = new Float64Array(6);
    for (let i = 0; i < count; i++) { boxOf(i, b); box.set(b, i * 6); for (let k = 0; k < 3; k++) cen[i * 3 + k] = 0.5 * (b[k] + b[k + 3]); }
    const order = new Int32Array(count); for (let i = 0; i < count; i++) order[i] = i;
    const nodes = []; // [minx,miny,minz,maxx,maxy,maxz,left,right,start,cnt]
    const build = (s, e) => {
      const id = nodes.length; const nd = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity, -1, -1, s, e - s]; nodes.push(nd);
      let cmin = [Infinity, Infinity, Infinity]; let cmax = [-Infinity, -Infinity, -Infinity];
      for (let k = s; k < e; k++) {
        const i = order[k];
        for (let d = 0; d < 3; d++) { nd[d] = Math.min(nd[d], box[i * 6 + d]); nd[d + 3] = Math.max(nd[d + 3], box[i * 6 + d + 3]); cmin[d] = Math.min(cmin[d], cen[i * 3 + d]); cmax[d] = Math.max(cmax[d], cen[i * 3 + d]); }
      }
      if (e - s <= leaf) return id;
      let ax = 0; for (let d = 1; d < 3; d++) if (cmax[d] - cmin[d] > cmax[ax] - cmin[ax]) ax = d;
      if (cmax[ax] - cmin[ax] <= 0) return id;
      const part = Array.from(order.subarray(s, e)).sort((p, q) => cen[p * 3 + ax] - cen[q * 3 + ax]);
      order.set(part, s);
      const m = (s + e) >> 1;
      nd[6] = build(s, m); nd[7] = build(m, e); nd[9] = 0;
      return id;
    };
    if (count) build(0, count);
    const N = nodes.length; this.bb = new Float64Array(N * 6); this.kids = new Int32Array(N * 2); this.range = new Int32Array(N * 2);
    nodes.forEach((nd, i) => { for (let k = 0; k < 6; k++) this.bb[i * 6 + k] = nd[k]; this.kids[i * 2] = nd[6]; this.kids[i * 2 + 1] = nd[7]; this.range[i * 2] = nd[8]; this.range[i * 2 + 1] = nd[9]; });
    this.order = order; this.stack = new Int32Array(Math.max(64, N));
    this.tmp = {}; this.res = {};
  }

  boxDist2(i, x, y, z) {
    const b = this.bb; const o = i * 6;
    const dx = x < b[o] ? b[o] - x : (x > b[o + 3] ? x - b[o + 3] : 0);
    const dy = y < b[o + 1] ? b[o + 1] - y : (y > b[o + 4] ? y - b[o + 4] : 0);
    const dz = z < b[o + 2] ? b[o + 2] - z : (z > b[o + 5] ? z - b[o + 5] : 0);
    return dx * dx + dy * dy + dz * dz;
  }

  /** Primitiva más cercana a (x, y, z). Devuelve res (con res.i y res.d2) o null si no hay ninguna. */
  nearest(x, y, z, maxD2 = Infinity) {
    if (!this.count) return null;
    let best = maxD2; let found = false; let res = this.res; let tmp = this.tmp;
    const st = this.stack; let sp = 0; st[sp++] = 0;
    while (sp) {
      const nd = st[--sp];
      if (this.boxDist2(nd, x, y, z) >= best) continue;
      const cnt = this.range[nd * 2 + 1];
      if (cnt) {
        const s = this.range[nd * 2];
        for (let k = s; k < s + cnt; k++) {
          const i = this.order[k]; const d2 = this.closestOf(i, x, y, z, tmp);
          if (d2 < best) { best = d2; tmp.i = i; tmp.d2 = d2; const sw = res; res = tmp; tmp = sw; found = true; }
        }
      } else {
        const l = this.kids[nd * 2]; const r = this.kids[nd * 2 + 1];
        const dl = this.boxDist2(l, x, y, z); const dr = this.boxDist2(r, x, y, z);
        if (dl < dr) { if (dr < best) st[sp++] = r; if (dl < best) st[sp++] = l; } else { if (dl < best) st[sp++] = l; if (dr < best) st[sp++] = r; }
      }
    }
    this.res = res; this.tmp = tmp;
    return found ? res : null;
  }
}

/** Punto más cercano de un triángulo (Ericson, «Real-Time Collision Detection», 5.1.5). */
function closestOnTriangle(px, py, pz, X, a, b, c, out) {
  const ax = X[a * 3]; const ay = X[a * 3 + 1]; const az = X[a * 3 + 2];
  const abx = X[b * 3] - ax; const aby = X[b * 3 + 1] - ay; const abz = X[b * 3 + 2] - az;
  const acx = X[c * 3] - ax; const acy = X[c * 3 + 1] - ay; const acz = X[c * 3 + 2] - az;
  const apx = px - ax; const apy = py - ay; const apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz; const d2 = acx * apx + acy * apy + acz * apz;
  let u; let v; let w;
  if (d1 <= 0 && d2 <= 0) { u = 1; v = 0; w = 0; } else {
    const bpx = px - X[b * 3]; const bpy = py - X[b * 3 + 1]; const bpz = pz - X[b * 3 + 2];
    const d3 = abx * bpx + aby * bpy + abz * bpz; const d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) { u = 0; v = 1; w = 0; } else {
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) { const t = d1 / (d1 - d3); u = 1 - t; v = t; w = 0; } else {
        const cpx = px - X[c * 3]; const cpy = py - X[c * 3 + 1]; const cpz = pz - X[c * 3 + 2];
        const d5 = abx * cpx + aby * cpy + abz * cpz; const d6 = acx * cpx + acy * cpy + acz * cpz;
        if (d6 >= 0 && d5 <= d6) { u = 0; v = 0; w = 1; } else {
          const vb = d5 * d2 - d1 * d6;
          if (vb <= 0 && d2 >= 0 && d6 <= 0) { const t = d2 / (d2 - d6); u = 1 - t; v = 0; w = t; } else {
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const t = (d4 - d3) / ((d4 - d3) + (d5 - d6)); u = 0; v = 1 - t; w = t; } else {
              const den = 1 / (va + vb + vc); v = vb * den; w = vc * den; u = 1 - v - w;
            }
          }
        }
      }
    }
  }
  const qx = ax + v * abx + w * acx; const qy = ay + v * aby + w * acy; const qz = az + v * abz + w * acz;
  out.x = qx; out.y = qy; out.z = qz; out.u = u; out.v = v; out.w = w;
  return (px - qx) ** 2 + (py - qy) ** 2 + (pz - qz) ** 2;
}

/** BVH de triángulos: punto más cercano exacto, con el triángulo y sus coordenadas baricéntricas. */
export function triangleTree(X, F) {
  return new BVH(F.length / 3, (t, o) => {
    for (let d = 0; d < 3; d++) { o[d] = Infinity; o[d + 3] = -Infinity; }
    for (let k = 0; k < 3; k++) { const v = F[t * 3 + k]; for (let d = 0; d < 3; d++) { o[d] = Math.min(o[d], X[v * 3 + d]); o[d + 3] = Math.max(o[d + 3], X[v * 3 + d]); } }
  }, (t, x, y, z, out) => closestOnTriangle(x, y, z, X, F[t * 3], F[t * 3 + 1], F[t * 3 + 2], out));
}

/** BVH de segmentos (pares de vértices en S). */
export function segmentTree(X, S) {
  return new BVH(S.length / 2, (s, o) => {
    const a = S[s * 2]; const b = S[s * 2 + 1];
    for (let d = 0; d < 3; d++) { o[d] = Math.min(X[a * 3 + d], X[b * 3 + d]); o[d + 3] = Math.max(X[a * 3 + d], X[b * 3 + d]); }
  }, (s, x, y, z, out) => {
    const a = S[s * 2]; const b = S[s * 2 + 1];
    const ex = X[b * 3] - X[a * 3]; const ey = X[b * 3 + 1] - X[a * 3 + 1]; const ez = X[b * 3 + 2] - X[a * 3 + 2];
    const l2 = ex * ex + ey * ey + ez * ez;
    const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - X[a * 3]) * ex + (y - X[a * 3 + 1]) * ey + (z - X[a * 3 + 2]) * ez) / l2)) : 0;
    out.x = X[a * 3] + t * ex; out.y = X[a * 3 + 1] + t * ey; out.z = X[a * 3 + 2] + t * ez;
    return (x - out.x) ** 2 + (y - out.y) ** 2 + (z - out.z) ** 2;
  });
}

/** BVH de puntos; ids opcional para usar solo algunos vértices. */
export function pointTree(X, ids = null) {
  const m = ids ? ids.length : X.length / 3; const at = ids ? (i) => ids[i] : (i) => i;
  return new BVH(m, (i, o) => { const v = at(i); for (let d = 0; d < 3; d++) { o[d] = X[v * 3 + d]; o[d + 3] = X[v * 3 + d]; } },
    (i, x, y, z, out) => { const v = at(i); out.v = v; return (x - X[v * 3]) ** 2 + (y - X[v * 3 + 1]) ** 2 + (z - X[v * 3 + 2]) ** 2; }, 8);
}

/* =================================================================== álgebra */

/** Autovalores y autovectores de una matriz simétrica pequeña (Jacobi). Columnas de V, de mayor a menor. */
export function jacobiEigen(A0, n) {
  const A = Float64Array.from(A0); const V = new Float64Array(n * n); for (let i = 0; i < n; i++) V[i * n + i] = 1;
  for (let sweep = 0; sweep < 60; sweep++) {
    let off = 0; for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) off += A[i * n + j] ** 2;
    if (off < 1e-30) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = A[p * n + q]; if (Math.abs(apq) < 1e-300) continue;
        const th = (A[q * n + q] - A[p * n + p]) / (2 * apq);
        const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)); const c = 1 / Math.sqrt(t * t + 1); const s = t * c;
        for (let k = 0; k < n; k++) { const akp = A[k * n + p]; const akq = A[k * n + q]; A[k * n + p] = c * akp - s * akq; A[k * n + q] = s * akp + c * akq; }
        for (let k = 0; k < n; k++) { const apk = A[p * n + k]; const aqk = A[q * n + k]; A[p * n + k] = c * apk - s * aqk; A[q * n + k] = s * apk + c * aqk; }
        for (let k = 0; k < n; k++) { const vkp = V[k * n + p]; const vkq = V[k * n + q]; V[k * n + p] = c * vkp - s * vkq; V[k * n + q] = s * vkp + c * vkq; }
      }
    }
  }
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => A[b * n + b] - A[a * n + a]);
  return { values: idx.map((i) => A[i * n + i]), vectors: idx.map((i) => Array.from({ length: n }, (_, k) => V[k * n + i])) };
}

/**
 * Semejanza (s, R, t) que minimiza ||s·R·a + t − b|| (Umeyama). La rotación sale del método de Horn
 * con cuaterniones, que da siempre det(R) = +1, igual que la corrección D de Umeyama.
 */
export function similarityTransform(A, B, m) {
  const ma = [0, 0, 0]; const mb = [0, 0, 0];
  for (let i = 0; i < m; i++) for (let d = 0; d < 3; d++) { ma[d] += A[i * 3 + d] / m; mb[d] += B[i * 3 + d] / m; }
  const S = new Float64Array(9); let va = 0;
  for (let i = 0; i < m; i++) {
    const a = [A[i * 3] - ma[0], A[i * 3 + 1] - ma[1], A[i * 3 + 2] - ma[2]]; const b = [B[i * 3] - mb[0], B[i * 3 + 1] - mb[1], B[i * 3 + 2] - mb[2]];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) S[r * 3 + c] += a[r] * b[c];
    va += a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
  }
  const [xx, xy, xz, yx, yy, yz, zx, zy, zz] = S;
  const N = [xx + yy + zz, yz - zy, zx - xz, xy - yx, yz - zy, xx - yy - zz, xy + yx, zx + xz, zx - xz, xy + yx, -xx + yy - zz, yz + zy, xy - yx, zx + xz, yz + zy, -xx - yy + zz];
  const [w, x, y, z] = jacobiEigen(N, 4).vectors[0];
  const R = [w * w + x * x - y * y - z * z, 2 * (x * y - w * z), 2 * (x * z + w * y), 2 * (x * y + w * z), w * w - x * x + y * y - z * z, 2 * (y * z - w * x), 2 * (x * z - w * y), 2 * (y * z + w * x), w * w - x * x - y * y + z * z];
  let num = 0;
  for (let i = 0; i < m; i++) {
    const a = [A[i * 3] - ma[0], A[i * 3 + 1] - ma[1], A[i * 3 + 2] - ma[2]];
    for (let r = 0; r < 3; r++) num += (B[i * 3 + r] - mb[r]) * (R[r * 3] * a[0] + R[r * 3 + 1] * a[1] + R[r * 3 + 2] * a[2]);
  }
  const s = va > 0 ? num / va : 1;
  const t = [0, 1, 2].map((r) => mb[r] - s * (R[r * 3] * ma[0] + R[r * 3 + 1] * ma[1] + R[r * 3 + 2] * ma[2]));
  return { s, R, t };
}

/** Orden de disección anidada geométrica: separa por la mediana del eje más largo y deja el separador al final. */
function nestedDissection(n, off, list, coords) {
  const order = new Int32Array(n); let pos = 0; const stamp = new Int32Array(n).fill(-1); let call = 0;
  const rec = (nodes) => {
    if (nodes.length <= 32) { for (const v of nodes) order[pos++] = v; return; }
    let lo = [Infinity, Infinity, Infinity]; let hi = [-Infinity, -Infinity, -Infinity];
    for (const v of nodes) for (let d = 0; d < 3; d++) { lo[d] = Math.min(lo[d], coords[v * 3 + d]); hi[d] = Math.max(hi[d], coords[v * 3 + d]); }
    let ax = 0; for (let d = 1; d < 3; d++) if (hi[d] - lo[d] > hi[ax] - lo[ax]) ax = d;
    const sorted = Array.from(nodes).sort((p, q) => coords[p * 3 + ax] - coords[q * 3 + ax]);
    const m = sorted.length >> 1; const L = call * 2 + 1; const Rt = call * 2 + 2; call++;
    for (let i = 0; i < sorted.length; i++) stamp[sorted[i]] = i < m ? L : Rt;
    const left = []; const sep = [];
    for (let i = 0; i < m; i++) { const v = sorted[i]; let cut = false; for (let k = off[v]; k < off[v + 1]; k++) if (stamp[list[k]] === Rt) { cut = true; break; } (cut ? sep : left).push(v); }
    const right = sorted.slice(m);
    for (const v of sep) stamp[v] = -1;
    rec(left); rec(right);
    for (const v of sep) order[pos++] = v;
  };
  const all = []; for (let i = 0; i < n; i++) all.push(i);
  rec(all);
  return order;
}

/**
 * Cholesky disperso por bloques (L·Lᵀ) para matrices simétricas definidas positivas cuya estructura es
 * la de un grafo (off, list) con bloques b×b. La parte simbólica se calcula una vez; factor() acepta
 * valores nuevos con la misma estructura (lo que hace el ICP no rígido en cada iteración).
 */
export class BlockCholesky {
  constructor(n, b, off, list, coords) {
    this.n = n; this.b = b; this.off = off; this.list = list;
    const perm = nestedDissection(n, off, list, coords); const inv = new Int32Array(n); for (let k = 0; k < n; k++) inv[perm[k]] = k;
    this.perm = perm; this.inv = inv;
    // Estructura de L: columna k = vecinos posteriores ∪ estructura de sus hijos en el árbol de eliminación.
    const struct = new Array(n); const children = Array.from({ length: n }, () => []); const mark = new Int32Array(n).fill(-1);
    let nnz = 0;
    for (let k = 0; k < n; k++) {
      const v = perm[k]; const s = [];
      for (let q = off[v]; q < off[v + 1]; q++) { const j = inv[list[q]]; if (j > k && mark[j] !== k) { mark[j] = k; s.push(j); } }
      for (const c of children[k]) for (const j of struct[c]) if (j > k && mark[j] !== k) { mark[j] = k; s.push(j); }
      s.sort((p, q) => p - q); struct[k] = Int32Array.from(s); nnz += s.length;
      if (s.length) children[s[0]].push(k);
    }
    this.Lp = new Int32Array(n + 1); this.Li = new Int32Array(nnz);
    for (let k = 0; k < n; k++) { this.Lp[k + 1] = this.Lp[k] + struct[k].length; this.Li.set(struct[k], this.Lp[k]); }
    const bb = b * b; this.Lx = new Float64Array(nnz * bb); this.Ld = new Float64Array(n * bb);
    this.W = new Float64Array(n * bb); this.nnz = nnz;
  }

  /** diag: n bloques b×b (fila mayor). offv: un bloque por entrada de list, A(i, list[q]). */
  factor(diag, offv) {
    const { n, b, off, list, perm, inv, Lp, Li, Lx, Ld, W } = this; const bb = b * b;
    const head = new Int32Array(n).fill(-1); const next = new Int32Array(n); const pos = new Int32Array(n);
    const D = new Float64Array(bb); const tmp = new Float64Array(bb);
    for (let k = 0; k < n; k++) {
      const v = perm[k];
      for (let e = 0; e < bb; e++) D[e] = diag[v * bb + e];
      for (let q = Lp[k]; q < Lp[k + 1]; q++) W.fill(0, Li[q] * bb, Li[q] * bb + bb);
      // A(i, k) para i > k: es la traspuesta del bloque guardado en la fila de v.
      for (let q = off[v]; q < off[v + 1]; q++) {
        const i = inv[list[q]]; if (i <= k) continue;
        for (let r = 0; r < b; r++) for (let c = 0; c < b; c++) W[i * bb + r * b + c] += offv[q * bb + c * b + r];
      }
      // Actualizaciones de las columnas anteriores que tienen un valor en la fila k.
      let c = head[k];
      while (c !== -1) {
        const nc = next[c]; const p = pos[c]; const o = p * bb;
        // D -= Lkc·Lkcᵀ
        for (let r = 0; r < b; r++) for (let s = 0; s < b; s++) { let a = 0; for (let t = 0; t < b; t++) a += Lx[o + r * b + t] * Lx[o + s * b + t]; D[r * b + s] -= a; }
        if (b === 4) {
          // W(i) -= L(i,c)·L(k,c)ᵀ, desarrollado para bloques 4×4 (el caso del ICP no rígido).
          const k0 = Lx[o]; const k1 = Lx[o + 1]; const k2 = Lx[o + 2]; const k3 = Lx[o + 3]; const k4 = Lx[o + 4]; const k5 = Lx[o + 5]; const k6 = Lx[o + 6]; const k7 = Lx[o + 7];
          const k8 = Lx[o + 8]; const k9 = Lx[o + 9]; const k10 = Lx[o + 10]; const k11 = Lx[o + 11]; const k12 = Lx[o + 12]; const k13 = Lx[o + 13]; const k14 = Lx[o + 14]; const k15 = Lx[o + 15];
          const end = Lp[c + 1];
          for (let q = p + 1; q < end; q++) {
            const oi = q * 16; const wi = Li[q] * 16;
            for (let r = 0; r < 4; r++) {
              const a0 = Lx[oi + r * 4]; const a1 = Lx[oi + r * 4 + 1]; const a2 = Lx[oi + r * 4 + 2]; const a3 = Lx[oi + r * 4 + 3]; const w = wi + r * 4;
              W[w] -= a0 * k0 + a1 * k1 + a2 * k2 + a3 * k3;
              W[w + 1] -= a0 * k4 + a1 * k5 + a2 * k6 + a3 * k7;
              W[w + 2] -= a0 * k8 + a1 * k9 + a2 * k10 + a3 * k11;
              W[w + 3] -= a0 * k12 + a1 * k13 + a2 * k14 + a3 * k15;
            }
          }
        } else {
          for (let q = p + 1; q < Lp[c + 1]; q++) {
            const i = Li[q]; const oi = q * bb; const wi = i * bb;
            for (let r = 0; r < b; r++) for (let s = 0; s < b; s++) { let a = 0; for (let t = 0; t < b; t++) a += Lx[oi + r * b + t] * Lx[o + s * b + t]; W[wi + r * b + s] -= a; }
          }
        }
        pos[c] = p + 1;
        if (p + 1 < Lp[c + 1]) { const r = Li[p + 1]; next[c] = head[r]; head[r] = c; }
        c = nc;
      }
      // Cholesky del bloque diagonal.
      const od = k * bb; Ld.fill(0, od, od + bb);
      for (let j = 0; j < b; j++) {
        let s = D[j * b + j]; for (let t = 0; t < j; t++) s -= Ld[od + j * b + t] ** 2;
        if (!(s > 0)) throw codedError('NOT_SPD', 'El sistema del ajuste no es definido positivo.');
        const ljj = Math.sqrt(s); Ld[od + j * b + j] = ljj;
        for (let i = j + 1; i < b; i++) { let a = D[i * b + j]; for (let t = 0; t < j; t++) a -= Ld[od + i * b + t] * Ld[od + j * b + t]; Ld[od + i * b + j] = a / ljj; }
      }
      // L(i, k) = W(i) · Lkk⁻ᵀ  (sustitución por filas)
      for (let q = Lp[k]; q < Lp[k + 1]; q++) {
        const wi = Li[q] * bb; const oq = q * bb;
        for (let r = 0; r < b; r++) {
          for (let j = 0; j < b; j++) { let a = W[wi + r * b + j]; for (let t = 0; t < j; t++) a -= tmp[r * b + t] * Ld[od + j * b + t]; tmp[r * b + j] = a / Ld[od + j * b + j]; }
          for (let j = 0; j < b; j++) Lx[oq + r * b + j] = tmp[r * b + j];
        }
      }
      pos[k] = Lp[k];
      if (Lp[k] < Lp[k + 1]) { const r = Li[Lp[k]]; next[k] = head[r]; head[r] = k; }
    }
  }

  /** Resuelve A·x = rhs. rhs: n bloques de b×m (fila mayor), se sobrescribe con la solución. */
  solve(rhs, m) {
    const { n, b, perm, Lp, Li, Lx, Ld } = this; const bb = b * b; const bm = b * m;
    const y = new Float64Array(n * bm);
    for (let k = 0; k < n; k++) y.set(rhs.subarray(perm[k] * bm, perm[k] * bm + bm), k * bm);
    for (let k = 0; k < n; k++) {
      const ok = k * bm; const od = k * bb;
      for (let c = 0; c < m; c++) for (let r = 0; r < b; r++) { let a = y[ok + r * m + c]; for (let t = 0; t < r; t++) a -= Ld[od + r * b + t] * y[ok + t * m + c]; y[ok + r * m + c] = a / Ld[od + r * b + r]; }
      for (let q = Lp[k]; q < Lp[k + 1]; q++) {
        const oi = Li[q] * bm; const oq = q * bb;
        for (let r = 0; r < b; r++) for (let c = 0; c < m; c++) { let a = 0; for (let t = 0; t < b; t++) a += Lx[oq + r * b + t] * y[ok + t * m + c]; y[oi + r * m + c] -= a; }
      }
    }
    for (let k = n - 1; k >= 0; k--) {
      const ok = k * bm; const od = k * bb;
      for (let q = Lp[k]; q < Lp[k + 1]; q++) {
        const oi = Li[q] * bm; const oq = q * bb;
        for (let t = 0; t < b; t++) for (let c = 0; c < m; c++) { let a = 0; for (let r = 0; r < b; r++) a += Lx[oq + r * b + t] * y[oi + r * m + c]; y[ok + t * m + c] -= a; }
      }
      for (let c = 0; c < m; c++) for (let r = b - 1; r >= 0; r--) { let a = y[ok + r * m + c]; for (let t = r + 1; t < b; t++) a -= Ld[od + t * b + r] * y[ok + t * m + c]; y[ok + r * m + c] = a / Ld[od + r * b + r]; }
    }
    for (let k = 0; k < n; k++) rhs.set(y.subarray(k * bm, k * bm + bm), perm[k] * bm);
    return rhs;
  }
}

/** y = A·x para la matriz por bloques (diag, offv) del grafo (off, list); x, y: n bloques b×m. */
export function blockMatVec(n, b, off, list, diag, offv, x, y, m) {
  const bb = b * b; const bm = b * m;
  for (let i = 0; i < n; i++) {
    const oy = i * bm;
    for (let r = 0; r < b; r++) for (let c = 0; c < m; c++) { let a = 0; for (let t = 0; t < b; t++) a += diag[i * bb + r * b + t] * x[i * bm + t * m + c]; y[oy + r * m + c] = a; }
    for (let q = off[i]; q < off[i + 1]; q++) {
      const oj = list[q] * bm; const oq = q * bb;
      for (let r = 0; r < b; r++) for (let c = 0; c < m; c++) { let a = 0; for (let t = 0; t < b; t++) a += offv[oq + r * b + t] * x[oj + t * m + c]; y[oy + r * m + c] += a; }
    }
  }
  return y;
}

/**
 * Gradiente conjugado precondicionado, para m columnas a la vez (cada una con sus propios pasos).
 * precond(r) resuelve en el sitio con una factorización cercana. Para cuando el residuo relativo de
 * todas las columnas baja de tol. Devuelve { x, iteraciones, convergio }.
 */
export function pcg(matvec, precond, rhs, x0, m, tol = 1e-10, maxIt = 80) {
  const N = rhs.length; const x = Float64Array.from(x0); const r = new Float64Array(N); const Ap = new Float64Array(N);
  matvec(x, Ap); for (let i = 0; i < N; i++) r[i] = rhs[i] - Ap[i];
  const z = precond(Float64Array.from(r)); const p = Float64Array.from(z);
  const col = (i) => i % m; const dot = (a, b) => { const s = new Float64Array(m); for (let i = 0; i < N; i++) s[col(i)] += a[i] * b[i]; return s; };
  const bn = dot(rhs, rhs).map((v) => Math.sqrt(v) || 1);
  let rz = dot(r, z); let it = 0;
  for (; it < maxIt; it++) {
    const rn = dot(r, r); let done = true; for (let c = 0; c < m; c++) if (Math.sqrt(rn[c]) / bn[c] > tol) done = false;
    if (done) return { x, iteraciones: it, convergio: true };
    matvec(p, Ap); const pAp = dot(p, Ap); const al = rz.map((v, c) => (pAp[c] > 0 ? v / pAp[c] : 0));
    for (let i = 0; i < N; i++) { const a = al[col(i)]; x[i] += a * p[i]; r[i] -= a * Ap[i]; }
    const z2 = precond(Float64Array.from(r)); const rz2 = dot(r, z2); const be = rz2.map((v, c) => (rz[c] ? v / rz[c] : 0));
    for (let i = 0; i < N; i++) p[i] = z2[i] + be[col(i)] * p[i];
    rz = rz2;
  }
  const rn = dot(r, r); let done = true; for (let c = 0; c < m; c++) if (Math.sqrt(rn[c]) / bn[c] > tol) done = false;
  return { x, iteraciones: it, convergio: done };
}

/**
 * Difusión armónica con el laplaciano uniforme: resuelve L·x = 0 con x fijo donde known = 1
 * (Dirichlet). values: n×dim, se devuelve una copia con los desconocidos rellenados.
 */
export function harmonicFill(adj, n, values, dim, known, coords) {
  const out = Float64Array.from(values);
  const idx = new Int32Array(n).fill(-1); const unk = [];
  for (let i = 0; i < n; i++) if (!known[i]) { idx[i] = unk.length; unk.push(i); }
  const m = unk.length; if (!m || m === n) return out;
  const off = new Int32Array(m + 1); const lst = [];
  for (let u = 0; u < m; u++) { const v = unk[u]; for (let k = adj.off[v]; k < adj.off[v + 1]; k++) { const w = adj.list[k]; if (!known[w]) lst.push(idx[w]); } off[u + 1] = lst.length; }
  const list = Int32Array.from(lst); const sub = new Float64Array(m * 3);
  for (let u = 0; u < m; u++) for (let d = 0; d < 3; d++) sub[u * 3 + d] = coords[unk[u] * 3 + d];
  const chol = new BlockCholesky(m, 1, off, list, sub);
  const diag = new Float64Array(m); const offv = new Float64Array(list.length).fill(-1);
  const rhs = new Float64Array(m * dim);
  for (let u = 0; u < m; u++) {
    const v = unk[u]; diag[u] = adj.off[v + 1] - adj.off[v] + 1e-9;
    for (let k = adj.off[v]; k < adj.off[v + 1]; k++) { const w = adj.list[k]; if (known[w]) for (let d = 0; d < dim; d++) rhs[u * dim + d] += values[w * dim + d]; }
  }
  chol.factor(diag, offv); chol.solve(rhs, dim);
  for (let u = 0; u < m; u++) for (let d = 0; d < dim; d++) out[unk[u] * dim + d] = rhs[u * dim + d];
  return out;
}

/* =================================================================== polígonos y Delaunay */

/** ¿Está (x, y) dentro del polígono P (x0, y0, x1, y1, …)? Regla par-impar. */
export function insidePolygon(P, x, y) {
  let inside = false; const m = P.length / 2;
  for (let i = 0, j = m - 1; i < m; j = i++) {
    const xi = P[i * 2]; const yi = P[i * 2 + 1]; const xj = P[j * 2]; const yj = P[j * 2 + 1];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Distancia de (x, y) al contorno del polígono. */
export function polygonDistance(P, x, y) {
  let best = Infinity; const m = P.length / 2;
  for (let i = 0, j = m - 1; i < m; j = i++) {
    const ax = P[j * 2]; const ay = P[j * 2 + 1]; const ex = P[i * 2] - ax; const ey = P[i * 2 + 1] - ay; const l2 = ex * ex + ey * ey;
    const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * ex + (y - ay) * ey) / l2)) : 0;
    best = Math.min(best, Math.hypot(x - ax - t * ex, y - ay - t * ey));
  }
  return best;
}

/** Dentro del polígono o a menos de margin de su contorno. */
export const inRegion = (P, x, y, margin) => insidePolygon(P, x, y) || polygonDistance(P, x, y) <= margin;

/** Triangulación de Delaunay 2D (Bowyer–Watson). Devuelve triángulos en sentido antihorario. */
export function delaunay(px, py) {
  const n = px.length;
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (let i = 0; i < n; i++) { minX = Math.min(minX, px[i]); maxX = Math.max(maxX, px[i]); minY = Math.min(minY, py[i]); maxY = Math.max(maxY, py[i]); }
  const span = Math.max(maxX - minX, maxY - minY) || 1; const cx = (minX + maxX) / 2; const cy = (minY + maxY) / 2;
  const X = new Float64Array(n + 3); const Y = new Float64Array(n + 3); X.set(px); Y.set(py);
  X[n] = cx - 20 * span; Y[n] = cy - 10 * span; X[n + 1] = cx + 20 * span; Y[n + 1] = cy - 10 * span; X[n + 2] = cx; Y[n + 2] = cy + 20 * span;
  let cap = 8 * n + 16; let V = new Int32Array(cap * 3); let Nb = new Int32Array(cap * 3); let alive = new Uint8Array(cap); let nt = 0;
  const grow = () => { cap *= 2; const v = new Int32Array(cap * 3); v.set(V); V = v; const b = new Int32Array(cap * 3); b.set(Nb); Nb = b; const a = new Uint8Array(cap); a.set(alive); alive = a; };
  const add = (a, b, c) => { if (nt >= cap) grow(); V[nt * 3] = a; V[nt * 3 + 1] = b; V[nt * 3 + 2] = c; Nb[nt * 3] = Nb[nt * 3 + 1] = Nb[nt * 3 + 2] = -1; alive[nt] = 1; return nt++; };
  const orient = (a, b, x, y) => (X[b] - X[a]) * (y - Y[a]) - (Y[b] - Y[a]) * (x - X[a]);
  const inCircle = (t, x, y) => {
    const a = V[t * 3]; const b = V[t * 3 + 1]; const c = V[t * 3 + 2];
    const adx = X[a] - x; const ady = Y[a] - y; const bdx = X[b] - x; const bdy = Y[b] - y; const cdx = X[c] - x; const cdy = Y[c] - y;
    return (adx * adx + ady * ady) * (bdx * cdy - cdx * bdy) - (bdx * bdx + bdy * bdy) * (adx * cdy - cdx * ady) + (cdx * cdx + cdy * cdy) * (adx * bdy - bdx * ady) > 0;
  };
  add(n, n + 1, n + 2);
  // Orden espacial (filas en serpentina) para que la búsqueda del triángulo sea corta.
  const g = Math.max(1, Math.round(Math.sqrt(n / 4))); const cell = (i) => { const gx = Math.min(g - 1, Math.floor((px[i] - minX) / (span / g + 1e-12))); const gy = Math.min(g - 1, Math.floor((py[i] - minY) / (span / g + 1e-12))); return gy * g + (gy % 2 ? g - 1 - gx : gx); };
  const ids = Array.from({ length: n }, (_, i) => i).sort((a, b) => cell(a) - cell(b) || px[a] - px[b]);
  let last = 0; const inCav = new Int32Array(cap).fill(-1);
  let stampMark = inCav; let stamp = 0;
  for (const p of ids) {
    const x = X[p]; const y = Y[p];
    // 1) Triángulo que contiene al punto (caminando por los vecinos).
    let t = last; let guard = 0;
    while (guard++ < 4 * nt + 10) {
      let moved = false;
      for (let k = 0; k < 3; k++) {
        const a = V[t * 3 + k]; const b = V[t * 3 + (k + 1) % 3];
        if (orient(a, b, x, y) < 0) { const o = Nb[t * 3 + k]; if (o >= 0) { t = o; moved = true; break; } }
      }
      if (!moved) break;
    }
    // 2) Cavidad: triángulos cuyo círculo circunscrito contiene al punto.
    stamp++; if (stampMark.length < cap) { const s = new Int32Array(cap).fill(-1); s.set(stampMark); stampMark = s; }
    const cav = [t]; stampMark[t] = stamp;
    for (let h = 0; h < cav.length; h++) {
      const c = cav[h];
      for (let k = 0; k < 3; k++) { const o = Nb[c * 3 + k]; if (o >= 0 && stampMark[o] !== stamp && inCircle(o, x, y)) { stampMark[o] = stamp; cav.push(o); } }
    }
    // 3) Borde de la cavidad y triángulos nuevos (a, b, p).
    const byStart = new Map(); const byEnd = new Map(); const made = [];
    for (const c of cav) {
      for (let k = 0; k < 3; k++) {
        const o = Nb[c * 3 + k]; if (o >= 0 && stampMark[o] === stamp) continue;
        const a = V[c * 3 + k]; const b = V[c * 3 + (k + 1) % 3];
        made.push([a, b, o, c]);
      }
    }
    for (const c of cav) alive[c] = 0;
    for (const [a, b, o, old] of made) {
      const nt2 = add(a, b, p); Nb[nt2 * 3] = o;
      if (o >= 0) for (let k = 0; k < 3; k++) if (Nb[o * 3 + k] === old) Nb[o * 3 + k] = nt2;
      byStart.set(a, nt2); byEnd.set(b, nt2);
    }
    for (const [a, b] of made) {
      const tt = byStart.get(a);
      Nb[tt * 3 + 1] = byStart.get(b); // arista (b, p): el triángulo que empieza en b
      Nb[tt * 3 + 2] = byEnd.get(a);   // arista (p, a): el triángulo que termina en a
    }
    last = byStart.get(made[0][0]);
  }
  const out = [];
  for (let t = 0; t < nt; t++) if (alive[t] && V[t * 3] < n && V[t * 3 + 1] < n && V[t * 3 + 2] < n) out.push(V[t * 3], V[t * 3 + 1], V[t * 3 + 2]);
  return Uint32Array.from(out);
}

/* =================================================================== imagen */

/** Transformada de distancia 1D (Felzenszwalb–Huttenlocher) con el índice del mínimo. */
function edt1d(f, n, d, arg, v, z) {
  let k = -1;
  for (let q = 0; q < n; q++) {
    if (f[q] >= 1e20) continue;
    if (k < 0) { k = 0; v[0] = q; z[0] = -Infinity; z[1] = Infinity; continue; }
    let s;
    for (;;) { const r = v[k]; s = ((f[q] + q * q) - (f[r] + r * r)) / (2 * q - 2 * r); if (s <= z[k] && k > 0) k--; else break; }
    if (s <= z[k]) { v[k] = q; z[k] = -Infinity; z[k + 1] = Infinity; continue; } // k = 0
    k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
  }
  if (k < 0) { for (let q = 0; q < n; q++) { d[q] = 1e20; arg[q] = -1; } return; }
  let j = 0;
  for (let q = 0; q < n; q++) { while (z[j + 1] < q) j++; const r = v[j]; d[q] = (q - r) * (q - r) + f[r]; arg[q] = r; }
}

/** Distancia (al cuadrado) e índice del píxel conocido más cercano. index = −1 si no hay ninguno. */
export function nearestKnown(known, w, h) {
  const colD = new Float64Array(w * h); const colA = new Int32Array(w * h); const m = Math.max(w, h);
  const f = new Float64Array(m); const d = new Float64Array(m); const arg = new Int32Array(m); const v = new Int32Array(m); const z = new Float64Array(m + 1);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = known[y * w + x] ? 0 : 1e20;
    edt1d(f, h, d, arg, v, z);
    for (let y = 0; y < h; y++) { colD[y * w + x] = d[y]; colA[y * w + x] = arg[y]; }
  }
  const dist2 = new Float32Array(w * h); const index = new Int32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = colD[y * w + x];
    edt1d(f, w, d, arg, v, z);
    for (let x = 0; x < w; x++) { if (arg[x] < 0 || d[x] >= 1e20) { dist2[y * w + x] = Infinity; index[y * w + x] = -1; } else { dist2[y * w + x] = d[x]; index[y * w + x] = colA[y * w + arg[x]] * w + arg[x]; } }
  }
  return { dist2, index };
}

/** Rellena cada píxel no conocido con el conocido más cercano (img: w×h×c). */
export function padNearest(img, w, h, c, known) {
  const { index } = nearestKnown(known, w, h);
  for (let i = 0; i < w * h; i++) if (!known[i] && index[i] >= 0) for (let k = 0; k < c; k++) img[i * c + k] = img[index[i] * c + k];
  return img;
}

function boxPass(src, dst, w, h, c, r, horizontal) {
  const len = horizontal ? w : h; const lines = horizontal ? h : w; const step = horizontal ? c : w * c; const acc = new Float64Array(c); const norm = 1 / (2 * r + 1);
  for (let L = 0; L < lines; L++) {
    const base = horizontal ? L * w * c : L * c;
    const at = (i) => base + Math.min(len - 1, Math.max(0, i)) * step;
    acc.fill(0);
    for (let i = -r; i <= r; i++) { const o = at(i); for (let k = 0; k < c; k++) acc[k] += src[o + k]; }
    for (let i = 0; i < len; i++) {
      const o = base + i * step; for (let k = 0; k < c; k++) dst[o + k] = acc[k] * norm;
      const add = at(i + r + 1); const sub = at(i - r); for (let k = 0; k < c; k++) acc[k] += src[add + k] - src[sub + k];
    }
  }
}

/**
 * Desenfoque gaussiano (img Float32 w×h×c). Con σ ≤ 3 usa el núcleo exacto (bordes en espejo, como
 * OpenCV); con σ mayor, tres pasadas de caja con la misma varianza (más rápido y casi igual).
 */
export function gaussianBlur(img, w, h, c, sigma) {
  if (!(sigma > 0)) return Float32Array.from(img);
  const out = new Float32Array(img.length); const tmp = new Float32Array(img.length);
  if (sigma <= 3) {
    const ks = Math.round(sigma * 8 + 1) | 1; const r = ks >> 1; const k = new Float64Array(ks); let s = 0;
    for (let i = 0; i < ks; i++) { k[i] = Math.exp(-((i - r) ** 2) / (2 * sigma * sigma)); s += k[i]; }
    for (let i = 0; i < ks; i++) k[i] /= s;
    const refl = (i, n) => { if (n === 1) return 0; while (i < 0 || i >= n) { if (i < 0) i = -i; if (i >= n) i = 2 * n - 2 - i; } return i; };
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let ch = 0; ch < c; ch++) { let a = 0; for (let i = 0; i < ks; i++) a += k[i] * img[(y * w + refl(x + i - r, w)) * c + ch]; tmp[(y * w + x) * c + ch] = a; }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let ch = 0; ch < c; ch++) { let a = 0; for (let i = 0; i < ks; i++) a += k[i] * tmp[(refl(y + i - r, h) * w + x) * c + ch]; out[(y * w + x) * c + ch] = a; }
    return out;
  }
  // Tres cajas (Kovesi): anchos wl y wl + 2 cuya varianza total es σ².
  const n = 3; const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1); let wl = Math.floor(wIdeal); if (wl % 2 === 0) wl--; const wu = wl + 2;
  const m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
  let a = Float32Array.from(img); let b = tmp;
  for (let i = 0; i < n; i++) { const r = ((i < m ? wl : wu) - 1) / 2; boxPass(a, b, w, h, c, r, true); boxPass(b, out, w, h, c, r, false); a.set(out); }
  return out;
}

/** Muestreo bilineal (x, y en píxeles con el centro del píxel en el entero), bordes repetidos. */
export function sampleBilinear(img, w, h, c, x, y, out, o = 0) {
  x = Math.min(w - 1, Math.max(0, x)); y = Math.min(h - 1, Math.max(0, y));
  const x0 = Math.min(w - 2, Math.floor(x)); const y0 = Math.min(h - 2, Math.floor(y)); const fx = x - x0; const fy = y - y0;
  const i00 = (y0 * w + x0) * c; const i10 = i00 + c; const i01 = i00 + w * c; const i11 = i01 + c;
  for (let k = 0; k < c; k++) out[o + k] = (img[i00 + k] * (1 - fx) + img[i10 + k] * fx) * (1 - fy) + (img[i01 + k] * (1 - fx) + img[i11 + k] * fx) * fy;
  return out;
}

/**
 * Rasteriza triángulos en espacio UV (uvPix: coordenadas en píxeles). Devuelve, por texel, el
 * triángulo que lo cubre (−1 si ninguno) y sus coordenadas baricéntricas.
 */
export function rasterUV(uvPix, F, W, H, { withBary = true } = {}) {
  const tri = new Int32Array(W * H).fill(-1); const bary = withBary ? new Float32Array(W * H * 3) : null;
  for (let t = 0; t < F.length / 3; t++) {
    const a = F[t * 3]; const b = F[t * 3 + 1]; const c = F[t * 3 + 2];
    const ax = uvPix[a * 2]; const ay = uvPix[a * 2 + 1]; const bx = uvPix[b * 2]; const by = uvPix[b * 2 + 1]; const cx = uvPix[c * 2]; const cy = uvPix[c * 2 + 1];
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax); if (Math.abs(area) < 1e-12) continue;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx) - 0.5)); const x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx, cx) - 0.5));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy) - 0.5)); const y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy) - 0.5));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const qx = x + 0.5; const qy = y + 0.5;
        const wa = ((bx - qx) * (cy - qy) - (by - qy) * (cx - qx)) / area; const wb = ((cx - qx) * (ay - qy) - (cy - qy) * (ax - qx)) / area; const wc = 1 - wa - wb;
        if (wa < -1e-5 || wb < -1e-5 || wc < -1e-5) continue;
        const i = y * W + x; tri[i] = t; if (!bary) continue;
        const s = Math.max(0, wa) + Math.max(0, wb) + Math.max(0, wc);
        bary[i * 3] = Math.max(0, wa) / s; bary[i * 3 + 1] = Math.max(0, wb) / s; bary[i * 3 + 2] = Math.max(0, wc) / s;
      }
    }
  }
  return { tri, bary };
}

/** Cola de prioridad mínima (clave float, valor entero). */
class MinHeap {
  constructor(cap = 1024) { this.k = new Float64Array(cap); this.v = new Int32Array(cap); this.n = 0; this.seq = new Float64Array(cap); this.c = 0; }
  push(key, val) {
    if (this.n === this.k.length) { const k = new Float64Array(this.n * 2); k.set(this.k); this.k = k; const v = new Int32Array(this.n * 2); v.set(this.v); this.v = v; const s = new Float64Array(this.n * 2); s.set(this.seq); this.seq = s; }
    let i = this.n++; const sq = this.c++;
    while (i > 0) { const p = (i - 1) >> 1; if (this.k[p] < key || (this.k[p] === key && this.seq[p] < sq)) break; this.k[i] = this.k[p]; this.v[i] = this.v[p]; this.seq[i] = this.seq[p]; i = p; }
    this.k[i] = key; this.v[i] = val; this.seq[i] = sq;
  }
  pop() {
    const top = this.v[0]; const key = this.k[--this.n]; const val = this.v[this.n]; const sq = this.seq[this.n]; let i = 0;
    for (;;) {
      let c = 2 * i + 1; if (c >= this.n) break;
      if (c + 1 < this.n && (this.k[c + 1] < this.k[c] || (this.k[c + 1] === this.k[c] && this.seq[c + 1] < this.seq[c]))) c++;
      if (key < this.k[c] || (key === this.k[c] && sq < this.seq[c])) break;
      this.k[i] = this.k[c]; this.v[i] = this.v[c]; this.seq[i] = this.seq[c]; i = c;
    }
    this.k[i] = key; this.v[i] = val; this.seq[i] = sq;
    return top;
  }
}

/**
 * Inpainting de Telea (2004) con la misma estructura que cv2.inpaint(…, INPAINT_TELEA): marcha
 * rápida desde el borde del hueco y promedio ponderado (dirección, distancia y nivel) más el término
 * de gradiente. img: Uint8 RGB w×h, se modifica. mask: 1 = pintar.
 */
export function inpaintTelea(img, mask, w, h, range) {
  const W = w + 2; const H = h + 2; const KNOWN = 0; const BAND = 1; const INSIDE = 2;
  const f = new Uint8Array(W * H); const t = new Float32Array(W * H).fill(1e6);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) f[(y + 1) * W + x + 1] = INSIDE;
  const heap = new MinHeap(4096);
  for (let i = 1; i < H - 1; i++) {
    for (let j = 1; j < W - 1; j++) {
      const p = i * W + j; if (f[p] === INSIDE) continue;
      if (f[p - 1] === INSIDE || f[p + 1] === INSIDE || f[p - W] === INSIDE || f[p + W] === INSIDE) { f[p] = BAND; t[p] = 0; heap.push(0, p); }
    }
  }
  const solve = (fl, a, b) => {
    const a11 = t[a]; const a22 = t[b]; const m12 = Math.min(a11, a22);
    if (fl[a] !== INSIDE) {
      if (fl[b] !== INSIDE) return Math.abs(a11 - a22) >= 1 ? 1 + m12 : (a11 + a22 + Math.sqrt(2 - (a11 - a22) * (a11 - a22))) * 0.5;
      return 1 + a11;
    }
    if (fl[b] !== INSIDE) return 1 + a22;
    return 1 + m12;
  };
  const fmmDist = (fl, p) => Math.min(solve(fl, p - W, p - 1), solve(fl, p + W, p - 1), solve(fl, p - W, p + 1), solve(fl, p + W, p + 1));
  // Distancias negativas fuera del hueco (hasta «range» píxeles): orientan el gradiente de T en el borde.
  {
    const fo = new Uint8Array(W * H); const ho = new MinHeap(4096); const region = [];
    const near = new Uint8Array(W * H);
    for (let p = 0; p < W * H; p++) if (f[p] !== KNOWN) near[p] = 1;
    // Dilatación cuadrada de radio «range» (dos pasadas separables).
    const dil = new Uint8Array(W * H); const tmp = new Uint8Array(W * H);
    for (let i = 0; i < H; i++) { let last = -1e9; for (let j = 0; j < W; j++) { if (near[i * W + j]) last = j; if (j - last <= range) tmp[i * W + j] = 1; } last = 1e9; for (let j = W - 1; j >= 0; j--) { if (near[i * W + j]) last = j; if (last - j <= range) tmp[i * W + j] = 1; } }
    for (let j = 0; j < W; j++) { let last = -1e9; for (let i = 0; i < H; i++) { if (tmp[i * W + j]) last = i; if (i - last <= range) dil[i * W + j] = 1; } last = 1e9; for (let i = H - 1; i >= 0; i--) { if (tmp[i * W + j]) last = i; if (last - i <= range) dil[i * W + j] = 1; } }
    for (let p = 0; p < W * H; p++) {
      if (f[p] === BAND) { fo[p] = BAND; ho.push(0, p); } else if (f[p] === KNOWN && dil[p]) { fo[p] = INSIDE; region.push(p); } else fo[p] = KNOWN;
    }
    while (ho.n) {
      const p = ho.pop(); fo[p] = KNOWN;
      for (const q of [p - W, p - 1, p + W, p + 1]) {
        const i = (q / W) | 0; const j = q % W; if (i <= 0 || j <= 0 || i >= H - 1 || j >= W - 1) continue;
        if (fo[q] === INSIDE) { const d = fmmDist(fo, q); t[q] = d; fo[q] = BAND; ho.push(d, q); }
      }
    }
    for (const p of region) t[p] = -t[p];
  }
  const R2 = range * range; const side = 2 * range + 1; const maxN = side * side;
  // Por vecino conocido: peso, índice del píxel, índices y factor de sus diferencias en x e y, y (rx, ry).
  const eW = new Float64Array(maxN); const eI = new Int32Array(maxN); const eXA = new Int32Array(maxN); const eXB = new Int32Array(maxN); const eXF = new Float64Array(maxN);
  const eYA = new Int32Array(maxN); const eYB = new Int32Array(maxN); const eYF = new Float64Array(maxN); const eRX = new Float64Array(maxN); const eRY = new Float64Array(maxN);
  const dstT = new Float64Array(maxN);
  for (let ry = -range; ry <= range; ry++) for (let rx = -range; rx <= range; rx++) { const len = Math.hypot(rx, ry); dstT[(ry + range) * side + rx + range] = len > 0 ? 1 / (len * Math.sqrt(len)) : 0; }
  const out = img; const NB = [-W, -1, W, 1]; const px = (r, c) => (r * w + c) * 3;
  while (heap.n) {
    const pp = heap.pop(); f[pp] = KNOWN;
    for (let d = 0; d < 4; d++) {
      const p = pp + NB[d];
      const i = (p / W) | 0; const j = p - i * W;
      if (i <= 0 || j <= 0 || i > H - 1 || j > W - 1) continue;
      if (f[p] !== INSIDE) continue;
      const dist = fmmDist(f, p); t[p] = dist;
      // Gradiente de T en (i, j).
      let g0; let g1;
      if (f[p + 1] !== INSIDE) g0 = f[p - 1] !== INSIDE ? (t[p + 1] - t[p - 1]) * 0.5 : t[p + 1] - t[p]; else g0 = f[p - 1] !== INSIDE ? t[p] - t[p - 1] : 0;
      if (f[p + W] !== INSIDE) g1 = f[p - W] !== INSIDE ? (t[p + W] - t[p - W]) * 0.5 : t[p + W] - t[p]; else g1 = f[p - W] !== INSIDE ? t[p] - t[p - W] : 0;
      let ne = 0; const tp = t[p];
      for (let k = i - range; k <= i + range; k++) {
        if (k <= 0 || k >= H - 1) continue;
        const ry = i - k;
        for (let l = j - range; l <= j + range; l++) {
          if (l <= 0 || l >= W - 1) continue;
          const q = k * W + l; if (f[q] === INSIDE) continue;
          const rx = j - l; if (rx * rx + ry * ry > R2) continue;
          const lev = 1 / (1 + Math.abs(t[q] - tp));
          let dir = rx * g0 + ry * g1; if (Math.abs(dir) <= 0.01) dir = 0.000001;
          const km = k - 1 + (k === 1 ? 1 : 0); const kp = k - 1 - (k === H - 2 ? 1 : 0); const lm = l - 1 + (l === 1 ? 1 : 0); const lp = l - 1 - (l === W - 2 ? 1 : 0);
          eW[ne] = Math.abs(dstT[(ry + range) * side + rx + range] * lev * dir); eI[ne] = px(km, lm); eRX[ne] = rx; eRY[ne] = ry;
          // Diferencias como OpenCV (incluido su factor 2 en la diferencia central).
          if (f[q + 1] !== INSIDE) { if (f[q - 1] !== INSIDE) { eXA[ne] = px(km, lp + 1); eXB[ne] = px(km, lm - 1); eXF[ne] = 2; } else { eXA[ne] = px(km, lp + 1); eXB[ne] = px(km, lm); eXF[ne] = 1; } } else if (f[q - 1] !== INSIDE) { eXA[ne] = px(km, lp); eXB[ne] = px(km, lm - 1); eXF[ne] = 1; } else { eXA[ne] = 0; eXB[ne] = 0; eXF[ne] = 0; }
          if (f[q + W] !== INSIDE) { if (f[q - W] !== INSIDE) { eYA[ne] = px(kp + 1, lm); eYB[ne] = px(km - 1, lm); eYF[ne] = 2; } else { eYA[ne] = px(kp + 1, lm); eYB[ne] = px(km, lm); eYF[ne] = 1; } } else if (f[q - W] !== INSIDE) { eYA[ne] = px(kp, lm); eYB[ne] = px(km - 1, lm); eYF[ne] = 1; } else { eYA[ne] = 0; eYB[ne] = 0; eYF[ne] = 0; }
          ne++;
        }
      }
      const o = ((i - 1) * w + (j - 1)) * 3;
      for (let ch = 0; ch < 3; ch++) {
        let Ia = 0; let Jx = 0; let Jy = 0; let s = 1e-20;
        for (let e = 0; e < ne; e++) {
          const wq = eW[e];
          const gx = eXF[e] ? eXF[e] * (out[eXA[e] + ch] - out[eXB[e] + ch]) : 0; const gy = eYF[e] ? eYF[e] * (out[eYA[e] + ch] - out[eYB[e] + ch]) : 0;
          Ia += wq * out[eI[e] + ch]; Jx -= wq * gx * eRX[e]; Jy -= wq * gy * eRY[e]; s += wq;
        }
        const sat = Ia / s + (Jx + Jy) / (Math.sqrt(Jx * Jx + Jy * Jy) + 1e-20) + 0.5;
        out[o + ch] = Math.max(0, Math.min(255, Math.round(sat)));
      }
      f[p] = BAND; heap.push(dist, p);
    }
  }
  return out;
}

/* =================================================================== lectura de mallas */

/** Lee una malla .obj (texto), .ply (texto o binario little-endian) o .glb. Devuelve { positions, faces }. */
export function readMesh(bytes, name = '') {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const ext = name.toLowerCase().split('.').pop();
  const head = new TextDecoder().decode(u8.subarray(0, 4));
  if (head === 'glTF' || ext === 'glb') return readGlbMesh(u8);
  if (head.startsWith('ply') || ext === 'ply') return readPly(u8);
  return readObj(new TextDecoder().decode(u8));
}

function readObj(text) {
  const P = []; const F = [];
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim().split(/\s+/);
    if (s[0] === 'v') P.push(+s[1], +s[2], +s[3]);
    else if (s[0] === 'f') {
      const idx = s.slice(1).map((x) => { const i = parseInt(x.split('/')[0], 10); return i < 0 ? P.length / 3 + i : i - 1; });
      for (let k = 1; k + 1 < idx.length; k++) F.push(idx[0], idx[k], idx[k + 1]);
    }
  }
  if (!F.length) throw codedError('BAD_TEMPLATE', 'La plantilla .obj no tiene triángulos.');
  return { positions: Float64Array.from(P), faces: Uint32Array.from(F) };
}

function readPly(u8) {
  const txt = new TextDecoder('latin1').decode(u8.subarray(0, Math.min(u8.length, 4096)));
  const end = txt.indexOf('end_header'); if (end < 0) throw codedError('BAD_TEMPLATE', 'Cabecera .ply incompleta.');
  const lines = txt.slice(0, end).split(/\r?\n/); const format = (lines.find((l) => l.startsWith('format')) || '').split(/\s+/)[1];
  const elements = []; let cur = null;
  for (const l of lines) {
    const s = l.trim().split(/\s+/);
    if (s[0] === 'element') { cur = { name: s[1], count: +s[2], props: [] }; elements.push(cur); } else if (s[0] === 'property' && cur) cur.props.push(s[1] === 'list' ? { list: true, ct: s[2], it: s[3], name: s[4] } : { t: s[1], name: s[2] });
  }
  let off = end + 'end_header'.length; while (u8[off] === 13 || u8[off] === 10) off++;
  const P = []; const F = [];
  if (format === 'ascii') {
    const tokens = new TextDecoder('latin1').decode(u8.subarray(off)).trim().split(/\s+/).map(Number); let k = 0;
    for (const el of elements) for (let r = 0; r < el.count; r++) {
      const vals = {}; let list = null;
      for (const p of el.props) { if (p.list) { const n = tokens[k++]; list = tokens.slice(k, k + n); k += n; } else vals[p.name] = tokens[k++]; }
      if (el.name === 'vertex') P.push(vals.x, vals.y, vals.z);
      if (el.name === 'face' && list) for (let i = 1; i + 1 < list.length; i++) F.push(list[0], list[i], list[i + 1]);
    }
  } else if (format === 'binary_little_endian') {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const rd = (t) => { const m = { char: ['getInt8', 1], int8: ['getInt8', 1], uchar: ['getUint8', 1], uint8: ['getUint8', 1], short: ['getInt16', 2], int16: ['getInt16', 2], ushort: ['getUint16', 2], uint16: ['getUint16', 2], int: ['getInt32', 4], int32: ['getInt32', 4], uint: ['getUint32', 4], uint32: ['getUint32', 4], float: ['getFloat32', 4], float32: ['getFloat32', 4], double: ['getFloat64', 8], float64: ['getFloat64', 8] }[t]; const v = dv[m[0]](off, true); off += m[1]; return v; };
    for (const el of elements) for (let r = 0; r < el.count; r++) {
      const vals = {}; let list = null;
      for (const p of el.props) { if (p.list) { const n = rd(p.ct); list = []; for (let i = 0; i < n; i++) list.push(rd(p.it)); } else vals[p.name] = rd(p.t); }
      if (el.name === 'vertex') P.push(vals.x, vals.y, vals.z);
      if (el.name === 'face' && list) for (let i = 1; i + 1 < list.length; i++) F.push(list[0], list[i], list[i + 1]);
    }
  } else throw codedError('BAD_TEMPLATE', `Formato .ply no admitido: ${format}.`);
  return { positions: Float64Array.from(P), faces: Uint32Array.from(F) };
}

/** Primera primitiva de triángulos de un .glb: posiciones, índices y, si hay, UV e imagen. */
export function readGlbMesh(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, true) !== 0x46546C67) throw codedError('BAD_GLB', 'No es un archivo .glb.');
  let off = 12; let json = null; let bin = null;
  while (off < u8.length) {
    const len = dv.getUint32(off, true); const type = dv.getUint32(off + 4, true); const data = u8.subarray(off + 8, off + 8 + len);
    if (type === 0x4E4F534A) json = JSON.parse(new TextDecoder().decode(data)); else if (type === 0x004E4942) bin = data;
    off += 8 + len;
  }
  const prim = json.meshes[0].primitives[0];
  const read = (i) => {
    const a = json.accessors[i]; const bv = json.bufferViews[a.bufferView]; const n = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[a.type] * a.count;
    const T = { 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array, 5121: Uint8Array }[a.componentType];
    const start = bin.byteOffset + (bv.byteOffset || 0) + (a.byteOffset || 0);
    return new T(bin.buffer.slice(start, start + n * T.BYTES_PER_ELEMENT));
  };
  const positions = Float64Array.from(read(prim.attributes.POSITION));
  const faces = prim.indices !== undefined ? Uint32Array.from(read(prim.indices)) : Uint32Array.from({ length: positions.length / 3 }, (_, i) => i);
  const uvs = prim.attributes.TEXCOORD_0 !== undefined ? Float64Array.from(read(prim.attributes.TEXCOORD_0)) : null;
  let image = null;
  const mat = prim.material !== undefined ? json.materials[prim.material] : null; const tex = mat && mat.pbrMetallicRoughness && mat.pbrMetallicRoughness.baseColorTexture;
  if (tex) { const img = json.images[json.textures[tex.index].source]; const bv = json.bufferViews[img.bufferView]; image = { bytes: bin.slice(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength), mime: img.mimeType }; }
  const colors = prim.attributes.COLOR_0 !== undefined ? read(prim.attributes.COLOR_0) : null;
  return { positions, faces, uvs, image, colors };
}
