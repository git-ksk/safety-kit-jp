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
 *   The small pet-status overlay (data/pet-status.json) uses the same
 *   runtime data cache, so pet display also works offline once loaded.
 * - Only same-origin GET requests are handled. Cross-origin requests
 *   (the explicit, user-pressed CSIS address search and hazard tile
 *   fetches) pass through untouched: never cached, never stored.
 * - data/pet-status.json is network-first and NEVER written to the
 *   cache by this worker: the page validates the overlay (sourced
 *   records only) and only then stores it explicitly, so a corrupt
 *   200 response cannot overwrite the good on-device copy through
 *   stale-while-revalidate. Offline, the page-validated cached copy
 *   is served as-is.
 * - Cache cleanup is scoped to this app's own cache-name prefix
 *   ("safety-kit-jp-"): Cache Storage is shared per origin, and other
 *   apps on the same origin must never lose their caches to us.
 * - Explicit forced refresh: non-navigation requests with
 *   cache:"reload"/"no-store" (sent by the app's refresh button) bypass
 *   the caches and go to the network only. The page validates what it
 *   got and then writes Cache Storage itself, so a failed or corrupt
 *   refresh leaves the previously saved copy untouched and the failure
 *   is reported instead of silently serving stale data as "updated".
 */
// Keep in sync with the cache constants in logic.js (a test asserts
// this; a classic service worker cannot import the ES module).
const CACHE_PREFIX = "safety-kit-jp-";
const SHELL_CACHE = "safety-kit-jp-shell-v11";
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
            // Only this app's own stale caches. Never delete other
            // apps' caches that share this origin.
            .filter(
              (key) =>
                key.startsWith(CACHE_PREFIX) &&
                key !== SHELL_CACHE &&
                key !== DATA_CACHE,
            )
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

  if (
    request.mode !== "navigate" &&
    (request.cache === "reload" || request.cache === "no-store")
  ) {
    // Forced refresh (see header): network only, no cache read/write
    // here. A network failure rejects, so the page can report it and
    // keep its previously saved copy.
    event.respondWith(fetch(request));
    return;
  }
  if (/\/data\/pet-status\.json$/.test(url.pathname)) {
    // Validate-before-save (see header): network first, no cache
    // write here; offline falls back to the copy the page stored
    // after validation. No cached copy -> reject, so the page
    // reports the overlay as unavailable instead of inventing data.
    event.respondWith(
      fetch(request).catch(async (error) => {
        const cached = await caches.match(request, { cacheName: DATA_CACHE });
        if (cached) return cached;
        throw error;
      }),
    );
    return;
  }
  if (/\/data\/[^/]+\.json$/.test(url.pathname)) {
    // Prefecture data + manifest + pet-status overlay: runtime cache
    // only, never precached.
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
