// ClipVault service worker: the app opens instantly and works offline.
//  - Never touches API calls or other origins (your sync server), so data is always fresh.
//  - At install it downloads the whole app (the list is written into PRECACHE by scripts/precache.mjs at build time),
//    so the very first offline launch works too.
//  - Page loads: network first, falling back to the saved app shell when offline.
//  - A new version waits until the page says "go" (SKIP_WAITING), so the app is never swapped mid-use.
const VERSION = "__VERSION__";
const PRECACHE = /*__PRECACHE__*/["/"];
const CACHE = `clipvault-${VERSION}`;

self.addEventListener("install", (event) => {
  // Fetch with cache:"reload" so we never save an old copy from the browser's HTTP cache.
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE.map((u) => new Request(u, { cache: "reload" })))));
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("clipvault-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((res) => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put("/", copy)); } return res; })
        .catch(() => caches.match("/", { ignoreSearch: true })),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((hit) =>
      hit || fetch(request).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(request, copy)); }
        return res;
      }),
    ),
  );
});
