import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { OFFLINE_VECTOR_LIMITS } from "../experiments/offline-map/offline-map-vector-ledger.mjs";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { browseRecords, searchRecords } from "../public/logic.js";
import { consumeOfflineVectorRenderPlan } from "../experiments/offline-map/offline-map-vector-render.mjs";
import {
  saveOfflineVectorBundle,
  verifyOfflineVectorStoredBundle,
  describeOfflineVectorStoredState,
  describeOfflineVectorStoredShelterPins,
  describeOfflineVectorStoredRenderPlan,
  describeOfflineVectorStoredDisplay,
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
      store.meta = undefined;
    },
    async readSaved() {
      store.calls.push("read");
      if (hooks.read) await hooks.read(store);
      if (!store.meta) return null;
      const blobs = [...store.committed.entries()].map(([key, bytes]) => {
        const split = key.indexOf(":");
        return { kind: key.slice(0, split), id: key.slice(split + 1), bytes };
      });
      const stored = { meta: { ...store.meta }, blobs };
      if (hooks.mutateRead) hooks.mutateRead(stored, store);
      return stored;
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
  const gate = deferred();
  const entered = deferred();
  let first = true;
  const store = fakeStore({
    write: async () => { if (first) { first = false; entered.resolve(); await gate.promise; } },
  });
  const pending = save(store, data);
  await entered.promise;
  await assert.rejects(save(store, data), /busy or fenced/);
  gate.resolve();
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

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

test("offline vector store: immediate save owns adapter before verification", async () => {
  const data = fixture();
  const store = fakeStore();
  const pending = save(store, data);
  await assert.rejects(deleteOfflineVectorBundle(store), /busy or fenced/);
  await assert.rejects(save(store, data), /busy or fenced/);
  assert.equal((await pending).saved, true);
  assert.equal(store.calls.filter(call => call === "commit").length, 1);
  assert.equal(store.calls.includes("delete"), false);
});

test("offline vector store: immediate delete owns adapter before save", async () => {
  const data = fixture(), gate = deferred(), entered = deferred();
  const store = fakeStore({ delete: async () => { entered.resolve(); await gate.promise; } });
  const deletion = deleteOfflineVectorBundle(store);
  await assert.rejects(save(store, data), /busy or fenced/);
  await entered.promise;
  assert.deepEqual(store.calls, ["delete"]);
  gate.resolve();
  assert.equal(await deletion, true);
});

test("offline vector store: invalid input never reads adapter methods, releases lease", async () => {
  const store = fakeStore();
  const methods = ["writeResource", "commit", "discard"];
  const prior = methods.map(key => Object.getOwnPropertyDescriptor(store, key));
  let reads = 0;
  for (const key of methods) {
    Object.defineProperty(store, key, { configurable: true, get() { reads++; throw Error("getter"); } });
  }
  const invalid = await save(store, fixture({ glyphStarts: [] }));
  assert.equal(invalid.saved, false);
  const badDate = await save(store, fixture(), { savedAt: "2027-01-01T00:00:00.000Z" });
  assert.equal(badDate.reason, "invalid-saved-at");
  assert.equal(reads, 0);
  assert.deepEqual(store.calls, []);
  await assert.rejects(save(store, fixture()), /callable data properties/);
  assert.equal(reads, 0);
  methods.forEach((key, i) => Object.defineProperty(store, key, prior[i]));
  assert.equal((await save(store, fixture())).saved, true);
});

test("offline vector store: busy and fenced paths do not read accessors or call changed methods", async () => {
  const data = fixture(), gate = deferred(), entered = deferred();
  const store = fakeStore({ write: async () => { entered.resolve(); await gate.promise; } });
  const pending = save(store, data, { operationTimeoutMs: 30 });
  const rejected = assert.rejects(pending, error => error.name === "OfflineVectorAdapterTimeout");
  await entered.promise;
  let reads = 0;
  for (const name of ["writeResource", "commit", "discard", "deleteSaved"]) {
    Object.defineProperty(store, name, { configurable: true, get() { reads++; throw Error("getter"); } });
  }
  await assert.rejects(save(store, data), /busy or fenced/);
  await assert.rejects(deleteOfflineVectorBundle(store), /busy or fenced/);
  await rejected;
  gate.resolve();
  await assert.rejects(save(store, data), /busy or fenced/);
  await assert.rejects(deleteOfflineVectorBundle(store), /busy or fenced/);
  assert.equal(reads, 0);
  assert.equal(store.calls.includes("discard"), false);
});

test("offline vector store: descriptor reentry is fenced and captured methods remain stable", async () => {
  const data = fixture();
  const target = fakeStore();
  let reentry, writes = 0;
  const original = target.writeResource;
  target.writeResource = async function (...args) {
    assert.equal(this, proxy);
    writes++;
    if (writes === 1) target.writeResource = () => { throw new Error("changed method"); };
    await Reflect.apply(original, target, args);
  };
  const proxy = new Proxy(target, {
    getOwnPropertyDescriptor(object, key) {
      if (key === "writeResource" && !reentry) {
        reentry = assert.rejects(deleteOfflineVectorBundle(proxy), /busy or fenced/);
      }
      return Reflect.getOwnPropertyDescriptor(object, key);
    },
  });
  assert.equal((await save(proxy, data)).saved, true);
  await reentry;
  assert.equal(writes, data.blobs.length);
  assert.equal(target.calls.includes("delete"), false);
});

test("offline vector store: settled staging allocation or metadata failure discards, preserves original error", async () => {
  const data = fixture();
  for (const stage of ["copy", "meta"]) {
    const failure = Error(stage);
    const Original = globalThis.Uint8Array;
    const freeze = Object.freeze;
    let first = true;
    const store = fakeStore({
      write: () => {
        if (!first) return;
        first = false;
        if (stage === "copy") {
          globalThis.Uint8Array = new Proxy(Original, {
            construct() { throw failure; },
          });
        } else {
          Object.freeze = value => {
            if (value?.savedAt === savedAt && value?.resourceCount === data.blobs.length) {
              throw failure;
            }
            return freeze(value);
          };
        }
      },
    });
    try {
      await assert.rejects(save(store, data), error => error === failure);
    } finally {
      globalThis.Uint8Array = Original;
      Object.freeze = freeze;
    }
    assert.equal(store.calls.at(-1), "discard");
    assert.equal(store.calls.includes("commit"), false);
    assert.equal(store.staging.size, 0);
    assert.deepEqual([...store.committed.keys()], ["previous"]);
    assert.equal(await deleteOfflineVectorBundle(store), true);
  }
});

test("offline vector store: late write timeout cannot race discard or reuse", async () => {
  const data = fixture(), gate = deferred(), entered = deferred(), finished = deferred();
  const store = fakeStore({ write: async () => { entered.resolve(); await gate.promise; } });
  const original = store.writeResource;
  store.writeResource = async (...args) => { await original(...args); finished.resolve(); };
  const pending = save(store, data, { operationTimeoutMs: 20 });
  const rejected = assert.rejects(pending, error => error.name === "OfflineVectorAdapterTimeout");
  await entered.promise;
  await rejected;
  assert.equal(store.staging.size, 0);
  gate.resolve();
  await finished.promise;
  assert.equal(store.staging.size, 1);
  assert.equal(store.calls.includes("discard"), false);
  assert.deepEqual([...store.committed.keys()], ["previous"]);
  await assert.rejects(deleteOfflineVectorBundle(store), /busy or fenced/);
});

test("offline vector store: effect before commit/delete rejection is unknown and fenced", async () => {
  const data = fixture(), failure = Error("post-effect");
  const commitStore = fakeStore({ commit: (_, store) => {
    store.committed = store.staging;
    store.staging = new Map();
    throw failure;
  } });
  await assert.rejects(save(commitStore, data), error =>
    error instanceof OfflineVectorOutcomeUnknownError && error.cause === failure);
  assert.equal(commitStore.committed.size, data.blobs.length);
  assert.equal(commitStore.calls.includes("discard"), false);
  await assert.rejects(save(commitStore, data), /busy or fenced/);
  const deleteStore = fakeStore({ delete: store => { store.committed.clear(); throw failure; } });
  await assert.rejects(deleteOfflineVectorBundle(deleteStore), error =>
    error instanceof OfflineVectorOutcomeUnknownError && error.cause === failure);
  assert.equal(deleteStore.committed.size, 0);
  await assert.rejects(deleteOfflineVectorBundle(deleteStore), /busy or fenced/);
});

test("offline vector store: blob descriptor trap cannot change an earlier byte copy", async () => {
  const data = fixture();
  const expected = new Uint8Array(data.blobs[0].bytes);
  const first = data.blobs[0];
  data.blobs[1] = new Proxy(data.blobs[1], {
    ownKeys(target) { first.bytes.fill(0); return Reflect.ownKeys(target); },
  });
  const store = fakeStore();
  assert.equal((await save(store, data)).saved, true);
  assert.deepEqual(store.committed.get(`${first.kind}:${first.id}`), expected);
});

test("offline vector store: resizing a previously checked view cannot bypass byte cap", {
  skip: typeof ArrayBuffer.prototype.resize !== "function",
}, async () => {
  const data = fixture();
  const first = data.blobs[0];
  const expected = new Uint8Array(first.bytes);
  const rab = new ArrayBuffer(expected.length, { maxByteLength: OFFLINE_VECTOR_LIMITS.maxTotalBytes + 1 });
  first.bytes = new Uint8Array(rab);
  first.bytes.set(expected);
  data.blobs[1] = new Proxy(data.blobs[1], {
    ownKeys(target) { rab.resize(OFFLINE_VECTOR_LIMITS.maxTotalBytes + 1); return Reflect.ownKeys(target); },
  });
  const store = fakeStore();
  assert.equal((await save(store, data)).saved, true);
  assert.deepEqual(store.committed.get(`${first.kind}:${first.id}`), expected);
  const overCap = fixture();
  overCap.blobs[0].bytes = first.bytes;
  const denied = fakeStore();
  const result = await save(denied, overCap);
  assert.equal(result.saved, false);
  assert.equal(result.reason, "bundle-too-large");
  assert.deepEqual(denied.calls, []);
});

test("offline vector store: throwing length/ownKeys and revoked arrays fail closed, no reread", async () => {
  const data = fixture();
  for (const trap of ["length", "keys", "revoked"]) {
    let reads = 0;
    let blobs;
    if (trap === "revoked") {
      const pair = Proxy.revocable(data.blobs, {});
      blobs = pair.proxy; pair.revoke();
    } else {
      blobs = new Proxy(data.blobs, {
        getOwnPropertyDescriptor(target, key) {
          if (trap === "length" && key === "length") { reads++; throw Error("length"); }
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        ownKeys(target) {
          if (trap === "keys") { reads++; throw Error("keys"); }
          return Reflect.ownKeys(target);
        },
      });
    }
    const store = fakeStore();
    const result = await save(store, { ...data, blobs });
    assert.equal(result.saved, false);
    assert.equal(result.bundleVerified, false);
    assert.deepEqual(store.calls, []);
    if (trap !== "revoked") assert.equal(reads, 1);
    assert.equal(await deleteOfflineVectorBundle(store), true);
  }
});

test("offline vector store: late commit/delete after timeout remain outcome-unknown", async () => {
  const data = fixture();
  for (const operation of ["commit", "delete"]) {
    const gate = deferred(), entered = deferred(), finished = deferred();
    const store = fakeStore({
      [operation]: async () => { entered.resolve(); await gate.promise; },
    });
    const method = operation === "commit" ? "commit" : "deleteSaved";
    const original = store[method];
    store[method] = async (...args) => { await original(...args); finished.resolve(); };
    const pending = operation === "commit"
      ? save(store, data, { operationTimeoutMs: 50 })
      : deleteOfflineVectorBundle(store, 50);
    const rejected = assert.rejects(pending, error =>
      error instanceof OfflineVectorOutcomeUnknownError &&
      error.cause?.name === "OfflineVectorAdapterTimeout");
    await entered.promise;
    await rejected;
    assert.deepEqual([...store.committed.keys()], ["previous"]);
    gate.resolve();
    await finished.promise;
    assert.equal(store.committed.size, operation === "commit" ? data.blobs.length : 0);
    assert.equal(store.calls.includes("discard"), false);
    await assert.rejects(save(store, data), /busy or fenced/);
    await assert.rejects(deleteOfflineVectorBundle(store), /busy or fenced/);
  }
});

const verifyStored = (store, data, extra = {}) =>
  verifyOfflineVectorStoredBundle({
    plan, entries: data.entries, session: data.session, nowMs, store,
    ...extra,
  });

test("offline vector store: read-back verifies stored inventory", async () => {
  const data = fixture();
  const store = fakeStore();
  await save(store, data);
  const result = await verifyStored(store, data);
  assert.equal(result.inventoryVerified, true);
  assert.equal(result.bundleVerified, true);
  assert.equal(result.renderingVerified, false);
  assert.equal(result.saved, false);
  assert.equal(result.reason, null);
  assert.equal(result.savedAt, savedAt);
  assert.equal(result.resourceCount, data.blobs.length);
  assert.equal(result.totalBytes, data.total);
  assert.ok(Object.isFrozen(result));
  // Adapter stays reusable after a read-back.
  assert.equal(await deleteOfflineVectorBundle(store), true);
  const afterDelete = await verifyStored(store, data);
  assert.equal(afterDelete.inventoryVerified, false);
  assert.equal(afterDelete.reason, "no-saved-bundle");
});

test("offline vector store: flipped stored byte fails read-back", async () => {
  // Counterexample: break only one stored byte. The
  // read-back must not report verified inventory.
  const data = fixture();
  const store = fakeStore({
    mutateRead: stored => { stored.blobs[0].bytes[0] ^= 0xff; },
  });
  await save(store, data);
  const result = await verifyStored(store, data);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.reason, "digest-mismatch");
});

test("offline vector store: missing stored resource fails read-back", async () => {
  const data = fixture();
  const store = fakeStore({
    mutateRead: stored => { stored.blobs.pop(); },
  });
  await save(store, data);
  const result = await verifyStored(store, data);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.bundleVerified, false);
});

