import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import {
  DATA_CACHE, SHELL_CACHE, SHELL_FILES, describeAppShellStorage, readAppShellStorage,
} from "../public/logic.js";

const source = readFileSync(new URL("../public/service-worker.js", import.meta.url), "utf8");
const scope = "https://example.invalid/safety-kit-jp/pwa/";
const absolute = (path) => new URL(path, scope).href;

function boot(fetch, {
  storage = new Map(), worker = source, failPut = null, failDelete = null,
  failKeys = false, failSkip = false, failMatch = false, failOpen = false,
  failHas = false, matchResponse = (saved) => saved.clone(),
} = {}) {
  const handlers = new Map(), writes = [];
  let skipped = 0, claimed = 0;
  const entries = (name) => {
    if (!storage.has(name)) storage.set(name, new Map());
    return storage.get(name);
  };
  const key = (request) => typeof request === "string" ? request : request.url;
  runInNewContext(worker, {
    URL, fetch, Headers, Response, TextDecoder,
    self: {
      location: { origin: new URL(scope).origin },
      registration: { scope },
      addEventListener: (type, callback) => handlers.set(type, callback),
      skipWaiting: async () => {
        if (failSkip) throw new Error("skipWaiting unavailable");
        skipped++;
      },
      clients: { claim: async () => { claimed++; } },
    },
    caches: {
      has: async (name) => {
        if (failHas) throw new Error("cache storage unavailable");
        return storage.has(name);
      },
      keys: async () => {
        if (failKeys) throw new Error("cache storage unavailable");
        return [...storage.keys()];
      },
      delete: async (name) => {
        if (name === failDelete) throw new Error("cache delete unavailable");
        return storage.delete(name);
      },
      match: async (request, { cacheName }) => {
        if (failMatch === true || failMatch === cacheName) {
          throw new Error("cache read unavailable");
        }
        const saved = storage.get(cacheName)?.get(key(request));
        return saved === undefined ? undefined : matchResponse(saved);
      },
      open: async (name) => {
        if (failOpen) throw new Error("cache storage unavailable");
        // CacheStorage.open creates a named empty cache before any put.
        const cache = entries(name);
        return {
          put: async (request, response) => {
            const fail = typeof failPut === "function"
              ? await failPut(name, key(request))
              : key(request) === failPut;
            if (fail) throw new Error("cache write unavailable");
            if (response.headers.get("Vary")?.split(",").some((field) => field.trim() === "*")) {
              throw new TypeError("Vary: * is not cacheable");
            }
            writes.push([name, key(request)]);
            cache.set(key(request), response.clone());
          },
        };
      },
    },
  });
  const event = (name, properties = {}) => {
    let result;
    handlers.get(name)({
      ...properties,
      waitUntil: (promise) => { result = promise; },
      respondWith: (promise) => { result = promise; },
    });
    return result;
  };
  return { event, storage, writes, entries, skipped: () => skipped, claimed: () => claimed };
}

test("cache mock exposes an empty cache after open alone but not after a match miss", async () => {
  const worker = `
    const name = ${JSON.stringify(DATA_CACHE)};
    self.addEventListener("fetch", (event) => {
      event.respondWith(caches.match(event.request, { cacheName: name }));
    });
    self.addEventListener("activate", (event) => {
      event.waitUntil((async () => {
        await caches.open(name);
        return { exists: await caches.has(name), names: await caches.keys() };
      })());
    });
  `;
  const sw = boot(async () => { throw new Error("unexpected fetch"); }, { worker });
  const request = new Request(absolute("data/14.json"));
  assert.equal(await sw.event("fetch", { request }), undefined);
  assert.ok(!sw.storage.has(DATA_CACHE));

  const { exists, names } = await sw.event("activate");
  assert.equal(exists, true);
  assert.deepEqual(names, [DATA_CACHE]);
  assert.equal(sw.storage.get(DATA_CACHE).size, 0);
  assert.deepEqual(sw.writes, []);
});

function shellResponse(url, corruption) {
  const name = url.split("/").pop();
  const [type, body] = name.endsWith(".js") ? ["text/javascript", "const good = true;"]
    : name.endsWith(".css") ? ["text/css", "body{}"]
    : name.endsWith(".webmanifest") ? ["application/manifest+json", '{"start_url":"."}']
    : name.endsWith(".svg") ? ["image/svg+xml", "<svg/>"]
    : name.endsWith(".png") ? ["image/png", "png"]
    : name === "about.html"
      ? ["text/html", '<!doctype html><h1 id="about-heading">詳しい説明</h1><a href="index.html">戻る</a>']
      : ["text/html", '<!doctype html><button id="search"></button><script type="module" src="app.js"></script>'];
  const actual = name === corruption ? ["text/html", "<html>error</html>"] : [type, body];
  const value = new Response(actual[1], { headers: { "Content-Type": actual[0] } });
  Object.defineProperty(value, "type", { value: "basic" });
  return value;
}

test("valid installation saves a complete shell; corrupted HTTP 200 shell leaves old version intact", async () => {
  const good = boot(async (url) => shellResponse(url, null));
  await good.event("install");
  assert.equal(good.skipped(), 1);
  assert.deepEqual(good.writes,
    SHELL_FILES.map((file) => [SHELL_CACHE, absolute(file)]));

  const bad = boot(async (url) => shellResponse(url, "app.js"));
  bad.entries("safety-kit-jp-shell-v11").set(absolute("app.js"), new Response("previous working JS"));
  await assert.rejects(bad.event("install"), /Invalid app shell response: .*app\.js/);
  assert.equal(bad.skipped(), 0);
  assert.deepEqual(bad.writes, []);
  assert.equal(await bad.entries("safety-kit-jp-shell-v11").get(absolute("app.js")).text(), "previous working JS");
});

test("a correctly typed generic HTML response cannot activate a new app version", async () => {
  for (const entry of ["", "index.html"]) {
    const sw = boot(async (url) => shellResponse(url, entry));
    sw.entries("safety-kit-jp-shell-v11").set(scope, new Response("previous offline page"));
    await assert.rejects(sw.event("install"), /Invalid app entry page/);
    assert.equal(sw.skipped(), 0);
    assert.deepEqual(sw.writes, []);
    assert.equal(await sw.entries("safety-kit-jp-shell-v11").get(scope).text(), "previous offline page");
  }
});

test("a generic HTML response cannot activate as the details page", async () => {
  const sw = boot(async (url) => shellResponse(url, "about.html"));
  await assert.rejects(sw.event("install"), /Invalid app details page/);
  assert.equal(sw.skipped(), 0);
  assert.deepEqual(sw.writes, []);
});

