/**
 * Offline shell is installed as one version and never rewritten by a page
 * or a routine fetch. Data Cache Storage is written only by the page
 * after validation; the worker can serve saved entries but never save
 * an unvalidated HTTP 200. Other origins pass through untouched.
 */
// Keep in sync with the cache constants in logic.js (a test asserts
// this; a classic service worker cannot import the ES module).
const CACHE_PREFIX = "safety-kit-jp-";
// Every changed shell needs a new version. An older worker may still
// be serving the cache for its own version during install.
const SHELL_CACHE = "safety-kit-jp-shell-v101";
const DATA_CACHE = "safety-kit-jp-data-v1";

const SHELL_FILES = [
  "./",
  "index.html",
  "about.html",
  "app.js",
  "logic.js",
  "style.css",
  "basemap.js", // full-pwa only
  "basemap-ui.js", // full-pwa only
  "basemap.css", // full-pwa only
  "vendor/leaflet-1.9.4/leaflet.js", // full-pwa only
  "vendor/leaflet-1.9.4/leaflet.css", // full-pwa only
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
];

/**
 * Strict JSON parsing: JSON.parse keeps the LAST value of a
 * duplicated object key, so a second retrievedAt / rowFormatVersion
 * / status could conceal the first. Ambiguous documents fail
 * closed, mirroring parseJsonStrict in @safety-kit-jp/core (this
 * module is dependency-free, so the check is duplicated here and
 * in service-worker.js; keep the three in sync). Keys compare
 * after escape decoding; sibling objects may reuse a key.
 */
function parseJsonStrict(text) {
  if (typeof text !== "string") throw new TypeError("JSON input must be a string");
  const value = JSON.parse(text);

  // Syntax is already checked by JSON.parse. Track object key sets and
  // array frames without recursion; a string before a colon is a key.
  const containers = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") containers.push(new Set());
    else if (ch === "[") containers.push(null);
    else if (ch === "}" || ch === "]") containers.pop();
    else if (ch === '"') {
      const start = i++;
      while (text[i] !== '"') {
        if (text[i] === "\\") i++;
        i++;
      }
      const keys = containers[containers.length - 1];
      if (!keys) continue;
      let next = i + 1;
      while (next < text.length && " \t\r\n".includes(text[next])) next++;
      if (text[next] !== ":") continue;
      const key = JSON.parse(text.slice(start, i + 1));
      // Never echo keys from upstream content.
      if (keys.has(key)) throw new SyntaxError("duplicate JSON object key");
      keys.add(key);
      i = next;
    }
  }
  return value;
}

const scope = self.registration.scope;
const SHELL_URLS = SHELL_FILES.map((file) => new URL(file, scope).href);

// The largest shipped shell file (logic.js) is well under 1MiB, so
// this leaves ample headroom while bounding what a compromised or
// misconfigured host can make install buffer or store. Exceeding the
// cap fails the install; the previous shell stays untouched.
const MAX_SHELL_FILE_BYTES = 4 * 1024 * 1024;

// Mirror the page-side saved-data bounds in logic.js
// (MAX_MANIFEST_BYTES / MAX_PET_STATUS_BYTES / MAX_PREFECTURE_BYTES):
// a saved entry the page would refuse for size is a miss here too.
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_PET_STATUS_BYTES = 4 * 1024 * 1024;
const MAX_DATA_FILE_BYTES = 16 * 1024 * 1024;

// Fire-and-forget: cleanup that never settles must not keep the
// refusal itself from reaching the caller.
function cancelUnreadBody(response) {
  try {
    void Promise.resolve(response.body?.cancel()).catch(() => undefined);
  } catch {
    // The refusal stands whatever the body object does.
  }
}

/**
 * Consume the original stream once, without an unread tee branch.
 * A declared Content-Length over the cap is refused before reading;
 * the streamed count is authoritative. Cache writers store the
 * validated bytes, not the original response.
 */
