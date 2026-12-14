/**
 * FaceOverlay — completado-texturizado.js
 * Parte B del módulo «Completado de relieve y texturizado del rostro».
 *
 * Crea una textura UV nueva para el rostro completado, siguiendo referencia/texturizado_rostro.py:
 *   1. Transferencia por vértice: los vértices anclados (similitud ≥ 0,70) toman el color de la
 *      captura; el resto se rellena por difusión armónica y tiende al tono de piel mediano.
 *   2. UV nuevas (Tutte: disco → círculo, enderezado con Procrustes, margen 3 %), horneado de los
 *      texeles reales e inpainting de Telea en los huecos.
 *   3. Proyección triplanar del detalle de un parche de piel real, sobre el tono local.
 *   Mezcla por distancia al texel real más cercano: 0–r0 px inpainting, r0–r1 transición, > r1
 *   triplanar (radios por cada 1024 px). Al final, acolchado de la isla UV.
 *
 * Cambio acordado: un texel solo es «real» si además su texel de origen fue medido de verdad
 * (captura.measured = 1); los que la app rellenó con color liso cuentan como hueco, y el parche de
 * piel solo se busca en texeles medidos.
 */
import {
  codedError, smoothstep, uniqueEdges, adjacency, borderLoops, vertexNormals, meanEdgeLength, hops, triangleTree, segmentTree,
  harmonicFill, nearestKnown, padNearest, gaussianBlur, sampleBilinear, rasterUV, inpaintTelea,
} from './completado-malla.js';

export const TEXTURIZADO_DEFAULTS = Object.freeze({
  // Con rostro.simetria (el plano que halló el relieve): los texeles sin dato toman el color medido del
  // punto simétrico, con el tono corregido, antes de Telea y la piel copiada.
  simetria: true, toleranciaEspejo: 0.01, // distancia máxima del punto reflejado a la captura (anchos de cara)
  // El punto de origen, a más de estas aristas del borde de la captura: cerca del borde el video ve la
  // cara muy de lado (rayas, manchas) y, sin esto, el margen exterior del molde se pintaba con ese borde.
  bordeEspejo: 2,
  resolucion: 2048, umbral: 0.70, margenUv: 0.03, rangoUv: 0.15, teleaRadio: 3,
  r0: 4, r1: 24, ganancia: 1, tonoSigma: 6, ladoParche: 1 / 8, k: 4, saltosPiel: 25, mezclaPiel: 0.7,
  // true: un texel es real donde el relieve tomó lo medido (rostro.anclados); false: donde s ≥ umbral.
  // Con la fusión por similitud (la de la tarea) las dos cosas coinciden.
  seguirFusion: true,
  // Peso de la fracción de texeles con borde fuerte en el costo del parche de piel (0: como el script).
  bordesParche: 20,
  // true: como el script en los tres puntos donde este módulo cambia: la distancia de mezcla se mide
  // a cualquier texel que no sea hueco, el parche de piel no se aplana antes del pasa-altos y el tono
  // del triplanar sale de Telea desenfocado.
  compatReferencia: false,
});

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const u8 = (x) => Math.max(0, Math.min(255, Math.floor(x * 255 + 0.5)));

function median(values) { const a = Float64Array.from(values).sort(); const m = a.length; return m ? (m % 2 ? a[(m - 1) / 2] : 0.5 * (a[m / 2 - 1] + a[m / 2])) : 0; }

/**
 * Muestreador de una imagen desenfocada con σ grande: reduce por cajas de f×f, desenfoca con el σ
 * que deja la misma varianza total y muestrea bilineal. Ahorra memoria (en el teléfono importa) y da
 * casi lo mismo que el desenfoque a tamaño completo.
 */
function blurredSampler(img, w, h, c, sigma, scale = 1) {
  const f = Math.max(1, Math.floor(sigma / 4)); const W = Math.ceil(w / f); const H = Math.ceil(h / f);
  const small = new Float32Array(W * H * c);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let n = 0; const o = (y * W + x) * c;
    for (let yy = y * f; yy < Math.min(h, y * f + f); yy++) for (let xx = x * f; xx < Math.min(w, x * f + f); xx++) { const s = (yy * w + xx) * c; for (let k = 0; k < c; k++) small[o + k] += img[s + k]; n++; }
    for (let k = 0; k < c; k++) small[o + k] *= scale / n;
  }
  const s2 = sigma * sigma - (f * f - 1) / 12; const blur = gaussianBlur(small, W, H, c, Math.sqrt(Math.max(0, s2)) / f);
  return (x, y, out, o = 0) => sampleBilinear(blur, W, H, c, (x + 0.5) / f - 0.5, (y + 0.5) / f - 0.5, out, o);
}

/** Pixeles de textura por unidad de longitud en la superficie (como Origen.densidad_texel). */
function texelDensity(X, F, uvs, w, h) {
  const r = [];
  for (let t = 0; t < F.length / 3; t++) {
    const a = F[t * 3]; const b = F[t * 3 + 1]; const c = F[t * 3 + 2];
    const ux = X[b * 3] - X[a * 3]; const uy = X[b * 3 + 1] - X[a * 3 + 1]; const uz = X[b * 3 + 2] - X[a * 3 + 2];
    const vx = X[c * 3] - X[a * 3]; const vy = X[c * 3 + 1] - X[a * 3 + 1]; const vz = X[c * 3 + 2] - X[a * 3 + 2];
    const a3 = 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    const e1x = (uvs[b * 2] - uvs[a * 2]) * w; const e1y = (uvs[b * 2 + 1] - uvs[a * 2 + 1]) * h;
    const e2x = (uvs[c * 2] - uvs[a * 2]) * w; const e2y = (uvs[c * 2 + 1] - uvs[a * 2 + 1]) * h;
    const a2 = 0.5 * Math.abs(e1x * e2y - e1y * e2x);
    if (a3 > 0) r.push(a2 / a3);
  }
  return Math.sqrt(median(r));
}