test("saved offline data and shell cannot be overwritten by ordinary HTTP 200 or force fetch", async () => {
  const good = '{"rows":[["saved"]]}';
  const broken = '{"rows": [';
  const requested = [];
  const sw = boot(async (request) => {
    requested.push(request.url);
    return new Response(broken);
  });
  const dataUrl = absolute("data/14.json");
  const shellUrl = absolute("app.js");
  sw.entries(DATA_CACHE).set(dataUrl, new Response(good));
  sw.entries(SHELL_CACHE).set(shellUrl, new Response("previous working JS", { headers: { "Content-Type": "text/javascript" } }));
  sw.entries(SHELL_CACHE).set(scope, new Response('<!doctype html><button id="search"></button><script type="module" src="app.js"></script>', { headers: { "Content-Type": "text/html" } }));
  const get = (url, options = {}) => sw.event("fetch", { request: new Request(url, options) });

  assert.equal(await (await get(dataUrl)).text(), good);
  assert.equal(await (await get(shellUrl)).text(), "previous working JS");
  assert.equal(await (await get(scope)).text(), '<!doctype html><button id="search"></button><script type="module" src="app.js"></script>');
  assert.deepEqual(requested, []);

  const freshUrl = dataUrl + "?safety-kit-refresh=test";
  assert.equal(await (await get(freshUrl, { cache: "reload" })).text(), broken);
  assert.equal(await (await get(absolute("data/01.json"))).text(), broken);
  assert.equal(await (await get(dataUrl)).text(), good);
  assert.deepEqual(requested, [freshUrl, absolute("data/01.json")]);
  assert.deepEqual(sw.writes, []);
});

test("v2 generation data gets the same data-cache treatment, never shell treatment", async () => {
  const good = '{"rows":[["saved-v2"]]}';
  const broken = '{"rows": [';
  const requested = [];
  const sw = boot(async (request) => {
    requested.push(request.url);
    return new Response(broken);
  });
  const v2Url = absolute("data/v2/14.json");
  const v2ManifestUrl = absolute("data/v2/manifest.json");
  sw.entries(DATA_CACHE).set(v2Url, new Response(good));
  sw.entries(DATA_CACHE).set(v2ManifestUrl, new Response('{"rowFormatVersion":2}'));
  // Even a same-named entry in the shell cache must not be served
  // for a data request.
  sw.entries(SHELL_CACHE).set(v2Url, new Response("shell copy"));
  const get = (url, options = {}) => sw.event("fetch", { request: new Request(url, options) });

  assert.equal(await (await get(v2Url)).text(), good);
  assert.equal(await (await get(v2ManifestUrl)).text(), '{"rowFormatVersion":2}');
  assert.deepEqual(requested, []);

  // Cache-busting refresh fetches bypass the saved v2 copy and the
  // worker still writes nothing itself.
  const freshUrl = v2Url + "?safety-kit-refresh=test";
  assert.equal(await (await get(freshUrl, { cache: "no-store" })).text(), broken);
  assert.equal(await (await get(absolute("data/v2/01.json"))).text(), broken);
  assert.equal(await (await get(v2Url)).text(), good);
  assert.deepEqual(requested, [freshUrl, absolute("data/v2/01.json")]);
  assert.deepEqual(sw.writes, []);
});

test("interrupted shell upgrade neither rewrites the installed shell nor removes saved data", async () => {
  const previous = "safety-kit-jp-shell-v49";
  assert.notEqual(SHELL_CACHE, previous);
  const network = async (url) => shellResponse(url, null);
  const failed = boot(network, { failPut: absolute("logic.js") });
  const offlinePage = '<!doctype html><button id="search">old</button><script type="module" src="app.js"></script>';
  failed.entries(previous).set(scope, new Response(offlinePage, { headers: { "Content-Type": "text/html" } }));
  failed.entries(previous).set(absolute("app.js"), new Response("old app JS", { headers: { "Content-Type": "text/javascript" } }));
  failed.entries(previous).set(absolute("logic.js"), new Response("old logic JS", { headers: { "Content-Type": "text/javascript" } }));
  const saved = absolute("data/14.json");
  failed.entries(DATA_CACHE).set(saved, new Response('{"saved":true}'));
  const old = boot(async () => { throw new Error("offline"); }, {
    storage: failed.storage,
    worker: source.replace(SHELL_CACHE, previous),
  });
  await assert.rejects(failed.event("install"), /cache write unavailable/);
  assert.equal(failed.skipped(), 0);
  assert.ok(failed.writes.some(([name]) => name === SHELL_CACHE));
  assert.ok(!failed.storage.has(SHELL_CACHE));
  const get = (sw, url) => sw.event("fetch", { request: new Request(url) });
  assert.equal(await (await get(old, scope)).text(), offlinePage);
  assert.equal(await (await get(old, absolute("app.js"))).text(), "old app JS");
  assert.equal(await (await get(old, absolute("logic.js"))).text(), "old logic JS");
  assert.equal(await (await get(old, saved)).text(), '{"saved":true}');
  const next = boot(network, { storage: failed.storage });
  await next.event("install");
  await next.event("activate");
  assert.equal(next.skipped(), 1);
  assert.ok(!next.storage.has(previous));
  assert.equal(await (await get(next, absolute("logic.js"))).text(), "const good = true;");
  assert.equal(await (await get(next, saved)).text(), '{"saved":true}');
});

test("oversized shell bodies fail the install and leave the old shell intact", async () => {
  const chunk = new Uint8Array(1024 * 1024).fill(0x78);
  // A streamed body over the cap (no declared length), an icon body
  // that used to be stored unread, and a declared length over the
  // cap. Cleanup that never settles must not delay the refusal.
  const cases = [
    ["app.js", (url) => ({
      status: 200, ok: true, redirected: false, type: "basic",
      headers: { get: (name) => name === "content-type" ? "text/javascript" : null },
      body: {
        getReader: () => ({
          read: async () => ({ done: false, value: chunk }),
          cancel: () => new Promise(() => {}),
          releaseLock: () => {},
        }),
        cancel: () => new Promise(() => {}),
      },
    })],
    ["icons/icon-512.png", () => {
      const value = new Response(new Uint8Array(4 * 1024 * 1024 + 1),
        { headers: { "Content-Type": "image/png" } });
      Object.defineProperty(value, "type", { value: "basic" });
      return value;
    }],
    ["logic.js", () => ({
      status: 200, ok: true, redirected: false, type: "basic",
      headers: {
        get: (name) => name === "content-type" ? "text/javascript"
          : name === "content-length" ? String(4 * 1024 * 1024 + 1) : null,
      },
      body: {
        getReader: () => { throw new Error("must not read past a declared cap"); },
        cancel: async () => {},
      },
    })],
  ];
  for (const [file, oversized] of cases) {
    const sw = boot(async (url) =>
      url.endsWith(file) ? oversized(url) : shellResponse(url, null));
    sw.entries("safety-kit-jp-shell-v49").set(absolute("app.js"),
      new Response("previous working JS"));
    await assert.rejects(sw.event("install"), /App shell file too large/);
    assert.equal(sw.skipped(), 0);
    assert.deepEqual(sw.writes, []);
    assert.equal(
      await sw.entries("safety-kit-jp-shell-v49").get(absolute("app.js")).text(),
      "previous working JS");
  }

  // Normal-sized shell files still install with body and type intact.
  const good = boot(async (url) => shellResponse(url, null));
  await good.event("install");
  const saved = good.entries(SHELL_CACHE).get(absolute("app.js"));
  assert.equal(await saved.text(), "const good = true;");
  assert.equal(saved.headers.get("content-type"), "text/javascript");
});

