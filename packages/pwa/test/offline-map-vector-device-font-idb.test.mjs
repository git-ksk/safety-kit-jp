import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { buildOfflineVectorDeviceFontResourceList }
  from "../experiments/offline-map/offline-map-vector-resources.mjs";
import { saveOfflineVectorDeviceFontBundle,
  saveOfflineVectorDeviceFontStorageOnlyBundle }
  from "../experiments/offline-map/offline-map-vector-device-font-save.mjs";
import { verifyOfflineVectorDeviceFontStoredBundle,
  verifyOfflineVectorDeviceFontStorageOnlyStoredBundle }
  from "../experiments/offline-map/offline-map-vector-device-font-readback.mjs";
import { createOfflineVectorDeviceFontIndexedDbStore,
  OFFLINE_VECTOR_DEVICE_FONT_IDB,
  OFFLINE_VECTOR_DEVICE_FONT_STORAGE_ONLY_IDB }
  from "../experiments/offline-map/offline-map-vector-device-font-idb.mjs";
import { OfflineVectorOutcomeUnknownError }
  from "../experiments/offline-map/offline-map-vector-store.mjs";

// IndexedDB-shaped fixture with queued requests, separately observable
// transaction completion/abort, and rollback over a working copy. It
// cannot establish browser durability, eviction, or cross-tab behavior.
function fakeIndexedDb() {
  const databases = new Map();
  const factory = {
    transactions: 0,
    resourceValueReads: 0,
    aborts: 0,
    closes: 0,
    failNextReadwrite: null,
    throwMetaPut: false,
    failResourceRead: false,
    blockNextOpen: false,
    delayNextOpen: false,
    releaseOpen: null,
    versionChange: null,
    malformedStore: null,
    databases,
    open(name) {
      const request = {};
      const blocked = factory.blockNextOpen;
      const delayed = factory.delayNextOpen;
      factory.blockNextOpen = factory.delayNextOpen = false;
      const finish = () => {
        let database = databases.get(name);
        const fresh = !database;
        if (fresh) {
          database = { meta: new Map(), resources: new Map() };
          databases.set(name, database);
        }
        const handle = {
          objectStoreNames: {
            contains: store => store in database,
          },
          close() { factory.closes += 1; },
          transaction(stores, mode) {
            factory.transactions += 1;
            const working = Object.fromEntries(
              stores.map(store => [store, new Map(database[store])]));
            const fail = mode === "readwrite"
              ? factory.failNextReadwrite : null;
            if (mode === "readwrite") factory.failNextReadwrite = null;
            const tasks = [];
            let aborted = false;
            let pending = true;
            const transaction = {
              error: null,
              abort() {
                if (!pending || aborted) throw new Error("inactive");
                aborted = true;
                factory.aborts += 1;
              },
              objectStore(store) {
                const map = working[store];
                const respond = getter => {
                  const req = {};
                  tasks.push(() => {
                    try { req.result = getter(); } catch (error) {
                      req.error = transaction.error = error;
                      req.onerror?.();
                      transaction.onerror?.();
                      if (!aborted) transaction.abort();
                      return;
                    }
                    req.onsuccess?.();
                  });
                  return req;
                };
                return {
                  keyPath: factory.malformedStore === store ? "id" : null,
                  autoIncrement: false,
                  put(value, key) {
                    if (store === "meta" && factory.throwMetaPut) {
                      throw new DOMException("invalid inline key", "DataError");
                    }
                    return respond(() => map.set(key, structuredClone(value)));
                  },
                  clear: () => respond(() => map.clear()),
                  count: () => respond(() => map.size),
                  get: key => respond(() => map.get(key)),
                  openCursor() {
                    const keys = [...map.keys()].sort();
                    const req = {};
                    let index = 0;
                    const step = () => {
                      if (factory.failResourceRead) {
                        req.error = transaction.error = new Error("resource read failed");
                        req.onerror?.();
                        transaction.onerror?.();
                        if (!aborted) transaction.abort();
                        return;
                      }
                      if (index === keys.length) req.result = null;
                      else {
                        const key = keys[index++];
                        req.result = {
                          key,
                          get value() {
                            factory.resourceValueReads += 1;
                            return map.get(key);
                          },
                          continue: () => tasks.push(step),
                        };
                      }
                      req.onsuccess?.();
                    };
                    tasks.push(step);
                    return req;
                  },
                };
              },
            };
            const pump = () => {
              if (aborted || (fail && tasks.length === 0)) {
                pending = false;
                transaction.error ??= fail;
                transaction.onabort?.();
                return;
              }
              if (tasks.length) {
                tasks.shift()();
                queueMicrotask(pump);
                return;
              }
              pending = false;
              if (mode === "readwrite") {
                for (const store of stores) database[store] = working[store];
              }
              transaction.oncomplete?.();
            };
            queueMicrotask(pump);
            return transaction;
          },
        };
        request.result = handle;
        request.onsuccess?.();
        factory.versionChange = () => handle.onversionchange?.();
      };
      if (blocked || delayed) {
        factory.releaseOpen = () => queueMicrotask(finish);
        if (blocked) queueMicrotask(() => request.onblocked?.());
      } else {
        queueMicrotask(finish);
      }
      return request;
    },
  };
  return factory;
}

