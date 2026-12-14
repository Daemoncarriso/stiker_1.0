/**
 * FaceOverlay — pruebas-completado.js
 * Pruebas del módulo «Completado de relieve y texturizado del rostro». Se ejecutan en el navegador,
 * también en el móvil, con rostros sintéticos de forma conocida (completado-sintetico.js).
 */
import {
  rng, delaunay, checkDisk, adjacency, BlockCholesky, triangleTree, similarityTransform, nearestKnown, inpaintTelea,
  sampleBilinear, sampleSurface, harmonicFill,
} from './completado-malla.js';
import { completarRelieve, refineLongEdges } from './completado-relieve.js';
import { texturizarRostro } from './completado-texturizado.js';
import { rostroSintetico, refHeight, worldToPose, poseToWorld, MASK, HOLES, DAMAGE, MEJILLA, patternColor } from './completado-sintetico.js';
import { fitSymmetryPlane } from './completado-simetria.js';

const $ = (id) => document.getElementById(id);
const assert = (ok, why) => { if (!ok) throw new Error(why); };
const fix = (v, d = 2) => (Number.isFinite(v) ? +v.toFixed(d) : v);

async function runTests(prefix, tests) {
  const list = $(`${prefix}-list`); const box = $(`${prefix}-summary`);
  list.replaceChildren(); box.hidden = false; box.className = 'msg'; box.textContent = 'Ejecutando…';
  let failed = 0;
  for (const [name, fn] of tests) {
    const li = document.createElement('li'); li.textContent = `… ${name}`; list.append(li);
    await new Promise((r) => setTimeout(r, 30));
    try { const detail = await fn(); li.textContent = `✔ ${name}${detail ? `: ${detail}` : ''}`; } catch (e) { failed++; console.error(e); li.textContent = `✘ ${name}: ${e.message}`; }
  }
  box.className = `msg ${failed ? 'msg-error' : 'msg-ok'}`;
  box.textContent = failed ? `Fallan ${failed} de ${tests.length} pruebas.` : `Las ${tests.length} pruebas pasan.`;
  return failed;
}

/* =================================================================== 1. herramientas */