test("rebuilt shell keeps response policy and Vary but does not relabel the decoded body", async () => {
  const page = '<!doctype html><button id="search"></button><script type="module" src="app.js"></script>';
  const policy = "default-src 'self'";
  const network = async (url) => {
    if (url !== scope) return shellResponse(url, null);
    // Represent Fetch's decoded bytes with the original wire headers.
    const response = new Response(page, { headers: {
      "Content-Type": "text/html; charset=UTF-8",
      "Content-Security-Policy": policy,
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy": "geolocation=(self)",
      "Cache-Control": "public, max-age=60",
      "Vary": "Accept-Encoding",
      "Content-Encoding": "gzip",
      "Content-Length": "47",
      "Content-Digest": "sha-256=:d2lyZQ==:",
      "Connection": "X-Connection-Only, keep-alive",
      "X-Connection-Only": "discard",
      "Keep-Alive": "timeout=5",
    } });
    Object.defineProperty(response, "type", { value: "basic" });
    return response;
  };
  const get = (sw) => sw.event("fetch", { request: new Request(scope) });
  const sw = boot(network);
  const cold = await get(sw); // cache miss: same rebuilt response contract
  await sw.event("install");
  const warm = await get(sw); // cache hit: same end-to-end policy
  for (const response of [cold, warm]) {
    assert.equal(await response.text(), page);
    assert.equal(response.headers.get("Content-Type"), "text/html; charset=UTF-8");
    assert.equal(response.headers.get("Content-Security-Policy"), policy);
    assert.equal(response.headers.get("Referrer-Policy"), "no-referrer");
    assert.equal(response.headers.get("Permissions-Policy"), "geolocation=(self)");
    assert.equal(response.headers.get("Cache-Control"), "public, max-age=60");
    assert.equal(response.headers.get("Vary"), "Accept-Encoding");
    for (const field of [
      "Content-Encoding", "Content-Length", "Content-Digest", "Connection",
      "X-Connection-Only", "Keep-Alive",
    ]) assert.equal(response.headers.has(field), false, field);
  }
});

test("a Vary wildcard still prevents activation and retains the previous shell and saved data", async () => {
  const previous = "safety-kit-jp-shell-v49";
  const sw = boot(async (url) => {
    const response = shellResponse(url, null);
    if (url === scope) response.headers.set("Vary", "Accept-Encoding, *");
    return response;
  });
  const saved = absolute("data/14.json");
  sw.entries(previous).set(scope, new Response("working offline page"));
  sw.entries(DATA_CACHE).set(saved, new Response("saved prefecture"));
  await assert.rejects(sw.event("install"), /Vary: \*/);
  assert.equal(sw.skipped(), 0);
  assert.equal(await sw.entries(previous).get(scope).text(), "working offline page");
  assert.equal(await sw.entries(DATA_CACHE).get(saved).text(), "saved prefecture");
});

test("strict JSON scanner stays in sync across core, PWA and classic service worker", () => {
  const logic = readFileSync(new URL("../public/logic.js", import.meta.url), "utf8");
  const core = readFileSync(new URL("../../core/src/json-text.ts", import.meta.url), "utf8");
  const extract = (code) => {
    const match = code.match(/^(?:export )?function parseJsonStrict\([\s\S]*?^\}/m);
    assert.ok(match);
    return match[0].replace(/^export /, "")
      .replace("text: string): unknown", "text)")
      .replace(": unknown =", " =")
      .replace(": Array<Set<string> | null> =", " =")
      .replace("new Set<string>()", "new Set()")
      .replace(" as string;", ";");
  };
  assert.equal(extract(logic), extract(core));
  assert.equal(extract(source), extract(logic));
});

test("manifest rejection leaves v50 and saved data; a valid nested manifest can install v51", async () => {
  const previous = "safety-kit-jp-shell-v50";
  const saved = absolute("data/14.json");
  const manifestURL = absolute("manifest.webmanifest");
  const good = JSON.stringify({
    start_url: ".",
    shortcuts: [{ name: "避難所", url: ".", icons: [{ src: "icons/icon.svg" }] }],
  });
  const shell = (manifest) => async (url) => {
    if (url !== manifestURL) return shellResponse(url, null);
    const response = new Response(manifest, { headers: { "Content-Type": "application/manifest+json" } });
    Object.defineProperty(response, "type", { value: "basic" });
    return response;
  };

  const failed = boot(shell('{"start_url":".","start_url":"./"}'));
  failed.entries(previous).set(scope, new Response('<!doctype html><button id="search"></button><script type="module" src="app.js"></script>', { headers: { "Content-Type": "text/html" } }));
  failed.entries(DATA_CACHE).set(saved, new Response('{"saved":true}'));
  const old = boot(async () => { throw new Error("offline"); }, {
    storage: failed.storage,
    worker: source.replace(SHELL_CACHE, previous),
  });
  const get = (sw, url) => sw.event("fetch", { request: new Request(url) });
  await assert.rejects(failed.event("install"), /Invalid app manifest/);
  assert.equal(failed.skipped(), 0);
  assert.deepEqual(failed.writes, []);
  assert.equal(await (await get(old, scope)).text(), '<!doctype html><button id="search"></button><script type="module" src="app.js"></script>');
  assert.equal(await (await get(old, saved)).text(), '{"saved":true}');

  const next = boot(shell(good), { storage: failed.storage });
  await next.event("install");
  await next.event("activate");
  assert.equal(next.skipped(), 1);
  assert.ok(!next.storage.has(previous));
  assert.equal(await (await get(next, manifestURL)).text(), good);
  assert.equal(await (await get(next, saved)).text(), '{"saved":true}');
});

test("same-name collision refuses before network or writes and serves the old shell offline", async () => {
  const saved = absolute("data/14.json");
  let fetches = 0;
  const sw = boot(async () => { fetches++; throw new Error("offline"); });
  for (const file of SHELL_FILES) {
    sw.entries(SHELL_CACHE).set(absolute(file),
      new Response("old " + file, { headers: shellResponse(absolute(file), null).headers }));
  }
  sw.entries(DATA_CACHE).set(saved, new Response('{"saved":true}'));
  await assert.rejects(sw.event("install"), /cache already exists/);
  assert.equal(sw.skipped(), 0);
  assert.equal(fetches, 0);
  assert.deepEqual(sw.writes, []);
  const get = (url) => sw.event("fetch", { request: new Request(url) });
  assert.equal(await (await get(absolute("app.js"))).text(), "old app.js");
  assert.equal(await (await get(absolute("logic.js"))).text(), "old logic.js");
  assert.equal(await (await get(saved)).text(), '{"saved":true}');
});

test("a same-name cache appearing during fetch is not opened for writes", async () => {
  const sw = boot(async (url) => {
    if (url === scope) sw.entries(SHELL_CACHE).set(scope, new Response("retained"));
    return shellResponse(url, null);
  });
  await assert.rejects(sw.event("install"), /cache already exists/);
  assert.deepEqual(sw.writes, []);
  assert.equal(sw.skipped(), 0);
  assert.equal(await sw.entries(SHELL_CACHE).get(scope).text(), "retained");
});

