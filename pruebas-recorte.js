/**
 * FaceOverlay — pruebas-recorte.js
 * Pruebas del módulo «Recorte y stickers». Se ejecutan en el navegador, también en el móvil.
 * Usan imágenes artificiales de forma conocida: ninguna foto de una persona.
 */
import {
  SEG_MODEL, MODEL_LABELS, PARTS, STICKER, createSegmenter, alphaFrom, keepMain, refineAlpha, decorate, fitBox,
} from './recorte-motor.js';

const $ = (id) => document.getElementById(id);
const assert = (ok, why) => { if (!ok) throw new Error(why); };
const SEG_SHA = 'c6748b1253a99067ef71f7e26ca71096cd449baefa8f101900ea23016507e0e0';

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

/** Disco relleno (alfa con borde suave de 1 px). */
function disc(alpha, w, cx, cy, r) {
  for (let i = 0; i < alpha.length; i++) {
    const x = i % w + 0.5; const y = Math.floor(i / w) + 0.5;
    alpha[i] = Math.max(alpha[i], Math.min(1, Math.max(0, r + 0.5 - Math.hypot(x - cx, y - cy))));
  }
}
/** Primer x de una fila donde el valor cruza 0,5 (con interpolación). */
function crossing(row) {
  for (let x = 1; x < row.length; x++) if ((row[x - 1] - 0.5) * (row[x] - 0.5) <= 0 && row[x] !== row[x - 1]) return x - 1 + (0.5 - row[x - 1]) / (row[x] - row[x - 1]) + 0.5;
  return NaN;
}

let segmenter = null;

