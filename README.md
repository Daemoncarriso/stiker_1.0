# FaceOverlay

Aplicación web progresiva (PWA) que coloca una imagen sobre la cara de un video y exporta el
rastreo como **keyframes para CapCut**. Funciona en el
navegador del móvil (Android e iOS) y del ordenador, sin instalar nada y **sin enviar
ningún archivo a ningún servidor**: todo se procesa en tu dispositivo.

Es una superposición simple, no una transferencia de gestos. **La app no recorta la imagen**:
la subes ya recortada (idealmente un PNG con fondo transparente) y se coloca tal cual sobre la
cara del video en cada cuadro, siguiendo su posición, tamaño y giro. Además del video
resultante, el seguimiento se puede exportar como keyframes de posición, escala, rotación y
opacidad para animar la misma imagen en CapCut.

Incluye además el módulo **Rostro 3D**, que crea un modelo 3D con textura a partir de un video
corto de una cara (ver [Rostro 3D](#rostro-3d)), y **Recorte y stickers**, que recorta a una
persona de una foto y crea un sticker para WhatsApp (ver [Recorte y stickers](#recorte-y-stickers)).

> **Tus archivos nunca salen de tu dispositivo.**

---

## Uso responsable y consentimiento

FaceOverlay es una herramienta para **proyectos personales con tu propio rostro o con el de
personas que te dieron su consentimiento**. Antes de procesar, la app pide confirmar
explícitamente cuatro puntos:

1. La cara de la imagen es tuya o esa persona te dio su consentimiento explícito.
2. Tienes derecho a usar el video y las personas que aparecen en él están de acuerdo.
3. No usarás el resultado para engañar, suplantar a nadie, acosar, difamar ni crear
   contenido sexual o político engañoso.
4. Si lo compartes, dirás que es un video editado.

Por defecto el video lleva la marca visible **«Editado con IA»** en una esquina. Se puede
quitar en el paso de consentimiento, pero recomendamos dejarla. El nombre del archivo
siempre incluye `_AI_`.

No uses esta herramienta con rostros de otras personas sin su permiso, ni para crear
contenido que pueda confundirse con un hecho real. En muchos países eso es ilegal.

---

## Privacidad

- **Procesamiento local.** La detección de rostros (MediaPipe), la composición, la
  codificación del video y la edición del proyecto de CapCut ocurren en el navegador. No hay
  servidor de procesamiento.
- **Sin CDN en tiempo de ejecución.** Todas las dependencias están en el propio repositorio
  (`vendor/` y `models/`) y se sirven desde el mismo sitio que la app.
- **Content-Security-Policy estricta** en `index.html`:
  `default-src 'self'; connect-src 'self' blob: data:; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' blob: data:; media-src 'self' blob:; worker-src 'self' blob:`.
  Además añade `object-src 'none'; base-uri 'self'; form-action 'none'`. No hay scripts ni
  estilos en línea.
- **Bloqueo activo de conexiones externas.** MediaPipe Tasks Vision 1.3.0 trae un registrador
  de métricas que, cada 60 s, envía datos de uso a `https://odml.pa.googleapis.com/v1/log`.
  Su propio README lo dice: «MediaPipe Tasks APIs send metrics… to Google». FaceOverlay lo
  impide así:
  - Instala un bloqueo de red en la página **y en el Web Worker**. Los workers no heredan la
    CSP de una etiqueta `<meta>`, y GitHub Pages no permite enviar cabeceras HTTP propias.
  - El bloqueo intercepta `fetch`, `XMLHttpRequest`, `sendBeacon`, `WebSocket` y
    `EventSource` y rechaza cualquier dirección que no sea del propio sitio, `blob:` o
    `data:`.
  - La petición falla dentro del navegador (nunca sale a la red) y MediaPipe desactiva su
    registrador. En la consola verás una sola vez:
    `[FaceOverlay] Conexión externa bloqueada: https://odml.pa.googleapis.com/v1/log`.
- **Sin analítica, cookies, `localStorage` ni telemetría.** Las imágenes y los videos solo
  existen en la memoria de la pestaña.
- **Blobs liberados.** Cada URL `blob:` creada (vistas previas, resultado) se libera con
  `URL.revokeObjectURL` al terminar, al empezar de nuevo o al cerrar la página.
- **Caché sin conexión solo de la app.** El *service worker* guarda los archivos de la
  aplicación (incluidos el modelo y el WASM) para funcionar sin conexión. Nunca guarda tus
  fotos ni videos: se leen como `blob:` y no pasan por él.

Puedes comprobarlo tú mismo: abre las herramientas de desarrollo (F12) → pestaña **Red** y
procesa un video. Solo aparecen peticiones al propio sitio y a direcciones `blob:`.

---

## Cómo funciona

1. **Imagen.** Se usa tal cual, sin recortarla (el recorte se hace fuera de la app), y conserva
   su transparencia. Si la imagen contiene una cara, se detectan una vez sus ojos y su boca
   (MediaPipe Face Landmarker, modo IMAGE) para alinearla con precisión. Si no la contiene
   (máscara, dibujo, recorte muy ajustado), se suponen las proporciones típicas de una cara
   de frente: ojos al 42 % de la altura y boca al 76 %.
2. **Fase 1: análisis del movimiento.** Antes de generar nada, la app recorre todo el video y
   detecta los puntos faciales 15 veces por segundo (MediaPipe, modo VIDEO, en un Web Worker
   con OffscreenCanvas o, si no se admite, en la página). Como los keyframes son pocos, no
   hace falta analizar todos los cuadros, y así la detección hace la mitad de trabajo. Los cuadros
   se obtienen por **lectura directa** cuando se puede (ver más abajo). Si no, el video se
   reproduce, más rápido mientras el equipo da abasto (velocidad adaptativa de ×1 a ×4); si
   empieza a perder cuadros y recuperarlos lleva más del 25 % del tiempo, baja la velocidad. La
   vista previa muestra los puntos detectados. Con la trayectoria completa:
   - Calcula la pose de cada cuadro (posición, escala uniforme y giro) a partir de los centros
     de los ojos y el punto medio de la boca.
   - Descarta las detecciones erróneas (saltos que se alejan de la mediana de sus vecinos más
     de 6 desviaciones robustas) e interpola los huecos cortos (≤ 0,4 s).
   - Suaviza sin retraso: filtro One Euro aplicado hacia delante y hacia atrás. Elimina el
     temblor cuando la cara está quieta y sigue los movimientos rápidos sin quedarse atrás.
   - Detecta los **puntos críticos**: la cara aparece o desaparece, se tapa un momento,
     cambia de dirección, cambia de inclinación, se acerca o aleja, empieza a moverse, se
     detiene o hace un movimiento brusco.
   - Coloca **keyframes adaptativos**: uno en cada punto crítico y después, de forma voraz,
     más keyframes allí donde la interpolación lineal entre ellos se aleja de la trayectoria
     suavizada más de la tolerancia (medida en las esquinas de la imagen). Por eso se
     concentran en los tramos complejos y escasean donde el movimiento es uniforme.
   - El nivel de detalle se elige en el paso 4: *Suave y natural*, *Equilibrado*
     (recomendado) o *Máxima precisión*.
3. **Fase 2: composición.** Cada cuadro de salida se dibuja con la pose interpolada entre
   esos keyframes, **igual que lo hará CapCut**. El video y los keyframes exportados coinciden.
   Esta fase necesita todos los cuadros: con lectura directa va tan rápido como el equipo
   pueda; reproduciendo el video, a velocidad normal (×1).
   - Si la imagen es una foto de cara, iguala de forma sencilla el brillo y el tono medio de la
     piel. Los dibujos y máscaras conservan sus colores.
   - Donde no hay cara la imagen se oculta.
   - La salida es un video de 1280×720 (sin deformar; añade franjas negras si hace falta) a
     30 fps, conservando el audio original.
4. **Informe del análisis** (paso 5). Gráfica de la intensidad del movimiento con los tramos sin
   cara, los puntos críticos de colores y las marcas de los keyframes. Además: resumen
   (keyframes por segundo, desviación máxima, cuadros corregidos) y lista de puntos críticos
   (al tocar uno, el video salta a ese instante).
5. **Keyframes para CapCut.** Son los mismos keyframes del análisis. Ver
   [Keyframes para CapCut](#keyframes-para-capcut).
### Modos de procesamiento

| Modo | Cuándo se usa | Resultado |
|---|---|---|
| **Principal (WebCodecs)** | Navegadores con `VideoEncoder` H.264, por ejemplo Chrome y Edge (escritorio y Android) o Safari 16.4+ | MP4 (H.264 + AAC) generado cuadro por cuadro con `mp4-muxer`. No depende del tiempo real: si el equipo es lento, simplemente tarda más. |
| **Compatible (MediaRecorder)** | Sin WebCodecs, o cuando no hay forma de conservar el audio en el modo principal | El video se reproduce en tiempo real en un lienzo y se graba con `canvas.captureStream(30)` + la pista de audio. Normalmente WebM (en Safari puede ser MP4). |

**Lectura del video** (se indica en el paso 4, «Lectura del video»):

| Lectura | Cuándo se usa | Cómo funciona |
|---|---|---|
| **Directa (WebCodecs)** | MP4/MOV no fragmentados con H.264, HEVC, VP9 o AV1 que el navegador sepa decodificar con `VideoDecoder` (Chrome, Edge, Safari 16.4+…) | Un lector ISO-BMFF propio extrae los cuadros comprimidos del archivo y `VideoDecoder` los decodifica sin reproducir el video ni esperar a la pantalla. Respeta las listas de edición y la rotación de los videos del móvil. Unas **2 veces más rápida** en las pruebas (10 s de video: 11 s frente a 22 s). |
| **Reproduciendo el video** | WebM, MP4 fragmentados, códecs no admitidos o navegadores sin `VideoDecoder` | El video se reproduce silenciado y cada cuadro se captura con `requestVideoFrameCallback` (o en tiempo real, en el modo compatible). |

Si la lectura directa falla a mitad del proceso (por ejemplo, el decodificador del móvil se queda
sin memoria), la app repite esa fase reproduciendo el video y lo avisa al terminar. En el modo
compatible la lectura directa solo se usa en la fase 1: la grabación con MediaRecorder es
siempre en tiempo real.

**Audio en el modo principal:**

- MP4/MOV con audio AAC: se **copia sin recomprimir**, mediante un lector ISO-BMFF propio.
- Otros formatos (por ejemplo WebM/Opus): se decodifican en el dispositivo y se recodifican a
  AAC (u Opus si el navegador no codifica AAC).
- Si no hay manera de conservar el audio, la app cambia al modo compatible.

**Memoria:** el video se procesa en flujo. Solo hay unos pocos cuadros en memoria a la vez, y
el MP4 se va escribiendo por partes. Si el navegador no llega a mostrar algún cuadro durante
la reproducción (equipo sobrecargado, ventana tapada), la app lo recupera con una búsqueda
exacta, así que el resultado no se salta cuadros.

---

## Estructura de archivos

```
faceoverlay/
├── index.html              Interfaz (5 pasos) y Content-Security-Policy
├── styles.css              Estilos mobile-first, modo oscuro, alto contraste
├── app.js                  Lógica: flujo, composición, codificación, audio, PWA
├── analysis.js             Análisis del movimiento: puntos críticos y keyframes adaptativos
├── capcut.js               Conversión de los keyframes al formato de CapCut e inserción en draft_content.json
├── worker.js               Detección con MediaPipe (Web Worker) + bloqueo de red
├── rostro3d.html           Página «Rostro 3D»
├── rostro3d.js             Rostro 3D: lectura del video, archivos de salida e informe
├── rostro3d-motor.js       Rostro 3D: cálculo de la forma, la malla y la textura (Web Worker)
├── rostro3d-visor.js       Rostro 3D: visor WebGL
├── pruebas-3d.html / .js   Pruebas de Rostro 3D (se abren en el navegador)
├── completado-malla.js     Completado del rostro: herramientas (Cholesky por bloques, BVH, Delaunay, Telea…)
├── completado-relieve.js   Completado del rostro, parte A: molde ajustado y fusión con el relieve medido
├── completado-texturizado.js  Completado del rostro, parte B: UV nuevas y textura continua
├── completado-sintetico.js Rostros artificiales de forma conocida para las pruebas del completado
├── pruebas-completado.html / .js  Pruebas del completado (se abren en el navegador)
├── recorte.html            Página «Recorte y stickers»
├── recorte.js              Recorte: elección de la imagen, sticker, descargas
├── recorte-motor.js        Recorte: modelo de segmentación, afinado del borde y sticker (Web Worker)
├── pruebas-recorte.html / .js  Pruebas del recorte (se abren en el navegador)
├── sw.js                   Service worker (caché para uso sin conexión)
├── manifest.json           Manifiesto de la PWA
├── .nojekyll               Evita que GitHub Pages procese el sitio con Jekyll
├── icons/                  icon.svg, icon-192.png, icon-512.png, icon-maskable-512.png, apple-touch-icon.png
├── models/
│   ├── face_landmarker.task             (se descarga con el script)
│   └── selfie_multiclass_256x256.tflite (se descarga con el script; solo lo usa «Recorte y stickers»)
├── vendor/
│   ├── mediapipe/                       (se descarga con el script)
│   │   ├── vision_bundle.mjs
│   │   ├── wasm/vision_wasm_module_internal.js
│   │   ├── wasm/vision_wasm_module_internal.wasm
│   │   ├── LICENSE
│   │   └── NOTICE
│   └── mp4-muxer/                       (se descarga con el script)
│       ├── mp4-muxer.mjs
│       └── LICENSE
├── scripts/
│   ├── descargar-dependencias.ps1       Windows
│   └── descargar-dependencias.sh        macOS / Linux
├── README.md
└── PRUEBAS.md              Lista de pruebas
```

---

## 1. Descargar las dependencias (una sola vez)

Las versiones están **fijadas** y cada archivo se verifica con su hash SHA-256. Si un hash no
coincide, el script se detiene sin copiar nada.

| Dependencia | Versión | Origen |
|---|---|---|
| `@mediapipe/tasks-vision` (JS + WASM) | 1.3.0 | registro oficial de npm |
| `mp4-muxer` | 5.2.2 | registro oficial de npm |
| Modelo `face_landmarker.task` | float16 / 1 | `storage.googleapis.com/mediapipe-models` |
| Modelo `selfie_multiclass_256x256.tflite` (16 MB) | float32 / 1 | `storage.googleapis.com/mediapipe-models` |

Desde la carpeta `faceoverlay/`:

**Windows (PowerShell):**

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\descargar-dependencias.ps1
```

**macOS / Linux:**

```bash
bash scripts/descargar-dependencias.sh
```

Se necesita `tar`, que viene incluido en Windows 10+, macOS y Linux. En macOS/Linux también
hace falta `curl` y `sha256sum` o `shasum`.

<details>
<summary>Descarga manual (sin scripts)</summary>

1. Descarga y descomprime `https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-1.3.0.tgz`.
   Copia `package/vision_bundle.mjs`, `package/wasm/vision_wasm_module_internal.js`,
   `package/wasm/vision_wasm_module_internal.wasm`, `package/LICENSE` y `package/NOTICE` a
   `vendor/mediapipe/`, manteniendo la subcarpeta `wasm/`.
2. Descarga y descomprime `https://registry.npmjs.org/mp4-muxer/-/mp4-muxer-5.2.2.tgz`.
   Copia `package/build/mp4-muxer.mjs` y `package/LICENSE` a `vendor/mp4-muxer/`.
3. Descarga
   `https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task`
   a `models/face_landmarker.task`.
4. Descarga
   `https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/1/selfie_multiclass_256x256.tflite`
   a `models/selfie_multiclass_256x256.tflite`.
5. Comprueba los hashes SHA-256, que están al principio de
   `scripts/descargar-dependencias.ps1`.

</details>

Estas descargas solo ocurren al preparar el repositorio. La aplicación publicada nunca
descarga nada de otros dominios.

---

## 2. Probar en local

La app debe servirse por HTTP; abrir `index.html` con doble clic (`file://`) **no funciona**,
porque los módulos, los workers y el service worker lo impiden. Desde la carpeta
`faceoverlay/`, elige una opción:

```bash
python -m http.server 8080
```

y abre <http://localhost:8080/>. O bien:

```bash
npx serve .
```

y abre la dirección que indique (normalmente <http://localhost:3000/>).

`localhost` cuenta como contexto seguro, así que funcionan WebCodecs, el service worker y el
Wake Lock.

**Si algo falla al cargar:**

- *Error de tipo MIME con archivos `.mjs` o `.js`.* Algunas versiones antiguas de Python, o un
  registro de Windows con `.js` asociado a `text/plain`, sirven los módulos con un tipo
  incorrecto. Actualiza Python o usa `npx serve`.
- *La app sigue mostrando una versión vieja.* El service worker usa primero su caché. En
  DevTools → Aplicación → Service workers, marca «Update on reload» o pulsa «Unregister» y
  recarga.

### Probar en el móvil

WebCodecs y el service worker necesitan **HTTPS** (o `localhost`). Una dirección de red local
como `http://192.168.1.20:8080` no es un contexto seguro: la app funcionará en modo compatible
y sin uso sin conexión. Opciones:

- **Lo más sencillo:** publicarla en GitHub Pages (HTTPS) y abrirla desde el móvil.
- **Android con cable:** activa la depuración USB, ejecuta `adb reverse tcp:8080 tcp:8080` y
  abre `http://localhost:8080/` en Chrome del teléfono.
- **iPhone/iPad:** usa una URL HTTPS (GitHub Pages u otro alojamiento con HTTPS).

---

## 3. Publicar en GitHub Pages

Todas las rutas son relativas, así que la app funciona en un subdirectorio como
`https://usuario.github.io/faceoverlay/`.

1. Crea un repositorio llamado `faceoverlay`.
2. Ejecuta el script de dependencias y **sube también `vendor/` y `models/`**, ya que forman
   parte de la app. Pesan unos 20 MB; el archivo más grande es el WASM, de 15 MB, por debajo
   del límite de 100 MB de GitHub.

   ```bash
   git init
   git add .
   git commit -m "FaceOverlay"
   git branch -M main
   git remote add origin https://github.com/usuario/faceoverlay.git
   git push -u origin main
   ```

3. En GitHub: **Settings → Pages → Build and deployment → Source: Deploy from a branch →
   Branch: `main` / `(root)` → Save.**
4. En uno o dos minutos estará en `https://usuario.github.io/faceoverlay/`.

Si la app está dentro de una subcarpeta del repositorio, publica esa carpeta (por ejemplo,
renómbrala a `docs/` y elige `main` / `/docs`).

La primera visita descarga unos 20 MB, sobre todo el motor WASM y el modelo. Después la app
funciona sin conexión y, en el móvil, se puede instalar con «Añadir a pantalla de inicio».

### Publicar una actualización

Cambia `VERSION` en `sw.js` (por ejemplo `'1.0.1'`) cada vez que publiques cambios. El
navegador descargará la versión nueva y la app mostrará el aviso «Hay una nueva versión»
con el botón **Actualizar**. La caché de cada copia de la app lleva el nombre de su carpeta,
así que varias apps del mismo `usuario.github.io` no se interfieren.

---

## Formatos y límites

- **Imagen:** PNG o WebP con transparencia (también JPG, que se verá como un rectángulo).
  La app avisa si no tiene transparencia, si no encuentra una cara en ella o si tiene varias,
  y la rechaza si es transparente por completo.
- **Video:** MP4, WebM o MOV de **10 minutos como máximo**. Los videos más largos se rechazan
  con un mensaje que indica su duración.
- **Salida:** `faceoverlay_AI_AAAA-MM-DD_HH-MM-SS.mp4`, o `.webm` en modo compatible, y
  `faceoverlay_keyframes_AAAA-MM-DD_HH-MM-SS.json`.
- Durante el proceso se muestra el porcentaje, el cuadro actual y el tiempo restante. Puedes
  **cancelar** en cualquier momento, y la pantalla se mantiene encendida con Wake Lock si el
  navegador lo permite.

## Limitaciones conocidas

- **No cambies de pestaña ni bloquees el teléfono mientras procesa.** Los navegadores frenan o
  pausan las pestañas en segundo plano. La app pausa el trabajo y lo retoma al volver, pero
  en modo compatible el tiempo real es imprescindible.
- **Modo compatible:**
  - El audio puede quedar desfasado unos 0,1 s respecto a la imagen, por cómo graba
    MediaRecorder.
  - Los WebM que genera Chrome no indican su duración. Se reproducen bien, pero algunos
    reproductores no muestran la barra de tiempo hasta el final.
  - Durante el procesamiento el video avanza a velocidad normal: tarda lo mismo que dura.
- **Videos HEVC del iPhone:** si el navegador no puede decodificarlos (por ejemplo, Chrome en
  Windows sin la extensión HEVC), graba con *Ajustes → Cámara → Formatos → Más compatible*,
  o convierte el video a H.264.
- **Videos de 5 a 10 minutos en el móvil:** pueden tardar varios minutos y calentar el
  dispositivo. Conéctalo al cargador. El análisis previo (fase 1) recorre el video una vez
  más, pero a 640 px de ancho y 15 veces por segundo.
- **Tiempo de proceso:** con lectura directa (MP4/MOV), en este equipo de pruebas, alrededor de
  lo que dura el video (1 min de video: 54 s). Reproduciendo el video (WebM), como mínimo lo
  que dura el video (fase 2) más lo que tarde el análisis. En el móvil será más lento. Una página
  web no puede seguir trabajando con la pantalla apagada o en otra app: el navegador la congela.
- **Para ir más rápido, usa MP4 o MOV** en lugar de WebM: solo esos formatos admiten la
  lectura directa.
- En **modo compatible**, si el navegador no admite `requestVideoFrameCallback`, el análisis se
  hace en tiempo real y solo analiza los cuadros que da tiempo a procesar. Los huecos se
  interpolan.
- Es una superposición 2D: con perfiles muy girados, oclusiones (manos, pelo) o cambios
  bruscos de luz, el resultado se nota más.

## Keyframes para CapCut

En el último paso, debajo del video y del **Análisis del movimiento**, está la sección
**Keyframes de rastreo para CapCut**. Contiene exactamente los keyframes del análisis: son pocos
y se concentran en los puntos críticos, así que en CapCut el movimiento es igual de natural que
en el video generado y es fácil retocarlos a mano.

- **Descargar keyframes (JSON):** archivo con el bloque `common_keyframes` listo para copiar.
  Supone que el lienzo de CapCut tiene la proporción del video y que la imagen empieza a la
  vez que el video.
- **Insertar en un proyecto (CapCut de escritorio):**
  1. En CapCut pon el video original en la pista principal y la **misma imagen** encima como
     superposición. Guarda y **cierra CapCut**.
  2. Haz una copia de seguridad de la carpeta del proyecto.
  3. Elige su `draft_content.json` (o `draft_info.json`). La app propone qué clip es la
     imagen y cuál el video; revísalo.
  4. Pulsa **Insertar keyframes y descargar el proyecto** y sustituye el archivo original por
     el descargado. Vuelve a abrir el proyecto.

  La inserción tiene en cuenta el tamaño del lienzo, la escala y la posición del clip de
  video, el recorte de inicio (`source_timerange`), la velocidad y el momento en que empieza
  la imagen. Solo sustituye los keyframes de posición, escala, rotación y opacidad del clip de
  la imagen; el resto del proyecto queda igual.

Formato que se escribe en el segmento de la imagen:

| Propiedad | Valor |
|---|---|
| `KFTypePositionX` / `KFTypePositionY` | Centro de la imagen normalizado al lienzo: -1..1, origen en el centro, Y hacia arriba |
| `KFTypeScaleX` / `KFTypeScaleY` | 1 = imagen ajustada al lienzo, multiplicado por el ajuste de calibración |
| `KFTypeRotation` | Grados (sentido horario; se puede invertir) |
| `KFTypeAlpha` | 1 con cara, 0 cuando se pierde |

`time_offset` va en microsegundos desde el inicio del clip de la imagen y la curva es
`Line`. Si el clip empieza o termina entre dos keyframes, se calcula la pose exacta en ese
borde. Si el proyecto ya tiene algún keyframe, se copia su estructura para los nuevos.

**Limitaciones:**

- El formato del proyecto de CapCut no es público. La estructura se ha probado con un proyecto
  de ejemplo, **no con uno real**. Prueba primero con una copia.
- Las versiones recientes de CapCut para PC **cifran** el proyecto: en ese caso la app no
  puede leerlo y lo indica. CapCut para móvil guarda los proyectos en una carpeta privada a la
  que el navegador no tiene acceso.
- La escala 1 de CapCut y el sentido de la rotación son supuestos. Si la imagen queda más
  grande o más pequeña que la cara, cambia **Ajuste de escala**. Si gira al revés, marca
  **Invertir el sentido de la rotación**.
- Si el clip de video está girado, volteado o tiene sus propios keyframes, la app avisa: esos
  cambios no se tienen en cuenta.

## Rostro 3D

Crea un modelo 3D con textura **fusionando de 2 a 4 videos de la misma persona**, de alrededor de
1 minuto cada uno. Los resultados se superponen: lo que un video no muestra, o muestra tapado, se
toma de otro. Con un solo video también funciona, pero sale menos completo. Todo ocurre en el
navegador: **no necesita Python** ni ningún programa aparte, y funciona sin conexión.

### Cómo se usa

1. Abre la app y pulsa **Abrir Rostro 3D** (o entra en `rostro3d.html`).
2. Elige 2 o más videos MP4 o MOV (también WebM) de 3 s a 3 min, con una sola cara. Puedes
   elegirlos juntos o ir añadiéndolos.
3. Marca las dos confirmaciones de consentimiento y pulsa **Fusionar 2 videos en 3D**.
4. Gira el modelo en pantalla, mira la **Matriz de fusión** y descarga `salida_3d.zip`, o cada
   archivo por separado.

Cómo grabar, siempre despacio:

- **Video 1:** gira la cabeza de un lado al otro, hasta ver media cara.
- **Video 2:** sube y baja la cabeza, girando también un poco. Mejor con otra luz o en otro lugar.
- En los dos: boca cerrada, expresión neutra, luz suave de frente, pelo recogido, sin gafas y con
  la cara ocupando al menos un tercio del alto.

Repetir el mismo movimiento ayuda poco: cada video debe mostrar algo distinto.

### Ver precisión

El botón **Ver precisión** pinta el modelo según lo bien medido que está cada zona:

- **Verde:** medido de dos formas (por la posición de los puntos en varios fotogramas y comparando
  la piel entre ellos) o por dos videos.
- **Amarillo:** medido de una sola forma.
- **Rojo:** no se pudo medir. Si el otro lado de la cara sí se midió, se completa con su reflejo;
  si no, con una cara promedio.

Debajo indica la zona menos medida y qué grabar para mejorarla. En la cabeza de prueba, el error
mediano de los puntos fue de unos 4,6 mm en rojo, 2,2 mm en amarillo y 1,6 mm en verde.

### Matriz de fusión

La tabla que aparece con el resultado indica qué parte de cada zona (frente, ojos, nariz, mejillas,
boca y mentón) se ve bien y sin tapar en cada video, y en la fusión. Si una zona sigue baja en la
columna **Fusión**, graba otro video que la muestre.

### Archivos de salida

| Archivo | Contenido |
|---|---|
| `face_mesh.glb` | Malla (7257 vértices, 14 368 triángulos) con UV, normales, textura, mapa de relieve y textura de sombras de contacto y brillo (ORM) incrustados. glTF 2.0 |
| `face_texture.png` | Textura de la piel, 2048×2048 (1024×1024 si la cara se ve pequeña), con transparencia fuera de la cara |
| `face_uv.png` | Mapa UV plano con ojos, cejas, nariz, boca y contorno marcados |
| `reconstruction.json` | Datos de cada video (`videos`), matriz de fusión (`fusion`), precisión por zonas (`quality.confidence`, `quality.confidence_by_zone`, `quality.symmetry_filled`), fotogramas analizados y usados, recuadro de la cara en el fotograma principal, vértices y triángulos, calidad, avisos, error y `status` |

`status` vale `success`, `partial` (se puede usar, con las limitaciones de `warnings`) o `failed`
(`error` explica el motivo). Si falla, la página ofrece descargar el informe.

Para abrir el modelo en Blender: *Archivo → Importar → glTF 2.0*.

Con **Completar relieve y textura del rostro** activado (lo está por defecto) se añaden:

| Archivo | Contenido |
|---|---|
| `rostro_texturizado.glb` | Solo el rostro, completado: UV nuevas (`TEXCOORD_0`), textura nueva, relieve fino y ORM, en las mismas unidades (metros) y ejes que `face_mesh.glb` |
| `rostro_color_vertice.glb` | La misma malla con color por vértice (`COLOR_0`) y sin texturas: versión liviana. En glTF `COLOR_0` multiplica la textura, por eso no va en el archivo anterior |
| `rostro_textura.png` | La textura nueva |
| `rostro_mapa_metodos.png` | De dónde sale cada texel: rojo = color medido, verde = relleno (inpainting), azul = piel copiada (triplanar) |
| `rostro_molde_ajustado.glb` | El molde ya ajustado, antes de unirlo con lo medido (para depurar) |
| `rostro_informe.json` | Métricas del relieve por etapa, % de vértices con similitud ≥ 0,70, área rellenada, % de texeles por método, estado y tiempos |

`reconstruction.json` resume el resultado en `completion` (`status`: `ok`, `calidad_insuficiente`,
`sin_textura` o `error`). Si no es `ok`, solo se añaden el informe y el molde, y el visor muestra la
captura original.

### Completar relieve y textura

Rellena lo que la captura no midió bien y hace una textura nueva sin manchas. En el visor, el
selector **Rostro completado / Captura original** cambia de modelo sin mover la cámara ni la luz.

**Relieve (parte A, `completado-relieve.js`):**

1. Marco local: el eje de menor varianza es la profundidad, el ancho de la cara vale 1 y arriba es +Y.
2. El borde más largo es el contorno; los demás, huecos.
3. Molde. El módulo, por defecto, usa un casquete de elipsoide (semiejes 0,52 · 0,76 · 0,66),
   muestreado con Poisson y triangulado con Delaunay, recortado al contorno + 3 %: unos 8 000
   vértices. **En la app, el molde es la cara promedio de MediaPipe** (la misma de la que parte la
   malla), escalada al ancho y al alto de la captura y con las aristas de más del 2,2 % del ancho
   partidas: unos 12 000 vértices. El motivo está en «Resultados con una captura real».
4. ICP rígido con escala (Umeyama) y después ICP no rígido de Amberg con rigidez 20 → 0,15 en 8 etapas.
   Cada iteración resuelve el sistema disperso exacto (Cholesky por bloques 4×4, orden por disección
   anidada).
5. Similitud por vértice: s = cos(ángulo entre normales) / (1 + (d/σ)²). Si una etapa baja el % de
   vértices con s ≥ 0,70, se deshace.
6. Fusión: donde s ≥ 0,70 manda lo medido; el resto es molde, con una transición de 4 aristas.
7. Recorte al contorno + margen y borde limpio (un disco, sin triángulos volteados).
8. Control final: al menos el 70 % de la superficie medida debe tener un vértice anclado a menos del
   1 % del ancho de la cara. Si no, `calidad_insuficiente` y se usa la captura original.

**Textura (parte B, `completado-texturizado.js`):**

1. Color por vértice desde la textura original y difusión armónica hacia los huecos.
2. UV nuevas en un disco (Tutte), orientadas como la cara y con 3 % de margen.
3. Horneado: un texel es «real» si su triángulo está anclado y el texel original se midió (lo que la
   app rellenó con color liso cuenta como hueco). Los huecos se rellenan con Telea.
4. Lejos del borde, el detalle de piel sale de un parche medido repetido en espejo en 3 planos
   (triplanar) sobre el tono del color por vértice, mezclado con Telea entre 4 y 24 px (por cada 1024).

**Simetría (1.10.0, `completado-simetria.js`):** donde falta lo medido y el otro lado de la cara sí
se midió, el hueco se rellena con el reflejo de **tu propia cara** en vez de con la cara promedio.

1. **Qué cuenta como medido.** En la app, la reconstrucción guarda la confianza de cada vértice (la
   de «Ver precisión»). Los triángulos con algún vértice por debajo de 0,25 (lo que solo se estimó)
   cuentan como hueco. Si lo medido es menos del 40 % de la cara, se usa la captura entera.
2. **Plano de simetría.** Se toman 4 000 puntos de lo medido, se reflejan y se busca su pareja en el
   otro lado. El plano se reajusta minimizando la distancia de cada punto reflejado al plano tangente
   de su pareja (Gauss-Newton; con la distancia punto a punto la pareja «resbala» y el plano no se
   mueve). Solo valen parejas con normales parecidas y lejos del borde.
3. **¿Se puede usar?** Si la diferencia mediana entre los dos lados pasa del 1,5 % del ancho
   (≈ 2 mm), si menos del 25 % de lo medido tiene pareja o si el plano sale girado más de 25°, no se
   usa la simetría y se avisa. Una captura real da 0,4 % (≈ 0,6 mm).
4. **Relieve en tres categorías.** Durante el ajuste no rígido, el vértice sin pareja medida se ajusta
   al reflejo (con su propia similitud). En la fusión, cada vértice queda como **medido**, **espejo**
   o **molde**.
5. **Corrección del borde.** Ninguna cara es simétrica del todo: en el borde del hueco, el reflejo no
   coincide con lo medido. La diferencia «medido − reflejo» de los vértices que tienen las dos se
   reparte hacia el interior del hueco por difusión armónica y se suma al reflejo. Así no queda escalón
   en el borde y hacia el centro manda la forma del otro lado.
6. **Textura.** En los texeles sin dato, primero el color propio de la captura, si está a menos de
   ~2 mm y se midió: una zona puede tener la forma estimada y el color bien visto. Si no, el color
   medido del punto simétrico. Su tono se corrige por texel: en una franja de texeles medidos junto al
   reflejo se mide «medido − reflejo», se promedia en celdas de ~8 px (los poros no cuentan) y se
   reparte hacia dentro por difusión armónica. Por eso un lado más iluminado no deja mancha ni borde.
   El origen debe estar a más de 2 aristas del borde de la captura y los 4 texeles de su lectura
   deben estar medidos. Lo que queda, Telea y piel copiada, como antes. En
   `rostro_mapa_metodos.png` el espejo sale en **amarillo**.
7. **Lo que no cambia.** El 70 % del control final y el «% anclado» cuentan solo lo medido; lo
   reflejado se informa aparte (`symmetry` en `reconstruction.json`, `simetria` en
   `rostro_informe.json`). Se desactiva con `simetria: false`.

Resultados (casos sintéticos 7–9 y video de prueba de 1 minuto):

| Medida | Solo molde (1.9.0) | Con simetría (1.10.0) |
|---|---|---|
| Error en una mejilla que falta (media) | 1,48 mm | 0,07 mm |
| Ídem con la otra mejilla 2 mm más alta | 1,47 mm | 0,53 mm |
| Mejilla estimada (hundida 4 mm, confianza baja) | 1,51 mm | 0,09 mm |
| Color de la mejilla que falta frente al verdadero (cada lado con otro tinte) | — | 3,9–5,6/255 |
| Plano de simetría hallado | — | a 0,01° y ≤ 0,11 mm del verdadero |
| Video de prueba: asimetría medida | — | 0,39 % del ancho (0,6 mm) |
| Video de prueba: textura medida / otra mitad / rellenada / piel copiada | 92 / — / 3 / 6 % | 92 / 4 / 2 / 2 % |
| Tiempo extra | — | ≈ 1,5 s en el relieve y ≈ 1 s en la textura |

En el video de prueba, el 7 % de la textura que antes era piel copiada o relleno sale ahora de la otra
mitad: sobre todo la sien izquierda, que el video no ve bien. Donde el reflejo se junta con la piel
copiada del margen exterior queda un borde suave, como antes entre lo medido y la piel copiada.

Diferencias con la propuesta: no hay una franja de exclusión en la línea media. No hace falta, porque
el origen del reflejo debe existir, estar medido y lejos del borde, y en la línea media el reflejo cae
sobre el propio punto.

**Diferencias con los scripts de referencia** (cada una se puede quitar con una opción):

| Cambio | Por qué | Opción |
|---|---|---|
| Ancla con s ≥ 0,70 (el script usa ángulo < 60°, lejos del borde y d < 5 × mediana) | Lo pide la tarea | `fusion: 'cobertura'` |
| En la app, el molde es la cara promedio, no el elipsoide | Con el elipsoide la nariz quedaba 2 cm más corta (ver abajo) | `completeFace(r)` sin la cara promedio usa el elipsoide |
| El tono del triplanar sale del color por vértice, no de Telea desenfocado | En huecos grandes Telea deja pliegues en forma de rombo donde se encuentran los frentes | `compatReferencia: true` |
| Al parche se le quita la pendiente de luz antes del pasa-altos | Si no, el mosaico en espejo repite la pendiente como manchas | `compatReferencia: true` |
| Al elegir el parche se penalizan los bordes fuertes (peso 20 × fracción de texeles con gradiente > 4 × el típico), y su pasa-altos pasa por un limitador suave (t·tanh(d/t), t = 3 desviaciones robustas) | Con la captura real, el parche más uniforme rozaba el pliegue de la aleta de la nariz y el mosaico lo repetía en la frente | `bordesParche: 0`, `compatReferencia: true` |
| La mezcla se mide hasta el texel real más cercano (el script, hasta cualquier texel que no sea hueco) | Lo pide la tarea | `compatReferencia: true` |
| El punto más cercano es exacto (BVH sobre triángulos), no 250 000 muestras | Más preciso y sin memoria extra | — |

Comparado con los scripts (mismo molde y misma entrada, en Python con numpy, scipy, trimesh y OpenCV):

| Medida | Python | Este módulo | Diferencia |
|---|---|---|---|
| % de vértices con s ≥ 0,70 | 93,18 % | 93,28 % | 0,1 % |
| Similitud media | 0,9963 | 0,9960 | 0,04 % |
| RMS final hasta la superficie | 0,1054 % del ancho | 0,1038 % del ancho | 1,5 % |
| Molde ajustado: distancia entre los dos | — | — | media 0,26 % del ancho (0,4 mm) |
| % texeles transferencia / inpainting / triplanar | 73,69 / 11,61 / 14,69 | 73,87 / 11,62 / 14,51 | ≤ 1,2 % |
| Texeles reales que coinciden | — | — | 99,7 % (diferencia media 0,47/255) |
| Telea frente a `cv2.inpaint` (radio 6) | error 4,88/255 | error 4,68/255 | 4 % (diferencia media 1,1/255) |

### Resultados con una captura real

Con la captura del video de prueba (`face_mesh.glb`, 7 257 vértices), medido en un PC:

| Medida | Molde de elipsoide (la tarea) | Molde de cara promedio (la app) |
|---|---|---|
| Punta de la nariz (profundidad, en anchos de cara; captura 0,377) | 0,243: **2 cm más corta** | 0,375 |
| Distancia de la superficie medida al resultado: media / p95 | 0,78 / 4,6 mm | 0,21 / 1,1 mm |
| Superficie medida a más de 1 mm del resultado | 9,6 % | 5,2 % (solo en el borde del contorno y las esquinas del mentón) |
| Vértices con s ≥ 0,70 | 79 % | 98 % |
| Control final (mínimo 70 %) | 84 % | 94 % |
| Tiempo del relieve | 36 s | 54–57 s |

El ICP no rígido de Amberg solo acerca cada vértice del molde a su punto más cercano de la captura.
El elipsoide no tiene nariz, así que ningún vértice «reclama» la punta: el molde se queda pegado a
los lados de la nariz y el control final no lo detecta (pide el 70 %, y lo que quedó sin alcanzar
fue el 16 % de la superficie). El script de referencia hace lo mismo. Con la cara sintética de las pruebas no
se nota, porque su nariz es más baja. Las pruebas automáticas siguen usando el elipsoide, como pide
la tarea; la app pasa la cara promedio como plantilla (`plantilla` con `colocacion: 'rostro'`).

Textura con la misma captura (2048 px): 92 % de texeles medidos, 3 % rellenados con Telea y 6 % de
piel copiada, en 8–9 s. Diferencia de tono entre la piel copiada y su entorno: p95 4,0/255. Antes de
penalizar los bordes al elegir el parche era de 16,6/255, y se veía el pliegue de la nariz repetido
en la frente. Lo que ya venía mal en la captura (una mancha blanca en una mejilla y rayas en el borde,
donde el video ve la cara muy de lado) cuenta como medido y se conserva.

### Cómo funciona

1. **Análisis.** Toma fotogramas de cada video (hasta 180 con uno, 120 por video con dos) y detecta
   la cara en cada uno. Descarta los que no tienen cara y los que salen borrosos, repetidos o con la
   cara muy pequeña. Un video que no sirve se omite y se explica el motivo.
2. **Selección.** Busca el tramo más nítido, con expresión neutra y giro suave. De él elige los
   fotogramas de ángulos más distintos para la forma y para la textura.
3. **Forma.** Los 468 puntos de MediaPipe son los mismos en todos los fotogramas, así que sirven de
   correspondencias. Se calcula la posición de la cámara en cada uno y se ajustan a la vez
   cámaras y puntos (ajuste de haces). Después se corrigen los puntos comparando la piel entre
   fotogramas y se estima el zoom de la cámara. Se hace por separado con cada video.
4. **Fusión.** Las formas se superponen y cada punto se combina según lo bien que lo midió cada
   video en cada dirección (una matriz de 3×3 por punto). Después los fotogramas de todos los videos
   votan juntos la profundidad de cada punto: gana aquella en la que la piel coincide en todos.
5. **Malla.** Parte de la malla que trae el propio modelo de MediaPipe, con su mapa UV, y la
   subdivide dos veces para suavizarla.
6. **Textura.** Combina los fotogramas que mejor ven cada zona, iguala su luz y descarta los que no
   concuerdan con los demás, por ejemplo por un mechón de pelo. Lo que está tapado en todos se
   rellena con el color de piel cercano.
7. **Precisión y simetría.** Cada punto recibe una nota según cuánto lo fijan las cámaras de cada
   video y si la comparación de la piel lo confirma. Los puntos sin medir cuya pareja del otro lado
   sí se midió toman su reflejo, ajustado al plano de simetría de la propia cara.
8. **Relieve e iluminación.** Del detalle de la piel sale un mapa de relieve fino.
   - **Sombras de contacto:** desde 40 direcciones se mira qué partes de la malla quedan a la vista;
     las cavidades (cuencas de los ojos, fosas nasales, comisuras, bajo la nariz) reciben luz de
     menos direcciones, y los pliegues finos se oscurecen según su curvatura.
   - **Brillo por zonas:** la frente, la nariz y el mentón brillan más que las mejillas; los labios
     y los ojos, más todavía.
   - Las dos cosas van en el GLB como textura ORM de glTF (`occlusionTexture` y
     `metallicRoughnessTexture`), así que Blender o three.js las muestran igual que el visor.
   - **Luz de piel en el visor:** la sombra se tiñe de rojo en el borde y en las cavidades, porque la
     luz roja atraviesa más la piel, y los bordes reflejan un poco de luz (Fresnel).

### Por qué no usa COLMAP, OpenMVS ni DECA

- No funcionan dentro de un navegador, y menos en un teléfono.
- COLMAP y OpenMVS suponen un objeto rígido y con mucho detalle. La piel tiene poco, y la cara se
  mueve respecto al fondo.
- DECA y EMOCA necesitan PyTorch y sus licencias solo permiten la investigación no comercial, así
  que no conviene publicarlos en este repositorio.

MediaPipe Face Landmarker ya formaba parte de la app, ocupa menos de 4 MB y su licencia (Apache 2.0)
permite publicarlo en GitHub. El módulo no añade dependencias.

### Limitaciones

- **No es un escáner.** Capta las proporciones de la cara, no las orejas, y suaviza los rasgos muy
  marcados hacia una cara promedio. El relieve fino de la piel es una **estimación** hecha a partir
  de la textura, no una medida. Las sombras de contacto y el brillo por zonas son también una
  aproximación: dependen de la forma calculada y de una piel típica, no de la piel de la persona.
- **Un fotograma frontal no corrige la forma.** Se probó a dar mucho más peso al mejor fotograma de
  frente y a ajustar ojos y labios al borde real de la imagen: el error quedó igual o peor, porque
  el detector ya sitúa bien el ancho, el alto y los contornos; lo que falla es la profundidad.
- **Más puntos no dan más precisión.** Se probó a medir también entre los 468 puntos y a votar con
  más exigencia donde la cara se ve poco: no mejoró el resultado, porque el error viene de la
  profundidad de los propios puntos, no de que falten. Lo que no aparece en ningún video no se puede
  medir; **Ver precisión** dice qué grabar.
- **La simetría es una aproximación:** ninguna cara es simétrica del todo (1–2 mm de diferencia
  habitual; más con cicatrices o asimetrías marcadas).
- **No comprueba que sea la misma persona.** Si las formas se diferencian más de 2,5 mm avisa, pero
  dos personas parecidas pueden pasar sin aviso. Mezclarlas da una cara que no es de nadie.
- Más videos tardan más y usan más memoria. En un teléfono puede llevar varios minutos: si se queda
  corto, usa 2 videos.
- **El tamaño no es real.** Un video no permite saber cuánto mide la cara: el modelo usa el tamaño de
  una cara promedio. No sirve para medir ni para uso médico.
- No incluye pelo, cuello ni la parte de atrás de la cabeza.
- Con poco giro (menos de 25°) la profundidad sale de una cara promedio y el resultado es `partial`.
- Las sombras se atenúan, pero no desaparecen: los brillos y las sombras fuertes se ven en el modelo.
- Las zonas tapadas en todos los videos, por pelo o gafas, se rellenan con un color liso.
- Mantén la pestaña visible mientras trabaja. Si la ocultas, se pausa.
- **Completar relieve y textura** rellena con una forma y una piel **genéricas**: los huecos toman la
  forma de la cara promedio y el color de la piel de alrededor. No recupera lo que no se grabó.
  `rostro_mapa_metodos.png` muestra qué es medido y qué es relleno.
- El completado tarda alrededor de 1 minuto en un PC (54–57 s el relieve y 8–10 s la textura a
  2048 px). En un teléfono puede tardar 2 o 3 veces más; si se queda corto, desactiva la casilla.
- En el borde del contorno y en las esquinas del mentón el resultado puede quedar a 1–2 mm de lo
  medido, porque ahí la similitud no llega a 0,70 y manda el molde.

### Privacidad

El rostro es un **dato biométrico**. Un modelo 3D con textura permite reconocer a la persona: crea
solo el tuyo o el de quien te dio su **consentimiento explícito**, guárdalo con cuidado y bórralo
cuando no lo necesites. Nada se envía ni se guarda: los archivos viven en la memoria de la pestaña
hasta que los descargas.

### Pruebas automáticas

Abre `pruebas-3d.html` y pulsa **Ejecutar pruebas**. Comprueba el motor con una cara artificial de
forma conocida, también fusionando dos videos que muestran lados distintos. En la misma página puedes elegir tu `salida_3d.zip` para verificar que el GLB es
válido, que las imágenes tienen una resolución correcta y que el informe está completo.

Para el completado, abre `pruebas-completado.html`:

- **Herramientas** (9 pruebas): Delaunay, Cholesky por bloques, difusión armónica, punto más
  cercano, Umeyama, plano de simetría (lo encuentra y rechaza una cara muy asimétrica), partido de
  aristas, distancia al píxel conocido y Telea.
- **Casos sintéticos** (9): normal, normales invertidas, ojos y boca abiertos, zona dañada con ruido,
  sin UV ni textura y muy degradada. Cada uno comprueba los criterios de la tarea: anclaje ≥ 70 %,
  distancia en zonas ancladas (media ≤ 0,5 mm, p95 ≤ 1 mm), error en huecos y zona dañada ≤ 1,5 mm,
  nada fuera del contorno, disco válido, color ≤ 3/255, costuras ≤ 1,5 × el gradiente interior,
  sin espejo ni giro, parche ≤ 5/255 y tiempos.
- **Casos de simetría** (7, 8 y 9): falta la mejilla izquierda; falta y además la derecha tiene un
  bulto de 2 mm que la izquierda no tiene; y la mejilla está pero «estimada» (hundida 4 mm, confianza
  baja y color liso tapado). Comprueban el plano (≤ 2° y ≤ 1 mm), el error en la mejilla frente a la
  forma verdadera, que sea menor que rellenando solo con el molde, el color frente al patrón verdadero
  (≤ 6/255, con un tinte distinto en cada lado) y las costuras.

Dos cosas de las pruebas que conviene saber:

- La cara sintética tiene **globos oculares** (un relieve de 7 mm bajo los ojos abiertos). Al
  principio tenía un hoyo de 1 cm en su lugar y el error en los ojos abiertos era de unos 5 mm: ningún
  relleno lo podía recuperar (con relleno armónico salía 4,8 mm; con biarmónico, 4,1 mm). Con los
  globos oculares, más parecido a una cara real, el error es de 1,1 mm.
- La textura sintética tiene poros (ruido de ±7 en luminancia). Sobre un color perfectamente liso,
  el relleno de Telea deja una rugosidad de ±1/255 (la misma que `cv2.inpaint`), que en la frontera
  daba una relación de costura de 1,86 aunque no hubiera ningún salto de color.

## Recorte y stickers

Página aparte (`recorte.html`) que recorta a una persona de una foto o de un fotograma de video y
crea un sticker para WhatsApp. Igual que el resto de la app, todo ocurre en el dispositivo.

### Cómo se usa

1. Elige una foto, o un video y el fotograma que quieras («Usar este fotograma»).
2. Confirma que es tu imagen o la de alguien que dio su consentimiento y pulsa **Recortar**.
3. Elige qué recortar: **Persona entera** (con ropa y accesorios), **Cabeza** (cara, pelo, gafas,
   gorra…) o **Solo la cara**. Cambiar de opción no vuelve a pasar el modelo: tarda menos de 1 s.
4. Elige el estilo: borde blanco de 8 px y sombra suave (los dos activados por defecto).
5. Descarga `sticker.webp` (para WhatsApp), `sticker.png` o `recorte.png` (el recorte a tamaño
   original, sin borde ni sombra). El `recorte.png` de «Cabeza» o «Solo la cara» sirve como imagen de
   FaceOverlay.

### Cómo funciona

1. **Modelo.** Usa *Selfie Multiclass* de MediaPipe (`ImageSegmenter`, 256×256, float32, licencia
   Apache 2.0). Da, para cada píxel, la probabilidad de 6 clases: fondo, pelo, piel del cuerpo, piel de
   la cara, ropa y accesorios. Corre en la GPU si se puede y, si no, en la CPU, dentro de un Web
   Worker. La primera vez carga 16 MB; después queda guardado para usarlo sin conexión.
2. **Qué se recorta.** Persona = todas las clases menos el fondo; Cabeza = pelo + piel de la cara +
   accesorios; Cara = solo la piel de la cara.
3. **Manchas sueltas.** Se queda la zona más grande, las que miden al menos el 15 % de ella (otra
   persona) y las pequeñas que están muy cerca (una mano separada por un hueco). El resto se quita.
4. **Borde.** La máscara del modelo es de 256 px y, ampliada, queda borrosa. Un filtro guiado la ajusta
   a los contornos reales de la foto (radio ≈ 1/100 del lado mayor), y los colores del fondo que se
   cuelan en el borde se reemplazan por los de la persona.
5. **Sticker.** El recorte se escala para ocupar 464 px dentro de un lienzo de 512×512 (24 px de
   margen). El borde blanco se dibuja con una transformada de distancia exacta y la sombra es un
   desenfoque desplazado 4 px hacia abajo.
6. **WebP ≤ 100 KB.** Se prueba la calidad 92 % y se baja de a poco hasta que pese 100 KB o menos.
   Safari no sabe crear WebP: en ese caso la página lo avisa y ofrece el PNG.

Requisitos de WhatsApp aplicados (según el repositorio oficial `WhatsApp/stickers`): 512×512 exactos,
fondo transparente, WebP de 100 KB como máximo y el borde blanco de 8 px que recomiendan.

### Resultados medidos

Con 9 imágenes artificiales de un busto con forma conocida (fondo liso, con objetos y de colores
parecidos), en un PC con GPU:

| | Coincidencia (IoU) | Error medio del borde |
|---|---|---|
| Máscara del modelo, sin tocar | 0,92 | 19 px |
| Con manchas quitadas y borde afinado | 0,94 | 5,4 px |

Una foto de 1200 px tarda unos 0,9 s en total. **No se ha probado con fotos reales de personas ni en
un teléfono**: los números de arriba son orientativos.

### Limitaciones

- Está hecho para personas: no recorta animales ni objetos.
- El pelo suelto, los fondos de colores parecidos a la piel o la ropa y la poca luz empeoran el borde.
  A veces se cuela un trozo de fondo junto al cuerpo.
- Google publica que el modelo acierta menos con los tonos de piel más oscuros (68 % de IoU en los
  tonos 9–10 de la escala Monk, frente a 77 % de media).
- Si la parte elegida ocupa poco en la foto, se amplía y el sticker sale borroso (la página lo avisa).
- No hace paquetes de stickers ni el icono de 96×96: eso se hace en una app de stickers.

### Pruebas automáticas

Abre `pruebas-recorte.html` y pulsa **Ejecutar pruebas**. Comprueba la huella del modelo, que el
recortador arranca, que una imagen sin personas no da recorte, el afinado del borde, el quitado de
manchas, el grosor del borde blanco, la sombra, el margen y el tamaño del WebP.

## Licencias de terceros

- **MediaPipe Tasks Vision** y los modelos **Face Landmarker** y **Selfie Multiclass**: Apache License
  2.0 (`vendor/mediapipe/LICENSE` y `vendor/mediapipe/NOTICE`).
- **mp4-muxer**: MIT (`vendor/mp4-muxer/LICENSE`).

## Pruebas

La lista de comprobaciones está en [PRUEBAS.md](PRUEBAS.md).
