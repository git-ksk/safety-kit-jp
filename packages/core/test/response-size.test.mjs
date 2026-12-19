import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import {
  getHazardAt,
  getSeismicHazard,
  HazardTileCache,
} from "../dist/index.js";
// Internal helpers, not part of the public API.
import {
  fetchText,
  MAX_TEXT_RESPONSE_BYTES,
  readResponseBytes,
} from "../dist/types.js";

// Response bodies from upstream servers are untrusted input to
// long-lived watcher/MCP processes: an unbounded body must be a
// fail-closed error, never buffered whole or truncated-and-parsed.

test("readResponseBytes returns bodies within the cap", async () => {
  const bytes = await readResponseBytes(new Response("hello"), 16);
  assert.equal(new TextDecoder().decode(bytes), "hello");
});

test("readResponseBytes rejects a streamed body over the cap", async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("x".repeat(64)));
      controller.enqueue(new TextEncoder().encode("y".repeat(64)));
      controller.close();
    },
  });
  await assert.rejects(
    readResponseBytes(new Response(stream), 100),
    /exceeded 100 bytes/,
  );
});

test("readResponseBytes rejects declared content-length over the cap without reading", async () => {
  let pulled = false;
  const stream = new ReadableStream({
    pull() {
      pulled = true;
    },
  });
  const res = new Response(stream, {
    headers: { "content-length": "1000000" },
  });
  await assert.rejects(readResponseBytes(res, 100), /exceeded 100 bytes/);
  assert.equal(pulled, false);
});

test("readResponseBytes enforces the cap without a readable stream", async () => {
  // Hand-built mocks (and some fetch implementations) expose no body
  // stream; the arrayBuffer() fallback must enforce the same cap.
  const mock = (text) => ({
    headers: { get: () => null },
    body: null,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
  });
  const bytes = await readResponseBytes(mock("hello"), 16);
  assert.equal(new TextDecoder().decode(bytes), "hello");
  await assert.rejects(
    readResponseBytes(mock("x".repeat(64)), 16),
    /exceeded 16 bytes/,
  );
});

test("fetchText fails closed on an oversized body, with source and disclaimer", async () => {
  const res = await fetchText("https://example.invalid/feed.xml", async () =>
    new Response("small", {
      headers: {
        "content-length": String(MAX_TEXT_RESPONSE_BYTES + 1),
      },
    }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "network");
  assert.match(res.error.message, /exceeded/);
  assert.equal(res.source.url, "https://example.invalid/feed.xml");
  assert.ok(res.source.retrievedAt);
  assert.ok(res.disclaimer.length > 0);
});

test("getSeismicHazard fails closed on an oversized body", async () => {
  const res = await getSeismicHazard(
    { lat: 35.4657, lon: 139.6223 },
    {
      fetchFn: async () =>
        new Response("{}", {
          headers: { "content-length": String(5 * 1024 * 1024) },
        }),
    },
  );
  assert.equal(res.ok, false);
  assert.match(res.error.message, /exceeded/);
  assert.match(res.source.name, /J-SHIS/);
});

test("getHazardAt reports an oversized tile as a layer error, never not-colored", async () => {
  const res = await getHazardAt({
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2"],
    tileCache: false,
    fetchFn: async () =>
      new Response("not a png", {
        headers: { "content-length": String(5 * 1024 * 1024) },
      }),
  });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /flood-l2: response body exceeded/);
});

// Redirects must never be followed: a 3xx would otherwise bypass the
// same-origin checks applied to URLs from feed content and could
// steer a long-lived process to an arbitrary (e.g. link-local)
// origin. The mocks below emulate the real fetch contract for
// redirect:"error" (reject) vs the default (follow), and record every
// URL actually fetched.
function redirectingFetch(fetched) {
  return async (url, init) => {
    fetched.push(String(url));
    if (init?.redirect === "error") {
      throw new TypeError("fetch failed: redirect mode is set to error");
    }
    // Default mode would follow the 302 to the second origin.
    fetched.push("https://169.254.169.254/latest/meta-data/");
    return new Response("redirected body", { status: 200 });
  };
}

test("fetchText refuses redirects and never fetches the 302 target", async () => {
  const fetched = [];
  const res = await fetchText(
    "https://example.invalid/feed.xml",
    redirectingFetch(fetched),
  );
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "network");
  assert.deepEqual(fetched, ["https://example.invalid/feed.xml"]);
});