const TOOLS = [
  ['Delaunay de 3 000 puntos: disco, sin triángulos al revés', () => {
    const R = rng(3); const n = 3000; const px = new Float64Array(n); const py = new Float64Array(n);
    for (let i = 0; i < n; i++) { px[i] = R(); py[i] = R(); }
    const F = delaunay(px, py); const X = new Float64Array(n * 3); for (let i = 0; i < n; i++) { X[i * 3] = px[i]; X[i * 3 + 1] = py[i]; }
    const chk = checkDisk(X, F, n); let cw = 0;
    for (let t = 0; t < F.length / 3; t++) { const a = F[t * 3]; const b = F[t * 3 + 1]; const c = F[t * 3 + 2]; if ((px[b] - px[a]) * (py[c] - py[a]) - (py[b] - py[a]) * (px[c] - px[a]) <= 0) cw++; }
    // Propiedad de Delaunay: ningún punto dentro del círculo circunscrito (se revisan 300 triángulos al azar).
    let bad = 0;
    for (let s = 0; s < 300; s++) {
      const t = Math.floor(R() * (F.length / 3)); const [a, b, c] = [F[t * 3], F[t * 3 + 1], F[t * 3 + 2]];
      for (let p = 0; p < n; p++) {
        if (p === a || p === b || p === c) continue;
        const ax = px[a] - px[p]; const ay = py[a] - py[p]; const bx = px[b] - px[p]; const by = py[b] - py[p]; const cx = px[c] - px[p]; const cy = py[c] - py[p];
        const det = (ax * ax + ay * ay) * (bx * cy - cx * by) - (bx * bx + by * by) * (ax * cy - cx * ay) + (cx * cx + cy * cy) * (ax * by - bx * ay);
        if (det > 1e-12) { bad++; break; }
      }
    }
    assert(chk.ok && chk.euler === 1 && cw === 0 && bad === 0, `disco ${chk.ok}, Euler ${chk.euler}, al revés ${cw}, no Delaunay ${bad}`);
    return `${F.length / 3} triángulos`;
  }],
  ['Cholesky por bloques 4×4 frente a la solución conocida', () => {
    const R = rng(4); const n = 1500; const px = new Float64Array(n); const py = new Float64Array(n);
    for (let i = 0; i < n; i++) { px[i] = R(); py[i] = R(); }
    const F = delaunay(px, py); const X = new Float64Array(n * 3); for (let i = 0; i < n; i++) { X[i * 3] = px[i]; X[i * 3 + 1] = py[i]; }
    const adj = adjacency(F, n); const diag = new Float64Array(n * 16); const offv = new Float64Array(adj.list.length * 16);
    for (let q = 0; q < adj.list.length; q++) for (let r = 0; r < 4; r++) offv[q * 16 + r * 5] = -0.3;
    for (let i = 0; i < n; i++) { const v = [px[i], py[i], R(), 1]; const deg = adj.off[i + 1] - adj.off[i]; for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) diag[i * 16 + r * 4 + c] = (i % 3 ? 2 : 0) * v[r] * v[c]; for (let r = 0; r < 4; r++) diag[i * 16 + r * 5] += 0.3 * deg + 1e-3; }
    const x = new Float64Array(n * 12); for (let i = 0; i < x.length; i++) x[i] = Math.sin(i * 0.37);
    const rhs = new Float64Array(n * 12);
    for (let i = 0; i < n; i++) for (let r = 0; r < 4; r++) for (let c = 0; c < 3; c++) {
      let a = 0; for (let t = 0; t < 4; t++) a += diag[i * 16 + r * 4 + t] * x[i * 12 + t * 3 + c];
      for (let q = adj.off[i]; q < adj.off[i + 1]; q++) for (let t = 0; t < 4; t++) a += offv[q * 16 + r * 4 + t] * x[adj.list[q] * 12 + t * 3 + c];
      rhs[i * 12 + r * 3 + c] = a;
    }
    const ch = new BlockCholesky(n, 4, adj.off, adj.list, X); ch.factor(diag, offv); ch.solve(rhs, 3);
    let err = 0; for (let i = 0; i < rhs.length; i++) err = Math.max(err, Math.abs(rhs[i] - x[i]));
    assert(err < 1e-9, `error máximo ${err}`);
    return `error máximo ${err.toExponential(1)}`;
  }],
  ['Difusión armónica: respeta el principio del máximo', () => {
    const R = rng(8); const n = 1200; const px = new Float64Array(n); const py = new Float64Array(n);
    for (let i = 0; i < n; i++) { px[i] = R(); py[i] = R(); }
    const F = delaunay(px, py); const X = new Float64Array(n * 3); for (let i = 0; i < n; i++) { X[i * 3] = px[i]; X[i * 3 + 1] = py[i]; }
    const adj = adjacency(F, n); const known = new Uint8Array(n); const val = new Float64Array(n);
    for (let i = 0; i < n; i++) { if (px[i] < 0.1 || px[i] > 0.9) { known[i] = 1; val[i] = px[i] < 0.5 ? 0 : 1; } }
    const out = harmonicFill(adj, n, val, 1, known, X); let ok = true;
    for (let i = 0; i < n; i++) if (out[i] < -1e-9 || out[i] > 1 + 1e-9) ok = false;
    assert(ok, 'sale del rango de los valores fijos (principio del máximo)');
    return 'dentro de [0, 1]';
  }],
  ['Punto más cercano (BVH) igual que la búsqueda exhaustiva', () => {
    const R = rng(9); const n = 800; const px = new Float64Array(n); const py = new Float64Array(n);
    for (let i = 0; i < n; i++) { px[i] = R(); py[i] = R(); }
    const F = delaunay(px, py); const X = new Float64Array(n * 3); for (let i = 0; i < n; i++) { X[i * 3] = px[i]; X[i * 3 + 1] = py[i]; X[i * 3 + 2] = 0.2 * Math.sin(6 * px[i]) * Math.cos(5 * py[i]); }
    const tree = triangleTree(X, F); const all = triangleTree(X, F); let worst = 0;
    for (let s = 0; s < 200; s++) {
      const q = [R() * 1.4 - 0.2, R() * 1.4 - 0.2, R() - 0.5]; const r = tree.nearest(...q);
      let best = Infinity; for (let t = 0; t < F.length / 3; t++) best = Math.min(best, all.closestOf(t, q[0], q[1], q[2], {}));
      worst = Math.max(worst, Math.abs(Math.sqrt(r.d2) - Math.sqrt(best)));
    }
    assert(worst < 1e-12, `diferencia ${worst}`);
    return '200 consultas idénticas';
  }],
  ['Semejanza (Umeyama): recupera escala, giro y traslado', () => {
    const R = rng(5); const m = 50; const A = new Float64Array(m * 3); const B = new Float64Array(m * 3); const ang = 0.7; const s = 1.3; const c = Math.cos(ang); const sn = Math.sin(ang);
    for (let i = 0; i < m; i++) { const x = R(); const y = R(); const z = R(); A.set([x, y, z], i * 3); B.set([s * (c * x - sn * z) + 0.2, s * y - 0.1, s * (sn * x + c * z) + 0.5], i * 3); }
    const T = similarityTransform(A, B, m);
    assert(Math.abs(T.s - s) < 1e-9 && Math.abs(T.R[0] - c) < 1e-9 && Math.abs(T.t[2] - 0.5) < 1e-9, JSON.stringify(T));
    return `escala ${T.s.toFixed(6)}`;
  }],
  ['Plano de simetría: lo encuentra y rechaza una cara muy asimétrica', () => {
    // En anchos de cara (13,6 cm), girado 8° y desplazado 0,02 para que no parta de la respuesta.
    const cap = rostroSintetico('normal'); const n = cap.n; const W = 2 * MASK.rx;
    const a = (8 * Math.PI) / 180; const toLocal = (X, bump) => { const V = new Float64Array(n * 3); for (let i = 0; i < n; i++) { const x = X[i * 3]; const y = X[i * 3 + 1]; const z = X[i * 3 + 2] + (bump && x > 0 ? 1.2 * Math.sin(1.5 * x) * Math.sin(1.5 * y) : 0); V[i * 3] = (Math.cos(a) * x + Math.sin(a) * z) / W + 0.02; V[i * 3 + 1] = y / W; V[i * 3 + 2] = (-Math.sin(a) * x + Math.cos(a) * z) / W; } return V; };
    const p = fitSymmetryPlane(toLocal(cap.positionsCm, false), cap.faces);
    const ang = (Math.acos(Math.min(1, Math.abs(p.n[0] * Math.cos(a) + p.n[2] * -Math.sin(a)))) * 180) / Math.PI; const off = Math.abs(p.d - 0.02 * Math.abs(p.n[0] * Math.cos(a) + p.n[2] * -Math.sin(a)));
    assert(p.usable && ang < 1 && off < 0.003, `plano ${fix(ang)}°, desfase ${fix(off, 4)}, ${p.motivo || ''}`);
    const q = fitSymmetryPlane(toLocal(cap.positionsCm, true), cap.faces);
    assert(!q.usable, `aceptó una cara con ondas de ±12 mm en una mitad (asimetría ${fix(100 * q.asimetria)} %)`);
    return `plano a ${fix(ang)}° y ${fix(off * W * 10)} mm, asimetría ${fix(100 * p.asimetria, 2)} %; con el bulto: ${q.motivo}`;
  }],
  ['Partir aristas largas mantiene el disco y la orientación', () => {
    const R = rng(5); const n = 400; const px = new Float64Array(n); const py = new Float64Array(n);
    // Puntos más densos a la izquierda: a la derecha quedan aristas largas.
    for (let i = 0; i < n; i++) { const u = R(); px[i] = u * u; py[i] = R(); }
    const F = delaunay(px, py); const X = new Float64Array(n * 3); for (let i = 0; i < n; i++) { X[i * 3] = px[i]; X[i * 3 + 1] = py[i]; X[i * 3 + 2] = 0.1 * Math.sin(3 * px[i]); }
    const L = 0.06; const r = refineLongEdges(X, F, L, 4); const m = r.positions.length / 3;
    const chk = checkDisk(r.positions, r.faces, m); let up = 0; let longest = 0;
    for (let t = 0; t < r.faces.length / 3; t++) {
      const [a, b, c] = [r.faces[t * 3], r.faces[t * 3 + 1], r.faces[t * 3 + 2]]; const P = r.positions;
      if ((P[b * 3] - P[a * 3]) * (P[c * 3 + 1] - P[a * 3 + 1]) - (P[b * 3 + 1] - P[a * 3 + 1]) * (P[c * 3] - P[a * 3]) > 0) up++;
      for (const [p, q] of [[a, b], [b, c], [c, a]]) longest = Math.max(longest, Math.hypot(P[p * 3] - P[q * 3], P[p * 3 + 1] - P[q * 3 + 1], P[p * 3 + 2] - P[q * 3 + 2]));
    }
    assert(chk.ok, `no quedó un disco válido (${JSON.stringify(chk)})`);
    assert(up === r.faces.length / 3, 'algún triángulo cambió de orientación');
    assert(longest <= L * 1.0001, `queda una arista de ${longest.toFixed(3)} > ${L}`);
    return `${n} → ${m} vértices, arista máxima ${longest.toFixed(3)} ≤ ${L}`;
  }],
  ['Distancia al píxel conocido más cercano', () => {
    const w = 50; const h = 40; const k = new Uint8Array(w * h); k[10 * w + 10] = 1; k[30 * w + 40] = 1;
    const r = nearestKnown(k, w, h);
    assert(r.dist2[0] === 200 && r.index[0] === 10 * w + 10 && r.dist2[39 * w + 49] === 162 && r.index[39 * w + 49] === 30 * w + 40, 'distancias o índices incorrectos');
    return 'exacta';
  }],
  ['Inpainting de Telea rellena un degradado suave', () => {
    const w = 128; const h = 128; const img = new Uint8Array(w * h * 3); const ref = new Uint8Array(w * h * 3); const mask = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 3; ref[o] = 40 + x; ref[o + 1] = 60 + y; ref[o + 2] = 120; img.set(ref.subarray(o, o + 3), o); if ((x - 64) ** 2 + (y - 64) ** 2 < 20 ** 2) { mask[y * w + x] = 1; img[o] = img[o + 1] = img[o + 2] = 0; } }
    inpaintTelea(img, mask, w, h, 3); let err = 0; let cnt = 0;
    for (let i = 0; i < w * h; i++) if (mask[i]) { for (let k = 0; k < 3; k++) err += Math.abs(img[i * 3 + k] - ref[i * 3 + k]); cnt += 3; }
    // Telea no reproduce exactamente un degradado (cv2.inpaint tampoco): se pide un error pequeño.
    const mean = err / cnt; assert(mean < 5, `error medio ${mean.toFixed(2)}/255`);
    return `error medio ${mean.toFixed(2)}/255`;
  }],
];