test("persistent write and cleanup failure expose no mixed version to the active worker", async () => {
  const prior = "safety-kit-jp-shell-v74";
  let started, proceed;
  const blocked = new Promise((resolve) => { started = resolve; });
  const release = new Promise((resolve) => { proceed = resolve; });
  const network = async (url) => shellResponse(url, null);
  const next = boot(network, {
    failPut: async (name, url) => {
      if (name !== SHELL_CACHE || url === scope) return false;
      started();
      await release;
      return true; // Both candidate write and cleanup stay unavailable.
    },
    failDelete: SHELL_CACHE,
  });
  const saved = absolute("data/14.json");
  next.entries(prior).set(scope, new Response('<!doctype html><button id="search"></button><script type="module" src="app.js"></script>', { headers: { "Content-Type": "text/html" } }));
  next.entries(prior).set(absolute("app.js"), new Response("old app JS", { headers: { "Content-Type": "text/javascript" } }));
  next.entries(DATA_CACHE).set(saved, new Response('{"saved":true}'));
  const old = boot(async () => { throw new Error("offline"); }, {
    storage: next.storage, worker: source.replace(SHELL_CACHE, prior),
  });
  const get = (url) => old.event("fetch", { request: new Request(url) });
  const install = next.event("install");
  const rejected = assert.rejects(install, /cache write unavailable/);
  await blocked; // Distinct candidate is partly written, old still serves coherent bytes.
  try {
    assert.equal(next.entries(SHELL_CACHE).size, 1);
    assert.equal(await (await get(scope)).text(), '<!doctype html><button id="search"></button><script type="module" src="app.js"></script>');
    assert.equal(await (await get(absolute("app.js"))).text(), "old app JS");
  } finally {
    proceed();
  }
  await rejected;
  assert.equal(next.skipped(), 0);
  assert.equal(await (await get(saved)).text(), '{"saved":true}');
  assert.equal(await (await get(scope)).text(), '<!doctype html><button id="search"></button><script type="module" src="app.js"></script>');
  const retry = boot(network, { storage: next.storage });
  await assert.rejects(retry.event("install"), /cache already exists/);
  assert.deepEqual(retry.writes, []);
  assert.equal(retry.entries(SHELL_CACHE).size, 1);
});

test("a failed skipWaiting removes only the newly installed candidate", async () => {
  const prior = "safety-kit-jp-shell-v74";
  const next = boot(async (url) => shellResponse(url, null), { failSkip: true });
  next.entries(prior).set(scope, new Response("old shell"));
  next.entries(DATA_CACHE).set(absolute("data/14.json"), new Response('{"saved":true}'));
  await assert.rejects(next.event("install"), /skipWaiting unavailable/);
  assert.ok(!next.storage.has(SHELL_CACHE));
  assert.equal(await next.entries(prior).get(scope).text(), "old shell");
  assert.equal(await next.entries(DATA_CACHE).get(absolute("data/14.json")).text(), '{"saved":true}');
});

test("activate cleanup failure neither blocks claim nor deletes shell or saved data", async () => {
  const network = async (url) => shellResponse(url, null);
  const saved = absolute("data/14.json");
  for (const options of [
    { failDelete: "safety-kit-jp-shell-v49" },
    { failKeys: true },
  ]) {
    const sw = boot(network, options);
    sw.entries("safety-kit-jp-shell-v49").set(scope, new Response("old shell"));
    // A newer saved-data cache can hold the only saved prefecture data.
    sw.entries("safety-kit-jp-shell-v9999").set(scope, new Response("newer shell"));
    sw.entries("safety-kit-jp-data-v9999").set(saved, new Response('{"newer":true}'));
    sw.entries("other-app-cache").set(scope, new Response("not ours"));
    sw.entries(DATA_CACHE).set(saved, new Response('{"saved":true}'));
    await sw.event("install");
    // Cleanup failure is deferred, not fatal: activation resolves
    // and clients are claimed, while the current shell, saved
    // prefecture data and other apps' caches stay untouched.
    await sw.event("activate");
    assert.equal(sw.claimed(), 1);
    assert.equal(
      await sw.entries(SHELL_CACHE).get(absolute("app.js")).clone().text(),
      "const good = true;");
    assert.equal(await sw.entries(DATA_CACHE).get(saved).clone().text(), '{"saved":true}');
    assert.ok(sw.storage.has("other-app-cache"));
    // Only failure to enumerate the caches defers all stale-shell cleanup.
    assert.equal(sw.storage.has("safety-kit-jp-shell-v9999"), !!options.failKeys);
    assert.equal(
      await sw.entries("safety-kit-jp-data-v9999").get(saved).clone().text(),
      '{"newer":true}');
    if (options.failDelete) {
      // The stale cache that could not be deleted is left for the
      // next activation, not reported as cleaned up.
      assert.ok(sw.storage.has("safety-kit-jp-shell-v49"));
    }
  }
});

test("rollback preserves newer saved data and allows reinstalling the same newer shell (Q-03 slice 13)", async () => {
  // Simulate the current v90/data-v1 and a future v91/data-v2 in
  // the same CacheStorage. Each active worker serves its own
  // shell; installing or failing the rollback does not touch
  // the running worker's cache before successful activation.
  const version = (name) => Number(/-v(\d+)$/.exec(name)[1]);
  const newerShell = "safety-kit-jp-shell-v" + (version(SHELL_CACHE) + 1);
  const newerData = "safety-kit-jp-data-v" + (version(DATA_CACHE) + 1);
  const newerWorker = source.replace(SHELL_CACHE, newerShell).replace(DATA_CACHE, newerData);
  const dataUrl = absolute("data/14.json");
  const appUrl = absolute("app.js");
  const foreign = "other-app-cache";
  const dataBody = '{"savedBy":"newer worker"}';
  const oldBody = "const release = 'rollback';";
  const newBody = "const release = 'newer';";
  const network = (body) => async (url) => {
    if (url !== appUrl) return shellResponse(url, null);
    const response = new Response(body, { headers: { "Content-Type": "text/javascript" } });
    Object.defineProperty(response, "type", { value: "basic" });
    return response;
  };
  const networkError = new Error("network offline");
  const offline = async () => { throw networkError; };
  const fetchBody = async (worker, url) =>
    (await worker.event("fetch", { request: new Request(url) })).text();

  const first = boot(network(newBody), { worker: newerWorker });
  await first.event("install");
  first.entries(newerData).set(dataUrl, new Response(dataBody));
  first.entries(foreign).set(scope, new Response("foreign body"));
  await first.event("activate");
  const storage = first.storage;
  const before = boot(offline, { storage, worker: newerWorker });
  assert.equal(await fetchBody(before, appUrl), newBody);
  assert.equal(await fetchBody(before, dataUrl), dataBody);

  const failed = boot(network(oldBody), { storage, failPut: appUrl });
  await assert.rejects(failed.event("install"), /cache write unavailable/);
  assert.equal(failed.skipped(), 0);
  assert.ok(!storage.has(SHELL_CACHE));
  assert.equal(await fetchBody(before, appUrl), newBody);
  assert.equal(await fetchBody(before, dataUrl), dataBody);

  const rollback = boot(network(oldBody), { storage });
  await rollback.event("install");
  assert.equal(await fetchBody(before, appUrl), newBody);
  await rollback.event("activate");
  assert.equal(rollback.claimed(), 1);
  const rolledBack = boot(offline, { storage });
  assert.equal(await fetchBody(rolledBack, appUrl), oldBody);
  await assert.rejects(fetchBody(rolledBack, dataUrl), (error) => error === networkError);
  assert.equal(await storage.get(newerData).get(dataUrl).clone().text(), dataBody);
  const shellRetainedAtRollback = storage.has(newerShell);

  const reupgrade = boot(network(newBody), { storage, worker: newerWorker });
  await reupgrade.event("install");
  assert.equal(shellRetainedAtRollback, false);
  assert.equal(reupgrade.skipped(), 1);
  assert.equal(await fetchBody(rolledBack, appUrl), oldBody);
  await reupgrade.event("activate");
  assert.equal(reupgrade.claimed(), 1);
  assert.ok(!storage.has(SHELL_CACHE));
  const restored = boot(offline, { storage, worker: newerWorker });
  assert.equal(await fetchBody(restored, appUrl), newBody);
  assert.equal(await fetchBody(restored, dataUrl), dataBody);
  assert.equal(await storage.get(foreign).get(scope).clone().text(), "foreign body");
});