test("getSeismicHazard refuses redirects and never fetches the 302 target", async () => {
  const fetched = [];
  const res = await getSeismicHazard(
    { lat: 35.4657, lon: 139.6223 },
    { fetchFn: redirectingFetch(fetched) },
  );
  assert.equal(res.ok, false);
  assert.equal(fetched.length, 1);
  assert.match(fetched[0], /j-shis|meshinfo/);
});

test("getHazardAt refuses tile redirects, layer error never not-colored", async () => {
  const fetched = [];
  const res = await getHazardAt({
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2"],
    tileCache: false,
    fetchFn: redirectingFetch(fetched),
  });
  assert.equal(res.ok, false);
  assert.equal(fetched.length, 1);
});

test("readResponseBytes boundary: exactly at cap passes, cap+1 fails", async () => {
  const atCap = await readResponseBytes(new Response("x".repeat(100)), 100);
  assert.equal(atCap.byteLength, 100);
  await assert.rejects(
    readResponseBytes(new Response("x".repeat(101)), 100),
    /exceeded 100 bytes/,
  );
  // Declared length exactly at cap is not rejected up front.
  const declared = await readResponseBytes(
    new Response("x".repeat(100), { headers: { "content-length": "100" } }),
    100,
  );
  assert.equal(declared.byteLength, 100);
  await assert.rejects(
    readResponseBytes(
      new Response("x", { headers: { "content-length": "101" } }),
      100,
    ),
    /exceeded 100 bytes/,
  );
});

// An injected fetchFn may ignore redirect:"error" and follow the
// 3xx itself; the resulting response must still be refused, so a
// body from another origin is never attributed to the official
// URL (the WBGT readers already check this; these paths did not).
function followedRedirectResponse(status = 200) {
  return {
    redirected: true,
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    body: null,
    arrayBuffer: async () =>
      new TextEncoder().encode("redirected body").buffer,
  };
}

test("fetchText refuses a response obtained by following a redirect", async () => {
  const res = await fetchText(
    "https://example.invalid/feed.xml",
    async () => followedRedirectResponse(),
  );
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "network");
  assert.match(res.error.message, /redirected/);
  assert.equal(res.source.url, "https://example.invalid/feed.xml");
  // The non-redirected form still passes as before.
  const direct = await fetchText(
    "https://example.invalid/feed.xml",
    async () => new Response("direct body"),
  );
  assert.equal(direct.ok, true);
  assert.equal(direct.data, "direct body");
});

test("fetchText fails closed on a malformed response object (Q-09)", async () => {
  let cancels = 0;
  const malformed = [
    null,
    undefined,
    42,
    { ok: "yes", body: { cancel: async () => { cancels += 1; } } },
    { get ok() { throw new Error("getter boom"); } },
  ];
  for (const value of malformed) {
    const res = await fetchText(
      "https://example.invalid/feed.xml",
      async () => value,
    );
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "network");
    assert.match(res.error.message, /malformed response/);
    assert.equal(res.source.url, "https://example.invalid/feed.xml");
  }
  // The unread body of a malformed object response is still cancelled.
  assert.equal(cancels, 1);
  // A genuine Response still passes as before.
  const direct = await fetchText(
    "https://example.invalid/feed.xml",
    async () => new Response("direct body"),
  );
  assert.equal(direct.ok, true);
  assert.equal(direct.data, "direct body");
});

test("hazard tile and J-SHIS fail closed on malformed responses (Q-09)", async () => {
  // Hazard: a null resolution is a layer error, never cached, so a
  // genuine 404 on the next call is still a cacheable no-tile.
  const cache = new HazardTileCache();
  let fetches = 0;
  const args = {
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2"],
    tileCache: cache,
  };
  const malformed = await getHazardAt({
    ...args,
    fetchFn: async () => { fetches += 1; return null; },
  });
  assert.equal(malformed.ok, false);
  assert.match(malformed.error.message, /malformed response/);
  const noTile = await getHazardAt({
    ...args,
    fetchFn: async () => { fetches += 1; return new Response(null, { status: 404 }); },
  });
  assert.equal(fetches, 2);
  assert.equal(noTile.ok, true);
  assert.equal(noTile.data.layers[0].status, "no-tile");

  // J-SHIS: malformed resolutions are network errors, not throws.
  for (const value of [null, { ok: "yes" }]) {
    const res = await getSeismicHazard(
      { lat: 35.4657, lon: 139.6223 },
      { fetchFn: async () => value },
    );
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "network");
    assert.match(res.error.message, /malformed response/);
  }
});