test("offline vector store: stored meta mismatch fails read-back", async () => {
  const data = fixture();
  for (const mutate of [
    stored => { stored.meta.totalBytes += 1; },
    stored => { stored.meta.resourceCount += 1; },
    stored => { stored.meta.savedAt = "2026-12-30T00:00:00.000Z"; },
    stored => { stored.meta.savedAt = "not-a-time"; },
  ]) {
    const store = fakeStore({ mutateRead: mutate });
    await save(store, data);
    const result = await verifyStored(store, data);
    assert.equal(result.inventoryVerified, false);
    assert.equal(result.bundleVerified, true);
    assert.equal(result.reason, "stored-meta-mismatch");
  }
});

test("offline vector store: absent bundle is not verified inventory", async () => {
  const data = fixture();
  const store = fakeStore();
  const result = await verifyStored(store, data);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.reason, "no-saved-bundle");
});

test("offline vector store: read failure is not an empty store", async () => {
  const data = fixture();
  const failure = new Error("read failed");
  const store = fakeStore({ read: () => { throw failure; } });
  await save(store, data);
  await assert.rejects(verifyStored(store, data),
    error => error === failure);
  // A settled read failure leaves the adapter reusable.
  assert.equal(await deleteOfflineVectorBundle(store), true);
});

test("offline vector store: malformed stored record fails closed", async () => {
  const data = fixture();
  const store = fakeStore({
    mutateRead: stored => { stored.extra = true; },
  });
  await save(store, data);
  const result = await verifyStored(store, data);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.reason, "invalid-stored-bundle");
});

