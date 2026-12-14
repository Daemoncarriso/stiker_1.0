/**
 * FaceOverlay — sw.js (service worker)
 *
 * Guarda en caché todos los archivos de la app (incluidos el modelo y el WASM) para que
 * funcione sin conexión después de la primera visita. Solo atiende peticiones del propio
 * sitio: nunca contacta otros dominios ni guarda los archivos del usuario (los videos e
 * imágenes se leen como blob: y no pasan por aquí).
 *
 * Para publicar una versión nueva, cambia VERSION: el navegador descargará todo de nuevo
 * y la app ofrecerá el botón «Actualizar».
 */
const VERSION = '1.10.0';
// El nombre incluye la carpeta del sitio: en GitHub Pages varios proyectos comparten el mismo
// origen (usuario.github.io) y así cada copia de la app solo gestiona su propia caché.
const SCOPE = self.registration.scope;
const PREFIX = `faceoverlay|${SCOPE}|`;
const CACHE = PREFIX + VERSION;

// Rutas relativas a la ubicación de sw.js: funciona en https://usuario.github.io/faceoverlay/
// (index.html se guarda como './': algunos servidores redirigen /index.html a / y una
// respuesta redirigida no se puede usar para una navegación).
const ASSETS = [
  './',
  './styles.css',
  './app.js',
  './capcut.js',
  './analysis.js',
  './worker.js',
  './rostro3d.html',
  './rostro3d.js',
  './rostro3d-motor.js',
  './rostro3d-visor.js',
  './completado-malla.js',
  './completado-relieve.js',
  './completado-texturizado.js',
  './completado-simetria.js',
  './recorte.html',
  './recorte.js',
  './recorte-motor.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './vendor/mediapipe/vision_bundle.mjs',
  './vendor/mediapipe/wasm/vision_wasm_module_internal.js',
  './vendor/mediapipe/wasm/vision_wasm_module_internal.wasm',
  './vendor/mp4-muxer/mp4-muxer.mjs',
  './models/face_landmarker.task',
];
// Se guardan al usarlos por primera vez (ver install).
const OPTIONAL = ['./models/selfie_multiclass_256x256.tflite'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // cache: 'reload' evita copiar versiones antiguas desde la caché HTTP.
    await cache.addAll(ASSETS.map((url) => new Request(url, { cache: 'reload' })));
    // Los archivos grandes opcionales (el modelo de recorte, 16 MB) no se descargan al instalar:
    // se guardan la primera vez que se usan. Si una versión anterior ya los tenía, se copian.
    for (const url of OPTIONAL) {
      for (const key of await caches.keys()) {
        if (!key.startsWith(PREFIX) || key === CACHE) continue;
        const old = await (await caches.open(key)).match(url);
        if (old) { await cache.put(url, old); break; }
      }
    }
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((key) => key.startsWith(PREFIX) && key !== CACHE)
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // jamás se intercepta otro dominio
  if (!url.href.startsWith(SCOPE)) return;         // ni rutas de otros proyectos del mismo origen
  if (req.headers.has('range')) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(req, { ignoreSearch: true });
    if (cached) return cached;
    try {
      const resp = await fetch(req);
      if (resp.ok && resp.type === 'basic') cache.put(req, resp.clone());
      return resp;
    } catch (err) {
      if (req.mode === 'navigate') {
        const shell = await cache.match('./');
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
