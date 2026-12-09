import { test } from "node:test";
import assert from "node:assert/strict";
import { getHazardAt, getSeismicHazard } from "../dist/index.js";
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
