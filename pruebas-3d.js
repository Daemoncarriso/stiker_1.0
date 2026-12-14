/**
 * FaceOverlay — pruebas-3d.js
 * Pruebas mínimas del módulo Rostro 3D. Se ejecutan en el navegador, también en el móvil.
 */
import { N_LM, parseCanonicalMesh, selectFrames, similarity, median, reconstruct, buildGlb, validateGlb, buildZip } from './rostro3d-motor.js';

const $ = (id) => document.getElementById(id);
const assert = (ok, why) => { if (!ok) throw new Error(why); };
const STATUS = ['success', 'partial', 'failed'];

/** Ejecuta las pruebas en orden y muestra el resultado de cada una. */
async function runTests(prefix, tests) {
  const list = $(`${prefix}-list`); const box = $(`${prefix}-summary`);
  list.replaceChildren(); box.hidden = false; box.className = 'msg'; box.textContent = 'Ejecutando…';
  let failed = 0;
  for (const [name, fn] of tests) {
    const li = document.createElement('li'); li.textContent = `… ${name}`; list.append(li);
    await new Promise((r) => setTimeout(r, 30)); // deja pintar la lista
    try { const detail = await fn(); li.textContent = `✔ ${name}${detail ? `: ${detail}` : ''}`; } catch (e) { failed++; console.error(e); li.textContent = `✘ ${name}: ${e.message}`; }
  }
  box.className = `msg ${failed ? 'msg-error' : 'msg-ok'}`;
  box.textContent = failed ? `Fallan ${failed} de ${tests.length} pruebas.` : `Las ${tests.length} pruebas pasan.`;
  return failed;
}

async function imageSize(bytes, type) {
  const bmp = await createImageBitmap(new Blob([bytes], { type }));
  const size = [bmp.width, bmp.height]; bmp.close();
  return size;
}
const validSide = (n) => Number.isInteger(n) && n >= 512 && n <= 4096 && (n & (n - 1)) === 0;

/* =================================================================== cara artificial */

/** Cara conocida: la malla promedio con la nariz 6 mm más larga y el mentón 5 mm más saliente. */
function knownFace(canonical) {
  const X = Float64Array.from(canonical.positions);
  for (let i = 0; i < N_LM; i++) {
    const x = X[i * 3]; const y = X[i * 3 + 1];
    X[i * 3 + 2] += 0.6 * Math.exp(-((x / 1.5) ** 2) - (((y + 1) / 1.8) ** 2)) + 0.5 * Math.exp(-((x / 2.2) ** 2) - (((y + 8.5) / 2) ** 2));
  }
  return X;
}