/** Marco local del rostro (x derecha, y arriba, z frente; ancho = 1): el de la Parte A o, si no, PCA. */
function frameOf(rostro) {
  if (rostro.marco) return rostro.marco;
  const X = rostro.positions; const n = X.length / 3; const c = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) c[k] += X[i * 3 + k] / n;
  // Sin marco: frente = media de las normales, arriba = +Y proyectado (como el script).
  const N = vertexNormals(X, rostro.faces); const f = [0, 0, 0]; for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) f[k] += N[i * 3 + k];
  let l = Math.hypot(...f); const fr = f.map((v) => v / l);
  let up = [-fr[1] * fr[0], 1 - fr[1] * fr[1], -fr[1] * fr[2]]; l = Math.hypot(...up); up = up.map((v) => v / l);
  const right = [up[1] * fr[2] - up[2] * fr[1], up[2] * fr[0] - up[0] * fr[2], up[0] * fr[1] - up[1] * fr[0]];
  let lo = Infinity; let hi = -Infinity; for (let i = 0; i < n; i++) { const x = (X[i * 3] - c[0]) * right[0] + (X[i * 3 + 1] - c[1]) * right[1] + (X[i * 3 + 2] - c[2]) * right[2]; lo = Math.min(lo, x); hi = Math.max(hi, x); }
  return { c, R: [...right, ...up, ...fr], ancho: hi - lo };
}

/* =================================================================== 1) transferencia por vértice */

function transferPerVertex(rostro, cap, o, adj) {
  const X = rostro.positions; const n = X.length / 3; const S = cap.size;
  const P = new Float64Array(n * 2); const anchor = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const r = cap.tree.nearest(X[i * 3], X[i * 3 + 1], X[i * 3 + 2]); const t = r.i;
    const a = cap.faces[t * 3]; const b = cap.faces[t * 3 + 1]; const c = cap.faces[t * 3 + 2];
    for (let k = 0; k < 2; k++) P[i * 2 + k] = r.u * cap.uvs[a * 2 + k] + r.v * cap.uvs[b * 2 + k] + r.w * cap.uvs[c * 2 + k];
    if (rostro.anclados && o.seguirFusion) anchor[i] = rostro.anclados[i];
    else if (rostro.similitud) anchor[i] = rostro.similitud[i] >= o.umbral ? 1 : 0;
    else {
      const db = cap.border ? Math.sqrt(cap.border.nearest(r.x, r.y, r.z).d2) : Infinity;
      anchor[i] = Math.sqrt(r.d2) < 0.25 * cap.paso && db > 0.6 * cap.paso ? 1 : 0;
    }
  }
  const E = adj.edges; const arista = meanEdgeLength(X, E);
  const sigma = Math.max(0.5, 0.5 * arista * cap.densidad);
  const sample = blurredSampler(cap.data, S, S, 4, sigma, 1 / 255);
  let col = new Float64Array(n * 3); const tmp = new Float32Array(4); let na = 0;
  for (let i = 0; i < n; i++) if (anchor[i]) { na++; sample(P[i * 2] * S - 0.5, P[i * 2 + 1] * S - 0.5, tmp); for (let k = 0; k < 3; k++) col[i * 3 + k] = tmp[k]; }
  let piel = cap.piel;
  if (na && na < n) {
    col = harmonicFill(adj, n, col, 3, anchor, X);
    const sal = hops(adj, n, anchor);
    piel = [0, 1, 2].map((k) => { const v = []; for (let i = 0; i < n; i++) if (anchor[i]) v.push(col[i * 3 + k]); return median(v); });
    for (let i = 0; i < n; i++) { const t = Math.min(1, Math.max(0, sal[i] / o.saltosPiel)) * o.mezclaPiel; for (let k = 0; k < 3; k++) col[i * 3 + k] = (1 - t) * col[i * 3 + k] + t * piel[k]; }
  } else if (!na) for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) col[i * 3 + k] = piel[k];
  const colors = new Float32Array(n * 3); for (let i = 0; i < n * 3; i++) colors[i] = Math.min(1, Math.max(0, col[i]));
  return { colors, anchor, uv0: P, sigma, anclados: na / n };
}

/* =================================================================== 2a) UV de Tutte */

export function tutteUV(X, F, frame, margen = 0.03) {
  const n = X.length / 3; const E = uniqueEdges(F, n); const { loops } = borderLoops(X, F, n, E);
  if (loops.length !== 1) throw codedError('NOT_DISK', `El rostro tiene ${loops.length} bordes; debe ser un disco sin huecos para crear sus UV.`);
  const loop = loops[0].vertices; const L = loop.length; const seg = new Float64Array(L); let tot = 0;
  for (let i = 0; i < L; i++) { const a = loop[i]; const b = loop[(i + 1) % L]; seg[i] = Math.hypot(X[b * 3] - X[a * 3], X[b * 3 + 1] - X[a * 3 + 1], X[b * 3 + 2] - X[a * 3 + 2]); tot += seg[i]; }
  const uv = new Float64Array(n * 2); const known = new Uint8Array(n); let acc = 0;
  for (let i = 0; i < L; i++) { const ang = (2 * Math.PI * acc) / tot; uv[loop[i] * 2] = Math.cos(ang); uv[loop[i] * 2 + 1] = Math.sin(ang); known[loop[i]] = 1; acc += seg[i]; }
  const adj = adjacency(F, n, E);
  const U = harmonicFill(adj, n, uv, 2, known, X);
  // Procrustes 2×2 (con reflexión permitida) hacia el plano frontal (x derecha, y arriba).
  const { c, R } = frame; let a = 0; let b = 0; let cc = 0; let d = 0;
  const loc = new Float64Array(n * 2);
  for (let i = 0; i < n; i++) {
    const dx = X[i * 3] - c[0]; const dy = X[i * 3 + 1] - c[1]; const dz = X[i * 3 + 2] - c[2];
    loc[i * 2] = R[0] * dx + R[1] * dy + R[2] * dz; loc[i * 2 + 1] = R[3] * dx + R[4] * dy + R[5] * dz;
  }
  // M = uvᵀ·loc (el script no centra ninguno de los dos: el disco de Tutte ya está centrado en 0).
  for (let i = 0; i < n; i++) { a += U[i * 2] * loc[i * 2]; b += U[i * 2] * loc[i * 2 + 1]; cc += U[i * 2 + 1] * loc[i * 2]; d += U[i * 2 + 1] * loc[i * 2 + 1]; }
  const rot = Math.hypot(a + d, cc - b); const ref = Math.hypot(a - d, b + cc); let Rm;
  if (rot >= ref) { const th = Math.atan2(b - cc, a + d); Rm = [Math.cos(th), Math.sin(th), -Math.sin(th), Math.cos(th)]; } else { const th = Math.atan2(b + cc, a - d); Rm = [Math.cos(th), Math.sin(th), Math.sin(th), -Math.cos(th)]; }
  let mx = 0; const out = new Float64Array(n * 2);
  for (let i = 0; i < n; i++) { const x = U[i * 2]; const y = U[i * 2 + 1]; out[i * 2] = x * Rm[0] + y * Rm[2]; out[i * 2 + 1] = x * Rm[1] + y * Rm[3]; mx = Math.max(mx, Math.abs(out[i * 2]), Math.abs(out[i * 2 + 1])); }
  // A glTF: u = 0,5 + …·x;  v hacia abajo = 1 − (0,5 + …·y).
  const s = (0.5 * (1 - 2 * margen)) / mx; const uvs = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) { uvs[i * 2] = 0.5 + s * out[i * 2]; uvs[i * 2 + 1] = 1 - (0.5 + s * out[i * 2 + 1]); }
  let flips = 0; for (let t = 0; t < F.length / 3; t++) {
    const p = F[t * 3]; const q = F[t * 3 + 1]; const r = F[t * 3 + 2];
    const ar = (uvs[q * 2] - uvs[p * 2]) * (uvs[r * 2 + 1] - uvs[p * 2 + 1]) - (uvs[q * 2 + 1] - uvs[p * 2 + 1]) * (uvs[r * 2] - uvs[p * 2]); if (t === 0) flips = Math.sign(ar); else if (Math.sign(ar) !== flips && ar !== 0) flips = 2;
  }
  return { uvs, adj, reflejo: rot < ref, solapes: flips === 2 };
}

