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

// F6: pre-await snapshot, reserved database name, and the
// in-transaction existing-meta scope guard.
const reservedDbName =
  OFFLINE_VECTOR_DEVICE_FONT_STORAGE_ONLY_IDB.databaseName;
const strictDbName = OFFLINE_VECTOR_DEVICE_FONT_IDB.databaseName;

// Digest of every meta/resource row, read through descriptors
// so a seeded accessor is observed, never invoked.
function stableValue(value) {
  if (value instanceof Uint8Array) return ["bytes", sha256(value)];
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Reflect.ownKeys(value).sort().map(key => {
      const d = Object.getOwnPropertyDescriptor(value, key);
      return [String(key),
        d && Object.hasOwn(d, "value") ? stableValue(d.value) : "<accessor>"];
    });
  }
  return value;
}
function databaseDigest(factory, name) {
  const database = factory.databases.get(name);
  if (!database) return null;
  const parts = [];
  for (const store of ["meta", "resources"]) {
    for (const key of [...database[store].keys()].sort()) {
      parts.push([store, key, stableValue(database[store].get(key))]);
    }
  }
  return sha256(encoder.encode(JSON.stringify(parts)));
}
function cloneDatabase(factory, from, to) {
  const database = factory.databases.get(from);
  const cloneMap = map => new Map(
    [...map].map(([key, value]) => [key, structuredClone(value)]));
  factory.databases.set(to, {
    meta: cloneMap(database.meta),
    resources: cloneMap(database.resources),
  });
}
function countingStore() {
  const calls = { write: 0, commit: 0, discard: 0 };
  return {
    calls,
    async writeResource() { calls.write += 1; },
    async commit() { calls.commit += 1; },
    async discard() { calls.discard += 1; },
  };
}
const scopeConfigs = [
  {
    label: "strict", storageOnly: false, dbName: strictDbName,
    create: (factory, databaseName) =>
      createOfflineVectorDeviceFontIndexedDbStore(
        { indexedDB: factory, ...(databaseName ? { databaseName } : {}) }),
    saveBundle: save, readbackBundle: readback,
    verified: result => result.readbackVerified,
  },
  {
    label: "storage-only", storageOnly: true, dbName: reservedDbName,
    create: factory => createOfflineVectorDeviceFontIndexedDbStore(
      { indexedDB: factory, scope: "storage-only-v1" }),
    saveBundle: storageSave, readbackBundle: storageReadback,
    verified: result => result.storageOnlyReadbackVerified,
  },
];

test("storage-only save: meta digests bind the pre-await snapshot under deferred digest mutation", async () => {
  const fx = fixture();
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory, scope: "storage-only-v1" });
  // A same-tiles, different-center plan: rebinding to it would
  // change the plan digest while leaving the tile set intact.
  const shifted = planOfflineMapTiles({
    lat: plan.center.lat + 0.001, lon: plan.center.lon,
    radiusMeters: plan.radiusMeters,
    minZoom: plan.minZoom, maxZoom: plan.maxZoom,
  });
  assert.deepEqual(shifted.tiles, plan.tiles);
  assert.notEqual(JSON.stringify(shifted), JSON.stringify(plan));
  const mutablePlan = structuredClone(plan);
  const originalEntries = structuredClone(fx.entries);
  const originalSession = { ...fx.session };

  const subtle = globalThis.crypto.subtle;
  const originalDigest = subtle.digest.bind(subtle);
  let releaseGate;
  let markEntered;
  const entered = new Promise(resolve => { markEntered = resolve; });
  let gated = false;
  subtle.digest = (...args) => {
    if (!gated) {
      gated = true;
      markEntered();
      return new Promise(resolve => {
        releaseGate = () => resolve(originalDigest(...args));
      });
    }
    return originalDigest(...args);
  };
  let saved;
  try {
    const pending = saveOfflineVectorDeviceFontStorageOnlyBundle({
      plan: mutablePlan, resources: fx.resources, entries: fx.entries,
      session: fx.session, blobs: fx.blobs, savedAt, nowMs, store,
      scope: "storage-only-v1",
    });
    await entered;
    // Mutate every caller-owned input while a digest is pending.
    mutablePlan.center = { ...shifted.center };
    mutablePlan.bounds = { ...shifted.bounds };
    fx.entries[0].sha256 = "0".repeat(64);
    fx.entries.push({ kind: "tile", id: "9/9/9", byteCount: 1,
      sha256: "1".repeat(64) });
    fx.session.tileFetchStarts = 0;
    fx.session.receivedBytes += 1;
    fx.blobs[0].bytes[0] ^= 0xff;
    releaseGate();
    saved = await pending;
  } finally {
    delete subtle.digest;
  }
  assert.equal(saved.saved, true, saved.reason);
  const meta = factory.databases.get(reservedDbName).meta.get("current");
  assert.equal(meta.planDigest,
    sha256(encoder.encode(JSON.stringify(plan))));
  assert.equal(meta.entriesDigest, sha256(encoder.encode(JSON.stringify(
    originalEntries.map(entry =>
      [entry.kind, entry.id, entry.byteCount, entry.sha256])))));
  const originalFx = { ...fx, entries: originalEntries,
    session: originalSession };
  const result = await storageReadback(originalFx,
    createOfflineVectorDeviceFontIndexedDbStore(
      { indexedDB: factory, scope: "storage-only-v1" }));
  assert.equal(result.storageOnlyReadbackVerified, true, result.reason);
});