test("fetchers fail closed on invalid or unreadable response metadata", async () => {
  const url = "https://example.invalid/feed.xml";
  const point = { lat: 35.4657, lon: 139.6223 };
  const privateDiagnostic = "adapter internal diagnostic";
  const brokenResponses = [
    { ok: true },
    { ok: true, status: "200" },
    { ok: true, status: 200.5 },
    { ok: false, status: 600 },
    { ok: true, status: 404 },
    { ok: false, status: 200 },
    { ok: true, status: 200, redirected: "no" },
    { ok: true, get status() { throw new Error(privateDiagnostic); } },
    { ok: true, status: 200, get redirected() { throw new Error(privateDiagnostic); } },
  ];
  for (const shape of brokenResponses) {
    let reads = 0;
    let cancels = 0;
    const value = Object.defineProperties({
      body: {
        getReader() { reads += 1; throw new Error("unexpected body read"); },
        async cancel() { cancels += 1; },
      },
    }, Object.getOwnPropertyDescriptors(shape));
    const fetchFn = async () => value;
    for (const result of [
      await fetchText(url, fetchFn),
      await getHazardAt({ ...point, layers: ["flood-l2"], tileCache: false, fetchFn }),
      await getSeismicHazard(point, { fetchFn }),
    ]) {
      assert.equal(result.ok, false);
      assert.equal(result.error.kind, "network");
      assert.match(result.error.message, /malformed response/);
      assert.ok(!result.error.message.includes(privateDiagnostic));
      assert.ok(result.source.retrievedAt);
    }
    assert.equal(reads, 0);
    assert.equal(cancels, 3);
  }
});

test("all three fetchers only read response metadata once", async () => {
  const point = { lat: 35.4657, lon: 139.6223 };
  const withStatus = (status) => {
    const calls = { ok: 0, status: 0, redirected: 0 };
    const value = { ok: status === 200, status, redirected: false };
    const response = {
      body: null,
      arrayBuffer: async () => new TextEncoder().encode("fixture").buffer,
    };
    for (const key of Object.keys(calls)) {
      Object.defineProperty(response, key, {
        get() {
          assert.equal(++calls[key], 1, `unexpected second read of ${key}`);
          return value[key];
        },
      });
    }
    return { fetchFn: async () => response, calls };
  };
  const http = withStatus(503);
  const text = await fetchText("https://example.invalid/feed.xml", http.fetchFn);
  assert.equal(text.ok, false);
  assert.match(text.error.message, /HTTP 503/);
  assert.deepEqual(http.calls, { ok: 1, status: 1, redirected: 1 });

  const tiles = withStatus(404);
  const hazard = await getHazardAt({ ...point, layers: ["flood-l2"], tileCache: false, fetchFn: tiles.fetchFn });
  assert.equal(hazard.ok, true);
  assert.equal(hazard.data.layers[0].status, "no-tile");
  assert.deepEqual(tiles.calls, { ok: 1, status: 1, redirected: 1 });

  const jshis = withStatus(503);
  const seismic = await getSeismicHazard(point, { fetchFn: jshis.fetchFn });
  assert.equal(seismic.ok, false);
  assert.equal(seismic.error.kind, "http");
  assert.match(seismic.error.message, /HTTP 503/);
  assert.deepEqual(jshis.calls, { ok: 1, status: 1, redirected: 1 });
});

test("valid injected responses and native Response.error preserve their results", async () => {
  const url = "https://example.invalid/feed.xml";
  const success = await fetchText(url, async () => ({
    status: 200, ok: true, body: null,
    arrayBuffer: async () => new TextEncoder().encode("fixture").buffer,
  }));
  assert.equal(success.ok, true);
  assert.equal(success.data, "fixture");
  const networkResponse = await fetchText(url, async () => Response.error());
  assert.equal(networkResponse.ok, false);
  assert.equal(networkResponse.error.kind, "http");
  assert.match(networkResponse.error.message, /HTTP 0/);
});