/* =================================================================== 3) parche de piel */

/**
 * Ventana más uniforme y cercana al tono mediano, dentro de la zona cubierta y medida.
 * bordes > 0 (cambio respecto del script): además penaliza los texeles con un borde fuerte (gradiente
 * de la luminancia suavizada mayor que 4 veces el típico de la zona medida), para no copiar un rasgo
 * como el pliegue de la nariz, que la desviación estándar de una ventana grande apenas nota.
 */
function skinPatch(cap, lado, bordes = 0) {
  const S = cap.size; const ok = cap.coverage; const data = cap.data; const C = 8;
  let edge = null;
  if (bordes > 0) {
    const Y = new Float32Array(S * S);
    for (let i = 0; i < S * S; i++) Y[i] = (0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]) / 255;
    const Yb = gaussianBlur(Y, S, S, 1, Math.max(1, S / 1024)); const g = new Float32Array(S * S); const gs = [];
    for (let y = 1; y < S - 1; y++) for (let x = 1; x < S - 1; x++) {
      const i = y * S + x; g[i] = Math.hypot(Yb[i + 1] - Yb[i - 1], Yb[i + S] - Yb[i - S]);
      if (ok[i] && (i & 63) === 0) gs.push(g[i]);
    }
    gs.sort((a, b) => a - b); const thr = 4 * (gs[Math.floor(gs.length / 2)] || 0);
    edge = Uint8Array.from(g, (v) => (v > thr ? 1 : 0));
  }
  // Imagen integral (cobertura, RGB, RGB² y bordes) sobre celdas de q×q texeles: las ventanas empiezan
  // y miden múltiplos de q, así que las sumas son exactas y la memoria baja q² veces (unos 17 MB con
  // una textura de 2048 en vez de 268 MB).
  const gcd = (a, b) => (b ? gcd(b, a % b) : a); let q = 4;
  for (let l = lado; l >= 16; l = Math.floor(l / 2)) q = gcd(gcd(q, l), Math.max(4, Math.floor(l / 4)));
  const G = Math.floor(S / q); const G1 = G + 1;
  const I = new Float64Array(G1 * G1 * C); const v = new Float64Array(C);
  for (let Y = 0; Y < G; Y++) for (let X = 0; X < G; X++) {
    v.fill(0);
    for (let y = Y * q; y < Y * q + q; y++) for (let x = X * q; x < X * q + q; x++) {
      const i = y * S + x; const p = i * 4; const r = data[p] / 255; const g = data[p + 1] / 255; const b = data[p + 2] / 255;
      v[0] += ok[i]; v[1] += r; v[2] += g; v[3] += b; v[4] += r * r; v[5] += g * g; v[6] += b * b; if (edge) v[7] += edge[i];
    }
    const o = ((Y + 1) * G1 + X + 1) * C; const up = (Y * G1 + X + 1) * C; const lf = ((Y + 1) * G1 + X) * C; const ul = (Y * G1 + X) * C;
    for (let k = 0; k < C; k++) I[o + k] = v[k] + I[up + k] + I[lf + k] - I[ul + k];
  }
  const box = (x, y, l, k) => { const X = x / q; const Y = y / q; const L = l / q; return I[((Y + L) * G1 + X + L) * C + k] - I[(Y * G1 + X + L) * C + k] - I[((Y + L) * G1 + X) * C + k] + I[(Y * G1 + X) * C + k]; };
  for (let l = lado; l >= 16; l = Math.floor(l / 2)) {
    let best = Infinity; let pos = null; const paso = Math.max(4, Math.floor(l / 4)); const A = l * l;
    for (let y = 0; y < S - l; y += paso) for (let x = 0; x < S - l; x += paso) {
      if (box(x, y, l, 0) / A < 0.999) continue;
      let dm = 0; let sd = 0;
      for (let k = 0; k < 3; k++) { const m = box(x, y, l, 1 + k) / A; dm += (m - cap.piel[k]) ** 2; sd += Math.sqrt(Math.max(0, box(x, y, l, 4 + k) / A - m * m)); }
      const cost = Math.sqrt(dm) + sd / 3 + bordes * box(x, y, l, 7) / A;
      if (cost < best) { best = cost; pos = [x, y]; }
    }
    if (pos) {
      const tile = new Float32Array(l * l * 3);
      for (let y = 0; y < l; y++) for (let x = 0; x < l; x++) { const p = ((pos[1] + y) * S + pos[0] + x) * 4; for (let k = 0; k < 3; k++) tile[(y * l + x) * 3 + k] = data[p + k] / 255; }
      return { tile, lado: l, x: pos[0], y: pos[1], costo: best };
    }
  }
  return null;
}