/* =================================================================== 2. casos sintéticos */

/** Superficie de referencia densa (cm, marco de la cara) para medir errores de forma. */
const REF = {};
function referenceTree(asimetrica = false) {
  if (REF[asimetrica]) return REF[asimetrica];
  const h = 0.06; const xs = Math.ceil((2 * (MASK.rx + 1.5)) / h); const ys = Math.ceil((2 * (MASK.ry + 1.5)) / h);
  const X = new Float64Array((xs + 1) * (ys + 1) * 3); const F = [];
  for (let j = 0; j <= ys; j++) for (let i = 0; i <= xs; i++) { const x = -MASK.rx - 1.5 + i * h; const y = MASK.cy - MASK.ry - 1.5 + j * h; const o = (j * (xs + 1) + i) * 3; X[o] = x; X[o + 1] = y; X[o + 2] = refHeight(x, y, asimetrica); }
  for (let j = 0; j < ys; j++) for (let i = 0; i < xs; i++) { const a = j * (xs + 1) + i; F.push(a, a + 1, a + xs + 2, a, a + xs + 2, a + xs + 1); }
  REF[asimetrica] = triangleTree(X, Uint32Array.from(F)); return REF[asimetrica];
}

const stats = (v) => { const s = Float64Array.from(v).sort(); const n = s.length; if (!n) return { n: 0 }; let m = 0; for (const x of s) m += x; return { n, media: m / n, p95: s[Math.floor(0.95 * (n - 1))], max: s[n - 1] }; };
const inEll = (x, y, e) => ((x - e.cx) / e.rx) ** 2 + ((y - e.cy) / e.ry) ** 2 < 1;