const host = "https://tiles.openfreemap.org";
const encoder = new TextEncoder();
const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000,
  minZoom: 12, maxZoom: 14,
});
const encode = value => encoder.encode(JSON.stringify(value));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const savedAt = "2026-12-31T07:00:00.000Z";
const nowMs = Date.parse("2026-12-31T08:00:00.000Z");

function fixture(tileVariant = "A") {
  const style = encode({
    version: 8,
    sources: { openmaptiles: { type: "vector", url: `${host}/planet`, minzoom: 0, maxzoom: 14 } },
    sprite: `${host}/sprites/ofm_f384/ofm`,
    glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
    layers: [
      { id: "background", type: "background" },
      { id: "label", type: "symbol", source: "openmaptiles",
        "source-layer": "place",
        layout: { "text-field": "{name:ja}",
          "text-font": ["Noto Sans Regular"], "icon-image": "shield" } },
    ],
  });
  const built = buildOfflineVectorDeviceFontResourceList({
    plan,
    styleBytes: style,
    tilejsonBytes: encode({
      tilejson: "3.0.0",
      tiles: [`${host}/planet/20261227_080001_pt/{z}/{x}/{y}.pbf`],
      attribution: "© OpenMapTiles Data from OpenStreetMap",
      minzoom: 0, maxzoom: 14,
    }),
  });
  assert.equal(built.built, true);
  const blobs = built.resources.map(resource => {
    let bytes;
    if (resource.kind === "style") bytes = style;
    else if (resource.id === "ofm.json") {
      bytes = encode({ shield: { width: 20, height: 20, x: 0, y: 0, pixelRatio: 1 } });
    } else if (resource.id === "ofm@2x.json") {
      bytes = encode({ shield: { width: 40, height: 40, x: 0, y: 0, pixelRatio: 2 } });
    } else bytes = encoder.encode(`synthetic-${resource.kind}-${resource.id}` +
      (resource.kind === "tile" ? `-${tileVariant}` : ""));
    return { kind: resource.kind, id: resource.id, bytes };
  });
  const entries = blobs.map(blob => ({
    kind: blob.kind, id: blob.id,
    byteCount: blob.bytes.byteLength, sha256: sha256(blob.bytes),
  }));
  const session = {
    tileFetchStarts: plan.tileCount,
    maxConcurrency: 4,
    receivedBytes: entries.reduce((sum, entry) => sum + entry.byteCount, 0),
  };
  return { resources: built.resources, blobs, entries, session };
}
const save = (fx, store, time = savedAt, options = {}) =>
  saveOfflineVectorDeviceFontBundle({
    plan, resources: fx.resources, entries: fx.entries,
    session: fx.session, blobs: fx.blobs, savedAt: time, nowMs, store, ...options,
  });
const readback = (fx, store) =>
  verifyOfflineVectorDeviceFontStoredBundle({
    plan, resources: fx.resources, entries: fx.entries,
    session: fx.session, nowMs, store,
  });

test("device-font IDB: save commits in one transaction, readback verifies", async () => {
  const fx = fixture();
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory });
  assert.equal(await store.readSaved(), null);
  const before = factory.transactions;
  const saved = await save(fx, store);
  assert.equal(saved.saved, true);
  assert.equal(factory.transactions, before + 1);
  const result = await readback(fx, store);
  assert.equal(result.readbackVerified, true);
  assert.equal(result.inventoryVerified, true);
  assert.equal(result.resourceCount, fx.blobs.length);
  assert.equal(result.renderingVerified, false);
});