async function readBoundedBytes(response, pathname, maxBytes, invalid, tooLarge) {
  let declared;
  try {
    declared = Number(response.headers?.get?.("content-length"));
  } catch {
    cancelUnreadBody(response);
    throw new Error(invalid + pathname);
  }
  if (Number.isFinite(declared) && declared > maxBytes) {
    cancelUnreadBody(response);
    throw new Error(tooLarge + pathname);
  }
  let reader;
  try {
    if (response.body === null) return new Uint8Array(0);
    reader = response.body.getReader();
  } catch {
    cancelUnreadBody(response);
    throw new Error(invalid + pathname);
  }
  const chunks = [];
  let total = 0;
  let eof = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { eof = true; break; }
      // Cross-realm safe Uint8Array check (a plain instanceof would
      // reject byte chunks from another realm).
      if (Object.prototype.toString.call(value) !== "[object Uint8Array]") {
        throw new Error(invalid + pathname);
      }
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(tooLarge + pathname);
      }
      chunks.push(value);
    }
  } finally {
    if (!eof) {
      try {
        void Promise.resolve(reader.cancel()).catch(() => undefined);
      } catch { /* best effort */ }
    }
    try { reader.releaseLock(); } catch { /* best effort */ }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function readBoundedShellBytes(response, pathname) {
  return readBoundedBytes(response, pathname, MAX_SHELL_FILE_BYTES,
    "Invalid app shell body: ", "App shell file too large: ");
}

function responseFromBytes(response, bytes) {
  const headers = new Headers(response.headers);
  // Keep end-to-end policy (e.g. CSP and Referrer-Policy) and cache
  // selectors (Vary) for both stored and cache-miss shell responses.
  // The Fetch stream already yielded decoded bytes. Do not advertise
  // wire framing or digests of the original response bytes.
  const connectionOptions = (headers.get("Connection") ?? "").split(",");
  for (const option of connectionOptions) {
    const name = option.trim();
    if (/^[!#$%&'*+.^_\`|~0-9A-Za-z-]+$/.test(name)) headers.delete(name);
  }
  for (const name of [
    "Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization",
    "Proxy-Connection", "TE", "Trailer", "Transfer-Encoding", "Upgrade",
    "Content-Encoding", "Content-Length", "Content-Range", "Content-MD5",
    "Content-Digest", "Repr-Digest", "Digest",
  ]) headers.delete(name);
  return new Response(bytes, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * The structural body checks shared by install and saved-shell
 * serving detect empty files and the format problems below. They
 * do not verify arbitrary content changes or deployment identity.
 * Only the worker writes these shell entries, from responses whose
 * headers install already validated.
 */
function validateShellBody(pathname, bytes) {
  if (bytes.byteLength === 0) {
    throw new Error("Invalid app shell body: " + pathname);
  }
  if (pathname.endsWith(".js") || pathname.endsWith(".css")) {
    const body = new TextDecoder().decode(bytes).trimStart();
    if (!body || body.startsWith("<")) throw new Error("Invalid app shell body: " + pathname);
  } else if (pathname.endsWith(".webmanifest")) {
    let manifest;
    try {
      manifest = parseJsonStrict(new TextDecoder().decode(bytes));
    } catch {
      throw new Error("Invalid app manifest: " + pathname);
    }
    if (!manifest || typeof manifest.start_url !== "string") {
      throw new Error("Invalid app manifest: " + pathname);
    }
  } else if (!pathname.endsWith(".svg") && !pathname.endsWith(".png")) {
    const html = new TextDecoder().decode(bytes);
    // Our own entry point has a search control and loads the app module;
    // the details page has its own heading and a link back, and no script.
    // An HTTP-200 hosting error page must not activate a new shell,
    // and a saved copy replaced by one must not be served either.
    if (pathname.endsWith("/about.html")) {
      if (!/<h1\s[^>]*\bid=["']about-heading["']/i.test(html) ||
          !/<a\s[^>]*\bhref=["'](?:\.\/)?index\.html["']/i.test(html)) {
        throw new Error("Invalid app details page: " + pathname);
      }
    } else if (!/<button\s[^>]*\bid=["']search["']/i.test(html) ||
        !/<script\s[^>]*\btype=["']module["'][^>]*\bsrc=["'](?:\.\/)?app\.js["']/i.test(html)) {
      throw new Error("Invalid app entry page: " + pathname);
    }
  }
}

// The Content-Type install accepts for each shell file. A saved
// entry can only exist if install stored it, so serving requires
// the same type: a plausible body under a wrong or missing type
// (e.g. a hosting error page's text/html on app.js) is a miss.
// Mirror expectedShellMime in logic.js.
function expectedShellMime(pathname) {
  return pathname.endsWith(".js") ? /^(?:text|application)\/(?:java|ecma)script$/
    : pathname.endsWith(".css") ? /^text\/css$/
    : pathname.endsWith(".webmanifest") ? /^application\/(?:manifest\+json|json)$/
    : pathname.endsWith(".svg") ? /^image\/svg\+xml$/
    : pathname.endsWith(".png") ? /^image\/png$/
    : /^text\/html$/;
}

function hasExpectedShellMime(response, pathname) {
  let contentType;
  try {
    contentType = response.headers?.get?.("content-type");
  } catch {
    return false;
  }
  const mime = typeof contentType === "string"
    ? contentType.split(";")[0].trim().toLowerCase() : "";
  return expectedShellMime(pathname).test(mime);
}

/** Check before storing any part of the new version. */
async function readShell(url) {
  const response = await fetch(url, { cache: "no-store", redirect: "error" });
  const pathname = new URL(url).pathname;
  if (response.status !== 200 || response.ok !== true || response.redirected ||
      response.type !== "basic" || !hasExpectedShellMime(response, pathname)) {
    cancelUnreadBody(response);
    throw new Error("Invalid app shell response: " + pathname);
  }
  const bytes = await readBoundedShellBytes(response, pathname);
  validateShellBody(pathname, bytes);
  return responseFromBytes(response, bytes);
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    // A same-name cache may belong to the active worker (or be left
    // after a hard interruption). Ownership is unknown in both cases.
    const refuseCollision = async () => {
      if (await caches.has(SHELL_CACHE)) {
        throw new Error("App shell cache already exists; use a new shell version");
      }
    };
    await refuseCollision();
    const responses = await Promise.all(SHELL_URLS.map(readShell));
    await refuseCollision();
    const cache = await caches.open(SHELL_CACHE);
    try {
      for (let i = 0; i < SHELL_URLS.length; i++) {
        await cache.put(SHELL_URLS[i], responses[i]);
      }
      await self.skipWaiting();
    } catch (error) {
      // Delete only this install's candidate. Even if cleanup fails,
      // the old worker never reads this distinct version's cache.
      await caches.delete(SHELL_CACHE).catch(() => undefined);
      throw error;
    }
  })());
});

// Preserve newer saved data left by a rollback, but clean up
// noncurrent shells as before. A retained shell with the same
// name would block reinstall on re-upgrade. Mirror
// isNewerOwnDataCacheName in logic.js.
function isNewerOwnDataCacheName(name) {
  const match = /^safety-kit-jp-data-v(\d+)$/.exec(name);
  if (!match) return false;
  return Number(match[1]) > Number(/-v(\d+)$/.exec(DATA_CACHE)[1]);
}

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    // Stale-cache cleanup is best effort: a storage failure here
    // must not block activation or clients.claim(), and must never
    // widen into deleting the current shell or saved data. Leftover
    // stale caches are retried on the next activation.
    try {
      const keys = await caches.keys();
      await Promise.all(
        keys
          // Only this app's own stale caches. Never delete other
          // apps' caches that share this origin, nor a newer
          // version's saved-data cache left by a rollback.
          .filter(
            (key) =>
              key.startsWith(CACHE_PREFIX) &&
              key !== SHELL_CACHE &&
              key !== DATA_CACHE &&
              !isNewerOwnDataCacheName(key),
          )
          .map((key) => caches.delete(key).catch(() => undefined)),
      );
    } catch { /* cleanup deferred; activation continues */ }
    await self.clients.claim();
  })());
});