/** Errores de forma (mm) del rostro frente a la referencia y a la captura. */
function shapeErrors(res, cap, region) {
  const ref = referenceTree(!!cap.asimetrica); const Pc = worldToPose(res.positions); const n = Pc.length / 3;
  const capTree = triangleTree(Float64Array.from(cap.positions), cap.faces);
  const anc = []; const reg = [];
  for (let i = 0; i < n; i++) {
    if (res.similitud[i] >= 0.7) { const r = capTree.nearest(res.positions[i * 3], res.positions[i * 3 + 1], res.positions[i * 3 + 2]); anc.push(Math.sqrt(r.d2) * 1000); }
    if (region && region(Pc[i * 3], Pc[i * 3 + 1])) { const r = ref.nearest(Pc[i * 3], Pc[i * 3 + 1], Pc[i * 3 + 2]); reg.push(Math.sqrt(r.d2) * 10); }
  }
  return { anclados: stats(anc), region: stats(reg) };
}

/** Color en la zona anclada: textura nueva frente a la original, en puntos al azar de la superficie. */
function colorError(res, tex, cap) {
  const F = res.faces; const keep = []; for (let t = 0; t < F.length / 3; t++) if (tex.trianguloReal[t]) keep.push(F[t * 3], F[t * 3 + 1], F[t * 3 + 2]);
  const Fk = Uint32Array.from(keep); const smp = sampleSurface(res.positions, Fk, 4000, 21);
  const capTree = triangleTree(Float64Array.from(cap.positions), cap.faces); const S = cap.texture.size; const Rz = tex.textura.size;
  const a = new Float32Array(4); const b = new Float32Array(4); const diffs = [];
  for (let s = 0; s < smp.tri.length; s++) {
    const t = smp.tri[s]; const [p, q, r] = [Fk[t * 3], Fk[t * 3 + 1], Fk[t * 3 + 2]];
    const P = [smp.P[s * 3], smp.P[s * 3 + 1], smp.P[s * 3 + 2]];
    // Baricéntricas del punto en su triángulo del rostro → UV nuevas.
    const w = bary3(res.positions, p, q, r, P);
    const u = w[0] * tex.uvs[p * 2] + w[1] * tex.uvs[q * 2] + w[2] * tex.uvs[r * 2]; const v = w[0] * tex.uvs[p * 2 + 1] + w[1] * tex.uvs[q * 2 + 1] + w[2] * tex.uvs[r * 2 + 1];
    sampleBilinear(tex.textura.data, Rz, Rz, 4, u * Rz - 0.5, v * Rz - 0.5, a);
    const c = capTree.nearest(...P); const f = cap.faces; const [i0, i1, i2] = [f[c.i * 3], f[c.i * 3 + 1], f[c.i * 3 + 2]];
    const u0 = c.u * cap.uvs[i0 * 2] + c.v * cap.uvs[i1 * 2] + c.w * cap.uvs[i2 * 2]; const v0 = c.u * cap.uvs[i0 * 2 + 1] + c.v * cap.uvs[i1 * 2 + 1] + c.w * cap.uvs[i2 * 2 + 1];
    sampleBilinear(cap.texture.data, S, S, 4, u0 * S - 0.5, v0 * S - 0.5, b);
    diffs.push((Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) / 3);
  }
  return stats(diffs);
}
function bary3(X, a, b, c, P) {
  const v0 = [0, 1, 2].map((k) => X[b * 3 + k] - X[a * 3 + k]); const v1 = [0, 1, 2].map((k) => X[c * 3 + k] - X[a * 3 + k]); const v2 = [0, 1, 2].map((k) => P[k] - X[a * 3 + k]);
  const d = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
  const d00 = d(v0, v0); const d01 = d(v0, v1); const d11 = d(v1, v1); const d20 = d(v2, v0); const d21 = d(v2, v1); const den = d00 * d11 - d01 * d01 || 1e-30;
  const l1 = (d11 * d20 - d01 * d21) / den; const l2 = (d00 * d21 - d01 * d20) / den; return [1 - l1 - l2, l1, l2];
}