const describeStored = (store, data, extra = {}) =>
  describeOfflineVectorStoredState({
    plan, entries: data.entries, session: data.session, nowMs, store,
    ...extra,
  });

test("offline vector store: stored state candidate needs read-back", async () => {
  const data = fixture();
  const store = fakeStore();
  await save(store, data);
  const inside = await describeStored(store, data,
    { point: { lat: 35.4437, lon: 139.638 } });
  assert.equal(inside.state, "candidate");
  assert.equal(inside.inventoryVerified, true);
  assert.equal(inside.renderingVerified, false);
  assert.equal(inside.insidePlannedBounds, true);
  assert.match(inside.label, /読み戻し照合済み/);
  const noPoint = await describeStored(store, data);
  assert.equal(noPoint.state, "candidate");
  assert.equal(noPoint.insidePlannedBounds, null);
});

test("offline vector store: unverified stored bytes are never candidate", async () => {
  // Counterexample: one flipped stored byte must keep the
  // display state unavailable even inside the bounds.
  const data = fixture();
  const store = fakeStore({
    mutateRead: stored => { stored.blobs[0].bytes[0] ^= 0xff; },
  });
  await save(store, data);
  const state = await describeStored(store, data,
    { point: { lat: 35.4437, lon: 139.638 } });
  assert.equal(state.state, "unavailable");
  assert.equal(state.inventoryVerified, false);
  assert.equal(state.reason, "digest-mismatch");
});

test("offline vector store: stale and out-of-range keep inventory proof", async () => {
  const data = fixture();
  const store = fakeStore();
  await save(store, data);
  const stale = await describeStored(store, data,
    { nowMs: nowMs + 31 * 86400000 });
  assert.equal(stale.state, "stale");
  assert.equal(stale.inventoryVerified, true);
  const outside = await describeStored(store, data,
    { point: { lat: 34.0, lon: 135.0 } });
  assert.equal(outside.state, "out-of-range");
  assert.equal(outside.inventoryVerified, true);
  const absent = await describeStored(fakeStore(), data);
  assert.equal(absent.state, "unavailable");
  assert.equal(absent.inventoryVerified, false);
  assert.equal(absent.reason, "no-saved-bundle");
});

test("offline vector store: invalid expected plan/ledger/session cannot be repaired during read", async () => {
  for (const read of [verifyStored, describeStored]) {
    for (const part of ["plan", "entries", "session"]) {
      const data = fixture(), gate = deferred(), entered = deferred();
      const store = fakeStore({ read: async () => { entered.resolve(); await gate.promise; } });
      await save(store, data);
      const expectedPlan = structuredClone(plan);
      const expectedEntries = structuredClone(data.entries);
      const expectedSession = { ...data.session };
      let repair;
      if (part === "plan") {
        expectedPlan.tileCount++;
        repair = () => expectedPlan.tileCount--;
      } else if (part === "entries") {
        expectedEntries[0].sha256 = "not-a-digest";
        repair = () => { expectedEntries[0].sha256 = data.entries[0].sha256; };
      } else {
        expectedSession.maxConcurrency = 5;
        repair = () => { expectedSession.maxConcurrency = data.session.maxConcurrency; };
      }
      const pending = read(store, data, {
        plan: expectedPlan, entries: expectedEntries, session: expectedSession,
      });
      await entered.promise;
      repair();
      gate.resolve();
      const outcome = await pending;
      assert.equal(outcome.inventoryVerified, false, part);
      assert.equal(outcome.bundleVerified, false, part);
      assert.equal(outcome.reason, {
        plan: "invalid-plan", entries: "invalid-entry", session: "concurrency-cap-exceeded",
      }[part]);
    }
  }
});

