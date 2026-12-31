import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { buildOfflineVectorDeviceFontResourceList }
  from "../experiments/offline-map/offline-map-vector-resources.mjs";
import { saveOfflineVectorDeviceFontBundle }
  from "../experiments/offline-map/offline-map-vector-device-font-save.mjs";
import { verifyOfflineVectorDeviceFontStoredBundle }
  from "../experiments/offline-map/offline-map-vector-device-font-readback.mjs";
import { createOfflineVectorDeviceFontIndexedDbStore }
  from "../experiments/offline-map/offline-map-vector-device-font-idb.mjs";
import { OfflineVectorOutcomeUnknownError }
  from "../experiments/offline-map/offline-map-vector-store.mjs";

// Minimal IndexedDB-shaped fake: one database, out-of-line
// keys, transactions over a working copy that is applied only
// on complete and discarded on abort (quota injection). It
// exercises the adapter's real transaction code; it does not
// prove browser durability, eviction, or cross-tab behaviour.
function fakeIndexedDb() {
  const databases = new Map();
  const factory = {
    transactions: 0,
    failNextReadwrite: null,
    databases,
    open(name) {
      const request = {};
      queueMicrotask(() => {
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
          createObjectStore(store) {
            database[store] ??= new Map();
          },
          transaction(stores, mode) {
            factory.transactions += 1;
            const working = {};
            for (const store of stores) {
              working[store] = new Map(
                [...database[store]].map(([key, value]) => [key,
                  value?.bytes
                    ? { ...value, bytes: value.bytes.slice() }
                    : { ...value }]));
            }
            const fail = mode === "readwrite"
              ? factory.failNextReadwrite : null;
            factory.failNextReadwrite = null;
            const transaction = {
              error: fail,
              objectStore(store) {
                const map = working[store];
                const respond = result => {
                  const req = {};
                  queueMicrotask(() => {
                    req.result = result;
                    req.onsuccess?.();
                  });
                  return req;
                };
                return {
                  put: (value, key) => { map.set(key, value); },
                  clear: () => map.clear(),
                  get: key => respond(map.get(key)),
                  getAllKeys: () => respond([...map.keys()].sort()),
                  getAll: () => respond(
                    [...map.keys()].sort().map(key => map.get(key))),
                };
              },
            };
            queueMicrotask(() => queueMicrotask(() => {
              if (fail) {
                transaction.onabort?.();
                return;
              }
              for (const store of stores) database[store] = working[store];
              transaction.oncomplete?.();
            }));
            return transaction;
          },
        };
        request.result = handle;
        if (fresh) request.onupgradeneeded?.();
        request.onsuccess?.();
      });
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

function fixture() {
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
    } else bytes = encoder.encode(`synthetic-${resource.kind}-${resource.id}`);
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
const save = (fx, store) => saveOfflineVectorDeviceFontBundle({
  plan, resources: fx.resources, entries: fx.entries,
  session: fx.session, blobs: fx.blobs, savedAt, nowMs, store,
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
  await assert.rejects(save(fx, store),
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