test("device-font IDB: quota abort keeps the previous save, never success", async () => {
  // Counterexample: the replacement bundle is fully verified,
  // but its commit transaction aborts (quota). The outcome
  // must be outcome-unknown, and a fresh adapter over the same
  // database must still read back the previous bundle intact.
  const fx = fixture();
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory });
  assert.equal((await save(fx, store)).saved, true);
  const quota = new Error("quota exceeded");
  quota.name = "QuotaExceededError";
  factory.failNextReadwrite = quota;
  await assert.rejects(save(fixture("B"), store, "2026-12-31T07:30:00.000Z"),
    error => error instanceof OfflineVectorOutcomeUnknownError);
  const reopened = createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory });
  const result = await readback(fx, reopened);
  assert.equal(result.readbackVerified, true);
  assert.equal(result.savedAt, savedAt);
});

test("device-font IDB: glyph staging and foreign meta never transact", async () => {
  const fx = fixture();
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory });
  await assert.rejects(
    store.writeResource("glyph", "Noto Sans Regular/0-255",
      encoder.encode("x")),
    /invalid staged resource/);
  for (const blob of fx.blobs) {
    await store.writeResource(blob.kind, blob.id, blob.bytes);
  }
  const before = factory.transactions;
  await assert.rejects(store.commit({
    profileId: "glyph-required", savedAt,
    resourceCount: fx.blobs.length,
    totalBytes: fx.session.receivedBytes,
  }), /invalid device-font meta/);
  assert.equal(factory.transactions, before);
  await store.discard();
  assert.equal(await store.readSaved(), null);
});

test("device-font IDB: unknown state and delete fail closed", async () => {
  const fx = fixture();
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory });
  assert.equal((await save(fx, store)).saved, true);
  const [database] = factory.databases.values();
  database.meta.clear();
  await assert.rejects(store.readSaved(), /state unknown/);
  await store.deleteSaved();
  assert.equal(await store.readSaved(), null);
  assert.throws(
    () => createOfflineVectorDeviceFontIndexedDbStore({}),
    /explicit IndexedDB factory required/);
});

test("device-font IDB: synchronous final put failure rolls back a distinct replacement", async () => {
  const original = fixture();
  const replacement = fixture("B");
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore({ indexedDB: factory });
  assert.equal((await save(original, store)).saved, true);
  factory.throwMetaPut = true;
  await assert.rejects(save(replacement, store, "2026-12-31T07:30:00.000Z"),
    error => error instanceof OfflineVectorOutcomeUnknownError);
  assert.equal(factory.aborts, 1);
  factory.throwMetaPut = false;
  const reopened = createOfflineVectorDeviceFontIndexedDbStore({ indexedDB: factory });
  const result = await readback(original, reopened);
  assert.equal(result.readbackVerified, true);
  assert.equal(result.savedAt, savedAt);
  assert.equal((await readback(replacement, reopened)).readbackVerified, false);
});

test("device-font IDB: incompatible existing keyPath is rejected before writing", async () => {
  const fx = fixture();
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore({ indexedDB: factory });
  assert.equal((await save(fx, store)).saved, true);
  factory.malformedStore = "meta";
  await assert.rejects(save(fixture("B"), store), OfflineVectorOutcomeUnknownError);
  factory.malformedStore = null;
  assert.equal((await readback(fx,
    createOfflineVectorDeviceFontIndexedDbStore({ indexedDB: factory })))
    .readbackVerified, true);
});

test("device-font IDB: foreign metadata and count mismatch avoid reading any resource values", async () => {
  const fx = fixture();
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore({ indexedDB: factory });
  assert.equal((await save(fx, store)).saved, true);
  const [database] = factory.databases.values();
  const meta = database.meta.get("current");
  const original = new Map(database.resources);
  database.meta.set("current", { ...meta, profileId: "glyph-required" });
  await assert.rejects(store.readSaved(), /invalid device-font meta/);
  database.meta.set("current", meta);
  database.resources.set("extra", { bytes: encoder.encode("extra") });
  await assert.rejects(store.readSaved(), /saved inventory mismatch/);
  database.resources.clear();
  await assert.rejects(store.readSaved(), /state unknown/);
  assert.equal(factory.resourceValueReads, 0);
  database.resources = original;
  assert.equal((await readback(fx, store)).readbackVerified, true);
});

test("device-font IDB: a malformed row stops the cursor before later values", async () => {
  const fx = fixture();
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore({ indexedDB: factory });
  assert.equal((await save(fx, store)).saved, true);
  const [database] = factory.databases.values();
  const key = [...database.resources.keys()].sort()[0];
  const row = database.resources.get(key);
  const totalBytes = database.meta.get("current").totalBytes;
  database.resources.set(key, { ...row, bytes: new Uint8Array(totalBytes + 1) });
  await assert.rejects(store.readSaved(), /resource byte cap exceeded/);
  assert.equal(factory.resourceValueReads, 1);
  database.resources.set(key, { ...row, id: "different" });
  await assert.rejects(store.readSaved(), /saved identity mismatch/);
  assert.equal(factory.resourceValueReads, 2);
  database.resources.set(key, row);
  assert.equal((await readback(fx, store)).readbackVerified, true);
});