/**
 * Costuras: para cada tipo de frontera entre métodos (real|inpainting, inpainting|triplanar,
 * real|triplanar), gradiente medio de luminancia a través de la frontera frente al gradiente medio
 * dentro de las dos zonas que separa. Se informa la peor razón.
 */
function seamRatio(tex) {
  const R = tex.textura.size; const D = tex.textura.data; const M = tex.mapa.data; const isla = tex.isla;
  // 0 real (rojo), 1 inpainting (verde), 2 triplanar (azul), 3 espejo (amarillo).
  const label = (i) => (M[i * 4] > 127 ? (M[i * 4 + 1] > 127 ? 3 : 0) : M[i * 4 + 1] >= M[i * 4 + 2] ? 1 : 2);
  const lum = (i) => 0.299 * D[i * 4] + 0.587 * D[i * 4 + 1] + 0.114 * D[i * 4 + 2];
  const acc = new Float64Array(20); // [suma, n] × (interior 0–3; fronteras)
  const pairs = { '0,1': 4, '1,2': 5, '0,2': 6, '0,3': 7, '1,3': 8, '2,3': 9 };
  const slot = (a, b) => (a === b ? a : pairs[a < b ? `${a},${b}` : `${b},${a}`]);
  for (let y = 0; y < R - 1; y++) for (let x = 0; x < R - 1; x++) {
    const i = y * R + x; if (!isla[i]) continue;
    for (const j of [i + 1, i + R]) { if (!isla[j]) continue; const s = slot(label(i), label(j)); acc[s * 2] += Math.abs(lum(i) - lum(j)); acc[s * 2 + 1]++; }
  }
  const m = (s) => (acc[s * 2 + 1] ? acc[s * 2] / acc[s * 2 + 1] : NaN);
  const tipos = { 'real|inpainting': [4, 0, 1], 'inpainting|triplanar': [5, 1, 2], 'real|triplanar': [6, 0, 2], 'real|espejo': [7, 0, 3], 'inpainting|espejo': [8, 1, 3], 'triplanar|espejo': [9, 2, 3] }; const out = {}; let razon = 0;
  for (const [k, [b, p, q]] of Object.entries(tipos)) {
    if (acc[b * 2 + 1] < 50) continue;
    const inter = [m(p), m(q)].filter(Number.isFinite); const ref = inter.reduce((s, v) => s + v, 0) / inter.length;
    out[k] = { frontera: m(b), interior: ref, razon: m(b) / ref, pares: acc[b * 2 + 1] }; razon = Math.max(razon, m(b) / ref);
  }
  return { razon, tipos: out };
}

/** Orientación: u crece hacia la derecha de la cara y v (glTF, hacia abajo) hacia abajo. */
function orientation(res, tex) {
  const L = res.local.positions; const n = L.length / 3; const corr = (A, B) => { let ma = 0; let mb = 0; for (let i = 0; i < n; i++) { ma += A(i) / n; mb += B(i) / n; } let sab = 0; let saa = 0; let sbb = 0; for (let i = 0; i < n; i++) { const a = A(i) - ma; const b = B(i) - mb; sab += a * b; saa += a * a; sbb += b * b; } return sab / Math.sqrt(saa * sbb); };
  return { u_x: corr((i) => tex.uvs[i * 2], (i) => L[i * 3]), v_y: corr((i) => tex.uvs[i * 2 + 1], (i) => -L[i * 3 + 1]) };
}