test("offline vector store: valid expectation and point are fixed before delayed read", async () => {
  const data = fixture(), gate = deferred(), entered = deferred();
  const store = fakeStore({ read: async () => { entered.resolve(); await gate.promise; } });
  await save(store, data);
  const expectedPlan = structuredClone(plan);
  const expectedEntries = structuredClone(data.entries);
  const expectedSession = { ...data.session };
  const point = { lat: 35.4437, lon: 139.638, accuracyMeters: 0 };
  const pending = describeStored(store, data, {
    plan: expectedPlan, entries: expectedEntries, session: expectedSession, point,
  });
  await entered.promise;
  expectedPlan.tileCount++;
  expectedEntries[0].sha256 = "not-a-digest";
  expectedEntries.length = 0;
  expectedSession.maxConcurrency = 5;
  point.lat = 0;
  point.accuracyMeters = -1;
  gate.resolve();
  const state = await pending;
  assert.equal(state.state, "candidate");
  assert.equal(state.bundleVerified, true);
  assert.equal(state.inventoryVerified, true);
  assert.equal(state.insidePlannedBounds, true);
  assert.equal(state.accuracyMeters, 0);
});

function changingExpectation(first, later) {
  let count = 0, current;
  const proxy = new Proxy({}, {
    ownKeys() {
      current = count++ === 0 ? first : later;
      return Reflect.ownKeys(current);
    },
    getOwnPropertyDescriptor(_, key) {
      const d = Object.getOwnPropertyDescriptor(current, key);
      return d && { ...d, configurable: true };
    },
  });
  return { proxy, count: () => count };
}

test("offline vector store: stored state uses only one snapshot of expected descriptors", async () => {
  const data = fixture(), store = fakeStore();
  await save(store, data);
  const changingPlan = changingExpectation(plan, { ...plan, tileCount: plan.tileCount + 1 });
  const changingEntry = changingExpectation(data.entries[0], { ...data.entries[0], sha256: "bad" });
  const changingSession = changingExpectation(data.session, { ...data.session, maxConcurrency: 5 });
  const expected = [changingEntry.proxy, ...data.entries.slice(1)];
  const state = await describeStored(store, data, {
    plan: changingPlan.proxy, entries: expected, session: changingSession.proxy,
    point: { lat: 35.4437, lon: 139.638 },
  });
  assert.equal(state.state, "candidate");
  assert.equal(state.bundleVerified, true);
  assert.equal(state.inventoryVerified, true);
  assert.deepEqual([changingPlan.count(), changingEntry.count(), changingSession.count()], [1, 1, 1]);
});

test("offline vector store: expectation or point descriptor reentry cannot bypass read lease", async () => {
  const data = fixture(), store = fakeStore();
  await save(store, data);
  const pendingReentries = [];
  const attemptReentry = () => {
    pendingReentries.push(deleteOfflineVectorBundle(store).then(
      () => false, error => /busy or fenced/.test(error.message)));
  };
  const expected = new Proxy({ ...plan }, {
    ownKeys(target) { attemptReentry(); return Reflect.ownKeys(target); },
  });
  const point = new Proxy({ lat: 35.4437, lon: 139.638 }, {
    ownKeys(target) { attemptReentry(); return Reflect.ownKeys(target); },
  });
  const state = await describeStored(store, data, { plan: expected, point });
  assert.equal(state.state, "candidate");
  assert.equal(state.inventoryVerified, true);
  assert.deepEqual(await Promise.all(pendingReentries), [true, true]);
  assert.equal(store.calls.includes("delete"), false);
});

test("offline vector store: invalid expected context preserves read outcome precedence", async () => {
  const data = fixture(), invalidPlan = { ...plan, tileCount: 0 };
  const empty = await verifyStored(fakeStore(), data, { plan: invalidPlan });
  assert.equal(empty.reason, "no-saved-bundle");
  const failure = Error("original read failure");
  const failed = fakeStore({ read: () => { throw failure; } });
  await assert.rejects(verifyStored(failed, data, { plan: invalidPlan }), error => error === failure);
  assert.equal(await deleteOfflineVectorBundle(failed), true);
  const malformed = fakeStore({ mutateRead: stored => { stored.extra = true; } });
  await save(malformed, data);
  assert.equal((await verifyStored(malformed, data, { plan: invalidPlan })).reason,
    "invalid-stored-bundle");
});

test("offline vector store: late read timeout fences without save/delete/read reuse", async () => {
  const data = fixture(), gate = deferred(), entered = deferred(), finished = deferred();
  const store = fakeStore({ read: async () => { entered.resolve(); await gate.promise; } });
  await save(store, data);
  const firstCalls = store.calls.length;
  const originalRead = store.readSaved;
  store.readSaved = async () => {
    const value = await originalRead();
    finished.resolve();
    return value;
  };
  const pending = verifyStored(store, data, { operationTimeoutMs: 20 });
  const rejected = assert.rejects(pending, error => error.name === "OfflineVectorAdapterTimeout");
  await entered.promise;
  await rejected;
  gate.resolve();
  await finished.promise;
  await assert.rejects(save(store, data), /busy or fenced/);
  await assert.rejects(deleteOfflineVectorBundle(store), /busy or fenced/);
  await assert.rejects(verifyStored(store, data), /busy or fenced/);
  await assert.rejects(describeStored(store, data), /busy or fenced/);
  assert.deepEqual(store.calls.slice(firstCalls), ["read"]);
  assert.equal(store.committed.size, data.blobs.length);
});

test("offline vector store: malformed point fails state while verified inventory remains true", async () => {
  const data = fixture(), store = fakeStore();
  await save(store, data);
  for (const [point, reason] of [
    [{ lat: 91, lon: 139.638 }, "invalid-point"],
    [{ lat: 35.4437, lon: 139.638, accuracyMeters: -1 }, "invalid-accuracy"],
  ]) {
    const state = await describeStored(store, data, { point });
    assert.equal(state.state, "unavailable");
    assert.equal(state.reason, reason);
    assert.equal(state.bundleVerified, true);
    assert.equal(state.inventoryVerified, true);
    assert.equal(state.renderingVerified, false);
  }
});


