/**
 * safety-kit-jp offline PWA — service worker.
 *
 * Offline strategy:
 * - App shell (HTML/CSS/JS/manifest/icons) is precached on install, so
 *   the app itself opens with no network.
 * - Prefecture data JSON (~24MB for all 47) is NEVER precached. Each
 *   prefecture file is runtime-cached on first fetch (stale-while-
 *   revalidate): offline search works for prefectures the user actually
 *   loaded while online, and online visits refresh the cached copy.
 * - Only same-origin GET requests are handled; nothing is sent anywhere.
 */
const VERSION = "v1";
const SHELL_CACHE = `safety-kit-jp-shell-${VERSION}`;
// Keep in sync with DATA_CACHE in app.js (a test asserts this).
const DATA_CACHE = "safety-kit-jp-data-v1";

const SHELL_FILES = [
  "./",
  "index.html",
  "app.js",
  "logic.js",
  "style.css",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_FILES))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== SHELL_CACHE && key !== DATA_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

function isCacheable(response) {
  return response && response.status === 200 && response.type === "basic";
}

/** Return the cached copy immediately; refresh it in the background. */
function staleWhileRevalidate(event, cacheName) {
  return caches.open(cacheName).then(async (cache) => {
    const cached = await cache.match(event.request);
    const network = fetch(event.request)
      .then((response) => {
        if (isCacheable(response)) {
          event.waitUntil(cache.put(event.request, response.clone()));
        }
        return response;
      })
      .catch(() => cached);
    return cached ?? network;
  });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (/\/data\/[^/]+\.json$/.test(url.pathname)) {
    // Prefecture data + manifest: runtime cache only, never precached.
    event.respondWith(staleWhileRevalidate(event, DATA_CACHE));
    return;
  }
  if (request.mode === "navigate") {
    // App shell navigation: network first, cached shell when offline.
    event.respondWith(
      fetch(request).catch(() =>
        caches.match("index.html", { cacheName: SHELL_CACHE }),
      ),
    );
    return;
  }
  event.respondWith(staleWhileRevalidate(event, SHELL_CACHE));
});