/** Caso 3: % inpainting + triplanar frente al área UV (texeles) de los triángulos no reales. */
function holeAreaCheck(res, tex) {
  const R = tex.textura.size; const F = res.faces; let area = 0;
  for (let t = 0; t < F.length / 3; t++) {
    if (tex.trianguloReal[t]) continue; const [a, b, c] = [F[t * 3], F[t * 3 + 1], F[t * 3 + 2]];
    area += 0.5 * Math.abs((tex.uvs[b * 2] - tex.uvs[a * 2]) * (tex.uvs[c * 2 + 1] - tex.uvs[a * 2 + 1]) - (tex.uvs[b * 2 + 1] - tex.uvs[a * 2 + 1]) * (tex.uvs[c * 2] - tex.uvs[a * 2])) * R * R;
  }
  const m = tex.metricas; const pintados = ((m.pct_inpainting + m.pct_triplanar + (m.pct_espejo || 0) + (m.pct_color_propio || 0)) / 100) * m.texeles_isla;
  return { area_no_real: area, texeles_pintados: pintados, diferencia_rel: Math.abs(pintados - area) / Math.max(1, area) };
}

function thumb(img, title) {
  const c = document.createElement('canvas'); c.width = img.size; c.height = img.size;
  c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(img.data), img.size, img.size), 0, 0);
  const fig = document.createElement('figure'); fig.style.display = 'inline-block'; fig.style.margin = '4px';
  c.style.width = '160px'; c.style.height = '160px'; const cap = document.createElement('figcaption'); cap.textContent = title; cap.className = 'hint';
  fig.append(c, cap); $('cases-images').append(fig);
}

const RESULTS = {};
function runCase(caso, { res = 1024, criterios, opciones = {} }) {
  return () => {
    const cap = rostroSintetico(caso, { texSize: res }); // la textura de origen, del mismo tamaño que la nueva (como en la app)
    const t0 = performance.now(); const rel = completarRelieve({ positions: cap.positions, faces: cap.faces, ...(cap.confianza ? { confianza: cap.confianza } : {}) }, opciones);
    const tRel = (performance.now() - t0) / 1000;
    const out = { caso, estado: rel.estado, tiempo_relieve_s: fix(tRel, 1), relieve: rel.metricas, avisos: rel.avisos };
    const chk = checkDisk(rel.positions, rel.faces, rel.positions.length / 3);
    out.disco = { ok: chk.ok, bordes: chk.loops, euler: chk.euler };
    let tex = null;
    if (rel.estado === 'ok') {
      const t1 = performance.now();
      tex = texturizarRostro({ rostro: rel, captura: { positions: cap.positions, faces: cap.faces, uvs: cap.uvs, texture: cap.texture, ...(cap.measured ? { measured: cap.measured } : {}) } }, { resolucion: res });
      out.tiempo_textura_s = fix((performance.now() - t1) / 1000, 1);
      if (tex.omitido) out.textura = { omitido: true, aviso: tex.aviso };
      else { out.textura = tex.metricas; thumb(tex.textura, `${caso}: textura`); thumb(tex.mapa, `${caso}: métodos`); }
    }
    const ctx = { cap, rel, tex, out };
    const fails = []; const parts = [];
    for (const [name, fn] of criterios) { const r = fn(ctx); parts.push(`${name} ${r.texto}`); if (!r.ok) fails.push(`${name} (${r.texto})`); }
    RESULTS[caso] = out; $('cases-json').textContent = JSON.stringify(RESULTS, (k, v) => (typeof v === 'number' ? fix(v, 4) : v), 2);
    assert(!fails.length, `no cumple: ${fails.join('; ')}`);
    return parts.join(' · ');
  };
}