/** Quita a cada canal del parche su plano de mínimos cuadrados (conserva la media). */
function detrend(tile, L) {
  const out = Float32Array.from(tile); const c = (L - 1) / 2; let sxx = 0;
  for (let i = 0; i < L; i++) sxx += (i - c) ** 2;
  sxx *= L; // Σ sobre la rejilla de (x − c)², igual para y
  for (let k = 0; k < 3; k++) {
    let sx = 0; let sy = 0;
    for (let y = 0; y < L; y++) for (let x = 0; x < L; x++) { const v = tile[(y * L + x) * 3 + k]; sx += (x - c) * v; sy += (y - c) * v; }
    const bx = sx / sxx; const by = sy / sxx;
    for (let y = 0; y < L; y++) for (let x = 0; x < L; x++) out[(y * L + x) * 3 + k] -= bx * (x - c) + by * (y - c);
  }
  return out;
}

/* =================================================================== principal */

/**
 * rostro: { positions, faces, similitud, marco? } (salida de completarRelieve, mismas unidades que la captura).
 * captura: { positions, faces, uvs (glTF), texture: { data RGBA, size }, measured?: Uint8 (size²), extras?: [...] }.
 * extras: otras texturas de la captura (p. ej. el relieve fino) { data RGBA, size, neutro: [r, g, b, a] } que se
 * vuelven a hornear en las UV nuevas: copiadas en los texeles reales y con el valor neutro en el resto.
 */