const describePins = (store, data, extra = {}) =>
  describeOfflineVectorStoredShelterPins({
    plan, entries: data.entries, session: data.session, nowMs, store,
    shelters: [
      { id: "inside", name: "範囲内の避難場所", lat: 35.4437, lon: 139.638 },
      { id: "outside", name: "範囲外の避難場所", lat: 36.5, lon: 140.5 },
    ],
    ...extra,
  });

test("offline vector store: pins only inside bounds on candidate", async () => {
  const data = fixture(), store = fakeStore();
  await save(store, data);
  const result = await describePins(store, data,
    { point: { lat: 35.4437, lon: 139.638 } });
  assert.equal(result.state, "candidate");
  assert.equal(result.inventoryVerified, true);
  assert.equal(result.renderingVerified, false);
  assert.equal(result.pinsReason, null);
  assert.deepEqual(result.pins.map(pin => pin.id), ["inside"]);
  assert.equal(result.pinCount, 1);
  assert.equal(result.outsideCount, 1);
  assert.ok(Object.isFrozen(result.pins));
  // Permitted exception: an empty shelter list stays valid.
  const empty = await describePins(store, data, { shelters: [] });
  assert.equal(empty.state, "candidate");
  assert.equal(empty.pinCount, 0);
  assert.equal(empty.pinsReason, null);
});

test("offline vector store: no pins when stored bytes unverified or stale", async () => {
  // Counterexample: flipping one stored byte must remove all
  // pins even though a shelter lies inside the bounds.
  const data = fixture();
  const tampered = fakeStore({
    mutateRead: stored => { stored.blobs[0].bytes[0] ^= 0xff; },
  });
  await save(tampered, data);
  const unverified = await describePins(tampered, data);
  assert.equal(unverified.state, "unavailable");
  assert.equal(unverified.pinCount, 0);
  assert.deepEqual(unverified.pins, []);
  const store = fakeStore();
  await save(store, data);
  const stale = await describePins(store, data,
    { nowMs: nowMs + 31 * 86400000 });
  assert.equal(stale.state, "stale");
  assert.equal(stale.inventoryVerified, true);
  assert.equal(stale.pinCount, 0);
  assert.equal(stale.pinsReason, "stale");
});

test("offline vector store: malformed shelter list yields no partial pins", async () => {
  const data = fixture(), store = fakeStore();
  await save(store, data);
  for (const shelters of [
    [{ id: "a", name: "A", lat: 35.4437, lon: 139.638 },
     { id: "a", name: "重複", lat: 35.4437, lon: 139.638 }],
    [{ id: "a", name: "A", lat: 91, lon: 139.638 }],
    [{ id: "a", name: "A", lat: 35.4437 }],
    "not-an-array",
  ]) {
    const result = await describePins(store, data, { shelters });
    assert.equal(result.state, "candidate");
    assert.equal(result.pinCount, 0);
    assert.deepEqual(result.pins, []);
    assert.equal(result.pinsReason, "invalid-shelter-pins");
  }
});

test("offline vector store: shelter pins use the same verified plan snapshot", async () => {
  const data = fixture(), store = fakeStore();
  await save(store, data);
  const disjoint = planOfflineMapTiles({
    lat: 36.5, lon: 140.5, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
  });
  for (const later of [disjoint, { ...plan, tileCount: 0 }]) {
    const changing = changingExpectation(plan, later);
    const result = await describePins(store, data, {
      plan: changing.proxy, point: { lat: 35.4437, lon: 139.638 },
    });
    assert.equal(result.state, "candidate");
    assert.equal(result.inventoryVerified, true);
    assert.deepEqual(result.pins.map(pin => pin.id), ["inside"]);
    assert.equal(result.outsideCount, 1);
    assert.equal(result.pinsReason, null);
    assert.equal(changing.count(), 1);
  }
});

const shelterAtCenter = i =>
  ({ id: String(i), name: "避難場所", lat: 35.4437, lon: 139.638 });

test("offline vector store: dynamic array length cannot bypass shelter pin cap", async () => {
  const data = fixture(), store = fakeStore();
  await save(store, data);
  const pins = Array.from({ length: 501 }, (_, i) => shelterAtCenter(i));
  let reads = 0;
  const shelters = new Proxy(pins, {
    get(target, key, receiver) {
      if (key === "length" && reads++ === 0) return 0;
      return Reflect.get(target, key, receiver);
    },
  });
  const result = await describePins(store, data, { shelters });
  assert.equal(result.state, "candidate");
  assert.equal(result.pinCount, 0);
  assert.equal(result.pinsReason, "invalid-shelter-pins");
  assert.equal(reads, 0);
  const exactlyCap = await describePins(store, data, { shelters: pins.slice(0, 500) });
  assert.equal(exactlyCap.pinCount, 500);
  assert.equal(exactlyCap.pinsReason, null);
});

test("offline vector store: shrinking length reads cannot yield partial shelter pins", async () => {
  const data = fixture(), store = fakeStore();
  await save(store, data);
  let reads = 0, lengthSnapshots = 0;
  const shelters = new Proxy([shelterAtCenter(1), shelterAtCenter(2)], {
    get(target, key, receiver) {
      if (key === "length") return Math.max(0, 3 - ++reads);
      return Reflect.get(target, key, receiver);
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === "length") lengthSnapshots++;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  const result = await describePins(store, data, { shelters });
  assert.deepEqual(result.pins.map(pin => pin.id), ["1", "2"]);
  assert.equal(result.pinCount, 2);
  assert.equal(result.pinsReason, null);
  assert.equal(reads, 0);
  assert.equal(lengthSnapshots, 1);

  // If a descriptor trap shrinks the actual array after the
  // length snapshot, the missing entry invalidates the full list.
  const changing = new Proxy([shelterAtCenter(1), shelterAtCenter(2)], {
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      if (key === "0") target.length = 1;
      return descriptor;
    },
  });
  const rejected = await describePins(store, data, { shelters: changing });
  assert.equal(rejected.pinCount, 0);
  assert.equal(rejected.pinsReason, "invalid-shelter-pins");
});

test("offline vector store: shelter array has exactly the bounded own data entries", async () => {
  const data = fixture(), store = fakeStore();
  await save(store, data);
  let getterCalls = 0;
  const accessor = [shelterAtCenter(1)];
  Object.defineProperty(accessor, "0", {
    enumerable: true, get() { getterCalls++; return shelterAtCenter(1); },
  });
  const nonEnumerable = [shelterAtCenter(1)];
  Object.defineProperty(nonEnumerable, "0", { enumerable: false });
  const sparse = [shelterAtCenter(1), , shelterAtCenter(3)];
  const extra = Object.assign([shelterAtCenter(1)], { extra: true });
  const extraSymbol = Object.assign([shelterAtCenter(1)], { [Symbol("extra")]: true });
  const wrongKeys = new Proxy([shelterAtCenter(1)], {
    ownKeys() { return ["length", "unexpected"]; },
  });
  const infinite = new Proxy([shelterAtCenter(1)], {
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      return key === "length" ? { ...descriptor, value: Infinity } : descriptor;
    },
  });
  const throws = new Proxy([shelterAtCenter(1)], {
    ownKeys() { throw Error("unavailable own keys"); },
  });
  const revoked = Proxy.revocable([shelterAtCenter(1)], {});
  revoked.revoke();
  for (const shelters of [extra, extraSymbol, wrongKeys, accessor,
    nonEnumerable, sparse, infinite, throws, revoked.proxy]) {
    const result = await describePins(store, data, { shelters });
    assert.equal(result.state, "candidate");
    assert.equal(result.pinCount, 0);
    assert.equal(result.outsideCount, 0);
    assert.equal(result.pinsReason, "invalid-shelter-pins");
  }
  assert.equal(getterCalls, 0);
});