test("device-font IDB: request error and abort reject one operation and permit a fresh read", async () => {
  const fx = fixture();
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore({ indexedDB: factory });
  assert.equal((await save(fx, store)).saved, true);
  factory.failResourceRead = true;
  await assert.rejects(store.readSaved(), /resource read failed/);
  assert.equal(factory.aborts, 1);
  factory.failResourceRead = false;
  assert.equal((await readback(fx, store)).readbackVerified, true);
});

test("device-font IDB: blocked open rejects and closes a late success", async () => {
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore({ indexedDB: factory });
  factory.blockNextOpen = true;
  await assert.rejects(store.readSaved(), /open blocked/);
  factory.releaseOpen();
  await Promise.resolve();
  assert.equal(factory.closes, 1);
  assert.equal(factory.transactions, 0);
  assert.equal(await store.readSaved(), null);
});

test("device-font IDB: composed read timeout fences the adapter even after a late open", async () => {
  const fx = fixture();
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore({ indexedDB: factory });
  assert.equal((await save(fx, store)).saved, true);
  factory.delayNextOpen = true;
  const inspect = () => verifyOfflineVectorDeviceFontStoredBundle({
    plan, resources: fx.resources, entries: fx.entries,
    session: fx.session, nowMs, store, operationTimeoutMs: 15,
  });
  await assert.rejects(inspect(), /read timed out/);
  factory.releaseOpen();
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(inspect(), /fenced/);
  assert.equal(factory.closes, 2);
});

test("device-font IDB: closes a connection on versionchange while a read settles", async () => {
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore({ indexedDB: factory });
  factory.delayNextOpen = true;
  const pending = store.readSaved();
  await assert.rejects(store.readSaved(), /adapter busy/);
  factory.releaseOpen();
  await Promise.resolve();
  factory.versionChange();
  assert.equal(factory.closes, 1);
  assert.equal(await pending, null);
  assert.equal(factory.closes, 2);
});

const storageSave = (fx, store, time = savedAt, options = {}) =>
  saveOfflineVectorDeviceFontStorageOnlyBundle({
    plan, resources: fx.resources, entries: fx.entries,
    session: fx.session, blobs: fx.blobs, savedAt: time, nowMs, store,
    scope: "storage-only-v1", ...options,
  });
const storageReadback = (fx, store) =>
  verifyOfflineVectorDeviceFontStorageOnlyStoredBundle({
    plan, resources: fx.resources, entries: fx.entries,
    session: fx.session, nowMs, store, scope: "storage-only-v1",
  });

test("storage-only IDB: dedicated database, meta, and read-back", async () => {
  const fx = fixture();
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory, scope: "storage-only-v1" });
  const saved = await storageSave(fx, store);
  assert.equal(saved.saved, true, saved.reason);
  assert.equal(saved.storageOnlySaved, true);
  assert.equal(saved.scope, "storage-only-v1");
  assert.equal(saved.spriteVerified, false);
  assert.equal(saved.inventoryVerified, false);
  assert.equal(saved.iconReferenceCoverageVerified, false);
  assert.equal(saved.renderingVerified, false);
  assert.ok(factory.databases.has(
    OFFLINE_VECTOR_DEVICE_FONT_STORAGE_ONLY_IDB.databaseName));
  assert.equal(factory.databases.has(
    OFFLINE_VECTOR_DEVICE_FONT_IDB.databaseName), false);
  const [meta] = factory.databases.get(
    OFFLINE_VECTOR_DEVICE_FONT_STORAGE_ONLY_IDB.databaseName)
    .meta.values();
  assert.equal(meta.scope, "storage-only-v1");
  assert.equal(meta.iconReferenceCoverageVerified, false);
  assert.equal(meta.renderingVerified, false);
  assert.match(meta.planDigest, /^[a-f0-9]{64}$/);
  assert.match(meta.entriesDigest, /^[a-f0-9]{64}$/);

  const reopened = createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory, scope: "storage-only-v1" });
  const result = await storageReadback(fx, reopened);
  assert.equal(result.storageOnlyReadbackVerified, true, result.reason);
  assert.equal(result.storageOnlyInventoryVerified, true);
  assert.equal(result.readbackVerified, false);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.spriteVerified, false);
  assert.equal(result.iconReferenceCoverageVerified, false);
  assert.equal(result.renderingVerified, false);
  assert.equal(result.savedAt, savedAt);

  // The strict database stays empty and the strict read-back
  // cannot consume the storage-only bundle.
  const strictStore = createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory });
  assert.equal(await strictStore.readSaved(), null);
  const strictAttempt = await readback(fx,
    createOfflineVectorDeviceFontIndexedDbStore(
      { indexedDB: factory, scope: "storage-only-v1" }));
  assert.equal(strictAttempt.readbackVerified, false);
  // And the storage-only read-back refuses a strict bundle.
  assert.equal((await save(fx, strictStore)).saved, true);
  const storageAttempt = await storageReadback(fx,
    createOfflineVectorDeviceFontIndexedDbStore({ indexedDB: factory }));
  assert.equal(storageAttempt.storageOnlyReadbackVerified, false);
});