test("save snapshot: accessor/sparse/extra inputs reject with no getter or adapter calls", async () => {
  const cases = [
    ["entries sparse", "invalid-entries", fx => {
      const entries = fx.entries.slice();
      delete entries[1];
      return { entries };
    }],
    ["entries index accessor", "invalid-entries", (fx, calls) => {
      const entries = fx.entries.slice();
      const value = entries[1];
      Object.defineProperty(entries, "1", { enumerable: true,
        get() { calls.getter += 1; return value; } });
      return { entries };
    }],
    ["entries field accessor", "invalid-entries", (fx, calls) => {
      const entries = fx.entries.map(entry => ({ ...entry }));
      const value = entries[0].sha256;
      Object.defineProperty(entries[0], "sha256", { enumerable: true,
        get() { calls.getter += 1; return value; } });
      return { entries };
    }],
    ["entries extra property", "invalid-entries", fx => {
      const entries = fx.entries.slice();
      entries.extra = 1;
      return { entries };
    }],
    ["session accessor", "invalid-session", (fx, calls) => {
      const session = { ...fx.session };
      const value = session.receivedBytes;
      Object.defineProperty(session, "receivedBytes", { enumerable: true,
        get() { calls.getter += 1; return value; } });
      return { session };
    }],
    ["session extra property", "invalid-session",
      fx => ({ session: { ...fx.session, extra: 1 } })],
    ["resources sparse", "invalid-resources", fx => {
      const resources = fx.resources.slice();
      delete resources[1];
      return { resources };
    }],
    ["resources index accessor", "invalid-resources", (fx, calls) => {
      const resources = fx.resources.slice();
      const value = resources[1];
      Object.defineProperty(resources, "1", { enumerable: true,
        get() { calls.getter += 1; return value; } });
      return { resources };
    }],
    ["resources field accessor", "invalid-resources", (fx, calls) => {
      const resources = fx.resources.map(resource => ({ ...resource }));
      const value = resources[0].url;
      Object.defineProperty(resources[0], "url", { enumerable: true,
        get() { calls.getter += 1; return value; } });
      return { resources };
    }],
    ["resources extra property", "invalid-resources", fx => {
      const resources = fx.resources.slice();
      resources.extra = 1;
      return { resources };
    }],
    ["plan accessor", "invalid-plan", (fx, calls) => {
      const planValue = structuredClone(plan);
      const value = planValue.center;
      Object.defineProperty(planValue, "center", { enumerable: true,
        get() { calls.getter += 1; return value; } });
      return { plan: planValue };
    }],
    ["plan sparse tiles", "invalid-plan", () => {
      const planValue = structuredClone(plan);
      delete planValue.tiles[1];
      return { plan: planValue };
    }],
    ["plan tile field accessor", "invalid-plan", (fx, calls) => {
      const planValue = structuredClone(plan);
      const value = planValue.tiles[0].z;
      Object.defineProperty(planValue.tiles[0], "z", { enumerable: true,
        get() { calls.getter += 1; return value; } });
      return { plan: planValue };
    }],
  ];
  for (const storageOnly of [false, true]) {
    for (const [label, reason, mutate] of cases) {
      const fx = fixture();
      const calls = { getter: 0 };
      const store = countingStore();
      const options = {
        plan, resources: fx.resources, entries: fx.entries,
        session: fx.session, blobs: fx.blobs, savedAt, nowMs, store,
        ...mutate(fx, calls),
      };
      const result = storageOnly
        ? await saveOfflineVectorDeviceFontStorageOnlyBundle(
            { ...options, scope: "storage-only-v1" })
        : await saveOfflineVectorDeviceFontBundle(options);
      const where = `${storageOnly ? "storage-only" : "strict"} ${label}`;
      assert.equal(result.saved, false, where);
      assert.equal(result.reason, reason, where);
      assert.equal(calls.getter, 0, `${where}: getter called`);
      assert.deepEqual(store.calls, { write: 0, commit: 0, discard: 0 },
        `${where}: adapter touched`);
    }
  }
  // invalid-blobs keeps first priority over an invalid plan.
  const fx = fixture();
  let getter = 0;
  const planValue = structuredClone(plan);
  const center = planValue.center;
  Object.defineProperty(planValue, "center", { enumerable: true,
    get() { getter += 1; return center; } });
  const blobs = fx.blobs.slice();
  delete blobs[1];
  const store = countingStore();
  const result = await saveOfflineVectorDeviceFontBundle({
    plan: planValue, resources: fx.resources, entries: fx.entries,
    session: fx.session, blobs, savedAt, nowMs, store,
  });
  assert.equal(result.reason, "invalid-blobs");
  assert.equal(getter, 0);
  assert.deepEqual(store.calls, { write: 0, commit: 0, discard: 0 });
});

