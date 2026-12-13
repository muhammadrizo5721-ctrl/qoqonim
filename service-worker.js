/* Qo'qonim service worker: app qobig'i keshlanadi, API/WS tarmoqda qoladi. */
const CACHE = "qoqonim-v1";
const CORE = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./data.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png",
];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE).then(cache => cache.addAll(CORE)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const fresh = await fetch(request);
    if (fresh.ok) cache.put(request, fresh.clone());
    return fresh;
  } catch (e) {
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
    throw e;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) {
    // Fon rejimda yangilab qo'yamiz (stale-while-revalidate)
    fetch(request).then(fresh => { if (fresh.ok) cache.put(request, fresh.clone()); }).catch(() => {});
    return cached;
  }
  const fresh = await fetch(request);
  if (fresh.ok) cache.put(request, fresh.clone());
  return fresh;
}

self.addEventListener("fetch", event => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // plitkalar/CDN — brauzer o'zi boshqaradi
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws")) return; // jonli API — faqat tarmoq

  if (request.mode === "navigate") {
    event.respondWith(networkFirst(request));
  } else if (url.pathname.endsWith("speed_limits.json")) {
    event.respondWith(cacheFirst(request));
  } else if (request.destination === "script" || request.destination === "style" || /\.(js|css)(\?.*)?$/.test(url.pathname)) {
    event.respondWith(networkFirst(request));
  } else {
    event.respondWith(cacheFirst(request));
  }
});