$('run-engine').addEventListener('click', async (ev) => {
  ev.target.disabled = true;
  try {
    await runTests('engine', [
      ['El modelo local es el esperado', async () => {
        const res = await fetch(SEG_MODEL); assert(res.ok, 'no se encontró models/selfie_multiclass_256x256.tflite');
        const buf = await res.arrayBuffer();
        if (!crypto.subtle) return `${buf.byteLength} bytes (sin comprobar la huella: la página no es https)`;
        const hex = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)), (b) => b.toString(16).padStart(2, '0')).join('');
        assert(hex === SEG_SHA, `la huella SHA-256 no coincide (${hex.slice(0, 12)}…)`);
        return `${(buf.byteLength / 1048576).toFixed(1)} MB, huella SHA-256 correcta`;
      }],
      ['El recortador arranca y conoce las 6 clases', async () => {
        const t0 = performance.now();
        segmenter = createSegmenter(); const info = await segmenter.init();
        assert(JSON.stringify(info.labels) === JSON.stringify(MODEL_LABELS), `clases inesperadas: ${info.labels.join(', ')}`);
        return `${info.delegate}, ${((performance.now() - t0) / 1000).toFixed(1)} s`;
      }],
      ['Una imagen sin personas no da recorte', async () => {
        const c = document.createElement('canvas'); c.width = 480; c.height = 360; const x = c.getContext('2d');
        const g = x.createLinearGradient(0, 0, 480, 360); g.addColorStop(0, '#2a7'); g.addColorStop(1, '#c84'); x.fillStyle = g; x.fillRect(0, 0, 480, 360);
        for (let i = 0; i < 25; i++) { x.fillStyle = `hsl(${i * 47},55%,${35 + (i % 5) * 9}%)`; x.fillRect((i * 83) % 420, (i * 59) % 300, 60, 45); }
        const t0 = performance.now(); const r = segmenter.segment(c); const ms = performance.now() - t0;
        assert(r.width === 480 && r.height === 360, `máscaras de ${r.width}×${r.height}`);
        const kept = keepMain(alphaFrom(r.masks, 480 * 360, PARTS.person), 480, 360);
        assert(kept.share < 0.002, `encontró una persona en el ${(kept.share * 100).toFixed(1)} % de la imagen`);
        return `${(kept.share * 100).toFixed(2)} % marcado, ${Math.round(ms)} ms`;
      }],
      ['El afinado lleva el borde al contorno real de la imagen', async () => {
        // Foto de 1280 px de ancho: oscuro a la izquierda y claro a la derecha, con el cambio en x = 400.
        // Máscara gruesa desplazada 6 px y difuminada en 20 px, como la de un modelo de 256×256 ampliada.
        const w = 1280; const h = 60; const rgba = new Uint8ClampedArray(w * h * 4); const coarse = new Float32Array(w * h);
        for (let i = 0; i < w * h; i++) {
          const x = i % w; const v = (x < 400 ? 60 : 200) + ((i * 7919) % 13) - 6;
          rgba.set([v, v, v, 255], i * 4);
          const t = Math.min(1, Math.max(0, (x + 0.5 - 396) / 20)); coarse[i] = 1 - t * t * (3 - 2 * t); // persona a la izquierda
        }
        const before = crossing(Array.from(coarse.subarray(30 * w, 31 * w)));
        const after = crossing(Array.from(refineAlpha(rgba, coarse, w, h).subarray(30 * w, 31 * w)));
        assert(Math.abs(after - 400) < 1.5, `el borde quedó en x = ${after.toFixed(1)} (debía estar cerca de 400)`);
        return `borde en x = ${before.toFixed(1)} → ${after.toFixed(1)} (real: 400)`;
      }],
      ['Quita las manchas sueltas y conserva lo que es de la persona', async () => {
        const w = 400; const h = 300; const a = new Float32Array(w * h);
        disc(a, w, 120, 150, 70);   // persona
        disc(a, w, 205, 150, 9);    // mano separada por un hueco de 6 px: se queda
        disc(a, w, 360, 40, 10);    // mancha lejana: se quita
        disc(a, w, 320, 220, 35);   // otra persona (25 %): se queda
        const out = keepMain(a, w, h).alpha; const at = (x, y) => out[y * w + x];
        assert(at(120, 150) > 0.99 && at(320, 220) > 0.99, 'se quitó una persona');
        assert(at(205, 150) > 0.99, 'se quitó la mano cercana');
        assert(at(360, 40) < 0.01, 'quedó la mancha lejana');
        return 'persona, mano cercana y segunda persona se quedan; la mancha lejana se quita';
      }],
      ['El borde blanco mide 8 px', async () => {
        const S = STICKER.size; const rgba = new Uint8ClampedArray(S * S * 4); const a = new Float32Array(S * S); disc(a, S, 256, 256, 100);
        for (let i = 0; i < S * S; i++) rgba.set([200, 40, 40, Math.round(a[i] * 255)], i * 4);
        const out = decorate(rgba, S, { stroke: STICKER.stroke, shadow: false });
        const row = Array.from({ length: S }, (_, x) => out[(256 * S + x) * 4 + 3] / 255);
        const edge = 256 - crossing(row); const mid = (256 * S + 256 - 104) * 4;
        assert(Math.abs(edge - 108) < 1, `el borde llega a ${edge.toFixed(1)} px del centro (debían ser 108)`);
        assert(out[mid] > 245 && out[mid + 1] > 245 && out[mid + 2] > 245, 'el borde no es blanco');
        assert(out[(256 * S + 256) * 4] === 200, 'cambió el color de la persona');
        return `radio 100 → ${edge.toFixed(1)} px con el borde`;
      }],
      ['La sombra queda debajo y el fondo sigue transparente', async () => {
        const S = STICKER.size; const rgba = new Uint8ClampedArray(S * S * 4); const a = new Float32Array(S * S); disc(a, S, 256, 256, 100);
        for (let i = 0; i < S * S; i++) rgba.set([40, 120, 200, Math.round(a[i] * 255)], i * 4);
        const out = decorate(rgba, S, { stroke: STICKER.stroke, shadow: true });
        const below = (Math.round(256 + 108 + 2) * S + 256) * 4; const above = (Math.round(256 - 108 - 2) * S + 256) * 4;
        assert(out[3] === 0 && out[(S * S - 1) * 4 + 3] === 0, 'las esquinas no son transparentes');
        assert(out[below + 3] > out[above + 3] + 10, 'la sombra no está debajo');
        assert(out[below] < 60, 'la sombra no es oscura');
        return `opacidad de la sombra bajo la figura ${Math.round(out[below + 3] / 2.55)} %, encima ${Math.round(out[above + 3] / 2.55)} %`;
      }],
      ['El recorte cabe en el sticker con margen', async () => {
        for (const [bw, bh] of [[800, 400], [300, 900], [100, 100]]) {
          const f = fitBox(bw, bh);
          assert(Math.abs(Math.max(f.w, f.h) - (STICKER.size - 2 * STICKER.pad)) < 1e-6, 'no ocupa el espacio disponible');
          assert(f.x >= STICKER.pad - 1e-6 && f.y >= STICKER.pad - 1e-6 && f.x + f.w <= STICKER.size - STICKER.pad + 1e-6 && f.y + f.h <= STICKER.size - STICKER.pad + 1e-6, 'se sale del margen');
        }
        return `${STICKER.size}×${STICKER.size} con ${STICKER.pad} px libres a cada lado`;
      }],
      ['El sticker WebP mide 512×512 y pesa menos de 100 KB', async () => {
        const S = STICKER.size; const c = document.createElement('canvas'); c.width = S; c.height = S; const x = c.getContext('2d');
        // Figura con mucho detalle (ruido de color), el peor caso para comprimir.
        const img = x.createImageData(S, S); const a = new Float32Array(S * S); disc(a, S, 256, 256, 230);
        for (let i = 0; i < S * S; i++) img.data.set([(i * 37) % 256, (i * 91) % 256, (i * 53) % 256, Math.round(a[i] * 255)], i * 4);
        x.putImageData(new ImageData(decorate(img.data, S), S, S), 0, 0);
        let blob = null;
        for (const q of [0.92, 0.85, 0.78, 0.7, 0.6, 0.5, 0.4, 0.3]) {
          blob = await new Promise((r) => c.toBlob(r, 'image/webp', q));
          if (!blob || blob.type !== 'image/webp') return 'este navegador no sabe crear WebP: la página ofrecerá el PNG';
          if (blob.size <= STICKER.maxBytes) {
            const bmp = await createImageBitmap(blob); const size = [bmp.width, bmp.height]; bmp.close();
            assert(size[0] === S && size[1] === S, `mide ${size.join('×')}`);
            return `${Math.round(blob.size / 1024)} KB con calidad ${Math.round(q * 100)} %`;
          }
        }
        throw new Error(`ni con la calidad más baja baja de 100 KB (${Math.round(blob.size / 1024)} KB)`);
      }],
    ]);
  } finally {
    if (segmenter) { segmenter.close(); segmenter = null; }
    ev.target.disabled = false;
  }
});