test("IDB database name policy: reserved name is storage-only only", async () => {
  const fx = fixture();
  const factory = fakeIndexedDb();
  const refused = error => error instanceof TypeError &&
    /explicit IndexedDB factory required/.test(error.message);
  for (const databaseName of ["custom-storage", strictDbName, "", 42]) {
    assert.throws(() => createOfflineVectorDeviceFontIndexedDbStore({
      indexedDB: factory, scope: "storage-only-v1", databaseName,
    }), refused, `storage-only name ${String(databaseName)}`);
  }
  assert.throws(() => createOfflineVectorDeviceFontIndexedDbStore({
    indexedDB: factory, databaseName: reservedDbName,
  }), refused, "strict reserved name");
  // Explicit reserved, both defaults, and a strict custom name open.
  assert.equal(await createOfflineVectorDeviceFontIndexedDbStore({
    indexedDB: factory, scope: "storage-only-v1",
    databaseName: reservedDbName,
  }).readSaved(), null);
  assert.equal(await createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory, scope: "storage-only-v1" }).readSaved(), null);
  assert.equal(await createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory }).readSaved(), null);
  const custom = createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory, databaseName: "custom-strict" });
  assert.equal((await save(fx, custom)).saved, true);
  assert.ok(factory.databases.get("custom-strict").meta.size === 1);
  assert.equal(factory.databases.get(reservedDbName).meta.size, 0);
});