test("bad hazard metadata or body does not poison sibling layers or the 404 cache", async () => {
  const tileCache = new HazardTileCache();
  let floodFetches = 0;
  let tsunamiFetches = 0;
  const args = {
    lat: 35.4657, lon: 139.6223,
    layers: ["flood-l2", "tsunami"], tileCache,
    fetchFn: async (url) => {
      if (!url.includes("01_flood")) {
        tsunamiFetches += 1;
        return new Response(null, { status: 404 });
      }
      floodFetches += 1;
      if (floodFetches === 1) return { ok: true, status: 404 };
      if (floodFetches === 2) {
        return { ok: true, status: 200, body: null, arrayBuffer: async () => { throw "adapter interrupted"; } };
      }
      return new Response(null, { status: 404 });
    },
  };
  for (const error of ["malformed response", "failed to read tile body"]) {
    const batch = await getHazardAt(args);
    assert.equal(batch.ok, true);
    assert.equal(batch.data.layers[0].status, "error");
    assert.equal(batch.data.layers[0].error, error);
    assert.equal(batch.data.layers[1].status, "no-tile");
  }
  for (const servedFromCache of [false, true]) {
    const batch = await getHazardAt(args);
    assert.equal(batch.ok, true);
    assert.equal(batch.data.layers[0].status, "no-tile");
    assert.equal(batch.data.layers[0].tileFromCache, servedFromCache);
  }
  assert.equal(floodFetches, 3);
  assert.equal(tsunamiFetches, 1);
});

test("getSeismicHazard refuses a followed redirect, not a J-SHIS answer", async () => {
  const res = await getSeismicHazard(
    { lat: 35.4657, lon: 139.6223 },
    { fetchFn: async () => followedRedirectResponse() },
  );
  assert.equal(res.ok, false);
  assert.match(res.error.message, /redirected/);
});

test("getHazardAt refuses a followed redirect and never caches it as no-tile", async () => {
  const cache = new HazardTileCache();
  let fetches = 0;
  const args = {
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2"],
    tileCache: cache,
  };
  const redirected = await getHazardAt({
    ...args,
    fetchFn: async () => {
      fetches += 1;
      return followedRedirectResponse(404);
    },
  });
  assert.equal(redirected.ok, false);
  assert.match(redirected.error.message, /redirected/);
  // A genuine non-redirected 404 is still a cacheable no-tile, and
  // reaching the network again proves the redirect was not cached.
  const noTile = await getHazardAt({
    ...args,
    fetchFn: async () => {
      fetches += 1;
      return new Response(null, { status: 404 });
    },
  });
  assert.equal(fetches, 2);
  assert.equal(noTile.ok, true);
  assert.equal(noTile.data.layers[0].status, "no-tile");
});

test("refused responses have their unread bodies cancelled (Q-09)", async () => {
  let cancels = 0;
  const unread = (fields) => ({
    headers: { get: () => null },
    body: { cancel: async () => { cancels += 1; } },
    arrayBuffer: async () => new ArrayBuffer(0),
    ...fields,
  });

  // fetchText: followed redirect and HTTP error both cancel.
  const redirected = await fetchText(
    "https://example.invalid/feed.xml",
    async () => unread({ redirected: true, ok: true, status: 200 }),
  );
  assert.equal(redirected.ok, false);
  const httpError = await fetchText(
    "https://example.invalid/feed.xml",
    async () => unread({ redirected: false, ok: false, status: 503 }),
  );
  assert.equal(httpError.ok, false);
  assert.equal(httpError.error.kind, "http");
  assert.equal(cancels, 2);

  // J-SHIS followed redirect cancels; a normal answer is still read.
  const seismic = await getSeismicHazard(
    { lat: 35.4657, lon: 139.6223 },
    { fetchFn: async () => unread({ redirected: true, ok: true, status: 200 }) },
  );
  assert.equal(seismic.ok, false);
  assert.equal(cancels, 3);

  // Hazard tile 404 (cacheable no-tile) and HTTP error cancel too.
  const args = { lat: 35.4657, lon: 139.6223, layers: ["flood-l2"], tileCache: new HazardTileCache() };
  const noTile = await getHazardAt({
    ...args,
    fetchFn: async () => unread({ redirected: false, ok: false, status: 404 }),
  });
  assert.equal(noTile.ok, true);
  assert.equal(noTile.data.layers[0].status, "no-tile");
  const tileError = await getHazardAt({
    ...args, tileCache: new HazardTileCache(),
    fetchFn: async () => unread({ redirected: false, ok: false, status: 500 }),
  });
  assert.equal(tileError.ok, false);
  assert.equal(cancels, 5);

  // A body whose cancel throws must not mask the refusal.
  const hostile = await fetchText(
    "https://example.invalid/feed.xml",
    async () => ({
      redirected: true, ok: true, status: 200,
      headers: { get: () => null },
      body: { cancel: () => { throw new Error("boom"); } },
      arrayBuffer: async () => new ArrayBuffer(0),
    }),
  );
  assert.equal(hostile.ok, false);
  assert.match(hostile.error.message, /redirected/);
});