test("offline vector store: out-of-range and uncertain coverage keep verified inventory but no pins", async () => {
  const data = fixture(), store = fakeStore();
  await save(store, data);
  for (const [point, expectedState] of [
    [{ lat: 36.5, lon: 140.5 }, "out-of-range"],
    [{ lat: 35.4437, lon: 139.638, accuracyMeters: 2000 }, "uncertain-coverage"],
  ]) {
    const result = await describePins(store, data, { point });
    assert.equal(result.state, expectedState);
    assert.equal(result.inventoryVerified, true);
    assert.equal(result.renderingVerified, false);
    assert.deepEqual(result.pins, []);
    assert.equal(result.pinCount, 0);
    assert.equal(result.outsideCount, 0);
    assert.notEqual(result.pinsReason, null);
  }
});

test("offline vector store: pin snapshot survives delayed read and includes exact bounds", async () => {
  const data = fixture(), entered = deferred(), gate = deferred();
  const store = fakeStore({ read: async () => { entered.resolve(); await gate.promise; } });
  await save(store, data);
  const shelters = [
    { ...shelterAtCenter("sw"), lat: plan.bounds.south, lon: plan.bounds.west },
    { ...shelterAtCenter("ne"), lat: plan.bounds.north, lon: plan.bounds.east },
    { ...shelterAtCenter("outside"), lat: plan.bounds.north + 0.001 },
  ];
  const pending = describePins(store, data, { shelters });
  await entered.promise;
  shelters[0].lat = 0;
  shelters[1].id = "changed";
  shelters.length = 0;
  gate.resolve();
  const result = await pending;
  assert.equal(result.state, "candidate");
  assert.equal(result.inventoryVerified, true);
  assert.deepEqual(result.pins.map(pin => pin.id), ["sw", "ne"]);
  assert.equal(result.outsideCount, 1);
  assert.equal(result.pinsReason, null);
  assert.ok(result.pins.every(Object.isFrozen));

  const absent = await describePins(fakeStore(), data);
  assert.equal(absent.state, "unavailable");
  assert.equal(absent.reason, "no-saved-bundle");
  assert.equal(absent.inventoryVerified, false);
  assert.deepEqual(absent.pins, []);
});

const describeRenderPlan = (store, data, extra = {}) =>
  describeOfflineVectorStoredRenderPlan({
    plan, entries: data.entries, session: data.session, nowMs, store,
    ...extra,
  });

test("offline vector store: render plan references only stored local resources", async () => {
  const data = fixture(), store = fakeStore();
  await save(store, data);
  // No point (location permission denied) is the permitted
  // exception: a plan may exist, but current-position
  // coverage must stay unclaimed.
  const result = await describeRenderPlan(store, data);
  assert.equal(result.state, "candidate");
  assert.equal(result.insidePlannedBounds, null);
  assert.equal(result.inventoryVerified, true);
  assert.equal(result.renderingVerified, false);
  assert.equal(result.renderPlanReason, null);
  const renderPlan = result.renderPlan;
  assert.ok(Object.isFrozen(renderPlan));
  assert.equal(renderPlan.networkRequired, false);
  assert.match(renderPlan.attribution, /OpenFreeMap/);
  assert.match(renderPlan.attribution, /OpenMapTiles/);
  assert.match(renderPlan.attribution, /OpenStreetMap/);
  assert.deepEqual(renderPlan.bounds, plan.bounds);
  assert.equal(renderPlan.minZoom, plan.minZoom);
  assert.equal(renderPlan.maxZoom, plan.maxZoom);
  assert.equal(renderPlan.styleKey, "style:style:synthetic");
  assert.deepEqual(renderPlan.spriteKeys, ["sprite:sprite:synthetic"]);
  assert.equal(renderPlan.tileKeys.length, plan.tileCount);
  assert.ok(renderPlan.glyphKeys.length > 0);
  assert.equal(renderPlan.resourceCount, data.entries.length);
  assert.equal(renderPlan.totalBytes, data.total);
  const keys = [renderPlan.styleKey, ...renderPlan.spriteKeys,
    ...renderPlan.glyphKeys, ...renderPlan.tileKeys];
  assert.ok(keys.every(key => !key.includes("://") && !key.startsWith("/")));
  assert.deepEqual(new Set(keys),
    new Set(data.entries.map(e => `${e.kind}:${e.id}`)));
});

test("offline vector store: no render plan for tampered, stale, or absent bundle", async () => {
  // Counterexample: one flipped stored byte, a stale bundle,
  // and an absent bundle must each yield no plan, never a
  // partial local map.
  const data = fixture();
  const tampered = fakeStore({
    mutateRead: stored => { stored.blobs[0].bytes[0] ^= 0xff; },
  });
  await save(tampered, data);
  const unverified = await describeRenderPlan(tampered, data);
  assert.equal(unverified.state, "unavailable");
  assert.equal(unverified.renderPlan, null);
  assert.notEqual(unverified.renderPlanReason, null);

  const store = fakeStore();
  await save(store, data);
  const stale = await describeRenderPlan(store, data,
    { nowMs: nowMs + 31 * 86400000 });
  assert.equal(stale.state, "stale");
  assert.equal(stale.inventoryVerified, true);
  assert.equal(stale.renderPlan, null);
  assert.equal(stale.renderPlanReason, "stale");

  const absent = await describeRenderPlan(fakeStore(), data);
  assert.equal(absent.state, "unavailable");
  assert.equal(absent.reason, "no-saved-bundle");
  assert.equal(absent.renderPlan, null);
});