test("storage-only IDB: scope, cross-scope meta, and tamper fail closed", async () => {
  const fx = fixture();
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory, scope: "storage-only-v1" });
  // No explicit scope: nothing staged or committed.
  const noScope = await saveOfflineVectorDeviceFontStorageOnlyBundle({
    plan, resources: fx.resources, entries: fx.entries,
    session: fx.session, blobs: fx.blobs, savedAt, nowMs, store,
  });
  assert.equal(noScope.saved, false);
  assert.equal(noScope.reason, "invalid-storage-scope");
  assert.equal(await store.readSaved(), null);
  const noScopeRead =
    await verifyOfflineVectorDeviceFontStorageOnlyStoredBundle({
      plan, resources: fx.resources, entries: fx.entries,
      session: fx.session, nowMs, store,
    });
  assert.equal(noScopeRead.reason, "invalid-storage-scope");
  // Cross-scope database naming is refused before opening.
  assert.throws(() => createOfflineVectorDeviceFontIndexedDbStore({
    indexedDB: factory, scope: "storage-only-v1",
    databaseName: OFFLINE_VECTOR_DEVICE_FONT_IDB.databaseName,
  }), /explicit IndexedDB factory required/);
  assert.throws(() => createOfflineVectorDeviceFontIndexedDbStore({
    indexedDB: factory, scope: "storage-only-v2",
  }), /unknown storage scope/);

  assert.equal((await storageSave(fx, store)).saved, true);
  const database = factory.databases.get(
    OFFLINE_VECTOR_DEVICE_FONT_STORAGE_ONLY_IDB.databaseName);
  const [key] = database.meta.keys();
  const originalMeta = database.meta.get(key);
  // Tampered plan digest: meta self-declaration is not enough.
  database.meta.set(key, { ...originalMeta,
    planDigest: "0".repeat(64) });
  const tampered = await storageReadback(fx,
    createOfflineVectorDeviceFontIndexedDbStore(
      { indexedDB: factory, scope: "storage-only-v1" }));
  assert.equal(tampered.storageOnlyReadbackVerified, false);
  assert.equal(tampered.reason, "stored-meta-mismatch");
  // Coverage promoted in meta: the adapter refuses the record.
  database.meta.set(key, { ...originalMeta,
    iconReferenceCoverageVerified: true });
  await assert.rejects(storageReadback(fx,
    createOfflineVectorDeviceFontIndexedDbStore(
      { indexedDB: factory, scope: "storage-only-v1" })),
    /invalid device-font meta/);
  database.meta.set(key, originalMeta);
  const restored = await storageReadback(fx,
    createOfflineVectorDeviceFontIndexedDbStore(
      { indexedDB: factory, scope: "storage-only-v1" }));
  assert.equal(restored.storageOnlyReadbackVerified, true);
});

test("storage-only IDB: abort keeps the previous storage-only save", async () => {
  const fx = fixture();
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory, scope: "storage-only-v1" });
  assert.equal((await storageSave(fx, store)).saved, true);
  const quota = new Error("quota exceeded");
  quota.name = "QuotaExceededError";
  factory.failNextReadwrite = quota;
  await assert.rejects(
    storageSave(fixture("B"), store, "2026-12-31T07:30:00.000Z"),
    error => error instanceof OfflineVectorOutcomeUnknownError);
  const result = await storageReadback(fx,
    createOfflineVectorDeviceFontIndexedDbStore(
      { indexedDB: factory, scope: "storage-only-v1" }));
  assert.equal(result.storageOnlyReadbackVerified, true);
  assert.equal(result.savedAt, savedAt);
});
