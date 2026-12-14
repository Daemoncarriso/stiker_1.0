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
| 24 | **Fallo del decodificador** (Android) | Procesar un video del móvil (1080p o 4K) en Chrome para Android con otras apps abiertas. | Si el decodificador falla, la app reabre el video y sigue (en la consola: «Error del reproductor… reabriendo»). Si falla más de 3 veces, el mensaje incluye «Detalle técnico: fase · código · resolución». |
| 25 | **Reproducción interrumpida** (móvil) | Procesar en el móvil un video de 1 min o más. | No aparece «Proceso cancelado» si no se pulsó Cancelar. Si el navegador interrumpe la reproducción, la app la reanuda sola (en la consola: «Reproducción interrumpida (se reanudará)»). |
| 26 | **Velocidad adaptativa** | Procesar un video de 1 min o más y abrir la consola (F12). | En la fase 1 aparece «Velocidad de reproducción: ×1 → ×1.5 → …» y el número de cuadros recuperados. La fase 2 va siempre a ×1. El resultado no pierde cuadros y la imagen sigue la cara igual que antes. Anotar aquí los tiempos de cada fase. |
| 27 | **Lectura directa** | Paso 4 con un MP4 o MOV del móvil (H.264 o HEVC). | «Lectura del video: Directa (AVC1/HVC1…)». Tarda claramente menos que el mismo video en WebM («Reproduciendo el video»). El resultado se ve igual y conserva el audio. Anotar aquí los tiempos. |
| 28 | **Video vertical del móvil** | MP4 grabado en vertical (rotación en los metadatos). | La imagen sale derecha, no tumbada, y sigue la cara igual que en el resto de videos. |
| 29 | **Respaldo si falla la lectura directa** | (Desarrollo) abrir con `?decfail` en el entorno de pruebas. | El proceso termina con la reproducción y avisa: «La lectura directa del video falló en este dispositivo…». |
| 23 | **Oclusión breve** | Video en el que una mano tapa la cara menos de medio segundo. | La imagen no parpadea: el hueco se interpola. Si la tapa más tiempo, se oculta y vuelve a aparecer (puntos «Se pierde la cara» / «Aparece la cara»). |

### Rostro 3D