test("cache read failure falls back to network online and never masks the network error offline", async () => {
  const dataUrl = absolute("data/14.json");
  const shellUrl = absolute("app.js");
  const petUrl = absolute("data/pet-status.json");
  // Online: a corrupted / vanished cache must not block loading.
  // The worker still writes nothing itself, and entries that are
  // actually stored are not deleted by the failed read.
  const online = boot(async (request) => {
    const url = typeof request === "string" ? request : request.url;
    return url.endsWith(".json")
      ? new Response('{"rows": [')
      : shellResponse(url, null);
  }, { failMatch: true });
  online.entries(DATA_CACHE).set(dataUrl, new Response('{"saved":true}'));
  online.entries(SHELL_CACHE).set(shellUrl, new Response("saved shell"));
  const getOnline = (url) => online.event("fetch", { request: new Request(url) });
  assert.equal(await (await getOnline(shellUrl)).text(), "const good = true;");
  // Unvalidated network data reaches the page for its own
  // validation, exactly as on a cache miss; it is not saved.
  assert.equal(await (await getOnline(dataUrl)).text(), '{"rows": [');
  assert.deepEqual(online.writes, []);
  assert.equal(await online.entries(DATA_CACHE).get(dataUrl).clone().text(), '{"saved":true}');
  assert.equal(await online.entries(SHELL_CACHE).get(shellUrl).clone().text(), "saved shell");

  // Offline: the original network failure reaches the caller.
  // A cache-read failure must not replace it, and no saved or
  // "all clear" result is fabricated.
  const offline = boot(async () => { throw new Error("network offline"); },
    { failMatch: true });
  const getOffline = (url) => offline.event("fetch", { request: new Request(url) });
  await assert.rejects(getOffline(shellUrl), /network offline/);
  await assert.rejects(getOffline(dataUrl), /network offline/);
  await assert.rejects(getOffline(petUrl), /network offline/);
  assert.deepEqual(offline.writes, []);
});

test("saved shell stream fails after the worker reads a chunk; only the validated network copy may be served", async () => {
  const shellUrl = absolute("app.js");
  const chunk = new TextEncoder().encode("const partial =");
  const cacheError = new Error("cache body unreadable");
  const networkError = new Error("network offline");

  function fixture(fetch) {
    const observed = [];
    const saved = new Response("stored shell entry");
    const sw = boot(async (url) => {
      observed.push(["network", url]);
      return fetch(url);
    }, {
      matchResponse(entry) {
        assert.equal(entry, saved);
        let pulls = 0;
        // Give CacheStorage.match a fresh response instead of using
        // clone/tee. No pull happens before the worker asks for bytes.
        const stream = new ReadableStream({
          pull(controller) {
            if (pulls++ === 0) controller.enqueue(chunk);
            else controller.error(cacheError);
          },
        }, { highWaterMark: 0 });
        const getReader = stream.getReader.bind(stream);
        stream.getReader = () => {
          const reader = getReader();
          const read = reader.read.bind(reader);
          reader.read = async () => {
            try {
              const result = await read();
              observed.push(["read fulfilled", result]);
              return result;
            } catch (error) {
              observed.push(["read rejected", error]);
              throw error;
            }
          };
          return reader;
        };
        return new Response(stream, { headers: { "Content-Type": "text/javascript" } });
      },
    });
    sw.entries(SHELL_CACHE).set(shellUrl, saved);
    return {
      get: () => sw.event("fetch", { request: new Request(shellUrl) }),
      check: async () => {
        assert.deepEqual(observed, [
          ["read fulfilled", { done: false, value: chunk }],
          ["read rejected", cacheError],
          ["network", shellUrl],
        ]);
        assert.deepEqual(sw.writes, []);
        assert.equal(sw.entries(SHELL_CACHE).get(shellUrl), saved);
        assert.equal(await saved.clone().text(), "stored shell entry");
      },
    };
  }

  const online = fixture((url) => shellResponse(url, null));
  assert.equal(await (await online.get()).text(), "const good = true;");
  await online.check();

  const invalidNetwork = fixture((url) => shellResponse(url, "app.js"));
  await assert.rejects(invalidNetwork.get(), /Invalid app shell response: .*app\.js/);
  await invalidNetwork.check();

  const offline = fixture(() => { throw networkError; });
  await assert.rejects(offline.get(), (error) => error === networkError);
  await offline.check();
});

