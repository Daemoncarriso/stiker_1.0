# Lista de pruebas de FaceOverlay

Usa solo imágenes y videos **tuyos o de personas que dieron su consentimiento**.

Antes de empezar:

- Sirve la app por HTTPS o desde `localhost` (ver README).
- Abre DevTools → **Red** y marca «Conservar registro» (*Preserve log*).
- Ten a mano:
  - una imagen ya recortada de una cara frontal, en PNG con fondo transparente;
  - una imagen sin cara (una máscara o un dibujo) en PNG transparente;
  - una imagen JPG (sin transparencia);
  - un video de 10 s con una cara;
  - un video de ~5 min con una cara;
  - un video sin caras;
  - un video de más de 10 min;
  - (opcional) una **copia** de un proyecto de CapCut de escritorio con el video y la imagen.

## 1. Pruebas funcionales

| # | Prueba | Pasos | Resultado esperado |
|---|---|---|---|
| 1 | **Imagen sin cara** | Paso 1: elegir la máscara o el dibujo. | Se acepta sin recortar. Aviso «No se detectó una cara en la imagen: se centrará…». Siguiente se activa. |
| 2 | **Imagen recortada con cara** | Paso 1: elegir el PNG transparente. | Vista previa de la imagen tal cual, sobre fondo de cuadros. «Imagen lista. Se alineará… usando los ojos y la boca». No hay recorte automático. |
| 2b | **Imagen sin transparencia / vacía** | Paso 1: elegir el JPG; después, un PNG totalmente transparente. | JPG: aviso «La imagen no tiene transparencia…». PNG vacío: error «La imagen es transparente por completo…». |
| 3 | **Video de más de 10 min** | Paso 2: elegir el video largo. | Se rechaza: «El video dura X. El máximo permitido es de 10 minutos…». No se puede continuar. |
| 4 | **Video de 10 s** | Pasos 2 → 3 (marcar los 4 consentimientos) → 4 → Procesar. | La barra muestra %, cuadro actual y tiempo restante. Al terminar: vista previa, MP4 de 1280×720 a 30 fps con el audio original, «Rostro superpuesto ≈100 % de los cuadros» y descarga `faceoverlay_AI_[fecha].mp4`. |
| 5 | **Calidad del resultado** | Reproducir el archivo descargado. | La imagen sigue la posición, el tamaño y el giro de la cara sin saltos, con su propia transparencia. Los dibujos conservan sus colores. Franjas negras si el video no es 16:9. Marca «Editado con IA» (si no se desmarcó). Audio sincronizado. |
| 6 | **Video de 5 min** | Igual que la 4. | Termina sin errores de memoria. La pestaña no crece sin control (Administrador de tareas del navegador). El ETA es razonable y el archivo dura lo mismo que el original. |
| 7 | **Video sin rostro** | Procesar el video sin caras. | Termina con el aviso «No se detectó ningún rostro en el video…» y «0 % de los cuadros». El video queda como el original (más la marca, si está activada). |
| 8 | **Cancelar** | Pulsar **Cancelar** a mitad del proceso. | «Procesamiento cancelado…». Se puede volver a procesar enseguida sin recargar. |
| 9 | **Formatos** | Repetir la 4 con un WebM y con un MOV. | MOV con AAC: «AAC original». WebM: «AAC recodificado» (o modo compatible si el navegador no puede codificar audio). |
| 10 | **Cambiar de pestaña** | Durante el proceso, cambiar de pestaña 10 s y volver. | El trabajo se pausa y continúa. El resultado no se salta cuadros. |
| 11 | **Sin conexión** | Tras una visita completa (pie de página: «Lista para usarse sin conexión»), activar el modo avión o apagar el servidor y recargar. | La app carga, el detector queda «listo» y se puede procesar un video. |
| 12 | **Instalación PWA** | Menú del navegador → Instalar / Añadir a pantalla de inicio. | Se instala con su icono y se abre en ventana propia (standalone). |
| 13 | **Actualización** | Cambiar `VERSION` en `sw.js`, publicar y recargar la app abierta. | Aparece «Hay una nueva versión…» con el botón Actualizar. |
| 14 | **Compartir** (móvil) | En el paso 5, pulsar «Compartir o guardar en el dispositivo». | Se abre la hoja para compartir del sistema con el video. |
| 15 | **Keyframes JSON** | Paso 5 → «Descargar keyframes (JSON)». Cambiar el ajuste de escala y la inversión del giro y volver a descargar. | Archivo `faceoverlay_keyframes_[fecha].json` con `common_keyframes` (PositionX/Y, ScaleX/Y, Rotation, Alpha). Los ajustes se reflejan en `settings` y en los valores. |
| 16 | **Proyecto cifrado o no válido** | Elegir un archivo que no sea JSON y luego un JSON cualquiera. | «No se pudo leer el archivo como JSON… cifrado…» / «…no parece un proyecto de CapCut». |
| 17 | **Inserción en CapCut** (copia del proyecto) | Elegir `draft_content.json`, revisar los clips propuestos, insertar, sustituir el archivo con CapCut cerrado y abrir el proyecto. | CapCut abre el proyecto. La imagen sigue la cara. Si queda grande o pequeña, ajustar la escala; si gira al revés, invertir el giro. Anotar aquí el factor de escala que funcione. |
| 18 | **Video sin cara → keyframes** | Procesar el video sin caras. | «No se detectó la cara en el video: no hay keyframes». Los botones de keyframes quedan desactivados y no aparece el panel de análisis. |
| 19 | **Análisis en dos fases** | Procesar el video de 10 s. | La barra indica «Fase 1 de 2: analizando el movimiento» (la vista previa muestra los puntos de los ojos y la boca) y después «Fase 2 de 2: generando el video». |
| 20 | **Informe del análisis** | Paso 5 → «Análisis del movimiento». | Gráfica con la curva de movimiento, puntos críticos de colores y marcas de keyframes (más juntas donde la cara cambia de dirección o gira). Resumen con keyframes/s y desviación máxima. Al tocar un punto crítico de la lista, el video salta a ese instante. |
| 21 | **Niveles de detalle** | Procesar el mismo video con *Suave y natural*, *Equilibrado* y *Máxima precisión*. | El número de keyframes crece y la desviación máxima baja en ese orden. En *Suave* la imagen no tiembla aunque la cara esté quieta. |
| 22 | **Keyframes = video** | Aplicar los keyframes descargados sobre el video original (en CapCut, o con la imagen semitransparente). | La imagen queda en la misma posición que en el video generado, también en los cambios de dirección. |
| 23 | **Oclusión breve** | Video en el que una mano tapa la cara menos de medio segundo. | La imagen no parpadea: el hueco se interpola. Si la tapa más tiempo, se oculta y vuelve a aparecer (puntos «Se pierde la cara» / «Aparece la cara»). |