test("IDB scope guard: cross-scope commit/delete never destroy the existing bundle", async () => {
  const fx = fixture();
  // A strict bundle seeded into the reserved database.
  {
    const factory = fakeIndexedDb();
    const strictStore = createOfflineVectorDeviceFontIndexedDbStore(
      { indexedDB: factory, databaseName: "strict-source" });
    assert.equal((await save(fx, strictStore)).saved, true);
    cloneDatabase(factory, "strict-source", reservedDbName);
    const before = databaseDigest(factory, reservedDbName);
    const sourceBefore = databaseDigest(factory, "strict-source");
    const storageStore = createOfflineVectorDeviceFontIndexedDbStore(
      { indexedDB: factory, scope: "storage-only-v1" });
    await assert.rejects(storageSave(fx, storageStore),
      /existing bundle scope mismatch/);
    assert.equal(databaseDigest(factory, reservedDbName), before);
    await assert.rejects(
      createOfflineVectorDeviceFontIndexedDbStore(
        { indexedDB: factory, scope: "storage-only-v1" }).deleteSaved(),
      /existing bundle scope mismatch/);
    assert.equal(databaseDigest(factory, reservedDbName), before);
    assert.equal(databaseDigest(factory, "strict-source"), sourceBefore);
  }
  // A storage-only bundle seeded into a strict custom database.
  {
    const factory = fakeIndexedDb();
    const storageStore = createOfflineVectorDeviceFontIndexedDbStore(
      { indexedDB: factory, scope: "storage-only-v1" });
    assert.equal((await storageSave(fx, storageStore)).saved, true);
    cloneDatabase(factory, reservedDbName, "strict-target");
    const before = databaseDigest(factory, "strict-target");
    const strictStore = createOfflineVectorDeviceFontIndexedDbStore(
      { indexedDB: factory, databaseName: "strict-target" });
    await assert.rejects(save(fx, strictStore),
      /existing bundle scope mismatch/);
    assert.equal(databaseDigest(factory, "strict-target"), before);
    await assert.rejects(
      createOfflineVectorDeviceFontIndexedDbStore(
        { indexedDB: factory, databaseName: "strict-target" })
        .deleteSaved(),
      /existing bundle scope mismatch/);
    assert.equal(databaseDigest(factory, "strict-target"), before);
    // Storage-only operations leave the strict custom DB untouched.
    await createOfflineVectorDeviceFontIndexedDbStore(
      { indexedDB: factory, scope: "storage-only-v1" }).deleteSaved();
    assert.equal(databaseDigest(factory, "strict-target"), before);
    assert.equal((await storageSave(fx,
      createOfflineVectorDeviceFontIndexedDbStore(
        { indexedDB: factory, scope: "storage-only-v1" }))).saved, true);
    assert.equal(databaseDigest(factory, "strict-target"), before);
  }
});

test("IDB scope guard: accessor scope and ambiguous meta reject without clearing", async () => {
  const fx = fixture();
  for (const config of scopeConfigs) {
    const seed = metaEntries => {
      const factory = fakeIndexedDb();
      factory.databases.set(config.dbName, {
        meta: new Map(metaEntries),
        resources: new Map([["tile:12/0/0",
          { kind: "tile", id: "12/0/0", bytes: encoder.encode("row") }]]),
      });
      return factory;
    };
    // An accessor scope is never read and never matches, even
    // when it would return the storage-only scope string.
    let getter = 0;
    const accessorMeta = {};
    Object.defineProperty(accessorMeta, "scope", { enumerable: true,
      get() { getter += 1; return "storage-only-v1"; } });
    let factory = seed([["current", accessorMeta]]);
    let before = databaseDigest(factory, config.dbName);
    await assert.rejects(config.create(factory).deleteSaved(),
      /existing bundle scope mismatch/, config.label);
    await assert.rejects(
      config.saveBundle(fx, config.create(factory)),
      /existing bundle scope mismatch/, config.label);
    assert.equal(getter, 0, config.label);
    assert.equal(databaseDigest(factory, config.dbName), before,
      config.label);
    // Ambiguous meta state: extra record, or the current key
    // missing while another record exists.
    const validMeta = config.storageOnly
      ? { scope: "storage-only-v1" } : {};
    for (const entries of [
      [["current", validMeta], ["other", validMeta]],
      [["other", validMeta]],
    ]) {
      factory = seed(entries);
      before = databaseDigest(factory, config.dbName);
      await assert.rejects(config.create(factory).deleteSaved(),
        /existing bundle scope mismatch/, config.label);
      await assert.rejects(
        config.saveBundle(fx, config.create(factory)),
        /existing bundle scope mismatch/, config.label);
      assert.equal(databaseDigest(factory, config.dbName), before,
        config.label);
    }
  }
});

