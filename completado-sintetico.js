/**
 * FaceOverlay — completado-sintetico.js
 * Rostro sintético de forma conocida para las pruebas del completado de relieve y texturizado.
 * Superficie analítica (cm) con nariz, órbitas, pómulos, boca y mentón, recortada como máscara frontal
 * de unos 800 vértices, girada 25° en Y y −10° en X, trasladada y en metros, con una textura de patrón
 * (un tinte distinto en cada cuadrante, líneas finas cada 3 cm y poros, para detectar costuras,
 * espejos y giros con un detalle parecido al de la piel).
 */
import { delaunay, rng } from './completado-malla.js';

const g = (x, y, cx, cy, sx, sy) => Math.exp(-(((x - cx) / sx) ** 2) - (((y - cy) / sy) ** 2));

/**
 * Asimetría de los casos «asimétrica»: la mejilla derecha 2 mm más alta (sobre todo frente a la
 * mejilla izquierda, donde falta el dato: el reflejo trae ese bulto que el lado izquierdo no tiene).
 */
export const ASIMETRIA = (x, y) => 0.2 * g(x, y, 3.6, -1.2, 2.2, 2.6);

/** Altura de la superficie de referencia en cm (x derecha, y arriba, z hacia el frente). */
export function refHeight(x, y, asimetrica = false) {
  return baseHeight(x, y) + (asimetrica ? ASIMETRIA(x, y) : 0);
}
function baseHeight(x, y) {
  const b = 1 - (x / 7.6) ** 2 - (y / 11) ** 2;
  let z = 9 * Math.sqrt(Math.max(0.0001, b)) - 6.2;
  z += 2.2 * g(x, y, 0, -0.5, 0.9, 2.6) + 0.8 * g(x, y, 0, -2.6, 1.4, 0.9);   // nariz: dorso y punta
  z -= 1.0 * (g(x, y, 3.1, 2.0, 1.6, 1.0) + g(x, y, -3.1, 2.0, 1.6, 1.0));     // órbitas
  z += 0.7 * (g(x, y, 3.1, 2.0, 1.0, 0.6) + g(x, y, -3.1, 2.0, 1.0, 0.6));      // globos oculares (lo que se ve por el ojo abierto)
  z += 0.4 * g(x, y, 0, 3.6, 4.5, 0.8);                                         // arco de las cejas
  z += 0.6 * (g(x, y, 4.0, -0.3, 1.6, 1.4) + g(x, y, -4.0, -0.3, 1.6, 1.4));   // pómulos
  z += 0.45 * g(x, y, 0, -4.6, 2.0, 0.9) - 0.35 * g(x, y, 0, -4.6, 2.2, 0.35); // labios y comisura
  z += 0.6 * g(x, y, 0, -7.4, 1.8, 1.2);                                        // mentón
  return z;
}

export const MASK = { rx: 6.8, ry: 9.3, cy: -0.8 };
export const HOLES = [
  { cx: 3.1, cy: 2.0, rx: 1.15, ry: 0.5 }, { cx: -3.1, cy: 2.0, rx: 1.15, ry: 0.5 }, { cx: 0, cy: -4.6, rx: 2.1, ry: 0.42 },
];
export const DAMAGE = { cx: 3.4, cy: -2.2, r: 1.6 };
/** Mejilla izquierda sin datos (casos de simetría). */
export const MEJILLA = { cx: -3.7, cy: -1.4, rx: 1.9, ry: 2.3 };
const SIMETRIA_CASOS = { mejilla: { hueco: true }, mejillaAsimetrica: { hueco: true, asim: true }, mejillaDudosa: { dudosa: true } };
export const POSE = { yaw: 25, pitch: -10, t: [0.03, -0.02, 0.40] };

const inEll = (x, y, e) => ((x - e.cx) / e.rx) ** 2 + ((y - e.cy) / e.ry) ** 2 < 1;

/** Pasa de cm en el marco de la cara a metros con la pose de la prueba. */
export function poseToWorld(Xcm) {
  const a = (POSE.yaw * Math.PI) / 180; const b = (POSE.pitch * Math.PI) / 180; const n = Xcm.length / 3; const W = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const x = Xcm[i * 3] / 100; const y = Xcm[i * 3 + 1] / 100; const z = Xcm[i * 3 + 2] / 100;
    const x1 = Math.cos(a) * x + Math.sin(a) * z; const z1 = -Math.sin(a) * x + Math.cos(a) * z;   // Y
    const y2 = Math.cos(b) * y - Math.sin(b) * z1; const z2 = Math.sin(b) * y + Math.cos(b) * z1;  // X
    W[i * 3] = x1 + POSE.t[0]; W[i * 3 + 1] = y2 + POSE.t[1]; W[i * 3 + 2] = z2 + POSE.t[2];
  }
  return W;
}
export function worldToPose(W) {
  const a = (POSE.yaw * Math.PI) / 180; const b = (POSE.pitch * Math.PI) / 180; const n = W.length / 3; const X = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const x1 = W[i * 3] - POSE.t[0]; const y2 = W[i * 3 + 1] - POSE.t[1]; const z2 = W[i * 3 + 2] - POSE.t[2];
    const y = Math.cos(b) * y2 + Math.sin(b) * z2; const z1 = -Math.sin(b) * y2 + Math.cos(b) * z2;
    const x = Math.cos(a) * x1 - Math.sin(a) * z1; const z = Math.sin(a) * x1 + Math.cos(a) * z1;
    X[i * 3] = x * 100; X[i * 3 + 1] = y * 100; X[i * 3 + 2] = z * 100;
  }
  return X;
}