## 2. Privacidad (obligatoria en cada navegador)

| # | Prueba | Resultado esperado |
|---|---|---|
| P1 | **Red sin dominios externos.** Con DevTools → Red abierto, recargar y procesar un video completo. Filtrar por dominio. | Solo hay peticiones al propio sitio y a `blob:`/`data:`. Ninguna a CDN, Google, analítica ni otro dominio. |
| P2 | **Telemetría de MediaPipe bloqueada.** Esperar más de 60 s con la app abierta y revisar la consola. | Aparece una vez `[FaceOverlay] Conexión externa bloqueada: https://odml.pa.googleapis.com/v1/log` y en la pestaña Red no hay ninguna petición a ese dominio. |
| P3 | **Sin almacenamiento de archivos.** DevTools → Aplicación: Cookies, Local Storage, IndexedDB. | Vacíos. En Cache Storage solo están los archivos de la app (ningún video ni foto). |
| P4 | **CSP activa.** En la consola, ejecutar `fetch('https://example.com')`. | Falla (bloqueado por la CSP o por el bloqueo de red). |

## 3. Navegadores y dispositivos

Repite al menos las pruebas 1, 2, 4, 5, 7, 8, 15 y P1 en cada uno:

| Navegador | Modo esperado | Observaciones |
|---|---|---|
| **Chrome (Windows/macOS/Linux)** | Principal (WebCodecs, MP4) | Detector «GPU · Web Worker». |
| **Edge (Windows)** | Principal (WebCodecs, MP4) | |
| **Chrome Android** | Principal (WebCodecs, MP4) | Probar con un video grabado con la cámara del teléfono. Comprobar que la pantalla no se apaga (Wake Lock). |
| **Safari iOS / iPadOS** | Principal si el sistema tiene WebCodecs; si no, compatible | Probar un video de la cámara (HEVC o «Más compatible»). En modo compatible, no bloquear el teléfono durante el proceso. Probar Compartir → Guardar video. |
| **Firefox (opcional)** | Según soporte de WebCodecs; si no, compatible | |

## 4. Registro de resultados

| Fecha | Navegador / dispositivo | Pruebas | Resultado | Notas |
|---|---|---|---|---|
| 2026-12-11 | Chromium 156 de escritorio (Windows 11, navegador integrado de desarrollo) | 1, 2, 3, 4, 5, 7, 8, 9 (MP4/WebM/MOV), 11, P1, P2 | Correcto | Versión 1.0.0. Videos de prueba de 10 s. ffprobe: H.264 1280×720 30 fps, 300 cuadros; el audio AAC copiado es idéntico al original (MD5). También se probó el modo compatible (sin WebCodecs) y el detector en el hilo principal (sin OffscreenCanvas). |
| 2026-12-11 | Chromium 156 de escritorio (Windows 11) | 1, 2, 2b, 4, 5, 7, 11, 15, 16, 18 | Correcto | Versión 1.1.0 (sin recorte, keyframes). Los keyframes, aplicados con el modelo de lienzo de CapCut, colocan la imagen semitransparente sin desdoblar ojos ni boca. La inserción se probó con un `draft_content.json` **sintético** (lienzo 16:9, video 4:3 recortado 2 s, imagen desde 1 s). |
| 2026-12-11 | Chromium 156 de escritorio (Windows 11) | 4, 7, 15, 18, 19, 20, 21 (Equilibrado y Máxima precisión), 22 | Correcto | Versión 1.2.0 (análisis previo). Video de prueba de 10 s con la cara oscilando: 17 puntos críticos (9 cambios de dirección, 4 de inclinación); 31 keyframes en *Equilibrado* (desviación máx. 5,9 px) y 47 en *Máxima precisión* (3 px). Modo principal: 22 s en total. Modo compatible (`?nowc`): correcto. Recorte de los keyframes al inicio y al final de un segmento: pose interpolada exacta. |
| | CapCut escritorio (proyecto real) | 17 | **Pendiente** | Verifica la escala 1 y el sentido del giro. |
| | Chrome Android | | Pendiente | |
| | Safari iOS | | Pendiente | |
| | Edge escritorio | | Pendiente | |
| | Video de 5 min | | Pendiente | |