/**
 * A cache read can fail when storage is corrupted or was evicted
 * mid-flight. That is a miss, not a verdict: online loading falls
 * back to the network, and offline the original network error is
 * what reaches the caller. Nothing is written or deleted here, so
 * a failed read never destroys entries that are actually saved,
 * and unvalidated network data is still never stored by the worker.
 */
async function matchSaved(request, cacheName) {
  try {
    return await caches.match(request, { cacheName });
  } catch {
    return undefined;
  }
}

/**
 * A cache hit whose body cannot be read to the end (storage
 * corruption or eviction mid-read) is a miss, not a shell: serving
 * it would hand the page a stream that fails partway, with no
 * chance to fall back. Read the saved bytes fully (bounded, like
 * install) before responding; on any read failure, fetch and
 * validate from the network instead. The saved entry is left in
 * place and nothing is written, so a transient read failure does
 * not destroy the offline shell, and offline the network error --
 * not the corrupted body -- is what reaches the caller.
 */
async function serveShell(url) {
  const cached = await matchSaved(url, SHELL_CACHE);
  if (cached) {
    try {
      // Install only ever stores a 200, non-redirected, same-origin
      // response. A saved entry whose provenance no longer matches
      // (e.g. a 500 with a plausible body) is a miss, not a shell:
      // serving it would block online recovery, and synthesizing a
      // response from its bytes would erase the redirect/status
      // evidence. The entry is left in place.
      // Mirror isUsableSavedShellResponse in logic.js.
      const pathname = new URL(url).pathname;
      if (cached.status !== 200 || cached.ok !== true ||
          cached.redirected !== false || !["basic", "default"].includes(cached.type) ||
          !hasExpectedShellMime(cached, pathname)) {
        cancelUnreadBody(cached);
        throw new Error("Invalid saved app shell response");
      }
      const bytes = await readBoundedShellBytes(cached, pathname);
      validateShellBody(pathname, bytes);
      return responseFromBytes(cached, bytes);
    } catch { /* unreadable or replaced saved shell: use the network */ }
  }
  return readShell(url);
}