test("saved data stream fails after the worker reads a chunk; network copy or its error is served, entry kept", async () => {
  const chunk = new TextEncoder().encode('{"rows":');
  const cacheError = new Error("cache body unreadable");
  const networkError = new Error("network offline");

  function fixture(fetch) {
    const observed = [];
    const saved = new Response('{"saved":true}');
    const sw = boot(async (request) => {
      observed.push(["network", request.url]);
      return fetch(request);
    }, {
      matchResponse(entry) {
        assert.equal(entry, saved);
        let pulls = 0;
        const stream = new ReadableStream({
          pull(controller) {
            if (pulls++ === 0) controller.enqueue(chunk);
            else controller.error(cacheError);
          },
        }, { highWaterMark: 0 });
        const getReader = stream.getReader.bind(stream);
        stream.getReader = () => {
          const reader = getReader();
          const read = reader.read.bind(reader);
          reader.read = async () => {
            try {
              const result = await read();
              observed.push(["read fulfilled", result]);
              return result;
            } catch (error) {
              observed.push(["read rejected", error]);
              throw error;
            }
          };
          return reader;
        };
        return new Response(stream, { headers: { "Content-Type": "application/json" } });
      },
    });
    return { sw, saved, observed };
  }

  // Cache-first data: a broken saved body must not block online
  // recovery, and the unvalidated network copy is not stored.
  const dataUrl = absolute("data/v2/14.json");
  const online = fixture(() => new Response('{"rows":[]}'));
  online.sw.entries(DATA_CACHE).set(dataUrl, online.saved);
  const getOnline = () => online.sw.event("fetch", { request: new Request(dataUrl) });
  assert.equal(await (await getOnline()).text(), '{"rows":[]}');
  assert.deepEqual(online.observed, [
    ["read fulfilled", { done: false, value: chunk }],
    ["read rejected", cacheError],
    ["network", dataUrl],
  ]);
  assert.deepEqual(online.sw.writes, []);
  assert.equal(online.sw.entries(DATA_CACHE).get(dataUrl), online.saved);
  assert.equal(await online.saved.clone().text(), '{"saved":true}');

  // Offline: the network error, not the corrupted body, reaches
  // the caller; no saved or "all clear" result is fabricated.
  const offline = fixture(() => { throw networkError; });
  offline.sw.entries(DATA_CACHE).set(dataUrl, offline.saved);
  await assert.rejects(
    offline.sw.event("fetch", { request: new Request(dataUrl) }),
    (error) => error === networkError);
  assert.deepEqual(offline.sw.writes, []);
  assert.equal(offline.sw.entries(DATA_CACHE).get(dataUrl), offline.saved);

  // Pet overlay stays network-first; an unreadable saved overlay is
  // no offline fallback, so the original network error stands.
  const petUrl = absolute("data/pet-status.json");
  const pet = fixture(() => { throw networkError; });
  pet.sw.entries(DATA_CACHE).set(petUrl, pet.saved);
  await assert.rejects(
    pet.sw.event("fetch", { request: new Request(petUrl) }),
    (error) => error === networkError);
  assert.deepEqual(pet.observed, [
    ["network", petUrl],
    ["read fulfilled", { done: false, value: chunk }],
    ["read rejected", cacheError],
  ]);
  assert.deepEqual(pet.sw.writes, []);
  assert.equal(pet.sw.entries(DATA_CACHE).get(petUrl), pet.saved);

  // A saved entry over the page-side bound is a miss, not data:
  // the declared length alone refuses it before any body read.
  const manifestUrl = absolute("data/v2/manifest.json");
  const oversized = boot(async () => new Response('{"manifest":true}'));
  oversized.entries(DATA_CACHE).set(manifestUrl, new Response('{"saved":true}', {
    headers: { "Content-Length": String(1024 * 1024 + 1) },
  }));
  assert.equal(await (await oversized.event("fetch",
    { request: new Request(manifestUrl) })).text(), '{"manifest":true}');
  assert.deepEqual(oversized.writes, []);
  assert.ok(oversized.entries(DATA_CACHE).has(manifestUrl));
});

test("saved data preserves response provenance before reconstructing bytes", async () => {
  const cases = [
    ["data/14.json", 200],
    ["data/v2/manifest.json", 404],
  ];
  for (const [path, status] of cases) {
    const url = absolute(path);
    const storedBody = '{"source":{"attribution":"summary"},"retrievedAt":"2026-12-01","rowFormatVersion":2}';
    const saved = new Response(storedBody, { status });
    const response = saved.clone();
    // A followed redirect is a normal body-bearing response; constructing
    // a Response from its bytes would erase native redirect metadata.
    Object.defineProperty(response, "redirected", { value: true });
    let requested = 0;
    const canonical = new Response('{"canonical":true}');
    const sw = boot(async (request) => {
      assert.equal(request.url, url);
      requested++;
      return canonical;
    }, { matchResponse: (entry) => {
      assert.equal(entry, saved);
      return response;
    } });
    sw.entries(DATA_CACHE).set(url, saved);
    assert.equal(await sw.event("fetch", { request: new Request(url) }), canonical, path);
    assert.equal(requested, 1);
    assert.equal(sw.entries(DATA_CACHE).get(url), saved);
    assert.equal(await saved.clone().text(), storedBody);
    assert.deepEqual(sw.writes, []);
  }

  // An actual unredirected 404 is distinct from an unverifiable response
  // and remains visible to the page's v2-to-legacy decision.
  const url = absolute("data/v2/manifest.json");
  const genuine = boot(async () => { assert.fail("unredirected cache hit must not fetch"); });
  genuine.entries(DATA_CACHE).set(url, new Response("not found", { status: 404 }));
  const found = await genuine.event("fetch", { request: new Request(url) });
  assert.equal(found.status, 404);
  assert.equal(found.redirected, false);
  assert.equal(await found.text(), "not found");
  assert.deepEqual(genuine.writes, []);

  for (const status of [204, 205, 304, 404]) {
    const noBody = boot(async () => { assert.fail("bodyless cache hit must not fetch"); });
    noBody.entries(DATA_CACHE).set(url, new Response(null, { status }));
    const served = await noBody.event("fetch", { request: new Request(url) });
    assert.equal(served.status, status);
    assert.equal(served.body, null);
    assert.deepEqual(noBody.writes, []);
  }

  // A failed CacheStorage response is not a successful custom response.
  const failed = boot(async () => new Response('{"fresh":true}'));
  failed.entries(DATA_CACHE).set(url, Response.error());
  assert.equal(await (await failed.event("fetch", { request: new Request(url) })).text(), '{"fresh":true}');
  assert.deepEqual(failed.writes, []);
});

test("saved shell body emptied or replaced after install is not served; validated network copy or its error stands", async () => {
  const networkError = new Error("network offline");
  const cases = [
    ["app.js", ""],
    ["app.js", "<html>hosting error</html>"],
    ["style.css", "<html>hosting error</html>"],
    ["index.html", "<html>hosting error</html>"],
    ["manifest.webmanifest", "{}"],
    ["icons/icon-192.png", ""],
  ];
  for (const [file, body] of cases) {
    const url = absolute(file);
    // Keep the Content-Type install would have stored, so the body
    // alone is the defect under test.
    const saved = () => {
      const res = shellResponse(url, null);
      return new Response(body, { headers: res.headers });
    };
    const online = boot(async (requestUrl) => shellResponse(requestUrl, null));
    online.entries(SHELL_CACHE).set(url, saved());
    const served = await online.event("fetch", { request: new Request(url) });
    assert.notEqual(await served.text(), body, file);
    assert.deepEqual(online.writes, []);
    // The replaced entry is left in place, not deleted or rewritten.
    assert.equal(await online.entries(SHELL_CACHE).get(url).clone().text(), body);

    const offline = boot(async () => { throw networkError; });
    offline.entries(SHELL_CACHE).set(url, saved());
    await assert.rejects(
      offline.event("fetch", { request: new Request(url) }),
      (error) => error === networkError, file);
    assert.deepEqual(offline.writes, []);
    assert.equal(await offline.entries(SHELL_CACHE).get(url).clone().text(), body);
  }

  // A healthy saved shell is still served without touching the
  // network, exactly as before.
  let fetches = 0;
  const healthy = boot(async () => { fetches++; throw networkError; });
  healthy.entries(SHELL_CACHE).set(absolute("app.js"),
    new Response("const good = true;", { headers: { "Content-Type": "text/javascript" } }));
  assert.equal(await (await healthy.event("fetch",
    { request: new Request(absolute("app.js")) })).text(), "const good = true;");
  assert.equal(fetches, 0);
});