/** Cámara virtual: proyecta los puntos y pinta la cara con manchas suaves de tono de piel. Con cover, un mechón oscuro tapa un ojo. */
function syntheticView(X, canonical, yawDeg, pitchDeg, { cover = false, video = 0 } = {}, W = 720, H = 960) {
  const a = yawDeg * Math.PI / 180; const b = pitchDeg * Math.PI / 180;
  const f = 1.2 * H; const lm = new Float32Array(478 * 3); const Z = new Float64Array(N_LM);
  for (let i = 0; i < N_LM; i++) {
    const [x, y, z] = [X[i * 3], X[i * 3 + 1], X[i * 3 + 2]];
    const x1 = Math.cos(a) * x + Math.sin(a) * z; const z1 = -Math.sin(a) * x + Math.cos(a) * z;
    const y2 = Math.cos(b) * y - Math.sin(b) * z1; const z2 = Math.sin(b) * y + Math.cos(b) * z1;
    Z[i] = 45 - z2; // la cámara mira hacia −Z
    lm[i * 3] = (f * x1 / Z[i] + W / 2) / W; lm[i * 3 + 1] = (-f * y2 / Z[i] + H / 2) / H; lm[i * 3 + 2] = (Z[i] - 45) * f / 45 / W;
  }
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#3f5f6f'; ctx.fillRect(0, 0, W, H);
  const F = canonical.faces; const P = (i) => [lm[i * 3] * W, lm[i * 3 + 1] * H];
  const order = Array.from({ length: F.length / 3 }, (_, t) => t).sort((p, q) => Z[F[q * 3]] + Z[F[q * 3 + 1]] + Z[F[q * 3 + 2]] - Z[F[p * 3]] - Z[F[p * 3 + 1]] - Z[F[p * 3 + 2]]);
  for (const t of order) {
    const tone = ((t * 7919) % 37) - 18;
    ctx.fillStyle = ctx.strokeStyle = `rgb(${206 + tone},${158 + tone},${134 + tone})`;
    ctx.beginPath(); ctx.moveTo(...P(F[t * 3])); ctx.lineTo(...P(F[t * 3 + 1])); ctx.lineTo(...P(F[t * 3 + 2])); ctx.closePath(); ctx.fill(); ctx.stroke();
  }
  if (cover) { const [x, y] = P(386); ctx.fillStyle = '#1c120c'; ctx.beginPath(); ctx.ellipse(x, y - 20, 42, 70, 0, 0, 7); ctx.fill(); }
  const data = ctx.getImageData(0, 0, W, H).data;
  const gray = new Float32Array(W * H);
  for (let i = 0; i < gray.length; i++) gray[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  let box = [1, 1, 0, 0];
  for (let i = 0; i < N_LM; i++) box = [Math.min(box[0], lm[i * 3]), Math.min(box[1], lm[i * 3 + 1]), Math.max(box[2], lm[i * 3]), Math.max(box[3], lm[i * 3 + 1])];
  return { video, lm, W, H, box, quality: 1, crop: { x: 0, y: 0, w: W, h: H, scale: 1, data }, gray: { x: 0, y: 0, w: W, h: H, scale: 1, data: gray } };
}

function errorMm(A, B) {
  const g = similarity(A, B); const e = [];
  for (let i = 0; i < N_LM; i++) e.push(10 * Math.hypot(...[0, 1, 2].map((r) => g.s * (g.R[r * 3] * A[i * 3] + g.R[r * 3 + 1] * A[i * 3 + 1] + g.R[r * 3 + 2] * A[i * 3 + 2]) + g.t[r] - B[i * 3 + r])));
  return median(e);
}

async function engineTests() {
  let canonical; let truth; let r; let glb; let fused;
  const bright = (t, i) => { const [x, y] = [0, 1].map((c) => Math.floor(canonical.uvs[i * 2 + c] * t.size)); const p = (y * t.size + x) * 4; return (t.data[p] + t.data[p + 1] + t.data[p + 2]) / 3; };
  return runTests('engine', [
    ['El modelo local contiene la malla de la cara', async () => {
      const res = await fetch('./models/face_landmarker.task'); assert(res.ok, 'no se encontró models/face_landmarker.task');
      canonical = parseCanonicalMesh(new Uint8Array(await res.arrayBuffer()));
      return `${canonical.positions.length / 3} puntos, ${canonical.faces.length / 3} triángulos`;
    }],
    ['Reconstruye una cara de forma conocida', async () => {
      truth = knownFace(canonical);
      const views = [[0, 0], [-32, 0], [-22, 4], [-12, -4], [12, 4], [22, -4], [32, 0], [0, 10], [0, -10]].map(([y, p]) => syntheticView(truth, canonical, y, p));
      r = reconstruct({ views, mainIndex: 0, canonical, textureSize: 1024 });
      const err = errorMm(r.control, truth);
      assert(err < 2, `el error es de ${err.toFixed(2)} mm (máximo admitido: 2)`);
      return `error mediano de ${err.toFixed(2)} mm, giro de ${r.yawSpan.toFixed(0)}°`;
    }],
    ['Fusiona dos videos que muestran lados distintos', async () => {
      // El video 1 solo ve un lado y tiene un ojo tapado; el 2 ve el otro lado, sin tapar.
      const one = [[-12, 0], [-34, 0], [-28, 5], [-20, -5], [-4, 4]].map(([y, p]) => syntheticView(truth, canonical, y, p, { video: 0, cover: true }));
      const two = [[4, 0], [34, 0], [28, 5], [20, -5], [12, 4]].map(([y, p]) => syntheticView(truth, canonical, y, p, { video: 1 }));
      fused = reconstruct({ views: [...two, ...one], mainIndex: 0, canonical, textureSize: 1024 });
      const err = errorMm(fused.control, truth); const m = fused.texture.matrix;
      assert(err < 2, `el error es de ${err.toFixed(2)} mm (máximo admitido: 2)`);
      assert(m.videos.length === 2, 'la matriz no tiene una fila por video');
      m.combined.forEach((v, z) => assert(v >= Math.max(...m.videos.map((x) => x.seen[z])) - 1e-9, `${m.zones[z]}: la fusión cubre menos que un video`));
      const cheeks = [3, 4].map((z) => m.combined[z]); assert(Math.min(...cheeks) > 0.7, 'falta una mejilla');
      return `error mediano de ${err.toFixed(2)} mm, mejillas al ${cheeks.map((c) => Math.round(c * 100)).join(' y ')} %`;
    }],
    ['Lo que un video tapa se toma del otro', async () => {
      const eye = bright(fused.texture, 386); const other = bright(fused.texture, 159);
      assert(eye > 0.75 * other, `el ojo tapado quedó oscuro (${Math.round(eye)} frente a ${Math.round(other)})`);
    }],
    ['La precisión señala el lado que no se ve y lo completa con el otro', async () => {
      const side = [[-12, 0], [-34, 0], [-28, 5], [-20, -5], [-6, 4], [-26, -2]].map(([y, p]) => syntheticView(truth, canonical, y, p));
      const one = reconstruct({ views: side, mainIndex: 0, canonical, textureSize: 512 });
      assert(one.confidence.length === one.positions.length / 3 && one.confidence.every((c) => c >= 0 && c <= 1), 'falta la confianza de algún vértice');
      const [left, right] = [3, 4].map((z) => one.confidenceByZone[z]);
      assert(Math.abs(left - right) > 0.15, `las dos mejillas salen igual de medidas (${left.toFixed(2)} y ${right.toFixed(2)})`);
      assert(one.symmetryShare > 0.03, 'no se completó nada con el otro lado');
      assert(r.symmetryShare < one.symmetryShare, 'con la cara entera también se rellena por simetría');
      const s = one.confidenceShares;
      return `mejillas ${Math.round(left * 100)} y ${Math.round(right * 100)} %; ${Math.round(one.symmetryShare * 100)} % completado por simetría; verde ${Math.round(s.firm * 100)} %, rojo ${Math.round(s.estimated * 100)} %`;
    }],
    ['Las cavidades quedan en sombra y la zona T brilla más', async () => {
      const at = (A, ids) => median(ids.map((i) => A[i]));
      const hollow = at(r.ao, [133, 362, 98, 327, 61, 291]); const open = at(r.ao, [1, 10, 151, 50, 280]);
      assert(r.ao.every((v) => v >= 0 && v <= 1), 'sombras fuera de 0–1');
      assert(open - hollow > 0.08, `las cavidades no se oscurecen (${hollow.toFixed(2)} frente a ${open.toFixed(2)})`);
      const tz = at(r.roughness, [1, 4, 151]); const cheek = at(r.roughness, [50, 280]);
      assert(tz < cheek, 'la nariz y la frente deberían brillar más que las mejillas');
      return `luz en cavidades ${Math.round(hollow * 100)} % y al aire ${Math.round(open * 100)} %; rugosidad ${tz.toFixed(2)} (zona T) y ${cheek.toFixed(2)} (mejillas)`;
    }],
    ['face_mesh.glb se crea y es válido', async () => {
      const c = document.createElement('canvas'); c.width = c.height = r.texture.size;
      c.getContext('2d').putImageData(new ImageData(r.texture.data, r.texture.size, r.texture.size), 0, 0);
      const blob = await new Promise((ok) => c.toBlob(ok, 'image/png'));
      const image = new Uint8Array(await blob.arrayBuffer());
      const o = document.createElement('canvas'); o.width = o.height = r.orm.size;
      o.getContext('2d').putImageData(new ImageData(r.orm.data, r.orm.size, r.orm.size), 0, 0);
      const ormImage = new Uint8Array(await (await new Promise((ok) => o.toBlob(ok, 'image/png'))).arrayBuffer());
      glb = buildGlb({ ...r, image, mime: 'image/png', relief: image, ormImage });
      const g = validateGlb(glb); assert(g.relief, 'falta el relieve fino'); assert(g.orm, 'faltan las sombras de contacto y el brillo');
      assert(g.vertices > N_LM && g.triangles > 898, 'la malla no está densificada');
      return `${g.vertices} vértices, ${g.triangles} triángulos`;
    }],
    ['La textura tiene una resolución válida y cubre la cara', async () => {
      const g = validateGlb(glb); const [w, h] = await imageSize(g.image, g.mime);
      assert(w === h && validSide(w), `resolución inesperada: ${w}×${h}`);
      assert(r.texture.coverage > 0.9, `solo cubre el ${Math.round(r.texture.coverage * 100)} %`);
      return `${w}×${h}`;
    }],
    ['Un video sin rostro no produce resultados', async () => {
      const sel = selectFrames(Array.from({ length: 5 }, (_, i) => ({ t: i, found: false })), canonical);
      assert(sel.main === null && sel.counts.no_face === 5, 'se aceptaron fotogramas sin rostro');
    }],
    ['Un GLB dañado se detecta', async () => {
      let caught = false; try { validateGlb(glb.slice(0, glb.length - 8)); } catch { caught = true; }
      assert(caught, 'se dio por bueno un archivo cortado');
    }],
    ['El ZIP se puede volver a leer', async () => {
      const bytes = new Uint8Array(await new Blob(buildZip([{ name: 'salida_3d/face_mesh.glb', bytes: glb }])).arrayBuffer());
      const back = readZip(bytes).get('face_mesh.glb');
      assert(back && back.length === glb.length && back.every((v, i) => v === glb[i]), 'el contenido cambió');
    }],
  ]);
}

/* =================================================================== salida real */

/** Lee un ZIP sin compresión, como el que crea la app. Devuelve nombre → bytes. */
function readZip(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength); const out = new Map();
  let e = b.length - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  assert(e >= 0, 'el archivo no es un ZIP');
  let p = dv.getUint32(e + 16, true);
  for (let i = dv.getUint16(e + 10, true); i > 0; i--) {
    assert(dv.getUint32(p, true) === 0x02014b50, 'el índice del ZIP está dañado');
    assert(dv.getUint16(p + 10, true) === 0, 'el ZIP se volvió a comprimir: usa el original');
    const size = dv.getUint32(p + 24, true); const nl = dv.getUint16(p + 28, true); const off = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(b.subarray(p + 46, p + 46 + nl));
    const start = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
    out.set(name.split('/').pop(), b.slice(start, start + size));
    p += 46 + nl + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
  }
  return out;
}