/* ---- criterios ---- */
const C = {
  estado: (want) => ['estado', ({ rel }) => ({ ok: rel.estado === want, texto: rel.estado })],
  disco: ['disco', ({ out }) => ({ ok: out.disco.ok && out.disco.bordes === 1 && out.disco.euler === 1, texto: out.disco.ok ? 'válido' : `bordes ${out.disco.bordes}, Euler ${out.disco.euler}` })],
  anclaje: ['anclaje', ({ rel }) => ({ ok: rel.metricas.pct_anclados_contorno >= 0.70, texto: `${fix(100 * rel.metricas.pct_anclados_contorno, 1)} %` })],
  contorno: ['contorno', ({ rel }) => ({ ok: rel.metricas.resultado.fuera_del_margen === 0, texto: `${rel.metricas.resultado.fuera_del_margen} fuera` })],
  distancia: ['dist. anclados', (ctx) => { ctx.err = ctx.err || shapeErrors(ctx.rel, ctx.cap, ctx.region); const a = ctx.err.anclados; ctx.out.distancia_anclados_mm = a; return { ok: a.media <= 0.5 && a.p95 <= 1, texto: `media ${fix(a.media)} mm, p95 ${fix(a.p95)} mm` }; }],
  region: (nombre, region) => [nombre, (ctx) => { ctx.region = region; ctx.err = shapeErrors(ctx.rel, ctx.cap, region); const r = ctx.err.region; ctx.out[`error_${nombre}_mm`] = r; return { ok: r.n > 0 && r.media <= 1.5, texto: `media ${fix(r.media)} mm (n ${r.n})` }; }],
  color: ['color', ({ rel, tex, cap, out }) => { const s = colorError(rel, tex, cap); out.color_255 = s; return { ok: s.media <= 3, texto: `${fix(s.media)}/255 (p95 ${fix(s.p95)})` }; }],
  costuras: ['costuras', ({ tex, out }) => { const s = seamRatio(tex); out.costuras = s; return { ok: s.razon <= 1.5, texto: `razón ${fix(s.razon)}` }; }],
  orientacion: ['orientación', ({ rel, tex, out }) => { const o = orientation(rel, tex); out.orientacion = o; return { ok: o.u_x > 0.9 && o.v_y > 0.9, texto: `u↔x ${fix(o.u_x, 3)}, v↔−y ${fix(o.v_y, 3)}` }; }],
  parche: ['tono parche', ({ tex }) => { const t = tex.metricas.tono_parche_255; return { ok: !t || t.p95 <= 5, texto: t ? `p95 ${t.p95}/255` : 'sin triplanar' }; }],
  areaHuecos: ['área huecos', ({ rel, tex, out }) => { const h = holeAreaCheck(rel, tex); out.area_huecos = h; return { ok: h.diferencia_rel <= 0.10, texto: `${fix(100 * h.diferencia_rel, 1)} %` }; }],
  avisoInvertidas: ['aviso', ({ rel }) => ({ ok: rel.avisos.some((a) => a.includes('invirtieron')), texto: rel.avisos.length ? 'normales invertidas detectadas' : 'sin aviso' })],
  omitido: ['textura', ({ tex }) => ({ ok: !!(tex && tex.omitido), texto: tex && tex.omitido ? 'omitida con aviso' : 'no se omitió' })],
  tiempoRelieve: ['tiempo relieve', ({ out }) => ({ ok: out.tiempo_relieve_s <= 60, texto: `${out.tiempo_relieve_s} s` })],
  tiempoTextura: ['tiempo textura', ({ out }) => ({ ok: out.tiempo_textura_s <= 15, texto: `${out.tiempo_textura_s} s` })],
};
/* ---- criterios de la simetría ---- */
const mejilla = (x, y) => inEll(x, y, MEJILLA);
/** Plano esperado: x = 0 del marco de la cara, en coordenadas de la captura (m). */
function expectedPlane() {
  const W = poseToWorld(Float64Array.from([0, 0, 0, 1, 0, 0])); const n = [W[3] - W[0], W[4] - W[1], W[5] - W[2]]; const l = Math.hypot(...n);
  for (let k = 0; k < 3; k++) n[k] /= l; return { n, d: n[0] * W[0] + n[1] * W[1] + n[2] * W[2] };
}
/** Color del rostro en la región frente al patrón verdadero (sin poros), en los vértices. */
function regionColor(res, tex, region) {
  const Pc = worldToPose(res.positions); const R = tex.textura.size; const a = new Float32Array(4); const d = [];
  for (let i = 0; i < Pc.length / 3; i++) {
    if (!region(Pc[i * 3], Pc[i * 3 + 1])) continue;
    sampleBilinear(tex.textura.data, R, R, 4, tex.uvs[i * 2] * R - 0.5, tex.uvs[i * 2 + 1] * R - 0.5, a);
    const c = patternColor(Pc[i * 3], Pc[i * 3 + 1]); d.push((Math.abs(a[0] - c[0]) + Math.abs(a[1] - c[1]) + Math.abs(a[2] - c[2])) / 3);
  }
  return stats(d);
}
const CS = {
  usada: ['simetría', ({ rel, out }) => { const s = rel.metricas.simetria; out.simetria = s; return { ok: s.usada && s.pct_espejo > 0.005, texto: s.usada ? `usada, asimetría ${s.asimetria_pct_ancho} % del ancho, ${fix(100 * s.pct_espejo, 1)} % de vértices espejo, ${fix(100 * s.area_espejo, 1)} % del área` : `no usada (${s.motivo})` }; }],
  plano: ['plano', ({ rel, out }) => {
    const p = rel.simetria.plano; const e = expectedPlane(); let c = p.n[0] * e.n[0] + p.n[1] * e.n[1] + p.n[2] * e.n[2]; const sg = Math.sign(c) || 1; c = Math.abs(c);
    const ang = (Math.acos(Math.min(1, c)) * 180) / Math.PI;
    // Distancia entre los dos planos en el centro de la cara (el origen del marco).
    const W = poseToWorld(Float64Array.from([0, -1, 0])); const dist = Math.abs(sg * (p.n[0] * W[0] + p.n[1] * W[1] + p.n[2] * W[2] - p.d)) * 1000;
    out.plano = { angulo_grados: ang, distancia_mm: dist }; return { ok: ang <= 2 && dist <= 1, texto: `${fix(ang)}°, ${fix(dist)} mm` };
  }],
  region: (nombre, limite) => [nombre, (ctx) => { ctx.region = mejilla; ctx.err = shapeErrors(ctx.rel, ctx.cap, mejilla); const r = ctx.err.region; ctx.out[`error_${nombre}_mm`] = r; return { ok: r.n > 0 && r.media <= limite, texto: `media ${fix(r.media)} mm, p95 ${fix(r.p95)} mm (n ${r.n})` }; }],
  // El mismo caso sin la simetría (solo el molde): el reflejo debe quedar más cerca de la forma verdadera.
  contraMolde: ['frente al molde', (ctx) => {
    const sin = completarRelieve({ positions: ctx.cap.positions, faces: ctx.cap.faces, ...(ctx.cap.confianza ? { confianza: ctx.cap.confianza } : {}) }, { simetria: false });
    const r0 = shapeErrors(sin, ctx.cap, mejilla).region; const r1 = ctx.err.region; ctx.out.error_solo_molde_mm = r0;
    return { ok: r1.media < r0.media, texto: `espejo ${fix(r1.media)} mm, solo molde ${fix(r0.media)} mm` };
  }],
  color: (limite) => ['color mejilla', ({ rel, tex, out }) => { const s = regionColor(rel, tex, mejilla); out.color_mejilla_255 = s; return { ok: s.media <= limite, texto: `${fix(s.media)}/255 (p95 ${fix(s.p95)}) frente al patrón verdadero` }; }],
  texEspejo: ['textura espejo', ({ tex }) => ({ ok: tex.metricas.pct_espejo > 0.5, texto: `${fix(tex.metricas.pct_espejo, 1)} % de la isla` })],
};
const holes = (x, y) => HOLES.some((e) => inEll(x, y, e));
const damage = (x, y) => Math.hypot(x - DAMAGE.cx, y - DAMAGE.cy) < DAMAGE.r;
void patternColor;