/**
 * Color del patrón en (x, y) cm, sin poros: piel con un tinte por cuadrante (para detectar espejos y
 * giros) que cambia de forma gradual (~1 cm), como el tono de una cara, y líneas finas cada 4 cm
 * (para ver estiramientos y costuras).
 */
const TINTS = { ne: [18, -8, -8], se: [10, 10, -18], nw: [-8, 14, -6], sw: [-10, -6, 20] }; // ↗ rojo, ↘ amarillo, ↖ verde, ↙ azul
export function patternColor(x, y) {
  const wx = 0.5 + 0.5 * Math.tanh(x / 1.0); const wy = 0.5 + 0.5 * Math.tanh(y / 1.0);
  const q = [0, 1, 2].map((k) => wx * (wy * TINTS.ne[k] + (1 - wy) * TINTS.se[k]) + (1 - wx) * (wy * TINTS.nw[k] + (1 - wy) * TINTS.sw[k]));
  // Líneas en x = ±2, ±6 cm e y = 1,5 + 4k cm (fuera de la línea media de la cara).
  const dl = (v) => Math.abs(v / 4 - Math.round(v / 4)) * 4; const line = Math.min(dl(x - 2), dl(y - 1.5)) < 0.05 ? 1 : 0;
  return [196 + q[0] - 30 * line, 150 + q[1] - 26 * line, 128 + q[2] - 22 * line].map((v) => Math.max(0, Math.min(255, v)));
}

/** Poros: ruido fino determinista por texel (±7 en luminancia, algo de color). */
function pore(x, y, k) {
  let h = (x * 374761393 + y * 668265263 + k * 1442695041) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16;
  return ((h >>> 0) / 4294967296) * 2 - 1;
}

/**
 * Captura sintética. caso: 'normal' | 'invertida' | 'huecos' | 'danada' | 'sinTextura' | 'degradada'
 * | 'mejilla' | 'mejillaAsimetrica' | 'mejillaDudosa' (simetría).
 * Devuelve { positions (m), faces, uvs (glTF: v hacia abajo) | null, texture { data RGBA, size } | null,
 *            measured (texeles medidos) | null, confianza (por vértice) | null, positionsCm, n, asimetrica }.
 */