/**
 * Same rule as the shell, for saved data: a cache hit whose body
 * cannot be read to the end (or exceeds the page-side bound) is a
 * miss, not data. Cache-first serving of a broken entry would block
 * online recovery too, since the network would never be tried.
 * Read the saved bytes fully before responding; on any failure the
 * caller falls back to the network, whose result the page still
 * validates itself. The saved entry is left in place and nothing
 * is written, so a transient read failure destroys nothing. If
 * the network also fails, the worker's respondWith promise rejects
 * with the network error; it never supplies the corrupt body.
 */
async function readSavedData(request, pathname) {
  const cached = await matchSaved(request, DATA_CACHE);
  if (!cached) return undefined;
  const maxBytes = pathname.endsWith("/manifest.json") ? MAX_MANIFEST_BYTES
    : pathname.endsWith("/pet-status.json") ? MAX_PET_STATUS_BYTES
    : MAX_DATA_FILE_BYTES;
  try {
    // A synthetic Response drops redirect and response-type metadata.
    // Do not turn an unverifiable cached response into ordinary data,
    // or a redirected 404 into evidence that v2 is absent.
    if (cached.redirected || !["basic", "cors", "default"].includes(cached.type)) {
      cancelUnreadBody(cached);
      return undefined;
    }
    // There is no stream to validate. Preserve a genuine bodyless
    // response without synthesizing an illegal body for 204/205/304.
    if (cached.body === null) return cached;
    const bytes = await readBoundedBytes(cached, pathname, maxBytes,
      "Invalid saved data body: ", "Saved data file too large: ");
    return responseFromBytes(cached, bytes);
  } catch {
    return undefined;
  }
}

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
      // Keep the existing overlay policy: network first, offline
      // fallback. An unreadable saved overlay is no fallback: the
      // original network error reaches the caller instead of a
      // stream that fails partway.
      event.respondWith(fetch(request).catch(async (error) => {
        const saved = await readSavedData(request, url.pathname);
        if (saved) return saved;
        throw error;
      }));
    } else {
      event.respondWith((async () =>
        (await readSavedData(request, url.pathname)) ?? fetch(request))());
    }
    return;
  }

  url.search = "";
  if (SHELL_URLS.includes(url.href)) {
    event.respondWith(serveShell(url.href));
  }
});