test("a cancel that throws or returns no promise does not mask the byte cap (Q-09)", async () => {
  // Within-cap bodies still read as before.
  assert.equal(
    new TextDecoder().decode(await readResponseBytes(new Response("hello"), 16)),
    "hello",
  );
  for (const cancel of [() => { throw new Error("boom"); }, () => undefined]) {
    // Declared length over the cap: refused before reading.
    await assert.rejects(
      readResponseBytes({
        headers: { get: () => "101" },
        body: { cancel, getReader: () => { throw new Error("must not read"); } },
      }, 100),
      /exceeded 100 bytes/,
    );
    // Streamed body over the cap.
    await assert.rejects(
      readResponseBytes({
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => ({ done: false, value: new Uint8Array(101) }),
            cancel,
          }),
        },
      }, 100),
      /exceeded 100 bytes/,
    );
  }
});

test("malformed body chunks are refused, never coerced to bytes (Q-09)", async () => {
  // Normal streamed and stream-less bodies still read as before.
  assert.equal(
    new TextDecoder().decode(await readResponseBytes(new Response("hello"), 16)),
    "hello",
  );
  for (const value of ["ab", [65, 66], { byteLength: 2 }, undefined, null]) {
    let cancels = 0;
    await assert.rejects(
      readResponseBytes({
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => ({ done: false, value }),
            cancel: async () => { cancels += 1; },
          }),
        },
      }, 100),
      /not a Uint8Array/,
    );
    assert.equal(cancels, 1);
  }
  for (const buffer of ["ab", [65, 66], null]) {
    await assert.rejects(
      readResponseBytes({
        headers: { get: () => null },
        body: null,
        arrayBuffer: async () => buffer,
      }, 100),
      /not an ArrayBuffer/,
    );
  }
});

test("readResponseBytes releases the reader after success and after a rejected read", async () => {
  const response = new Response("ok");
  await readResponseBytes(response, 2);
  assert.equal(response.body.locked, false);

  const stream = new ReadableStream({
    pull(controller) { controller.error(new Error("read interrupted")); },
  });
  await assert.rejects(readResponseBytes(new Response(stream), 2), /read interrupted/);
  assert.equal(stream.locked, false);
});

test("readResponseBytes reports refusal before deferred cancellation finishes", async () => {
  for (const [value, reason] of [
    [new Uint8Array([65, 66, 67]), /exceeded 2 bytes/],
    ["not-bytes", /not a Uint8Array/],
  ]) {
    let completeCleanup;
    const cleanup = new Promise((resolve) => { completeCleanup = resolve; });
    let cancellations = 0;
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(value); },
      cancel() {
        cancellations += 1;
        return cleanup;
      },
    });
    const check = assert.rejects(readResponseBytes(new Response(stream), 2), reason);
    try {
      assert.equal(await Promise.race([
        check.then(() => "refused"),
        nextTurn("still waiting"),
      ]), "refused");
      assert.equal(cancellations, 1);
      assert.equal(stream.locked, false);
    } finally {
      completeCleanup();
      await check;
    }
  }
});

test("readResponseBytes accepts cross-realm Uint8Array and Buffer chunks", async () => {
  const [foreign, nodeBuffer] = [runInNewContext("new Uint8Array([65])"), Buffer.from("B")];
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(foreign);
      controller.enqueue(nodeBuffer);
      controller.close();
    },
  });
  assert.equal(new TextDecoder().decode(await readResponseBytes(new Response(stream), 2)), "AB");
});

test("readResponseBytes accepts a cross-realm ArrayBuffer in a stream-less response", async () => {
  const foreign = runInNewContext("new Uint8Array([65, 66]).buffer");
  const bytes = await readResponseBytes({ body: null, arrayBuffer: async () => foreign }, 2);
  assert.deepEqual(Array.from(bytes), [65, 66]);
  await assert.rejects(
    readResponseBytes({ body: null, arrayBuffer: async () => foreign }, 1),
    /exceeded 1 bytes/,
  );
});