export function texturizarRostro({ rostro, captura }, opciones = {}, onProgress = () => {}) {
  const o = { ...TEXTURIZADO_DEFAULTS, ...opciones }; const T0 = now(); const tiempos = {}; let t = now(); const avisos = [];
  const lap = (k) => { tiempos[k] = +((now() - t) / 1000).toFixed(3); t = now(); };
  if (!captura || !captura.uvs || !captura.texture) return { omitido: true, aviso: 'La captura no tiene UV o textura: se omite el texturizado (el relieve sí se completó).' };
  const S = captura.texture.size; const res = o.resolucion; const esc = res / 1024; const r0 = o.r0 * esc; const r1 = o.r1 * esc;
  const X = Float64Array.from(rostro.positions); const F = rostro.faces; const n = X.length / 3;
  // Captura: búsqueda del punto más cercano, cobertura medida y tono de piel.
  const cX = Float64Array.from(captura.positions); const cF = captura.faces; const cn = cX.length / 3;
  const measured = captura.measured || null;
  const cov = rasterUV(Float64Array.from(captura.uvs, (v) => v * S), cF, S, S, { withBary: false });
  const coverage = new Uint8Array(S * S); const pv = [[], [], []];
  for (let i = 0; i < S * S; i++) if (cov.tri[i] >= 0 && (!measured || measured[i])) { coverage[i] = 1; for (let k = 0; k < 3; k++) if (i % 7 === 0) pv[k].push(captura.texture.data[i * 4 + k] / 255); }
  const cE = uniqueEdges(cF, cn); const segs = []; for (const L of borderLoops(cX, cF, cn, cE).loops) { const v = L.vertices; for (let i = 0; i < v.length; i++) segs.push(v[i], v[(i + 1) % v.length]); }
  const cap = {
    size: S, data: captura.texture.data, uvs: captura.uvs, faces: cF, tree: triangleTree(cX, cF), coverage,
    densidad: texelDensity(cX, cF, captura.uvs, S, S), paso: meanEdgeLength(cX, cE), piel: pv.map(median),
    border: null,
  };
  if (!rostro.similitud && segs.length) cap.border = segmentTree(cX, Int32Array.from(segs));
  lap('preparacion'); onProgress('vertices', 0);
  // 1) Transferencia por vértice.
  const frame = frameOf(rostro);
  const uvn = tutteUV(X, F, frame, o.margenUv);
  const tv = transferPerVertex(rostro, cap, o, uvn.adj);
  lap('transferencia'); onProgress('horneado', 0.2);
  // 2) Horneado en las UV nuevas.
  const uvPix = Float64Array.from(uvn.uvs, (v) => v * res);
  const { tri } = rasterUV(uvPix, F, res, res, { withBary: false });
  const triOk = new Uint8Array(F.length / 3);
  for (let q = 0; q < F.length / 3; q++) {
    const a = F[q * 3]; const b = F[q * 3 + 1]; const c = F[q * 3 + 2];
    if (!(tv.anchor[a] && tv.anchor[b] && tv.anchor[c])) continue;
    let ptp = 0; for (let k = 0; k < 2; k++) { const v = [tv.uv0[a * 2 + k], tv.uv0[b * 2 + k], tv.uv0[c * 2 + k]]; ptp = Math.max(ptp, Math.max(...v) - Math.min(...v)); }
    triOk[q] = ptp < o.rangoUv ? 1 : 0;
  }
  const N = res * res; const img = new Float32Array(N * 3); const isla = new Uint8Array(N); const valido = new Uint8Array(N);
  const extras = (captura.extras || []).map((e) => ({ ...e, out: new Uint8ClampedArray(N * 4) }));
  const bary = [0, 0, 0]; const smp = new Float32Array(4); let tapados = 0;
  // Por triángulo, la parte ortogonal Q de J = ∂(viejas)/∂(nuevas) (en coordenadas de imagen con y
  // hacia arriba). Las componentes tangentes de una normal cambian como un gradiente: n' = Qᵀ·n.
  const rots = new Float64Array((F.length / 3) * 4); const rotDone = new Uint8Array(F.length / 3);
  const rotOf = (q) => {
    const r = rots.subarray(q * 4, q * 4 + 4); if (rotDone[q]) return r; rotDone[q] = 1;
    const a = F[q * 3]; const b = F[q * 3 + 1]; const c = F[q * 3 + 2];
    const n1 = [uvn.uvs[b * 2] - uvn.uvs[a * 2], -(uvn.uvs[b * 2 + 1] - uvn.uvs[a * 2 + 1])]; const n2 = [uvn.uvs[c * 2] - uvn.uvs[a * 2], -(uvn.uvs[c * 2 + 1] - uvn.uvs[a * 2 + 1])];
    const o1 = [tv.uv0[b * 2] - tv.uv0[a * 2], -(tv.uv0[b * 2 + 1] - tv.uv0[a * 2 + 1])]; const o2 = [tv.uv0[c * 2] - tv.uv0[a * 2], -(tv.uv0[c * 2 + 1] - tv.uv0[a * 2 + 1])];
    const det = n1[0] * n2[1] - n2[0] * n1[1];
    if (Math.abs(det) < 1e-20) { r.set([1, 0, 0, 1]); return r; }
    // J = [o1 o2]·[n1 n2]⁻¹
    const i00 = n2[1] / det; const i01 = -n2[0] / det; const i10 = -n1[1] / det; const i11 = n1[0] / det;
    const J00 = o1[0] * i00 + o2[0] * i10; const J01 = o1[0] * i01 + o2[0] * i11; const J10 = o1[1] * i00 + o2[1] * i10; const J11 = o1[1] * i01 + o2[1] * i11;
    // Q por filas: giro [c −s; s c] o reflejo [c s; s −c], el más cercano a J. Al usarlo se aplica Qᵀ.
    const rot = Math.hypot(J00 + J11, J10 - J01); const ref = Math.hypot(J00 - J11, J01 + J10);
    if (rot >= ref) { const th = Math.atan2(J10 - J01, J00 + J11); r.set([Math.cos(th), -Math.sin(th), Math.sin(th), Math.cos(th)]); } else { const th = Math.atan2(J10 + J01, J00 - J11); r.set([Math.cos(th), Math.sin(th), Math.sin(th), -Math.cos(th)]); }
    return r;
  };
  const baryAt = (q, x, y) => {
    const a = F[q * 3]; const b = F[q * 3 + 1]; const c = F[q * 3 + 2];
    const ax = uvPix[a * 2]; const ay = uvPix[a * 2 + 1]; const bx = uvPix[b * 2]; const by = uvPix[b * 2 + 1]; const cx = uvPix[c * 2]; const cy = uvPix[c * 2 + 1];
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    let wa = ((bx - x) * (cy - y) - (by - y) * (cx - x)) / area; let wb = ((cx - x) * (ay - y) - (cy - y) * (ax - x)) / area; let wc = 1 - wa - wb;
    wa = Math.max(0, wa); wb = Math.max(0, wb); wc = Math.max(0, wc); const s = wa + wb + wc || 1; bary[0] = wa / s; bary[1] = wb / s; bary[2] = wc / s;
  };
  for (let i = 0; i < N; i++) {
    const q = tri[i]; if (q < 0) continue; isla[i] = 1;
    baryAt(q, (i % res) + 0.5, Math.floor(i / res) + 0.5);
    const a = F[q * 3]; const b = F[q * 3 + 1]; const c = F[q * 3 + 2];
    for (let k = 0; k < 3; k++) img[i * 3 + k] = bary[0] * tv.colors[a * 3 + k] + bary[1] * tv.colors[b * 3 + k] + bary[2] * tv.colors[c * 3 + k];
    for (const e of extras) for (let k = 0; k < 4; k++) e.out[i * 4 + k] = e.neutro[k];
    if (!triOk[q]) continue;
    const u = bary[0] * tv.uv0[a * 2] + bary[1] * tv.uv0[b * 2] + bary[2] * tv.uv0[c * 2];
    const v = bary[0] * tv.uv0[a * 2 + 1] + bary[1] * tv.uv0[b * 2 + 1] + bary[2] * tv.uv0[c * 2 + 1];
    const sx = u * S - 0.5; const sy = v * S - 0.5;
    if (measured) {
      // Los 4 texeles que mezcla la lectura bilineal deben estar medidos: si uno es del color liso con
      // el que la captura tapa lo que no vio, el texel sale manchado (y junto al reflejo se nota).
      const x0 = Math.min(S - 1, Math.max(0, Math.floor(sx))); const y0 = Math.min(S - 1, Math.max(0, Math.floor(sy)));
      const x1 = Math.min(S - 1, x0 + 1); const y1 = Math.min(S - 1, y0 + 1);
      if (!measured[y0 * S + x0] || !measured[y0 * S + x1] || !measured[y1 * S + x0] || !measured[y1 * S + x1]) { tapados++; continue; }
    }
    sampleBilinear(cap.data, S, S, 4, sx, sy, smp);
    for (let k = 0; k < 3; k++) img[i * 3 + k] = smp[k] / 255;
    for (const e of extras) {
      sampleBilinear(e.data, e.size, e.size, 4, u * e.size - 0.5, v * e.size - 0.5, smp);
      if (e.tipo === 'normales') {
        // Mapa de normales en espacio tangente: sus componentes x, y siguen a las UV, así que se giran
        // con el giro (o reflejo) que lleva las UV viejas de este triángulo a las nuevas.
        const Q = rotOf(q); const nx = smp[0] / 127.5 - 1; const ny = smp[1] / 127.5 - 1;
        smp[0] = 127.5 * (1 + Q[0] * nx + Q[2] * ny); smp[1] = 127.5 * (1 + Q[1] * nx + Q[3] * ny);
      }
      for (let k = 0; k < 4; k++) e.out[i * 4 + k] = smp[k];
    }
    valido[i] = 1;
  }
  // 2a') Reflejo (si el relieve encontró el plano de simetría): en los texeles sin dato, primero el color
  // propio de la captura si está cerca y se midió; si no, el color medido del punto simétrico, con su
  // tono corregido para que en el borde coincida con lo medido. Lo que quede lo rellenan Telea y la piel
  // copiada, como antes.
  const espejoTex = new Uint8Array(N); const propioTex = new Uint8Array(N); let nEsp = 0; let nPropio = 0; let nTono = 0;
  const plano = o.simetria && rostro.simetria ? rostro.simetria.plano : null;
  // El color propio va con la opción de simetría aunque el plano no se pudiera usar: con la confianza de
  // la captura, una zona puede no anclarse (forma estimada) y tener el color bien medido.
  if (o.simetria) {
    const pn = plano ? plano.n : [1, 0, 0]; const pd = plano ? plano.d : 0; const Q = [0, 0, 0];
    const refl = (x, y, z) => { const s = 2 * (pn[0] * x + pn[1] * y + pn[2] * z - pd); Q[0] = x - s * pn[0]; Q[1] = y - s * pn[1]; Q[2] = z - s * pn[2]; return Q; };
    const tol = Math.max(2 * cap.paso, o.toleranciaEspejo * frame.ancho); const tol2 = tol * tol;
    const bTree = segs.length ? segmentTree(cX, Int32Array.from(segs)) : null; const bMin2 = (o.bordeEspejo * cap.paso) ** 2;
    const uvAt = (r) => { const a = cF[r.i * 3]; const b = cF[r.i * 3 + 1]; const c = cF[r.i * 3 + 2]; return [r.u * captura.uvs[a * 2] + r.v * captura.uvs[b * 2] + r.w * captura.uvs[c * 2], r.u * captura.uvs[a * 2 + 1] + r.v * captura.uvs[b * 2 + 1] + r.w * captura.uvs[c * 2 + 1]]; };
    // Punto de la captura cercano a (x, y, z), fuera de su borde y con el texel medido; o null.
    const source = (x, y, z, lim2) => {
      const r = cap.tree.nearest(x, y, z, lim2); if (!r) return null;
      if (bTree && bTree.nearest(r.x, r.y, r.z, bMin2)) return null;
      // Los 4 texeles de la lectura bilineal, medidos.
      const uv = uvAt(r); const x0 = Math.min(S - 1, Math.max(0, Math.floor(uv[0] * S - 0.5))); const y0 = Math.min(S - 1, Math.max(0, Math.floor(uv[1] * S - 0.5)));
      const x1 = Math.min(S - 1, x0 + 1); const y1 = Math.min(S - 1, y0 + 1);
      return coverage[y0 * S + x0] && coverage[y0 * S + x1] && coverage[y1 * S + x0] && coverage[y1 * S + x1] ? uv : null;
    };
    // Color propio: el de la captura en el mismo punto, si está a menos de ~2 mm y se midió. Sirve donde la
    // forma no se ancló (era poco fiable o se corrigió con el reflejo) pero el color sí se vio bien.
    // Después, el color del punto simétrico tal cual (el tono se corrige abajo).
    const tolP2 = (Math.max(2 * cap.paso, 0.015 * frame.ancho)) ** 2;
    const pointAt = (i) => {
      const q = tri[i]; baryAt(q, (i % res) + 0.5, Math.floor(i / res) + 0.5);
      const a = F[q * 3]; const b = F[q * 3 + 1]; const c = F[q * 3 + 2];
      return [0, 1, 2].map((k) => bary[0] * X[a * 3 + k] + bary[1] * X[b * 3 + k] + bary[2] * X[c * 3 + k]);
    };
    const mirrorAt = (P, out) => { const m = refl(P[0], P[1], P[2]); const uv = source(m[0], m[1], m[2], tol2); if (!uv) return false; sampleBilinear(cap.data, S, S, 4, uv[0] * S - 0.5, uv[1] * S - 0.5, out); return true; };
    for (let i = 0; i < N; i++) {
      if (!isla[i] || valido[i]) continue;
      const P = pointAt(i);
      const uv = source(P[0], P[1], P[2], tolP2);
      if (uv) { sampleBilinear(cap.data, S, S, 4, uv[0] * S - 0.5, uv[1] * S - 0.5, smp); for (let k = 0; k < 3; k++) img[i * 3 + k] = smp[k] / 255; valido[i] = 1; propioTex[i] = 1; nPropio++; continue; }
      if (!plano || !mirrorAt(P, smp)) continue;
      for (let k = 0; k < 3; k++) img[i * 3 + k] = smp[k] / 255;
      valido[i] = 1; espejoTex[i] = 1; nEsp++;
    }
    // Corrección de tono, por texel: en una franja de texeles medidos junto al reflejo se calcula
    // «medido − reflejo» (con el color del reflejo en esos mismos texeles), se promedia en celdas de
    // ~8 px (así los poros no cuentan) y se reparte hacia el interior del reflejo por difusión armónica
    // en esa rejilla. En el borde el reflejo toma el tono de lo medido; hacia el centro, el suyo más la
    // diferencia suave del borde. Por eso un lado más iluminado no deja mancha.
    if (nEsp) {
      const f = Math.max(1, Math.round(res / 256)); const cw = Math.ceil(res / f); const C = cw * cw;
      const { dist2 } = nearestKnown(espejoTex, res, res); const w2 = (3 * f) ** 2;
      const sum = new Float64Array(C * 3); const cnt = new Float64Array(C); const dom = new Uint8Array(C);
      for (let i = 0; i < N; i++) {
        const cell = Math.floor(Math.floor(i / res) / f) * cw + Math.floor((i % res) / f);
        if (espejoTex[i]) { dom[cell] = 1; continue; }
        if (!isla[i] || !valido[i] || dist2[i] > w2) continue;
        if (!mirrorAt(pointAt(i), smp)) continue;
        for (let k = 0; k < 3; k++) sum[cell * 3 + k] += img[i * 3 + k] - smp[k] / 255;
        cnt[cell]++; nTono++;
      }
      // Rejilla: conocida (franja con datos), dominio (reflejo sin datos de franja) y libre (resto).
      const val = new Float64Array(C * 3); const known = new Uint8Array(C);
      for (let c = 0; c < C; c++) if (cnt[c]) { known[c] = 1; dom[c] = 0; for (let k = 0; k < 3; k++) val[c * 3 + k] = sum[c * 3 + k] / cnt[c]; }
      // Difusión armónica (SOR) en el dominio; los vecinos libres no cuentan (borde de Neumann).
      const cells = []; for (let c = 0; c < C; c++) if (dom[c]) cells.push(c);
      for (let it = 0; it < 600 && cells.length; it++) {
        let cambio = 0;
        for (const c of cells) {
          const x = c % cw; const y = (c - x) / cw; let m = 0; const s = [0, 0, 0];
          for (const d of [x > 0 ? c - 1 : -1, x < cw - 1 ? c + 1 : -1, y > 0 ? c - cw : -1, y < cw - 1 ? c + cw : -1]) {
            if (d < 0 || !(known[d] || dom[d])) continue; m++; for (let k = 0; k < 3; k++) s[k] += val[d * 3 + k];
          }
          if (!m) continue;
          for (let k = 0; k < 3; k++) { const nv = val[c * 3 + k] + 1.8 * (s[k] / m - val[c * 3 + k]); cambio = Math.max(cambio, Math.abs(nv - val[c * 3 + k])); val[c * 3 + k] = nv; }
        }
        if (cambio < 1e-4) break;
      }
      const lleno = Uint8Array.from(known, (v, c) => v || dom[c]); padNearest(val, cw, cw, 3, lleno);
      for (let i = 0; i < N; i++) {
        if (!espejoTex[i]) continue;
        // Bilineal entre los centros de celda.
        const gx = Math.min(cw - 1, Math.max(0, ((i % res) + 0.5) / f - 0.5)); const gy = Math.min(cw - 1, Math.max(0, (Math.floor(i / res) + 0.5) / f - 0.5));
        const x0 = Math.floor(gx); const y0 = Math.floor(gy); const x1 = Math.min(cw - 1, x0 + 1); const y1 = Math.min(cw - 1, y0 + 1); const tx = gx - x0; const ty = gy - y0;
        for (let k = 0; k < 3; k++) {
          const v = (1 - ty) * ((1 - tx) * val[(y0 * cw + x0) * 3 + k] + tx * val[(y0 * cw + x1) * 3 + k]) + ty * ((1 - tx) * val[(y1 * cw + x0) * 3 + k] + tx * val[(y1 * cw + x1) * 3 + k]);
          img[i * 3 + k] = Math.min(1, Math.max(0, img[i * 3 + k] + v));
        }
      }
    }
  }
  const huecos = new Uint8Array(N); let nIsla = 0; let nVal = 0; let nHue = 0;
  for (let i = 0; i < N; i++) { nIsla += isla[i]; nVal += valido[i]; if (isla[i] && !valido[i]) { huecos[i] = 1; nHue++; } }
  padNearest(img, res, res, 3, isla);
  lap('horneado'); onProgress('inpainting', 0.4);
  // 2b) Inpainting de Telea en los huecos.
  const pint = new Uint8Array(N * 3); for (let i = 0; i < N * 3; i++) pint[i] = u8(img[i]);
  inpaintTelea(pint, huecos, res, res, Math.max(o.teleaRadio, Math.floor(o.teleaRadio * esc)));
  lap('inpainting'); onProgress('triplanar', 0.7);
  // 3) Triplanar del detalle de piel sobre el tono local.
  const out = new Uint8ClampedArray(N * 4); const mapa = new Uint8ClampedArray(N * 4);
  for (let i = 0; i < N; i++) { for (let k = 0; k < 3; k++) out[i * 4 + k] = u8(img[i * 3 + k]); out[i * 4 + 3] = 255; mapa[i * 4 + 3] = 255; if (valido[i]) mapa[i * 4] = 255; if (espejoTex[i]) mapa[i * 4 + 1] = 255; } // amarillo: espejo
  let sumA = 0; let parche = null; let blocks = null;
  if (nHue) {
    const lado = Math.max(32, Math.floor(S * o.ladoParche));
    parche = skinPatch(cap, lado, o.compatReferencia ? 0 : o.bordesParche);
    if (!parche) avisos.push('No se encontró un parche de piel medido del tamaño pedido: el interior de los huecos usa solo el tono local.');
    let alta = null; let L = 0;
    if (parche) {
      // Cambio respecto del script: antes del pasa-altos se quita al parche su pendiente de tono
      // (iluminación); si no, el pasa-altos deja restos de la pendiente junto a los bordes del parche
      // y el mosaico en espejo los repite como manchas de otro tono.
      L = parche.lado; const tile = o.compatReferencia ? parche.tile : detrend(parche.tile, L);
      const bl = gaussianBlur(tile, L, L, 3, Math.max(2, L / 6));
      alta = new Float32Array(L * L * 3); for (let i = 0; i < alta.length; i++) alta[i] = tile[i] - bl[i];
      // Cambio respecto del script: el parche más uniforme puede rozar un rasgo (con la captura real, el
      // pliegue de la aleta de la nariz), y el mosaico lo repetiría por la frente. Un limitador suave
      // (t·tanh(d/t), t = 3 desviaciones robustas del propio parche) deja pasar los poros y baja los
      // rasgos fuertes a la altura de un poro.
      if (!o.compatReferencia) {
        const mag = Float64Array.from(alta, Math.abs).sort(); const sig = 1.4826 * mag[Math.floor(mag.length / 2)];
        const t = Math.max(3 * sig, 1 / 255);
        for (let i = 0; i < alta.length; i++) alta[i] = t * Math.tanh(alta[i] / t);
      }
      for (let i = 0; i < alta.length; i++) alta[i] += 0.5;
    }
    // Cambio respecto del script: el tono de fondo sale del color por vértice (transferencia + difusión
    // armónica), no de Telea. En huecos grandes Telea deja pliegues donde se encuentran los frentes de
    // relleno (rombos en la nariz y el borde, con la malla real) y el desenfoque de 6 px no los borra.
    // Junto al borde manda igualmente Telea (mezcla r0–r1), así que no aparece costura.
    let base = pint;
    if (!o.compatReferencia) {
      base = new Uint8Array(N * 3);
      for (let i = 0; i < N; i++) {
        if (!isla[i] || tri[i] < 0) continue;
        const q = tri[i]; baryAt(q, (i % res) + 0.5, Math.floor(i / res) + 0.5);
        const va = F[q * 3]; const vb = F[q * 3 + 1]; const vc = F[q * 3 + 2];
        for (let k = 0; k < 3; k++) base[i * 3 + k] = u8(bary[0] * tv.colors[va * 3 + k] + bary[1] * tv.colors[vb * 3 + k] + bary[2] * tv.colors[vc * 3 + k]);
      }
      padNearest(base, res, res, 3, isla);
    }
    const tono = blurredSampler(base, res, res, 3, o.tonoSigma * esc, 1 / 255);
    const known = new Uint8Array(N); for (let i = 0; i < N; i++) known[i] = o.compatReferencia ? 1 - huecos[i] : valido[i];
    const { dist2 } = nearestKnown(known, res, res);
    // Marco local para el triplanar.
    const { c, R, ancho } = frame; const Pl = new Float64Array(n * 3); const Nw = vertexNormals(X, F); const Nl = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) {
      const d = [X[i * 3] - c[0], X[i * 3 + 1] - c[1], X[i * 3 + 2] - c[2]];
      for (let r = 0; r < 3; r++) { Pl[i * 3 + r] = (R[r * 3] * d[0] + R[r * 3 + 1] * d[1] + R[r * 3 + 2] * d[2]) / ancho; Nl[i * 3 + r] = R[r * 3] * Nw[i * 3] + R[r * 3 + 1] * Nw[i * 3 + 1] + R[r * 3 + 2] * Nw[i * 3 + 2]; }
    }
    const dens = cap.densidad * ancho; const tn = new Float32Array(3); const cs = [new Float32Array(3), new Float32Array(3), new Float32Array(3)];
    const mirror = (p, l) => { let u = p % (2 * l); if (u < 0) u += 2 * l; return u >= l ? 2 * l - u - 1e-3 : u; };
    // Diagnóstico: cuánto mueve el detalle el tono local, por bloques (solo donde domina el triplanar).
    const B = Math.max(8, Math.round(16 * esc)); const bw = Math.ceil(res / B); blocks = new Float64Array(bw * bw * 4);
    for (let i = 0; i < N; i++) {
      if (!huecos[i]) continue;
      const dist = Math.sqrt(dist2[i]); const a = smoothstep((dist - r0) / Math.max(r1 - r0, 1e-6));
      const x = i % res; const y = Math.floor(i / res);
      tono(x, y, tn);
      let det = [0, 0, 0];
      if (alta && a > 0) {
        const q = tri[i]; baryAt(q, x + 0.5, y + 0.5); const va = F[q * 3]; const vb = F[q * 3 + 1]; const vc = F[q * 3 + 2];
        const P = [0, 1, 2].map((k) => bary[0] * Pl[va * 3 + k] + bary[1] * Pl[vb * 3 + k] + bary[2] * Pl[vc * 3 + k]);
        const Nn = [0, 1, 2].map((k) => bary[0] * Nl[va * 3 + k] + bary[1] * Nl[vb * 3 + k] + bary[2] * Nl[vc * 3 + k]);
        const ln = Math.hypot(...Nn) + 1e-12; const w = Nn.map((v) => Math.abs(v / ln) ** o.k); const ws = w[0] + w[1] + w[2] + 1e-12;
        const pr = [[P[1], P[2]], [P[0], P[2]], [P[0], P[1]]];
        for (let p = 0; p < 3; p++) sampleBilinear(alta, L, L, 3, mirror(pr[p][0] * dens, L) - 0.5, mirror(pr[p][1] * dens, L) - 0.5, cs[p]);
        det = [0, 1, 2].map((k) => (w[0] * cs[0][k] + w[1] * cs[1][k] + w[2] * cs[2][k]) / ws - 0.5);
        if (a > 0.5) { const bo = (Math.floor(y / B) * bw + Math.floor(x / B)) * 4; for (let k = 0; k < 3; k++) blocks[bo + k] += o.ganancia * det[k]; blocks[bo + 3]++; }
      }
      for (let k = 0; k < 3; k++) { const trip = tn[k] + o.ganancia * det[k]; out[i * 4 + k] = u8((1 - a) * (pint[i * 3 + k] / 255) + a * Math.min(1, Math.max(0, trip))); }
      mapa[i * 4 + 1] = u8(1 - a); mapa[i * 4 + 2] = u8(a); sumA += a;
    }
  }
  lap('triplanar'); onProgress('acolchado', 0.95);
  // 4) Acolchado de la isla UV (también para los mapas extra).
  padNearest(out, res, res, 4, isla);
  for (const e of extras) padNearest(e.out, res, res, 4, isla);
  lap('acolchado');
  const pct = (v) => +((100 * v) / Math.max(1, nIsla)).toFixed(2);
  // Cambio de tono del parche: |media del detalle| por bloque (en 1/255), en bloques con al menos la mitad triplanar.
  const tonos = []; if (blocks) { const half = 0.5 * Math.max(8, Math.round(16 * esc)) ** 2; for (let b = 0; b < blocks.length / 4; b++) if (blocks[b * 4 + 3] >= half) tonos.push(255 * Math.max(...[0, 1, 2].map((k) => Math.abs(blocks[b * 4 + k] / blocks[b * 4 + 3])))); }
  tonos.sort((p, q) => p - q);
  const metricas = {
    resolucion: res, texeles_isla: nIsla,
    pct_transferencia: pct(nVal - nEsp), pct_espejo: pct(nEsp), pct_color_propio: pct(nPropio), pct_inpainting: pct(nHue - sumA), pct_triplanar: pct(sumA),
    simetria: { usada: !!plano, texeles_espejo: nEsp, texeles_color_propio: nPropio, texeles_tono: nTono },
    vertices_anclados_pct: +(100 * tv.anclados).toFixed(2), umbral_similitud: rostro.similitud ? o.umbral : null,
    texeles_tapados_como_hueco: tapados, sigma_color_px: +tv.sigma.toFixed(2), densidad_texel: +cap.densidad.toFixed(1),
    parche: parche ? { x: parche.x, y: parche.y, lado: parche.lado, costo: +parche.costo.toFixed(4) } : null,
    tono_parche_255: tonos.length ? { bloques: tonos.length, p95: +tonos[Math.floor(0.95 * (tonos.length - 1))].toFixed(2), max: +tonos[tonos.length - 1].toFixed(2) } : null,
    uv: { reflejo: uvn.reflejo, solapes: uvn.solapes }, distancia_mezcla: o.compatReferencia ? 'texel_no_hueco' : 'texel_real',
    tiempos: { ...tiempos, total: +((now() - T0) / 1000).toFixed(3) },
  };
  onProgress('listo', 1);
  return {
    uvs: uvn.uvs, colors: tv.colors, anclados: tv.anchor, trianguloReal: triOk, uvOriginal: tv.uv0,
    textura: { data: out, size: res }, mapa: { data: mapa, size: res },
    extras: extras.map((e) => ({ data: e.out, size: res })), isla, metricas, avisos,
  };
}