test("saved shell with broken status or provenance is not served (Q-03 slice 8)", async () => {
  const url = absolute("app.js");
  const networkError = new Error("network offline");
  const js = { headers: { "Content-Type": "text/javascript" } };
  const broken = [
    () => new Response("const saved = true;", { status: 500, ...js }),
    () => new Response("const saved = true;", { status: 404, ...js }),
    () => new Response("const saved = true;", { status: 201, ...js }),
    () => {
      const res = new Response("const saved = true;", js);
      Object.defineProperty(res, "type", { value: "cors" });
      return res;
    },
    () => {
      const res = new Response("const saved = true;", js);
      Object.defineProperty(res, "redirected", { value: true });
      return res;
    },
    () => {
      const res = new Response("const saved = true;", js);
      Object.defineProperty(res, "type", { value: "opaque" });
      return res;
    },
  ];
  // CacheStorage.match preserves status/redirected/type; the
  // harness clone drops the latter two, so restore them.
  const matchResponse = (saved) => {
    const copy = saved.clone();
    if (saved.redirected) {
      Object.defineProperty(copy, "redirected", { value: true });
    }
    if (saved.type !== "default") {
      Object.defineProperty(copy, "type", { value: saved.type });
    }
    return copy;
  };
  for (const make of broken) {
    const online = boot(async (requestUrl) => shellResponse(requestUrl, null),
      { matchResponse });
    online.entries(SHELL_CACHE).set(url, make());
    const served = await online.event("fetch", { request: new Request(url) });
    assert.equal(served.status, 200);
    assert.equal(await served.text(), "const good = true;");
    assert.deepEqual(online.writes, []);
    // The broken entry is left in place, not deleted or rewritten.
    assert.equal(
      await online.entries(SHELL_CACHE).get(url).clone().text(),
      "const saved = true;");

    const offline = boot(async () => { throw networkError; }, { matchResponse });
    offline.entries(SHELL_CACHE).set(url, make());
    await assert.rejects(
      offline.event("fetch", { request: new Request(url) }),
      (error) => error === networkError);
    assert.deepEqual(offline.writes, []);
  }

  for (const type of ["basic", "default"]) {
    const healthy = boot(async () => { throw networkError; }, { matchResponse });
    const saved = new Response("const saved = true;", js);
    Object.defineProperty(saved, "type", { value: type });
    healthy.entries(SHELL_CACHE).set(url, saved);
    const served = await healthy.event("fetch", { request: new Request(url) });
    assert.equal(await served.text(), "const saved = true;", type);
    assert.deepEqual(healthy.writes, []);
  }
});

test("saved shell under a wrong or missing Content-Type is not served (Q-03 slice 9)", async () => {
  const networkError = new Error("network offline");
  // A plausible body under a type install would never have stored:
  // the validated network copy stands online, its error offline,
  // and the entry is left in place either way.
  const cases = [
    ["app.js", "const saved = true;", "text/html"],
    ["style.css", "body{color:red}", "text/javascript"],
    ["index.html",
      '<!doctype html><!-- saved --><button id="search"></button><script type="module" src="app.js"></script>',
      "text/plain"],
    ["manifest.webmanifest", '{"start_url":"./saved"}', "text/plain"],
    ["icons/icon-192.png", "saved-png", "image/svg+xml"],
  ];
  for (const [file, body, type] of cases) {
    const url = absolute(file);
    const saved = () => new Response(body, { headers: { "Content-Type": type } });
    const online = boot(async (requestUrl) => shellResponse(requestUrl, null));
    online.entries(SHELL_CACHE).set(url, saved());
    const served = await online.event("fetch", { request: new Request(url) });
    assert.notEqual(await served.text(), body, file);
    assert.deepEqual(online.writes, []);
    assert.equal(await online.entries(SHELL_CACHE).get(url).clone().text(), body);

    const offline = boot(async () => { throw networkError; });
    offline.entries(SHELL_CACHE).set(url, saved());
    await assert.rejects(
      offline.event("fetch", { request: new Request(url) }),
      (error) => error === networkError, file);
    assert.deepEqual(offline.writes, []);
    assert.equal(await offline.entries(SHELL_CACHE).get(url).clone().text(), body);
  }

  // No Content-Type at all is a miss too.
  const url = absolute("app.js");
  const untyped = boot(async () => { throw networkError; });
  untyped.entries(SHELL_CACHE).set(url,
    new Response(new TextEncoder().encode("const saved = true;")));
  await assert.rejects(
    untyped.event("fetch", { request: new Request(url) }),
    (error) => error === networkError);
  assert.deepEqual(untyped.writes, []);

  // Parameters and case do not change the type install accepted:
  // the healthy saved shell is still served without the network.
  let fetches = 0;
  const healthy = boot(async () => { fetches++; throw networkError; });
  healthy.entries(SHELL_CACHE).set(url, new Response("const saved = true;", {
    headers: { "Content-Type": "Text/JavaScript; charset=UTF-8" },
  }));
  const served = await healthy.event("fetch", { request: new Request(url) });
  assert.equal(await served.text(), "const saved = true;");
  assert.equal(fetches, 0);
});

test("shell cache disappearance is incomplete, and reinstall restores offline serving (Q-03 slice 10)", async () => {
  // Storage eviction can drop the whole shell cache while saved
  // prefecture data survives. The readiness check must say
  // incomplete (never saved), offline loading must fail honestly
  // instead of fabricating a shell, and a fresh install of the
  // same shell version must restore offline serving without
  // touching the saved data. Mock storage only: real-browser
  // eviction and iPhone reopening stay separate acceptance.
  const networkError = new Error("network offline");
  const dataUrl = absolute("data/14.json");
  const appUrl = absolute("app.js");
  const get = (sw, url) => sw.event("fetch", { request: new Request(url) });
  const pageStorage = (storage) => ({
    match: async (file, { cacheName }) =>
      storage.get(cacheName)?.get(absolute(file))?.clone(),
  });

  const installed = boot(async (url) => shellResponse(url, null));
  await installed.event("install");
  installed.entries(DATA_CACHE).set(dataUrl, new Response('{"saved":true}'));
  const storage = installed.storage;

  let fetches = 0;
  const offline = () => boot(async () => { fetches++; throw networkError; }, { storage });
  assert.equal(await (await get(offline(), appUrl)).text(), "const good = true;");
  assert.equal(fetches, 0);
  assert.equal((await readAppShellStorage(pageStorage(storage))).state, "saved");

  // The shell cache vanishes; saved data remains.
  storage.delete(SHELL_CACHE);
  const readiness = await readAppShellStorage(pageStorage(storage));
  assert.deepEqual(readiness, {
    state: "incomplete", present: 0, total: SHELL_FILES.length, missing: SHELL_FILES,
  });
  assert.equal(describeAppShellStorage(readiness).warn, true);
  await assert.rejects(get(offline(), appUrl), (error) => error === networkError);
  assert.equal(await (await get(offline(), dataUrl)).text(), '{"saved":true}');

  // Online, the validated network copy loads, but an ordinary
  // fetch does not rewrite the shell cache by itself.
  const online = boot(async (url) => shellResponse(url, null), { storage });
  assert.equal(await (await get(online, appUrl)).text(), "const good = true;");
  assert.deepEqual(online.writes, []);
  assert.ok(!storage.has(SHELL_CACHE));

  // Re-preparation: installing again (no same-name collision now)
  // restores the complete shell and keeps the saved data.
  const reinstalled = boot(async (url) => shellResponse(url, null), { storage });
  await reinstalled.event("install");
  await reinstalled.event("activate");
  assert.deepEqual(reinstalled.writes,
    SHELL_FILES.map((file) => [SHELL_CACHE, absolute(file)]));
  assert.equal((await readAppShellStorage(pageStorage(storage))).state, "saved");
  fetches = 0;
  assert.equal(await (await get(offline(), appUrl)).text(), "const good = true;");
  assert.equal(fetches, 0);
  assert.equal(await (await get(offline(), dataUrl)).text(), '{"saved":true}');
});