test("offline vector store: URL-like resource reference yields no render plan", async () => {
  const data = fixture(), store = fakeStore();
  const blobs = data.blobs.map(blob => blob.kind === "style"
    ? { ...blob, id: "https://example.invalid/style" } : blob);
  const entries = blobs.map(blob => ({
    kind: blob.kind, id: blob.id,
    byteCount: blob.bytes.byteLength, sha256: sha256(blob.bytes),
  }));
  const renamed = { ...data, blobs, entries };
  const saved = await save(store, renamed);
  assert.equal(saved.saved, true);
  const result = await describeRenderPlan(store, renamed);
  assert.equal(result.state, "candidate");
  assert.equal(result.inventoryVerified, true);
  assert.equal(result.renderPlan, null);
  assert.equal(result.renderPlanReason, "non-local-resource-reference");
});

const describeDisplay = (store, data, extra = {}) =>
  describeOfflineVectorStoredDisplay({
    plan, entries: data.entries, session: data.session, nowMs, store,
    shelters: [
      { id: "inside", name: "範囲内の避難場所", lat: 35.4437, lon: 139.638 },
      { id: "outside", name: "範囲外の避難場所", lat: 36.5, lon: 140.5 },
    ],
    ...extra,
  });

test("offline vector store: display verdict binds pins and plan to one read", async () => {
  const data = fixture(), store = fakeStore();
  await save(store, data);
  store.calls.length = 0;
  const result = await describeDisplay(store, data);
  assert.equal(store.calls.filter(call => call === "read").length, 1);
  assert.equal(result.state, "candidate");
  assert.equal(result.inventoryVerified, true);
  assert.equal(result.renderingVerified, false);
  assert.deepEqual(result.pins.map(pin => pin.id), ["inside"]);
  assert.equal(result.outsideCount, 1);
  assert.equal(result.pinsReason, null);
  assert.equal(result.renderPlan.networkRequired, false);
  assert.equal(result.renderPlanReason, null);
  assert.deepEqual(result.renderPlan.bounds, plan.bounds);
});

test("offline vector store: display parts fail independently, state stays", async () => {
  // Counterexample: a malformed shelter list must not take
  // the verified plan down with it, and a URL-like resource
  // reference must not take the pins down; neither failure
  // may present the other part as verified rendering.
  const data = fixture(), store = fakeStore();
  await save(store, data);
  const badPins = await describeDisplay(store, data, {
    shelters: [{ id: "a", name: "A", lat: 91, lon: 139.638 }],
  });
  assert.equal(badPins.state, "candidate");
  assert.deepEqual(badPins.pins, []);
  assert.equal(badPins.pinsReason, "invalid-shelter-pins");
  assert.notEqual(badPins.renderPlan, null);
  assert.equal(badPins.renderingVerified, false);

  const blobs = data.blobs.map(blob => blob.kind === "style"
    ? { ...blob, id: "https://example.invalid/style" } : blob);
  const entries = blobs.map(blob => ({
    kind: blob.kind, id: blob.id,
    byteCount: blob.bytes.byteLength, sha256: sha256(blob.bytes),
  }));
  const renamed = { ...data, blobs, entries };
  const urlStore = fakeStore();
  await save(urlStore, renamed);
  const badPlan = await describeDisplay(urlStore, renamed);
  assert.equal(badPlan.state, "candidate");
  assert.deepEqual(badPlan.pins.map(pin => pin.id), ["inside"]);
  assert.equal(badPlan.renderPlan, null);
  assert.equal(badPlan.renderPlanReason, "non-local-resource-reference");

  const stale = await describeDisplay(store, data,
    { nowMs: nowMs + 31 * 86400000 });
  assert.equal(stale.state, "stale");
  assert.deepEqual(stale.pins, []);
  assert.equal(stale.renderPlan, null);
  assert.equal(stale.pinsReason, "stale");
  assert.equal(stale.renderPlanReason, "stale");
});

test("offline vector store: display verdict clears after delete read-back", async () => {
  // Slice 25 (synthetic checklist item 1): after a successful
  // delete, the read-back display verdict must lose the
  // candidate state, pins, and render plan together and fall
  // back to the schematic/list guidance. The delete
  // acknowledgement alone is never the success signal: an
  // adapter that resolves deleteSaved but keeps the bundle
  // must still read back as a candidate, so callers judging
  // by read-back cannot report a false "deleted".
  const data = fixture(), store = fakeStore();
  await save(store, data);
  const before = await describeDisplay(store, data);
  assert.equal(before.state, "candidate");
  assert.deepEqual(before.pins.map(pin => pin.id), ["inside"]);
  assert.notEqual(before.renderPlan, null);

  assert.equal(await deleteOfflineVectorBundle(store), true);
  const after = await describeDisplay(store, data);
  assert.equal(after.state, "unavailable");
  assert.equal(after.reason, "no-saved-bundle");
  assert.equal(after.inventoryVerified, false);
  assert.equal(after.renderingVerified, false);
  assert.deepEqual(after.pins, []);
  assert.equal(after.pinCount, 0);
  assert.equal(after.outsideCount, 0);
  assert.equal(after.pinsReason, "no-saved-bundle");
  assert.equal(after.renderPlan, null);
  assert.equal(after.renderPlanReason, "no-saved-bundle");
  assert.match(after.label, /模式図・一覧も併用/);

  // Counterexample: delete resolves but the bundle remains.
  // Read-back must expose that instead of a cleared display.
  const lying = fakeStore();
  lying.deleteSaved = async () => {};
  await save(lying, data);
  assert.equal(await deleteOfflineVectorBundle(lying), true);
  const stillThere = await describeDisplay(lying, data);
  assert.equal(stillThere.state, "candidate");
  assert.deepEqual(stillThere.pins.map(pin => pin.id), ["inside"]);
  assert.notEqual(stillThere.renderPlan, null);
});