async function zipTests(file) {
  let files = new Map(); let report;
  const need = (n) => { const f = files.get(n); assert(f && f.length, `falta ${n}`); return f; };
  return runTests('zip', [
    ['El ZIP se abre', async () => { files = readZip(new Uint8Array(await file.arrayBuffer())); return `${files.size} archivos`; }],
    ['reconstruction.json está completo', async () => {
      report = JSON.parse(new TextDecoder().decode(need('reconstruction.json')));
      assert(STATUS.includes(report.status), `estado desconocido: ${report.status}`);
      for (const k of ['videos', 'frames_analyzed', 'frames_used', 'main_frame', 'fusion', 'mesh', 'error']) assert(k in report, `falta el campo ${k}`);
      assert(report.frames_used > 0 && report.frames_used <= report.frames_analyzed, 'el número de fotogramas no cuadra');
      assert(report.fusion.videos_used === report.videos.filter((v) => v.used).length, 'el número de videos fusionados no cuadra');
      return `${report.status}, ${report.fusion.videos_used} video(s)`;
    }],
    ['face_mesh.glb es válido y coincide con el informe', async () => {
      const g = validateGlb(need('face_mesh.glb'));
      assert(report && g.vertices === report.mesh.vertices && g.triangles === report.mesh.triangles, 'no coincide con reconstruction.json');
      return `${g.vertices} vértices, ${g.triangles} triángulos`;
    }],
    ...['face_texture.png', 'face_uv.png'].map((n) => [`${n} tiene una resolución válida`, async () => {
      const [w, h] = await imageSize(need(n), 'image/png');
      assert(w === h && validSide(w), `resolución inesperada: ${w}×${h}`);
      return `${w}×${h}`;
    }]),
    ['Los archivos del rostro completado son válidos', async () => {
      if (!files.has('rostro_informe.json')) { assert(!report.completion, 'el informe habla de un completado, pero falta rostro_informe.json'); return 'no se pidió el completado'; }
      const inf = JSON.parse(new TextDecoder().decode(need('rostro_informe.json')));
      assert(report.completion && report.completion.status === inf.estado, 'el estado no coincide con reconstruction.json');
      const mold = validateGlb(need('rostro_molde_ajustado.glb')); assert(mold.colors, 'el molde no tiene color por vértice');
      if (inf.estado !== 'ok') return `${inf.estado}: solo el informe y el molde`;
      // validateGlb ya exige textura cuando hay UV; aquí, que la textura esté y que no lleve COLOR_0.
      const tex = validateGlb(need('rostro_texturizado.glb')); assert(tex.image && !tex.colors && tex.relief && tex.orm, 'rostro_texturizado.glb no tiene textura, relieve fino y ORM (o lleva color por vértice)');
      assert(tex.vertices === report.completion.vertices, 'el número de vértices no coincide con reconstruction.json');
      const vc = validateGlb(need('rostro_color_vertice.glb')); assert(vc.colors && vc.vertices === tex.vertices, 'rostro_color_vertice.glb no tiene color por vértice');
      for (const n of ['rostro_textura.png', 'rostro_mapa_metodos.png']) {
        const [w, h] = await imageSize(need(n), 'image/png'); assert(w === h && w === inf.textura.resolucion, `${n}: resolución inesperada ${w}×${h}`);
      }
      return `ok · ${tex.vertices} vértices · ${fmtPct(report.completion.anchored_ratio)} anclado · textura ${inf.textura.resolucion} px`;
    }],
  ]);
}
const fmtPct = (x) => `${Math.round(100 * x)} %`;

$('run-engine').addEventListener('click', async (e) => { const b = e.currentTarget; b.disabled = true; try { await engineTests(); } finally { b.disabled = false; } });
$('zip-input').addEventListener('change', async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) await zipTests(f); });
