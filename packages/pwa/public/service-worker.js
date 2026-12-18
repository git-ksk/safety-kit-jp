/**
 * Offline shell is installed as one version and never rewritten by a page
 * or a routine fetch. Data Cache Storage is written only by the page
 * after validation; the worker can serve saved entries but never save
 * an unvalidated HTTP 200. Other origins pass through untouched.
 */
// Keep in sync with the cache constants in logic.js (a test asserts
// this; a classic service worker cannot import the ES module).
const CACHE_PREFIX = "safety-kit-jp-";
const SHELL_CACHE = "safety-kit-jp-shell-v48";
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

const scope = self.registration.scope;
const SHELL_URLS = SHELL_FILES.map((file) => new URL(file, scope).href);

/** Check before storing any part of the new version. */
async function readShell(url) {
  const response = await fetch(url, { cache: "no-store", redirect: "error" });
  const pathname = new URL(url).pathname;
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const expected = pathname.endsWith(".js") ? /^(?:text|application)\/(?:java|ecma)script$/
    : pathname.endsWith(".css") ? /^text\/css$/
    : pathname.endsWith(".webmanifest") ? /^application\/(?:manifest\+json|json)$/
    : pathname.endsWith(".svg") ? /^image\/svg\+xml$/
    : pathname.endsWith(".png") ? /^image\/png$/
    : /^text\/html$/;
  if (response.status !== 200 || response.type !== "basic" || !expected.test(mime ?? "")) {
    throw new Error("Invalid app shell response: " + pathname);
  }
  if (pathname.endsWith(".js") || pathname.endsWith(".css")) {
    const body = (await response.clone().text()).trimStart();
    if (!body || body.startsWith("<")) throw new Error("Invalid app shell body: " + pathname);
  } else if (expected.test("text/html")) {
    const html = await response.clone().text();
    // Our own entry point has a search control and loads the app module.
    // An HTTP-200 hosting error page must not activate a new shell.
    if (!/<button\s[^>]*\bid=["']search["']/i.test(html) ||
        !/<script\s[^>]*\btype=["']module["'][^>]*\bsrc=["'](?:\.\/)?app\.js["']/i.test(html)) {
      throw new Error("Invalid app entry page: " + pathname);
    }
  } else if (pathname.endsWith(".webmanifest")) {
    const manifest = await response.clone().json();
    if (!manifest || typeof manifest.start_url !== "string") {
      throw new Error("Invalid app manifest: " + pathname);
    }
  }
  return response;
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const responses = await Promise.all(SHELL_URLS.map(readShell));
    const cache = await caches.open(SHELL_CACHE);
    try {
      await Promise.all(SHELL_URLS.map((url, i) => cache.put(url, responses[i])));
    } catch (error) {
      // A partial new shell must not linger as if installed: remove
      // only this version's cache, keep the previous shell and data.
      await caches.delete(SHELL_CACHE).catch(() => {});
      throw error;
    }
    await self.skipWaiting();
  })());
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

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.href.startsWith(scope)) return;

  // Data files: legacy data/<file>.json and the v2 generation under
  // data/v2/<file>.json get identical treatment (served from the
  // data cache when saved, never written by the worker, never shell
  // assets). The pet overlay only exists at the legacy path.
  if (/\/data\/(?:v2\/)?[^/]+\.json$/.test(url.pathname)) {
    if (request.cache === "reload" || request.cache === "no-store") {
      event.respondWith(fetch(request));
      return;
    }
    if (/\/data\/pet-status\.json$/.test(url.pathname)) {
      // Keep the existing overlay policy: network first, offline fallback.
      event.respondWith(fetch(request).catch(async (error) => {
        const cached = await caches.match(request, { cacheName: DATA_CACHE });
        if (cached) return cached;
        throw error;
      }));
    } else {
      event.respondWith((async () =>
        (await caches.match(request, { cacheName: DATA_CACHE })) ?? fetch(request))());
    }
    return;
  }

  url.search = "";
  if (SHELL_URLS.includes(url.href)) {
    event.respondWith((async () =>
      (await caches.match(url.href, { cacheName: SHELL_CACHE })) ?? readShell(url.href))());
  }
});