const CASES = [
  ['Caso 1: normal (textura a 2048)', runCase('normal', { res: 2048, criterios: [C.estado('ok'), C.disco, C.anclaje, C.contorno, C.distancia, C.color, C.costuras, C.orientacion, C.parche, C.tiempoRelieve, C.tiempoTextura] })],
  ['Caso 2: normales invertidas', runCase('invertida', { criterios: [C.estado('ok'), C.avisoInvertidas, C.disco, C.anclaje, C.contorno, C.distancia, C.color, C.orientacion] })],
  ['Caso 3: ojos y boca abiertos', runCase('huecos', { criterios: [C.estado('ok'), C.disco, C.anclaje, C.contorno, C.distancia, C.region('huecos', holes), C.color, C.costuras, C.parche, C.areaHuecos] })],
  ['Caso 4: zona dañada (ruido y picos)', runCase('danada', { criterios: [C.estado('ok'), C.disco, C.anclaje, C.contorno, C.distancia, C.region('zona dañada', damage), C.color, C.costuras] })],
  ['Caso 5: sin UV ni textura', runCase('sinTextura', { criterios: [C.estado('ok'), C.disco, C.anclaje, C.contorno, C.distancia, C.omitido] })],
  ['Caso 6: muy degradada', runCase('degradada', { criterios: [C.estado('calidad_insuficiente')] })],
  ['Caso 7: falta una mejilla (simetría)', runCase('mejilla', { criterios: [C.estado('ok'), C.disco, C.anclaje, C.distancia, CS.usada, CS.plano, CS.region('mejilla', 0.5), CS.contraMolde, CS.color(6), CS.texEspejo, C.costuras, C.parche] })],
  ['Caso 8: falta una mejilla, cara asimétrica 2 mm', runCase('mejillaAsimetrica', { criterios: [C.estado('ok'), C.disco, C.anclaje, C.distancia, CS.usada, CS.plano, CS.region('mejilla', 1.5), CS.contraMolde, CS.color(6), C.costuras] })],
  ['Caso 9: mejilla estimada (confianza baja, color tapado)', runCase('mejillaDudosa', { criterios: [C.estado('ok'), C.disco, C.anclaje, CS.usada, CS.region('mejilla', 1.0), CS.contraMolde, CS.color(6), CS.texEspejo, C.costuras] })],
];

$('run-tools').addEventListener('click', () => runTests('tools', TOOLS));
$('run-cases').addEventListener('click', async () => { $('cases-images').replaceChildren(); await runTests('cases', CASES); });
window.__pruebasCompletado = { TOOLS, CASES, RESULTS, runTests, seamRatio };