test("storage-only meta: non-string digests reject, never coerce", async () => {
  const fx = fixture();
  const factory = fakeIndexedDb();
  const store = createOfflineVectorDeviceFontIndexedDbStore(
    { indexedDB: factory, scope: "storage-only-v1" });
  assert.equal((await storageSave(fx, store)).saved, true);
  const meta = factory.databases.get(reservedDbName).meta.get("current");
  for (const field of ["planDigest", "entriesDigest"]) {
    for (const bad of [[meta[field]],
        { toString: () => meta[field] }, 123, null]) {
      const adapter = createOfflineVectorDeviceFontIndexedDbStore(
        { indexedDB: factory, scope: "storage-only-v1" });
      for (const blob of fx.blobs) {
        await adapter.writeResource(blob.kind, blob.id, blob.bytes);
      }
      const before = factory.transactions;
      await assert.rejects(adapter.commit({ ...meta, [field]: bad }),
        /invalid device-font meta/, `${field} ${typeof bad}`);
      assert.equal(factory.transactions, before);
      await adapter.discard();
    }
  }
});

test("IDB scope guard: same-scope recovery overwrite, delete, orphan delete", async () => {
  const fx = fixture();
  for (const config of scopeConfigs) {
    const factory = fakeIndexedDb();
    const store = config.create(factory);
    assert.equal((await config.saveBundle(fx, store)).saved, true,
      config.label);
    const database = factory.databases.get(config.dbName);
    const corrupt = () => {
      const meta = database.meta.get("current");
      database.meta.set("current", config.storageOnly
        ? { ...meta, planDigest: "0".repeat(64), resourceCount: 1 }
        : { ...meta, profileId: "corrupted", resourceCount: 1 });
    };
    // Scope-correct corrupted meta: overwrite recovers.
    corrupt();
    assert.equal((await config.saveBundle(fx, store)).saved, true,
      config.label);
    assert.equal(config.verified(
      await config.readbackBundle(fx, config.create(factory))), true,
      config.label);
    // Scope-correct corrupted meta: delete, then resave.
    corrupt();
    await store.deleteSaved();
    assert.equal(await store.readSaved(), null, config.label);
    assert.equal((await config.saveBundle(fx, store)).saved, true,
      config.label);
    // Orphan resources without meta: delete, then resave.
    database.meta.clear();
    await store.deleteSaved();
    assert.equal(await store.readSaved(), null, config.label);
    assert.equal((await config.saveBundle(fx, store)).saved, true,
      config.label);
    assert.equal(config.verified(
      await config.readbackBundle(fx, config.create(factory))), true,
      config.label);
  }
});

test("IDB quota abort (both scopes): digests unchanged, abort typed, retry succeeds", async () => {
  const fx = fixture();
  const replacement = fixture("B");
  for (const config of scopeConfigs) {
    const factory = fakeIndexedDb();
    const other = scopeConfigs.find(c => c !== config);
    const otherName = other.storageOnly ? reservedDbName : "other-strict";
    assert.equal((await other.saveBundle(
      fx, other.create(factory, "other-strict"))).saved, true,
      config.label);
    const otherBefore = databaseDigest(factory, otherName);
    const store = config.create(factory);
    assert.equal((await config.saveBundle(fx, store)).saved, true,
      config.label);
    const before = databaseDigest(factory, config.dbName);
    const quota = new Error("quota exceeded");
    quota.name = "QuotaExceededError";
    factory.failNextReadwrite = quota;
    await assert.rejects(
      config.saveBundle(replacement, store, "2026-12-31T07:30:00.000Z"),
      error => error instanceof OfflineVectorOutcomeUnknownError &&
        error.name === "OfflineVectorDeviceFontIdbAbortError" &&
        error.cause?.name === "QuotaExceededError",
      config.label);
    assert.equal(databaseDigest(factory, config.dbName), before,
      config.label);
    assert.equal(databaseDigest(factory, otherName), otherBefore,
      config.label);
    // The acknowledged abort leaves the adapter retryable.
    assert.equal((await config.saveBundle(
      replacement, store, "2026-12-31T07:30:00.000Z")).saved, true,
      config.label);
    assert.equal(config.verified(await config.readbackBundle(
      replacement, config.create(factory))), true, config.label);
    assert.equal(databaseDigest(factory, otherName), otherBefore,
      config.label);
  }
});
