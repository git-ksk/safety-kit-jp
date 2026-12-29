import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import {
  saveOfflineVectorBundle,
  deleteOfflineVectorBundle,
  OfflineVectorOutcomeUnknownError,
} from "../experiments/offline-map/offline-map-vector-store.mjs";

const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
});
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const payload = (seed, length) =>
  Uint8Array.from({ length }, (_, i) => (seed + i * 31) % 256);
const encoder = new TextEncoder();
const savedAt = "2026-12-29T00:00:00.000Z";
const nowMs = Date.parse("2026-12-29T12:00:00Z");

const requiredStarts = () => {
  const starts = [0, 12288, 65280];
  for (let start = 19968; start <= 40704; start += 256) starts.push(start);
  return starts.sort((a, b) => a - b);
};

const syntheticStyle = () => ({
  version: 8,
  sources: { synthetic: { type: "vector", tiles: ["{z}/{x}/{y}"],
    attribution: "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors" } },
  sprite: "sprite:synthetic",
  glyphs: "glyph:synthetic/{fontstack}/{range}",
  layers: [
    { id: "background", type: "background" },
    { id: "place-labels", type: "symbol", source: "synthetic",
      layout: { "text-field": ["get", "name:ja"],
        "text-font": ["Noto Sans JP"], "icon-image": "shelter" } },
  ],
});

// Deterministic synthetic resources; no real map resource is used.
const fixture = ({ glyphStarts = requiredStarts() } = {}) => {
  const blobs = [
    ...plan.tiles.map((tile, i) => ({
      kind: "tile", id: `${tile.z}/${tile.x}/${tile.y}`,
      bytes: payload(i + 1, 64 + i),
    })),
    { kind: "style", id: "style:synthetic",
      bytes: encoder.encode(JSON.stringify(syntheticStyle())) },
    { kind: "sprite", id: "sprite:synthetic",
      bytes: encoder.encode(JSON.stringify({
        shelter: { width: 24, height: 24, x: 0, y: 0, pixelRatio: 1 },
      })) },
    ...glyphStarts.map((start, i) => ({
      kind: "glyph",
      id: `glyph:synthetic/Noto Sans JP/${start}-${start + 255}`,
      bytes: payload(203 + i, 80),
    })),
  ];
  const entries = blobs.map(blob => ({
    kind: blob.kind, id: blob.id,
    byteCount: blob.bytes.byteLength, sha256: sha256(blob.bytes),
  }));
  const total = entries.reduce((sum, e) => sum + e.byteCount, 0);
  const session = { tileFetchStarts: plan.tileCount, maxConcurrency: 4,
    receivedBytes: total };
  return { blobs, entries, session, total };
};

// Fake adapter: staging is isolated from the committed
// state and only commit replaces it, mirroring the slice-5
// contract. Hooks inject failures at each step.
const fakeStore = (hooks = {}) => {
  const store = {
    committed: new Map([["previous", new Uint8Array([9])]]),
    staging: new Map(),
    calls: [],
    async writeResource(kind, id, bytes) {
      store.calls.push(`write:${kind}:${id}`);
      if (hooks.write) await hooks.write(kind, id, bytes, store);
      store.staging.set(`${kind}:${id}`, bytes);
    },
    async commit(meta) {
      store.calls.push("commit");
      if (hooks.commit) await hooks.commit(meta, store);
      store.committed = store.staging;
      store.staging = new Map();
      store.meta = meta;
    },
    async discard() {
      store.calls.push("discard");
      if (hooks.discard) await hooks.discard(store);
      store.staging = new Map();
    },
    async deleteSaved() {
      store.calls.push("delete");
      if (hooks.delete) await hooks.delete(store);
      store.committed = new Map();
    },
  };
  return store;
};

const save = (store, data, extra = {}) => saveOfflineVectorBundle({
  plan, entries: data.entries, session: data.session, blobs: data.blobs,
  savedAt, nowMs, store, ...extra,
});

test("offline vector store: verified bundle stages and commits", async () => {
  const data = fixture();
  const store = fakeStore();
  const result = await save(store, data);
  assert.equal(result.saved, true);
  assert.equal(result.bundleVerified, true);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.renderingVerified, false);
  assert.equal(result.reason, null);
  assert.equal(result.savedAt, savedAt);
  assert.equal(result.resourceCount, data.blobs.length);
  assert.equal(result.totalBytes, data.total);
  assert.ok(Object.isFrozen(result));
  assert.equal(store.committed.size, data.blobs.length);
  assert.equal(store.committed.has("previous"), false);
  assert.deepEqual(store.meta, {
    savedAt, resourceCount: data.blobs.length, totalBytes: data.total,
  });
  for (const blob of data.blobs) {
    assert.deepEqual(store.committed.get(`${blob.kind}:${blob.id}`),
      blob.bytes);
  }
  // Adapter stays reusable after a successful save.
  assert.equal(await deleteOfflineVectorBundle(store), true);
  assert.equal(store.committed.size, 0);
});