test("data cache disappearance keeps the shell, fails data honestly, and stores nothing (Q-03 slice 11)", async () => {
  // Mirror of slice 10: storage eviction can drop the whole data
  // cache while the shell survives. The shell must keep serving
  // offline, saved-data reads (legacy, v2, manifest, pet overlay)
  // must fail with the network error instead of fabricating data
  // or claiming a saved copy, and the worker must neither store
  // the unvalidated network copy nor recreate the data cache by
  // itself. Re-saving stays the page's explicit preparation step.
  // Mock storage only: real-browser eviction stays separate.
  const networkError = new Error("network offline");
  const appUrl = absolute("app.js");
  const dataUrls = [
    absolute("data/14.json"),
    absolute("data/v2/14.json"),
    absolute("data/manifest.json"),
    absolute("data/pet-status.json"),
  ];
  const get = (sw, url) => sw.event("fetch", { request: new Request(url) });
  const pageStorage = (storage) => ({
    match: async (file, { cacheName }) =>
      storage.get(cacheName)?.get(absolute(file))?.clone(),
  });

  const installed = boot(async (url) => shellResponse(url, null));
  await installed.event("install");
  for (const url of dataUrls) {
    installed.entries(DATA_CACHE).set(url, new Response('{"saved":true}'));
  }
  const storage = installed.storage;

  const offlineUrls = [];
  const offline = boot(async (request) => {
    offlineUrls.push(request.url);
    throw networkError;
  }, { storage });
  assert.equal(await (await get(offline, dataUrls[0])).text(), '{"saved":true}');
  assert.deepEqual(offlineUrls, []);

  // The data cache vanishes; the shell remains.
  storage.delete(DATA_CACHE);
  assert.equal((await readAppShellStorage(pageStorage(storage))).state, "saved");
  assert.equal(await (await get(offline, appUrl)).text(), "const good = true;");
  assert.deepEqual(offlineUrls, []);
  for (const url of dataUrls) {
    await assert.rejects(get(offline, url), (error) => error === networkError);
  }
  assert.deepEqual(offlineUrls, dataUrls);
  assert.ok(!storage.has(DATA_CACHE));

  // Online, the network copy is served for the page to validate,
  // but the worker writes nothing and does not recreate the cache:
  // an ordinary fetch must not silently re-save prefecture data.
  const onlineUrls = [];
  const online = boot(async (request) => {
    onlineUrls.push(request.url);
    return new Response('{"fresh":true}', {
      headers: { "Content-Type": "application/json" },
    });
  }, { storage });
  for (const url of dataUrls) {
    assert.equal(await (await get(online, url)).text(), '{"fresh":true}');
  }
  assert.deepEqual(onlineUrls, dataUrls);
  assert.deepEqual(online.writes, []);
  assert.ok(!storage.has(DATA_CACHE));
  assert.equal((await readAppShellStorage(pageStorage(storage))).state, "saved");

  // Activation after the disappearance claims clients without
  // recreating the data cache or touching the shell.
  const activated = boot(async () => { throw networkError; }, { storage });
  await activated.event("activate");
  assert.equal(activated.claimed(), 1);
  assert.ok(!storage.has(DATA_CACHE));
  assert.equal((await readAppShellStorage(pageStorage(storage))).state, "saved");
  assert.equal(await (await get(activated, appUrl)).text(), "const good = true;");
});

test("partial data entry loss keeps other prefectures and never rewrites the missing one (Q-03 slice 12)", async () => {
  // Partial eviction: one saved prefecture entry disappears while
  // the manifest, another prefecture and the shell survive. The
  // survivors must keep serving offline, the missing prefecture
  // must fail honestly offline, and an ordinary online fetch must
  // not silently re-save it -- re-preparation is the page's
  // explicit step. These are worker responses, not a page
  // rendering or saved-prefecture status test.
  const networkError = new Error("network offline");
  const keptUrl = absolute("data/14.json");
  const lostUrl = absolute("data/v2/13.json");
  const manifestUrl = absolute("data/manifest.json");
  const get = (sw, url) => sw.event("fetch", { request: new Request(url) });

  const installed = boot(async (url) => shellResponse(url, null));
  await installed.event("install");
  installed.entries(DATA_CACHE).set(keptUrl, new Response('{"prefecture":14}'));
  installed.entries(DATA_CACHE).set(lostUrl, new Response('{"prefecture":13}'));
  installed.entries(DATA_CACHE).set(manifestUrl, new Response('{"manifest":true}'));
  const storage = installed.storage;

  storage.get(DATA_CACHE).delete(lostUrl);

  let fetches = 0;
  const offline = () => boot(async () => { fetches++; throw networkError; }, { storage });
  assert.equal(await (await get(offline(), absolute("app.js"))).text(), "const good = true;");
  assert.equal(await (await get(offline(), keptUrl)).text(), '{"prefecture":14}');
  assert.equal(await (await get(offline(), manifestUrl)).text(), '{"manifest":true}');
  assert.equal(fetches, 0);
  await assert.rejects(get(offline(), lostUrl), (error) => error === networkError);
  assert.ok(!storage.get(DATA_CACHE).has(lostUrl));

  const online = boot(
    async () => new Response('{"prefecture":13,"fresh":true}', {
      headers: { "Content-Type": "application/json" },
    }),
    { storage },
  );
  assert.equal(
    await (await get(online, lostUrl)).text(),
    '{"prefecture":13,"fresh":true}',
  );
  assert.deepEqual(online.writes, []);
  assert.ok(!storage.get(DATA_CACHE).has(lostUrl));
  assert.equal(
    await storage.get(DATA_CACHE).get(keptUrl).clone().text(),
    '{"prefecture":14}',
  );
});

test("install storage-open failure keeps old shell and saved data, leaves no candidate (Q-03 slice 14)", async () => {
  // Capacity exhaustion can surface at caches.has/open, before any
  // put: the install must fail honestly, write nothing, and leave
  // the previous shell and saved prefecture data untouched.
  const prior = "safety-kit-jp-shell-v74";
  const saved = absolute("data/14.json");
  for (const options of [{ failOpen: true }, { failHas: true }]) {
    const sw = boot(async (url) => shellResponse(url, null), options);
    sw.entries(prior).set(scope, new Response("old shell"));
    sw.entries(DATA_CACHE).set(saved, new Response('{"saved":true}'));
    await assert.rejects(sw.event("install"), /cache storage unavailable/);
    assert.equal(sw.skipped(), 0);
    assert.deepEqual(sw.writes, []);
    assert.ok(!sw.storage.has(SHELL_CACHE));
    assert.equal(await sw.entries(prior).get(scope).text(), "old shell");
    assert.equal(await sw.entries(DATA_CACHE).get(saved).clone().text(), '{"saved":true}');
  }
});