| # | Prueba | Pasos | Resultado esperado |
|---|---|---|---|
| R1 | **Pruebas automáticas** | Abrir `pruebas-3d.html` → Ejecutar pruebas. | «Las 11 pruebas pasan.» |
| R2 | **Video de 1 min girando la cabeza** | `rostro3d.html` → elegir el video → 2 confirmaciones → Reconstruir. | Modelo reconocible con ojos, nariz, boca y contorno en su sitio. Textura sin fondo ni ropa. `status: success`. |
| R3 | **Archivos** | Descargar `salida_3d.zip` y elegirlo en `pruebas-3d.html`. | «Las 6 pruebas pasan.» La última revisa los archivos `rostro_*` (o dice «no se pidió el completado»). |
| R4 | **Abrir en Blender** u otro visor GLB | Importar `face_mesh.glb`. | Se ve la cara con su textura, derecha y mirando al frente. |
| R5 | **Cabeza casi quieta** | Video mirando siempre al frente. | `partial`, con el aviso de cuántos grados gira la cabeza. |
| R6 | **Sin rostro / borroso / muy corto** | Un video de cada tipo. | Sin rostro: `failed`, con el motivo y el informe descargable. Borroso: `partial`, con aviso. Menos de 3 s: no se acepta. |
| R7 | **Cancelar** | Cancelar durante el análisis y durante el cálculo. | «Reconstrucción cancelada…» y se puede repetir enseguida. |
| R8 | **Sin conexión** | Modo avión tras una visita completa. | Funciona igual. |
| R9 | **Fusión de 2 videos** | Elegir dos videos distintos de la misma persona → 2 confirmaciones → Fusionar 2 videos en 3D. | `success`. Aparece la matriz de fusión y la columna «Fusión» no es menor que la de ningún video. |
| R10 | **Zona tapada en un solo video** | Un video con pelo sobre un ojo y otro sin él. | El ojo sale limpio en el modelo. |
| R11 | **Un video malo entre buenos** | Añadir uno sin rostro, uno dañado, uno de menos de 3 s y uno repetido. | El dañado, el corto y el repetido no se añaden, con el motivo. El que no tiene rostro se omite y el resultado es `partial`. |
| R12 | **Más de 4 videos** | Elegir 5. | Se añaden 4 y se avisa. |
| R14 | **Ver precisión** | Tras reconstruir con un video que muestra solo un lado, pulsar «Ver precisión». | El lado que no se ve sale rojo o amarillo, la leyenda da los porcentajes y nombra la zona menos medida. «Ver solo el relieve» y «Ver precisión» se apagan entre sí. |
| R15 | **Luz de piel** | Tras reconstruir, girar el modelo con el dedo. Abrir `face_mesh.glb` en otro visor (por ejemplo Blender). | Las cuencas de los ojos, las fosas nasales y la línea de los labios quedan más oscuras; la nariz y la frente tienen un brillo suave que se mueve al girar. El otro visor muestra las mismas sombras. |
| R13 | **Personas distintas** | Un video de cada persona. | Suele avisar de que las formas se diferencian. No es una comprobación de identidad. |
| R16 | **Pruebas del completado** | Abrir `pruebas-completado.html` → Ejecutar pruebas en las dos secciones. | «Las 9 pruebas pasan.» en las dos secciones. Con la pestaña oculta los tiempos pueden fallar: los casos van unas 2 veces más lentos. |
| R17 | **Completar relieve y textura** | Con la casilla activada (por defecto), reconstruir con un video. | En «Rostro completado» aparece «Sí · … % anclado». El selector «Rostro completado / Captura original» cambia el modelo sin mover la cámara ni la luz, también con «Ver solo el relieve» puesto. El ZIP trae los 6 archivos `rostro_*`. |
| R18 | **Completado: nariz y textura** | Tras R17, girar el modelo de perfil con «Ver solo el relieve» y comparar con la captura original. Abrir `rostro_mapa_metodos.png`. | La nariz del completado tiene la misma longitud que la original. La textura no tiene rombos ni manchas repetidas en las zonas azules del mapa. |
| R19 | **Completado desactivado** | Desmarcar la casilla y reconstruir. | El resultado es igual que en la versión 1.8.0: no hay selector ni archivos `rostro_*`. |
| R20 | **Completado en el teléfono** | R17 en un teléfono. | Termina sin error de memoria. Anotar el tiempo (en un PC tarda alrededor de 1 minuto más que sin completar). |
| R21 | **Simetría con un lado poco visto** | Grabar girando la cabeza solo hacia un lado (que la otra mejilla casi no se vea) y reconstruir con el completado. Abrir `rostro_mapa_metodos.png`. | La mejilla poco vista tiene la forma de la otra (no la de la cara promedio) y sin escalón en el borde. En el mapa hay zonas amarillas en esa mejilla. «Rostro completado» dice «… % con la otra mitad de tu cara». |
| R22 | **Simetría con un gesto** | Reconstruir con un video en el que se sonríe solo con un lado de la boca. | Si la cara sale muy asimétrica, aparece el aviso «No se usó la simetría: …» y el resultado es como en la versión 1.9.0. |

### Recorte y stickers