test("offline vector store: unverified bundle never touches adapter", async () => {
  // Counterexample: break only glyph coverage. The bundle
  // must not report success and the old state must remain.
  const starts = requiredStarts().filter(start => start !== 19968);
  const data = fixture({ glyphStarts: starts });
  const store = fakeStore();
  const result = await save(store, data);
  assert.equal(result.saved, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.reason, "missing-glyph-coverage");
  assert.deepEqual(store.calls, []);
  assert.deepEqual([...store.committed.keys()], ["previous"]);
});

test("offline vector store: invalid saved-at never touches adapter", async () => {
  const data = fixture();
  const store = fakeStore();
  const result = await save(store, data, { savedAt: "2026-12-30T00:00:00.000Z" });
  assert.equal(result.saved, false);
  assert.equal(result.bundleVerified, true);
  assert.equal(result.reason, "invalid-saved-at");
  assert.deepEqual(store.calls, []);
  assert.deepEqual([...store.committed.keys()], ["previous"]);
});

test("offline vector store: write failure discards and keeps old state", async () => {
  const data = fixture();
  const failure = new Error("disk full");
  let writes = 0;
  const store = fakeStore({
    write: () => { writes += 1; if (writes === 3) throw failure; },
  });
  await assert.rejects(save(store, data), error => error === failure);
  assert.equal(store.calls.at(-1), "discard");
  assert.equal(store.calls.includes("commit"), false);
  assert.equal(store.staging.size, 0);
  assert.deepEqual([...store.committed.keys()], ["previous"]);
  // A clean discard leaves the adapter reusable.
  const retry = await save(store, data);
  assert.equal(retry.saved, true);
});

test("offline vector store: original error survives discard failure", async () => {
  // Failure-path cleanup that never finishes must not keep
  // the original write error from reaching the caller.
  const data = fixture();
  const failure = new Error("write failed");
  const store = fakeStore({
    write: () => { throw failure; },
    discard: () => new Promise(() => {}),
  });
  await assert.rejects(
    save(store, data, { cleanupTimeoutMs: 20 }),
    error => error === failure);
  // The fenced adapter refuses further work.
  await assert.rejects(deleteOfflineVectorBundle(store),
    /busy or fenced/);
  assert.deepEqual([...store.committed.keys()], ["previous"]);
});

test("offline vector store: commit failure is outcome-unknown", async () => {
  const data = fixture();
  const failure = new Error("commit crashed");
  const store = fakeStore({ commit: () => { throw failure; } });
  await assert.rejects(save(store, data), error => {
    assert.ok(error instanceof OfflineVectorOutcomeUnknownError);
    assert.equal(error.cause, failure);
    return true;
  });
  // No rollback is claimed and the adapter is fenced.
  assert.equal(store.calls.includes("discard"), false);
  await assert.rejects(deleteOfflineVectorBundle(store),
    /busy or fenced/);
});

test("offline vector store: write timeout fences without discard", async () => {
  const data = fixture();
  const store = fakeStore({ write: () => new Promise(() => {}) });
  await assert.rejects(
    save(store, data, { operationTimeoutMs: 20 }),
    error => error.name === "OfflineVectorAdapterTimeout");
  // The in-flight write may still mutate staging, so no
  // discard was started and the adapter cannot be reused.
  assert.equal(store.calls.includes("discard"), false);
  await assert.rejects(save(store, data), /busy or fenced/);
  assert.deepEqual([...store.committed.keys()], ["previous"]);
});

test("offline vector store: delete failure is outcome-unknown", async () => {
  const failure = new Error("delete crashed");
  const store = fakeStore({ delete: () => { throw failure; } });
  await assert.rejects(deleteOfflineVectorBundle(store), error => {
    assert.ok(error instanceof OfflineVectorOutcomeUnknownError);
    assert.equal(error.cause, failure);
    return true;
  });
  await assert.rejects(deleteOfflineVectorBundle(store),
    /busy or fenced/);
});

test("offline vector store: concurrent save on one adapter is refused", async () => {
  const data = fixture();
  let releaseWrite;
  const gate = new Promise(resolve => { releaseWrite = resolve; });
  let first = true;
  const store = fakeStore({
    write: async () => { if (first) { first = false; await gate; } },
  });
  const pending = save(store, data);
  // Let the first save reach its gated write.
  await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(save(store, data), /busy or fenced/);
  releaseWrite();
  const result = await pending;
  assert.equal(result.saved, true);
});

test("offline vector store: caller mutation after start cannot change staged bytes", async () => {
  const data = fixture();
  const expected = data.blobs.map(blob => new Uint8Array(blob.bytes));
  const store = fakeStore();
  const pending = save(store, data);
  for (const blob of data.blobs) blob.bytes.fill(0);
  data.blobs.length = 0;
  const result = await pending;
  assert.equal(result.saved, true);
  const staged = [...store.committed.values()];
  assert.equal(staged.length, expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    assert.deepEqual(staged[i], expected[i]);
  }
});