test("offline vector store: list and offline search ignore map verdict", async () => {
  // Slice 26 (synthetic checklist item 2): the existing
  // shelter list (browseRecords) and nearest search
  // (searchRecords) must return identical results whether
  // no offline map is saved, a verified candidate exists,
  // or the saved map was deleted. The map verdict is a
  // display addition only; it must never filter, reorder,
  // or mutate the underlying records. Counterexample: the
  // outside-bounds shelter stays in list/search results in
  // every state even though it is never a map pin.
  const records = [
    { kind: "emergency", name: "範囲内の避難場所",
      address: "神奈川県横浜市西区1-1", prefecture: "神奈川県",
      municipality: "横浜市西区", lat: 35.4437, lon: 139.638,
      disasterMask: 8 },
    { kind: "emergency", name: "範囲外の避難場所",
      address: "神奈川県横浜市西区2-2", prefecture: "神奈川県",
      municipality: "横浜市西区", lat: 36.5, lon: 140.5,
      disasterMask: 8 },
  ];
  const snapshot = JSON.stringify(records);
  const listAndSearch = () => ({
    list: browseRecords(records, { query: "横浜市西区" })
      .hits.map(r => r.name),
    search: searchRecords(records, { lat: 35.4437, lon: 139.638 })
      .map(r => r.name),
  });
  const data = fixture(), store = fakeStore();
  const absent = listAndSearch();
  assert.deepEqual(absent.search,
    ["範囲内の避難場所", "範囲外の避難場所"]);
  assert.ok(absent.list.includes("範囲外の避難場所"));

  await save(store, data);
  const verdict = await describeDisplay(store, data);
  assert.equal(verdict.state, "candidate");
  assert.deepEqual(verdict.pins.map(pin => pin.id), ["inside"]);
  assert.deepEqual(listAndSearch(), absent);

  assert.equal(await deleteOfflineVectorBundle(store), true);
  const cleared = await describeDisplay(store, data);
  assert.equal(cleared.state, "unavailable");
  assert.deepEqual(listAndSearch(), absent);
  assert.equal(JSON.stringify(records), snapshot);
});

test("offline vector render: synthetic adapter consumes local plan only", async () => {
  // Slice 27 (synthetic checklist item 3): a synthetic
  // renderer adapter consumes the verified render plan
  // resolving only local identifiers, with zero network
  // requests. Counterexamples: a plan naming a URL never
  // reaches the adapter, and an adapter reaching outside
  // the plan fails consumption instead of fetching.
  const data = fixture(), store = fakeStore();
  await save(store, data);
  const verdict = await describeDisplay(store, data);
  assert.equal(verdict.state, "candidate");

  let networkRequests = 0;
  const seen = [];
  const adapter = {
    async renderLocal(plan, resolveLocal) {
      assert.equal(plan.networkRequired, false);
      assert.ok(Object.isFrozen(plan));
      for (const key of [plan.styleKey, ...plan.spriteKeys,
        ...plan.glyphKeys, ...plan.tileKeys]) {
        seen.push(resolveLocal(key));
      }
      // A real renderer would fetch here; the synthetic one
      // must have nothing to fetch.
      if (seen.some(key => key.includes("://"))) networkRequests++;
    },
  };
  const result = await consumeOfflineVectorRenderPlan({
    renderPlan: verdict.renderPlan, adapter,
  });
  assert.equal(result.consumed, true);
  assert.equal(result.renderingVerified, false);
  assert.equal(result.networkRequests, null);
  assert.equal(networkRequests, 0);
  assert.equal(result.referencedKeys.length,
    verdict.renderPlan.resourceCount);
  assert.ok(result.referencedKeys.every(key => !key.includes("://")));

  let adapterTouched = false;
  const urlPlan = {
    ...verdict.renderPlan,
    styleKey: "https://example.invalid/style",
  };
  const rejected = await consumeOfflineVectorRenderPlan({
    renderPlan: urlPlan,
    adapter: { async renderLocal() { adapterTouched = true; } },
  });
  assert.equal(rejected.consumed, false);
  assert.equal(rejected.reason, "non-local-resource-reference");
  assert.equal(adapterTouched, false);
  assert.match(rejected.label, /模式図・一覧も併用/);

  const absolute = await consumeOfflineVectorRenderPlan({
    renderPlan: { ...verdict.renderPlan, styleKey: "/abs/style" },
    adapter: { async renderLocal() { adapterTouched = true; } },
  });
  assert.equal(absolute.consumed, false);
  assert.equal(adapterTouched, false);

  const greedy = await consumeOfflineVectorRenderPlan({
    renderPlan: verdict.renderPlan,
    adapter: {
      async renderLocal(plan, resolveLocal) {
        resolveLocal("https://example.invalid/tiles");
      },
    },
  });
  assert.equal(greedy.consumed, false);
  assert.equal(greedy.reason, "renderer-adapter-failed");
  assert.equal(greedy.networkRequests, null);

  const networkPlan = await consumeOfflineVectorRenderPlan({
    renderPlan: { ...verdict.renderPlan, networkRequired: true },
    adapter,
  });
  assert.equal(networkPlan.consumed, false);
  assert.equal(networkPlan.reason, "network-required-plan");
});

test("offline vector render: no fabricated plan or caught forbidden resolver can pass", async () => {
  const data = fixture(), store = fakeStore();
  await save(store, data);
  const { renderPlan } = await describeDisplay(store, data);
  let touched = false;
  const adapter = { renderLocal() { touched = true; } };
  for (const candidate of [
    { ...renderPlan },
    { ...renderPlan, styleKey: "style:data:text/plain" },
    { ...renderPlan, glyphKeys: ["glyph:/absolute/0-255"] },
  ]) {
    assert.equal((await consumeOfflineVectorRenderPlan({ renderPlan: candidate, adapter })).consumed, false);
    assert.equal(touched, false);
  }
  const caught = await consumeOfflineVectorRenderPlan({ renderPlan, adapter: {
    renderLocal(p, resolveLocal) {
      try { resolveLocal("https://example.invalid/outside"); } catch {}
      resolveLocal(p.styleKey);
    },
  } });
  assert.equal(caught.consumed, false);
  assert.equal(caught.networkRequests, null);
  const excess = await consumeOfflineVectorRenderPlan({ renderPlan, adapter: {
    renderLocal(p, resolveLocal) {
      try { for (let i = 0; i < 8193; i++) resolveLocal(p.styleKey); } catch {}
    },
  } });
  assert.equal(excess.consumed, false);
  let late;
  const timed = await consumeOfflineVectorRenderPlan({ renderPlan, operationTimeoutMs: 20, adapter: {
    renderLocal(p, resolveLocal) {
      late = () => resolveLocal(p.styleKey);
      return new Promise(() => {});
    },
  } });
  assert.equal(timed.consumed, false);
  assert.throws(late, /refused/);
});