| # | Prueba | Pasos | Resultado esperado |
|---|---|---|---|
| S1 | **Pruebas automáticas** | Abrir `pruebas-recorte.html` → Ejecutar pruebas. | «Las 9 pruebas pasan.» |
| S2 | **Foto de una persona** | Elegir una foto de medio cuerpo → marcar el permiso → Recortar. | Sale la persona sobre cuadros grises, con borde blanco y sombra. El WebP pesa 100 KB o menos. |
| S3 | **Cabeza y cara** | En el resultado, cambiar a «Cabeza» y a «Solo la cara». | Cambia en menos de 1 s. «Cabeza» incluye el pelo; «Solo la cara», no. |
| S4 | **Fotograma de video** | Elegir un video, moverlo a otro instante → «Usar este fotograma» → Recortar. | Se recorta ese instante. |
| S5 | **Sin personas** | Una foto de un paisaje. | «No se encontró ninguna persona en la imagen…» |
| S6 | **WhatsApp** | Enviar `sticker.webp` a WhatsApp desde una app de stickers (o como archivo). | Se ve sin fondo, 512×512. |
| S7 | **Safari** | En el iPhone, recortar. | Aviso de que el navegador no crea WebP y descarga en PNG. |
| S8 | **Sin conexión** | Usar el recorte una vez, desconectar la red y recargar. | Vuelve a funcionar: el modelo quedó guardado. |
| S9 | **Cambiar de imagen** | Tras recortar, elegir otra foto. | El permiso se desmarca y hay que confirmarlo de nuevo. |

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
| 2026-12-11 | Chromium 156 (vista móvil 375×812) | 4, 24 (simulado) | Correcto | Versión 1.2.1. Se simuló un error del reproductor a mitad de la fase 1 y de la fase 2: se reabrió el video y terminó al 100 %. Con errores repetidos aparece el detalle técnico. La vista previa del paso 2 se libera durante el proceso y se restaura al terminar. |
| 2026-12-11 | Chromium 156 de escritorio | 4, 25 (simulado) | Correcto | Versión 1.2.2. Se hizo fallar con AbortError 1 de cada 4 play() (modo principal) y 1 de cada 3 (modo compatible): en ambos casos la reproducción se reanudó y el video terminó al 100 %. |
| 2026-12-11 | Chromium 156 de escritorio | 4, 22, 26 | Correcto | Versión 1.2.3. Análisis a 15 instantes/s: mismos 17 puntos críticos, 29–30 keyframes y desviación máx. 5,2–5,9 px (antes 31 y 5,9 px); los keyframes siguen alineados con la cara. Tiempo en este equipo: modo principal 22 s, igual que antes (fase 1 ≈ 10–11 s y fase 2 ≈ 10,5 s; al acelerar, el navegador perdía cuadros y recuperarlos costaba lo mismo que se ganaba). Modo compatible: 19 s (antes 23 s). |
| 2026-12-11 | Chromium 156 de escritorio | 4, 9, 20, 22, 27, 28, 29 | Correcto | Versión 1.3.0 (lectura directa). MP4 H.264 de 10 s: 11–12 s (antes 22 s), mismos 17 puntos críticos y 29 keyframes; 300 cuadros y AAC copiado; el cuadro de salida coincide en tiempo con el original (comparado con ffmpeg). MP4 de 1 min: 54 s. HEVC (hvc1): directa, 8 s. Vertical con rotación 90°: sale derecho, igual que ffmpeg. WebM: reproduciendo, 23 s. Fallo simulado del decodificador: terminó reproduciendo y avisó. Sin codificador H.264 (`?noenc`): análisis directo y grabación en tiempo real, 16 s. Video sin cara: correcto. |
| 2026-12-12 | Chromium 156 de escritorio (Windows 11) y vista móvil 375×812 | R1, R2, R3, R5, R6, R7, R8, 4 | Correcto | Versión 1.4.0 (Rostro 3D). Con una cabeza **sintética** de forma conocida en video: distancia mediana de 0,9 mm a la superficie real (1,9 mm una cara promedio sin ajustar; 95 % de los puntos a menos de 2,7 mm). Video de 1 min: 28 s. También con video vertical girado y sin Web Worker. La app principal da lo mismo que la 1.3.0 (17 puntos críticos, 29 keyframes, 12 s). |
| 2026-12-12 | Chromium 156 de escritorio (Windows 11) y vista móvil 375×812 | R1, R3, R7, R8, R9, R10, R11, R12, R13, 4 | Correcto | Versión 1.5.0 (fusión de videos). Cabeza **sintética** de forma conocida, distancia a la superficie real. Dos videos completos: mediana 0,48 mm y 95 % a menos de 1,74 mm (uno solo: 0,56 y 1,92), 26 s. Dos videos que muestran un lado cada uno: 95 % a menos de 2,58 mm (por separado: 3,19 y 2,98). En un par casi sin giro la fusión queda igual que el mejor video, no lo supera. Cuatro videos: 36 s. También sin Web Worker y sin conexión. |
| 2026-12-12 | Chromium 156 de escritorio (Windows 11) y vista móvil 375×812 | R1, R3, R8, R9, R14 | Correcto | Versión 1.6.0 (precisión y simetría). Error de los puntos por color: rojo 3–5 mm, amarillo 2,1–2,6 mm, verde 1,6–2,0 mm. Con un video que muestra un solo lado, el relleno por simetría bajó la distancia a la superficie de 1,66 a 1,55 mm (95 %: de 3,29 a 3,02 mm); con la cara entera o dos videos no cambia. Se probaron y descartaron la malla densa (el relieve entre los puntos de la cabeza de prueba es de 0,15 mm, por debajo del ruido) y la votación exigente (sin mejora). |
| 2026-12-12 | Chromium 156 de escritorio (Windows 11) | R1, R3, R15 (sin Blender) | Correcto | Versión 1.7.0 (sombras de contacto y brillo de la piel). La forma no cambia (dos videos: 0,84 mm; uno que muestra un solo lado: 1,57 mm) y el tiempo tampoco (15 s un video, 27 s dos). Las sombras tardan 0,2 s. El GLB pasa de unos 680 a 780 KB. Se probó también un molde con el mejor fotograma frontal (más peso y contornos ajustados al borde de la imagen) y se descartó: no bajó el error. |
| | Rostro 3D con videos de una persona real, en un teléfono | R2, R4, R9, R14, R15 | **Pendiente** | Tampoco se ha abierto el GLB en Blender; solo se comprobó su estructura. |
| 2026-12-13 | Chromium 156 de escritorio (Windows 11) y vista móvil 375×812 | S1, S2, S3, S4, S5, S8 (modelo guardado y copiado al actualizar), S9, 4 | Correcto | Versión 1.8.0 (Recorte y stickers). Con 9 bustos **sintéticos** de forma conocida: coincidencia 0,92 → 0,94 y error medio del borde 19 → 5,4 px tras quitar manchas y afinar. Una foto de 1200 px: 0,9 s; cambiar de parte, menos de 1 s. WebP de 21–29 KB con calidad 92 %. La app principal y Rostro 3D siguen arrancando su detector en el Web Worker. |
| | Recorte con fotos reales, en Chrome Android y Safari iOS, y el sticker en WhatsApp | S2, S6, S7 | **Pendiente** | |
| 2026-12-13 | Chromium 156 de escritorio (Windows 11) y vista móvil 375×812 | R1, R3, R16, R17, R18, R19 | Correcto | Versión 1.9.0 (completar relieve y textura). Herramientas 8/8 y casos sintéticos 6/6 (caso normal: anclaje 92 %, distancia en zonas ancladas 0,01 mm, color 1,37/255, costuras 1,48, parche 0,94/255; huecos de ojos y boca 1,12 mm; zona dañada 0,95 mm; relieve 34 s y textura a 2048 px 13 s). Con el video sintético de 1 min: completado en 65 s (relieve 56 s, textura 9 s), 98 % anclado, nariz igual de larga que la captura, parche 4,0/255; sin el completado, 30 s y el mismo resultado que la 1.8.0. Igual que los scripts de Python de referencia dentro del 1,5 % (anclaje, similitud, RMS, % de texeles por método) y Telea a 1,1/255 de `cv2.inpaint`. |
| | Completado en un teléfono y abierto en Blender | R17, R18, R20 | **Pendiente** | En un teléfono puede tardar 2 o 3 veces más. |
| 2026-12-13 | Chromium 156 de escritorio (Windows 11), con el panel del navegador oculto | R3, R16, R17 | Correcto salvo un tiempo | Versión 1.10.0 (simetría). Herramientas 9/9; casos 8/9: el caso 1 pasa todo menos el tiempo de la textura, 17 s frente a 15 s. Con el panel oculto todo va ~2,3 veces más lento: con y sin simetría en las mismas condiciones, la textura tardó 26–28 s en los dos casos. Mejilla que falta: 0,07 mm con el reflejo frente a 1,48 mm solo con el molde; con la cara asimétrica 2 mm, 0,53 frente a 1,47 mm; mejilla estimada, 0,09 frente a 1,51 mm. Video sintético: asimetría 0,39 %, 93 % anclado, textura 92 % medida, 4 % de la otra mitad, 2 % rellenada, 2 % piel copiada. Motor 11/11 y ZIP 6/6. |
| | Simetría con videos reales, en un teléfono | R20, R21, R22 | **Pendiente** | Medir el tiempo con la pestaña visible. |