export function rostroSintetico(caso = 'normal', { vertices = 800, texSize = 1024, poros = true } = {}) {
  const R = rng(caso === 'degradada' ? 99 : 5); const area = Math.PI * MASK.rx * MASK.ry; const h = Math.sqrt(area / (vertices * Math.sqrt(3) / 2));
  const P = [];
  // Borde de la máscara y de los huecos (si los hay), y puntos interiores en rejilla hexagonal con ruido.
  const ring = (e, step) => { const per = Math.PI * (3 * (e.rx + e.ry) - Math.sqrt((3 * e.rx + e.ry) * (e.rx + 3 * e.ry))); const k = Math.max(8, Math.round(per / step)); for (let i = 0; i < k; i++) { const t = (2 * Math.PI * i) / k; P.push(e.cx + e.rx * Math.cos(t), e.cy + e.ry * Math.sin(t)); } };
  ring({ cx: 0, cy: MASK.cy, rx: MASK.rx, ry: MASK.ry }, h);
  const sc = SIMETRIA_CASOS[caso] || {};
  const holes = caso === 'huecos' ? HOLES : sc.hueco ? [MEJILLA] : [];
  for (const e of holes) ring(e, h * 0.7);
  for (let row = 0, y = MASK.cy - MASK.ry; y <= MASK.cy + MASK.ry; row++, y += h * Math.sqrt(3) / 2) {
    for (let x = -MASK.rx + (row % 2 ? h / 2 : 0); x <= MASK.rx; x += h) {
      const px = x + (R() - 0.5) * 0.2 * h; const py = y + (R() - 0.5) * 0.2 * h;
      const em = { cx: 0, cy: MASK.cy, rx: MASK.rx - 0.5 * h, ry: MASK.ry - 0.5 * h };
      if (!inEll(px, py, em)) continue;
      if (holes.some((e) => inEll(px, py, { ...e, rx: e.rx + 0.4 * h, ry: e.ry + 0.4 * h }))) continue;
      P.push(px, py);
    }
  }
  const n = P.length / 2; const px = new Float64Array(n); const py = new Float64Array(n);
  for (let i = 0; i < n; i++) { px[i] = P[i * 2]; py[i] = P[i * 2 + 1]; }
  let F = Array.from(delaunay(px, py));
  const keep = [];
  for (let t = 0; t < F.length / 3; t++) {
    const a = F[t * 3]; const b = F[t * 3 + 1]; const c = F[t * 3 + 2]; const cx = (px[a] + px[b] + px[c]) / 3; const cy = (py[a] + py[b] + py[c]) / 3;
    if (!inEll(cx, cy, { cx: 0, cy: MASK.cy, rx: MASK.rx, ry: MASK.ry })) continue;
    if (holes.some((e) => inEll(cx, cy, e))) continue;
    keep.push(a, b, c);
  }
  F = keep;
  const Xcm = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) { Xcm[i * 3] = px[i]; Xcm[i * 3 + 1] = py[i]; Xcm[i * 3 + 2] = refHeight(px[i], py[i], !!sc.asim); }
  // Mejilla «dudosa»: la forma está pero mal (hundida 4 mm, como cuando la reconstrucción la estima sin
  // verla) y su confianza es baja; su color, el liso con el que la app tapa lo que no vio.
  let confianza = null;
  const dudosaPeso = (x, y) => { const r2 = ((x - MEJILLA.cx) / MEJILLA.rx) ** 2 + ((y - MEJILLA.cy) / MEJILLA.ry) ** 2; return r2 >= 1 ? 0 : (1 - r2) ** 0.5; };
  if (sc.dudosa) {
    confianza = new Float32Array(n).fill(1);
    for (let i = 0; i < n; i++) { const wgt = dudosaPeso(px[i], py[i]); Xcm[i * 3 + 2] -= 0.4 * wgt; if (wgt > 0) confianza[i] = 0.1; }
  }
  if (caso === 'danada') {
    const ids = []; for (let i = 0; i < n; i++) if (Math.hypot(px[i] - DAMAGE.cx, py[i] - DAMAGE.cy) < DAMAGE.r) ids.push(i);
    for (const i of ids) Xcm[i * 3 + 2] += (R() + R() + R() - 1.5) * 0.9;           // ruido fuerte
    for (let k = 0; k < 4; k++) Xcm[ids[Math.floor(R() * ids.length)] * 3 + 2] += 1.6; // picos
  }
  if (caso === 'degradada') {
    for (let i = 0; i < n; i++) Xcm[i * 3 + 2] += (R() + R() + R() - 1.5) * 1.4;
    const k2 = []; for (let t = 0; t < F.length / 3; t++) if (R() > 0.45) k2.push(F[t * 3], F[t * 3 + 1], F[t * 3 + 2]); F = k2;
  }
  if (caso === 'invertida') for (let t = 0; t < F.length / 3; t++) { const a = F[t * 3 + 1]; F[t * 3 + 1] = F[t * 3 + 2]; F[t * 3 + 2] = a; }
  const positions = poseToWorld(Xcm);
  let uvs = null; let texture = null; let measured = null;
  if (caso !== 'sinTextura') {
    const toUV = (x, y) => [0.04 + 0.92 * (x + MASK.rx) / (2 * MASK.rx), 0.04 + 0.92 * (MASK.cy + MASK.ry - y) / (2 * MASK.ry)];
    uvs = new Float64Array(n * 2); for (let i = 0; i < n; i++) { const [u, v] = toUV(px[i], py[i]); uvs[i * 2] = u; uvs[i * 2 + 1] = v; }
    const S = texSize; const data = new Uint8ClampedArray(S * S * 4);
    if (sc.dudosa) measured = new Uint8Array(S * S).fill(1);
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
      const u = (x + 0.5) / S; const v = (y + 0.5) / S;
      const cx = ((u - 0.04) / 0.92) * 2 * MASK.rx - MASK.rx; const cy = MASK.cy + MASK.ry - ((v - 0.04) / 0.92) * 2 * MASK.ry;
      const o = (y * S + x) * 4;
      if (sc.dudosa && dudosaPeso(cx, cy) > 0) { data[o] = 172; data[o + 1] = 140; data[o + 2] = 124; data[o + 3] = 255; measured[y * S + x] = 0; continue; }
      const c = patternColor(cx, cy); const l = poros ? 7 * pore(x, y, 0) : 0;
      for (let k = 0; k < 3; k++) data[o + k] = Math.max(0, Math.min(255, Math.round(c[k] + l + (poros ? 2 * pore(x, y, k + 1) : 0))));
      data[o + 3] = 255;
    }
    texture = { data, size: S };
  }
  return { caso, positions, faces: Uint32Array.from(F), uvs, texture, measured, confianza, positionsCm: Xcm, n, asimetrica: !!sc.asim };
}
