import { test } from "node:test";
import assert from "node:assert/strict";
import { planOfflineMapTiles } from
  "../experiments/offline-map/offline-map-plan.mjs";
import { acquireAndStoreOfflineVectorBundle } from
  "../experiments/offline-map/offline-map-vector-acceptance.mjs";

import { createOfflineVectorFixtureBackend, createOfflineVectorIndexedDbStore } from
  "../experiments/offline-map/offline-map-vector-idb.mjs";
import {
  createOfflineVectorDeviceFontIndexedDbStore,
  acknowledgeOfflineVectorDeviceFontCommitAbort,
  consumeOfflineVectorDeviceFontSaveAbort,
} from "../experiments/offline-map/offline-map-vector-device-font-idb.mjs";
import { saveOfflineVectorDeviceFontBundle } from
  "../experiments/offline-map/offline-map-vector-device-font-save.mjs";
import { acquireOfflineVectorBundle } from
  "../experiments/offline-map/offline-map-vector-acquire.mjs";
import { DEVICE_FONT_PROFILE_ID } from
  "../experiments/offline-map/offline-map-vector-device-font-profile.mjs";

const host = "https://tiles.openfreemap.org";
const encoder = new TextEncoder();
const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000,
  minZoom: 12, maxZoom: 13,
});
const destination = { provider: "OpenFreeMap", sends: "tile-coordinates" };
const confirmation = {
  radiusMeters: 1000, tileCount: plan.tileCount,
  estimatedBytes: 1_000_000, provider: "OpenFreeMap", planKey: JSON.stringify(plan),
};
const savedAt = "2026-12-30T02:00:00.000Z";
const nowMs = Date.parse("2026-12-30T03:00:00Z");

const style = {
  version: 8,
  sources: {
    openmaptiles: { type: "vector", url: `${host}/planet`, maxzoom: 14 },
  },
  sprite: `${host}/sprites/ofm_f384/ofm`,
  glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
  layers: [
    { id: "background", type: "background" },
    { id: "place", type: "symbol", source: "openmaptiles",
      layout: { "text-field": "{name:ja}",
        "text-font": ["Noto Sans Regular"], "icon-image": "park" } },
  ],
};
const tilejson = {
  tiles: [`${host}/planet/20261227_080001_pt/{z}/{x}/{y}.pbf`],
  attribution: "© OpenMapTiles Data from OpenStreetMap",
  minzoom: 0, maxzoom: 14,
};
function providerFetch(styleDocument = style) {
  return async url => {
    const respond = bytes => ({
      ok: true, status: 200, url,
      body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
    });
    if (url === `${host}/styles/liberty`) {
      return respond(encoder.encode(JSON.stringify(styleDocument, null, 2)));
    }
    if (url === `${host}/planet`) {
      return respond(encoder.encode(JSON.stringify(tilejson)));
    }
    if (url.endsWith("/ofm.json") || url.endsWith("/ofm@2x.json")) {
      return respond(encoder.encode(JSON.stringify({
        park: { width: 24, height: 24, x: 0, y: 0, pixelRatio: 1 },
      }, null, 2)));
    }
    return respond(encoder.encode(`bytes:${url}`));
  };
}

function fixtureStore(fault) {
  const backend = createOfflineVectorFixtureBackend();
  if (fault) backend.failOnce(fault);
  return createOfflineVectorIndexedDbStore({ fixtureBackend: backend });
}
const runWith = (extra = {}) => acquireAndStoreOfflineVectorBundle({
  plan, estimatedBytes: 1_000_000, destination, confirmation,
  fetchImpl: providerFetch(), store: fixtureStore(), syntheticOnly: true,
  savedAt, nowMs, ...extra,
});

test("offline vector acceptance: acquire, store, read back, evidence", async () => {
  const store = fixtureStore();
  const result = await runWith({ store });
  assert.equal(result.stored, true, result.reason);
  assert.equal(result.inventoryVerified, true);
  assert.equal(result.renderingVerified, false);
  const e = result.evidence;
  assert.equal(e.radiusMeters, 1000);
  assert.equal(e.tileCount, plan.tileCount);
  assert.equal(e.resourceCount, 1 + 4 + 85 + plan.tileCount);
  assert.equal(e.tileFetchStarts, plan.tileCount);
  assert.ok(e.receivedBytes > e.storedBytes);
  assert.equal(e.fontstackCount, 1);
  assert.equal(Object.hasOwn(e, "fontstacks"), false);
  assert.equal(e.sourceMaxZoom, 14);
  assert.equal(e.savedAt, savedAt);
  assert.match(e.attribution, /OpenFreeMap/);
  assert.match(e.attribution, /OpenStreetMap/);
  assert.ok(await store.readSaved());
  assert.equal(Object.hasOwn(e, "center"), false);
  assert.equal(Object.hasOwn(e, "bounds"), false);
});

test("offline vector acceptance: unconfirmed never touches the store", async () => {
  const store = fixtureStore();
  const result = await runWith({ store, confirmation: null });
  assert.equal(result.stored, false);
  assert.equal(result.reason, "not-confirmed");
  assert.equal(await store.readSaved(), null);
  assert.equal(result.evidence, null);
});

test("offline vector acceptance: commit failure is not stored", async () => {
  // Counterexample: acquisition succeeds but commit throws;
  // the flow must not report stored.
  const store = fixtureStore("commit");
  const result = await runWith({ store });
  assert.equal(result.stored, false);
  assert.equal(result.stage, "save");
  assert.equal(result.reason, "save-failed");
  assert.equal(result.errorName, "OfflineVectorOutcomeUnknownError");
  assert.ok(result.evidence);
  assert.equal(result.inventoryVerified, false);
});

test("offline vector acceptance: corrupted read-back is not stored", async () => {
  // Counterexample: bytes were committed but read back
  // altered; success must not be reported.
  const store = fixtureStore("read-bytes");
  const result = await runWith({ store });
  assert.equal(result.stored, false);
  assert.equal(result.stage, "read-back");
  assert.equal(result.inventoryVerified, false);
  assert.ok(result.evidence);
});

test("synthetic acceptance: fixed canonical plan and full-flow lease across handles", async () => {
  const fixtureBackend = createOfflineVectorFixtureBackend();
  const a = createOfflineVectorIndexedDbStore({ fixtureBackend });
  const b = createOfflineVectorIndexedDbStore({ fixtureBackend });
  const mutable = structuredClone(plan), approval = { ...confirmation };
  const other = planOfflineMapTiles({ lat: 34, lon: 135, radiusMeters: 1000, minZoom: 12, maxZoom: 13 });
  const mock = providerFetch(); let interposed = false;
  const r = await runWith({ plan: mutable, confirmation: approval, store: a, fetchImpl: async url => {
    if (!interposed) {
      interposed = true;
      await assert.rejects(b.deleteSaved(), /busy/);
      await assert.rejects(a.writeResource("tile", "12/1/2", Uint8Array.of(1)), /busy/);
      Object.assign(mutable, structuredClone(other)); approval.planKey = JSON.stringify(other);
    }
    return mock(url);
  } });
  assert.equal(r.stored, true, r.reason); assert.equal(interposed, true);
  assert.equal(Object.hasOwn(r.evidence, "center"), false);
  const read = await b.readSaved();
  assert.deepEqual(read.blobs.filter(x => x.kind === "tile").map(x => x.id).sort(),
    plan.tiles.map(t => `${t.z}/${t.x}/${t.y}`).sort());
});


test("synthetic acceptance: provider-controlled fontstack text never reaches evidence", async () => {
  const altered = structuredClone(style);
  const raw = "Noto Sans 35.1000 139.2000";
  altered.layers[1].layout["text-font"] = [raw];
  const r = await runWith({ fetchImpl: providerFetch(altered) });
  assert.equal(r.stored, true, r.reason);
  assert.equal(r.evidence.fontstackCount, 1);
  assert.equal(Object.hasOwn(r.evidence, "fontstacks"), false);
  assert.equal(JSON.stringify(r.evidence).includes(raw), false);
});

function deviceFontFetch(calls = []) {
  const base = providerFetch();
  return async (url, init) => {
    calls.push(url);
    if (url.endsWith("/ofm.json") || url.endsWith("/ofm@2x.json")) {
      const ratio = url.endsWith("@2x.json") ? 2 : 1;
      const bytes = encoder.encode(JSON.stringify({
        park: { width: 24 * ratio, height: 24 * ratio, x: 0, y: 0, pixelRatio: ratio },
      }));
      return { ok: true, status: 200, url,
        body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) };
    }
    return base(url, init);
  };
}
const runDeviceFont = (extra = {}) => runWith({
  profileId: "device-font-6.23.1-v1", fetchImpl: deviceFontFetch(), ...extra,
});

test("offline vector acceptance: device-font acquire, store, read back", async () => {
  const calls = [];
  const store = fixtureStore();
  const result = await runDeviceFont({ store, fetchImpl: deviceFontFetch(calls) });
  assert.equal(result.stored, true, result.reason + " @ " + result.stage);
  assert.equal(result.inventoryVerified, true);
  assert.equal(result.renderingVerified, false);
  const e = result.evidence;
  assert.equal(e.profileId, "device-font-6.23.1-v1");
  assert.equal(e.resourceCount, 1 + 4 + plan.tileCount);
  assert.equal(calls.some(url => url.includes("/fonts/")), false);
  const read = await store.readSaved();
  assert.equal(read.meta.profileId, "device-font-6.23.1-v1");
  assert.equal(read.blobs.some(b => b.kind === "glyph"), false);
  assert.equal(JSON.stringify(e).includes("139.638"), false);
});

test("offline vector acceptance: device-font failures never report stored", async () => {
  // Counterexamples: commit throws, and committed bytes read
  // back altered. Neither may report stored.
  const commit = await runDeviceFont({ store: fixtureStore("commit") });
  assert.equal(commit.stored, false);
  assert.equal(commit.stage, "save");
  assert.equal(commit.errorName, "OfflineVectorOutcomeUnknownError");
  const corrupted = await runDeviceFont({ store: fixtureStore("read-bytes") });
  assert.equal(corrupted.stored, false);
  assert.equal(corrupted.stage, "read-back");
  assert.equal(corrupted.inventoryVerified, false);
  // Unknown profile starts no request and touches no store.
  const calls = [];
  const store = fixtureStore();
  const rejected = await runWith({
    profileId: "device-font-unknown", fetchImpl: deviceFontFetch(calls), store,
  });
  assert.equal(rejected.stored, false);
  assert.equal(rejected.reason, "invalid-profile");
  assert.equal(calls.length, 0);
  assert.equal(await store.readSaved(), null);
});

// Minimal IndexedDB-shaped factory: queued requests, rollback over a
// working copy. It cannot establish browser durability or cross-tab
// behaviour; it only exercises the real adapter's transaction shape.
function fakeIndexedDb() {
  const databases = new Map();
  const factory = {
    failNextReadwrite: null,
    beforeTransaction: null,
    holdNextReadwrite: false,
    releaseReadwrite: null,
    delayNextOpen: false,
    releaseOpen: null,
    opens: 0,
    transactions: 0,
    open(name) {
      factory.opens += 1;
      const request = {};
      const delayed = factory.delayNextOpen;
      factory.delayNextOpen = false;
      const finish = () => {
        let database = databases.get(name);
        const fresh = !database;
        if (fresh) { database = {}; databases.set(name, database); }
        const handle = {
          objectStoreNames: { contains: store => store in database },
          createObjectStore(store) { database[store] = new Map(); },
          close() {},
          transaction(stores, mode) {
            factory.transactions += 1;
            factory.beforeTransaction?.({
              database, mode, stores, transactionNumber: factory.transactions,
            });
            const working = Object.fromEntries(
              stores.map(store => [store, new Map(database[store])]));
            const fail = mode === "readwrite" ? factory.failNextReadwrite : null;
            if (mode === "readwrite") factory.failNextReadwrite = null;
            const tasks = [];
            let aborted = false, pending = true;
            const transaction = {
              error: null,
              abort() {
                if (!pending || aborted) throw new Error("inactive");
                aborted = true;
              },
              objectStore(store) {
                const map = working[store];
                const respond = getter => {
                  const req = {};
                  tasks.push(() => {
                    try { req.result = getter(); } catch (error) {
                      req.error = transaction.error = error;
                      req.onerror?.(); transaction.onerror?.();
                      if (!aborted) transaction.abort();
                      return;
                    }
                    req.onsuccess?.();
                  });
                  return req;
                };
                return {
                  keyPath: null, autoIncrement: false,
                  put: (value, key) => respond(() => map.set(key, structuredClone(value))),
                  clear: () => respond(() => map.clear()),
                  count: () => respond(() => map.size),
                  get: key => respond(() => map.get(key)),
                  openCursor() {
                    const keys = [...map.keys()].sort();
                    const req = {};
                    let index = 0;
                    const step = () => {
                      if (index === keys.length) req.result = null;
                      else {
                        const key = keys[index++];
                        req.result = { key, value: map.get(key),
                          continue: () => tasks.push(step) };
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
              if (tasks.length) { tasks.shift()(); queueMicrotask(pump); return; }
              pending = false;
              if (mode === "readwrite")
                for (const store of stores) database[store] = working[store];
              transaction.oncomplete?.();
            };
            if (mode === "readwrite" && factory.holdNextReadwrite) {
              factory.holdNextReadwrite = false;
              factory.releaseReadwrite = () => queueMicrotask(pump);
            } else {
              queueMicrotask(pump);
            }
            return transaction;
          },
        };
        request.result = handle;
        if (fresh) {
          request.transaction = { abort() {} };
          request.onupgradeneeded?.();
        }
        request.onsuccess?.();
      };
      if (delayed) factory.releaseOpen = () => queueMicrotask(finish);
      else queueMicrotask(finish);
      return request;
    },
  };
  return factory;
}

test("offline vector acceptance: device-font IndexedDB route end to end", async () => {
  const calls = [];
  const indexedDB = fakeIndexedDb();
  const seen = [];
  const result = await runDeviceFont({
    store: undefined, indexedDB, fetchImpl: deviceFontFetch(calls),
    renderAdapter: { renderLocal(renderPlan, resolveLocal) {
      seen.push(renderPlan);
      assert.equal(renderPlan.networkRequired, false);
      assert.deepEqual(renderPlan.glyphKeys, []);
      assert.ok(resolveLocal(renderPlan.styleKey).length > 0);
      for (const key of renderPlan.tileKeys) resolveLocal(key);
    } },
  });
  assert.equal(result.stored, true, result.reason + " @ " + result.stage);
  assert.equal(result.inventoryVerified, true);
  assert.equal(result.offlineConsumed, true);
  assert.equal(result.renderingVerified, false);
  assert.equal(result.stage, "offline-render");
  assert.equal(seen.length, 1);
  assert.equal(calls.some(url => url.includes("/fonts/")), false);
  assert.equal(result.evidence.profileId, "device-font-6.23.1-v1");
});

test("offline vector acceptance: IndexedDB failures never report success", async () => {
  // Counterexample 1: the save transaction aborts (quota-shaped).
  const quota = fakeIndexedDb();
  quota.failNextReadwrite = new DOMException("quota", "QuotaExceededError");
  const failed = await runDeviceFont({ store: undefined, indexedDB: quota });
  assert.equal(failed.stored, false);
  assert.equal(failed.stage, "save");
  assert.equal(failed.offlineConsumed, false);
  // Counterexample 2: the render adapter reaches for a glyph key.
  // The verified save stands, but offline consumption must not.
  const greedy = await runDeviceFont({
    store: undefined, indexedDB: fakeIndexedDb(),
    renderAdapter: { renderLocal(renderPlan, resolveLocal) {
      resolveLocal(renderPlan.styleKey);
      try { resolveLocal("glyph:Noto Sans Regular/0-255"); } catch {}
    } },
  });
  assert.equal(greedy.stored, true);
  assert.equal(greedy.offlineConsumed, false);
  assert.equal(greedy.stage, "offline-render");
  assert.equal(greedy.renderingVerified, false);
  // Invalid routes start no request.
  const calls = [];
  const both = await runDeviceFont({
    indexedDB: fakeIndexedDb(), fetchImpl: deviceFontFetch(calls),
  });
  assert.equal(both.reason, "invalid-storage-route");
  const glyphProfile = await runWith({
    store: undefined, indexedDB: fakeIndexedDb(),
    fetchImpl: deviceFontFetch(calls),
  });
  assert.equal(glyphProfile.reason, "invalid-storage-route");
  assert.equal(calls.length, 0);
});

test("offline vector acceptance: same IndexedDB factory cannot interpose", async () => {
  const indexedDB = fakeIndexedDb();
  let releaseFetch;
  const gated = deviceFontFetch();
  let first = true;
  const slowFetch = async (url, init) => {
    if (first) {
      first = false;
      await new Promise(resolve => { releaseFetch = resolve; });
    }
    return gated(url, init);
  };
  const running = runDeviceFont({
    store: undefined, indexedDB, fetchImpl: slowFetch,
  });
  const calls = [];
  const second = await runDeviceFont({
    store: undefined, indexedDB, fetchImpl: deviceFontFetch(calls),
  });
  assert.equal(second.stored, false);
  assert.equal(second.reason, "indexeddb-unavailable");
  assert.equal(calls.length, 0);
  releaseFetch();
  const done = await running;
  assert.equal(done.stored, true, done.reason + " @ " + done.stage);
  // The factory lease is released after a determinate outcome.
  const again = await runDeviceFont({ store: undefined, indexedDB });
  assert.equal(again.stored, true, again.reason + " @ " + again.stage);
});

test("offline vector acceptance: device-font IndexedDB uses fresh reads after save", async () => {
  const indexedDB = fakeIndexedDb();
  const modes = [];
  indexedDB.beforeTransaction = ({ mode }) => modes.push(mode);
  const result = await runDeviceFont({
    store: undefined, indexedDB,
    renderAdapter: { renderLocal(renderPlan, resolveLocal) {
      resolveLocal(renderPlan.styleKey);
    } },
  });
  assert.equal(result.stored, true, result.reason + " @ " + result.stage);
  assert.equal(result.inventoryVerified, true);
  assert.equal(result.offlineConsumed, true);
  // One write transaction for save, then one read transaction each for
  // first verification and the fresh consume read, each opening a new
  // connection through its own adapter instance.
  assert.deepEqual(modes, ["readwrite", "readonly", "readonly"]);
  assert.equal(indexedDB.transactions, 3);
  assert.equal(indexedDB.opens, 3);
  assert.equal(result.evidence.storedBytes > 0, true);
  assert.equal(result.evidence.candidateStoredBytes > 0, true);
  assert.equal(result.evidence.savedAt, savedAt);
});

test("offline vector acceptance: second read corruption and malformed row fail closed", async () => {
  for (const variant of ["bytes", "row"]) {
    const indexedDB = fakeIndexedDb();
    let readonly = 0, rendered = 0;
    indexedDB.beforeTransaction = ({ mode, database }) => {
      if (mode !== "readonly") return;
      readonly += 1;
      if (readonly !== 2) return;
      const key = [...database.resources.keys()]
        .find(candidate => candidate.startsWith("tile:"));
      const row = database.resources.get(key);
      if (variant === "bytes") {
        const bytes = row.bytes.slice();
        bytes[0] ^= 0xff;
        database.resources.set(key, { ...row, bytes });
      } else {
        database.resources.set(key, { ...row, id: "corrupted-identity" });
      }
    };
    const result = await runDeviceFont({
      store: undefined, indexedDB,
      renderAdapter: { renderLocal() { rendered += 1; } },
    });
    assert.equal(result.stored, false, variant);
    assert.equal(result.inventoryVerified, false, variant);
    assert.equal(result.offlineConsumed, false, variant);
    assert.equal(result.renderingVerified, false, variant);
    assert.equal(rendered, 0, variant);
    assert.equal(result.stage, "read-back", variant);
    assert.equal(typeof result.reason, "string", variant);
    assert.ok(result.reason.length > 0, variant);
    assert.equal(result.evidence.storedBytes, null, variant);
    assert.equal(result.evidence.savedAt, null, variant);
    assert.equal(typeof result.evidence.candidateStoredBytes, "number", variant);
    assert.equal(readonly, 2, variant);
    const calls = [];
    const next = await runDeviceFont({
      store: undefined, indexedDB, fetchImpl: deviceFontFetch(calls),
    });
    assert.equal(next.stored, false, variant);
    assert.equal(next.reason, "indexeddb-unavailable", variant);
    assert.equal(calls.length, 0, variant);
  }
});

test("offline vector acceptance: renewed snapshot with changed savedAt fails closed", async () => {
  const indexedDB = fakeIndexedDb();
  let readonly = 0, rendered = 0;
  indexedDB.beforeTransaction = ({ mode, database }) => {
    if (mode !== "readonly") return;
    readonly += 1;
    if (readonly !== 2) return;
    const meta = database.meta.get("current");
    database.meta.set("current", {
      ...meta, savedAt: "2026-12-30T02:30:00.000Z",
    });
  };
  const result = await runDeviceFont({
    store: undefined, indexedDB,
    renderAdapter: { renderLocal() { rendered += 1; } },
  });
  assert.equal(result.stored, false);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.offlineConsumed, false);
  assert.equal(result.renderingVerified, false);
  assert.equal(rendered, 0);
  assert.equal(result.stage, "read-back");
  assert.equal(result.reason, "saved-at-mismatch");
  assert.equal(result.evidence.storedBytes, null);
  assert.equal(result.evidence.savedAt, null);
  assert.equal(typeof result.evidence.candidateStoredBytes, "number");
  assert.equal(readonly, 2);
  const calls = [];
  const next = await runDeviceFont({
    store: undefined, indexedDB, fetchImpl: deviceFontFetch(calls),
  });
  assert.equal(next.stored, false);
  assert.equal(next.reason, "indexeddb-unavailable");
  assert.equal(calls.length, 0);
});

test("offline vector acceptance: delayed and thrown reads fence with no renderer", async () => {
  {
    const indexedDB = fakeIndexedDb();
    let readonly = 0, rendered = 0;
    indexedDB.beforeTransaction = ({ mode }) => {
      if (mode !== "readonly") return;
      readonly += 1;
      if (readonly === 1) indexedDB.delayNextOpen = true;
    };
    const started = Date.now();
    const result = await runDeviceFont({
      store: undefined, indexedDB, operationTimeoutMs: 30,
      renderAdapter: { renderLocal() { rendered += 1; } },
    });
    assert.ok(Date.now() - started < 2000);
    assert.equal(result.stored, false);
    assert.equal(result.inventoryVerified, false);
    assert.equal(result.offlineConsumed, false);
    assert.equal(result.renderingVerified, false);
    assert.equal(rendered, 0);
    assert.equal(result.stage, "read-back");
    assert.equal(result.reason, "read-back-failed");
    assert.equal(result.errorName, "Error");
    assert.equal(result.evidence.storedBytes, null);
    assert.equal(result.evidence.savedAt, null);
    assert.equal(typeof result.evidence.candidateStoredBytes, "number");
    assert.equal(readonly, 1);
    const calls = [];
    const next = await runDeviceFont({
      store: undefined, indexedDB, fetchImpl: deviceFontFetch(calls),
    });
    assert.equal(next.stored, false);
    assert.equal(next.reason, "indexeddb-unavailable");
    assert.equal(calls.length, 0);
    indexedDB.releaseOpen?.();
    await new Promise(resolve => setImmediate(resolve));
  }
  {
    const indexedDB = fakeIndexedDb();
    let readonly = 0, rendered = 0;
    indexedDB.beforeTransaction = ({ mode }) => {
      if (mode !== "readonly") return;
      readonly += 1;
      if (readonly !== 2) return;
      const forged = new Error("secret-read-failure-message");
      forged.name = "OfflineVectorOutcomeUnknownError";
      throw forged;
    };
    const result = await runDeviceFont({
      store: undefined, indexedDB,
      renderAdapter: { renderLocal() { rendered += 1; } },
    });
    assert.equal(result.stored, false);
    assert.equal(result.inventoryVerified, false);
    assert.equal(result.offlineConsumed, false);
    assert.equal(result.renderingVerified, false);
    assert.equal(rendered, 0);
    assert.equal(result.stage, "read-back");
    assert.equal(result.reason, "read-back-failed");
    assert.equal(result.errorName, "Error");
    assert.equal(JSON.stringify(result).includes("secret-read-failure-message"), false);
    assert.equal(result.evidence.storedBytes, null);
    assert.equal(result.evidence.savedAt, null);
    assert.equal(typeof result.evidence.candidateStoredBytes, "number");
    assert.equal(readonly, 2);
    const calls = [];
    const next = await runDeviceFont({
      store: undefined, indexedDB, fetchImpl: deviceFontFetch(calls),
    });
    assert.equal(next.stored, false);
    assert.equal(next.reason, "indexeddb-unavailable");
    assert.equal(calls.length, 0);
  }
});

test("offline vector acceptance: initial read mismatch or throw is unconfirmed and fenced", async () => {
  for (const variant of ["bytes", "throw"]) {
    const indexedDB = fakeIndexedDb();
    indexedDB.beforeTransaction = ({ mode, database, transactionNumber }) => {
      if (mode !== "readonly") return;
      if (variant === "bytes") {
        const key = [...database.resources.keys()]
          .find(candidate => candidate.startsWith("tile:"));
        const row = database.resources.get(key);
        const bytes = row.bytes.slice();
        bytes[0] ^= 0xff;
        database.resources.set(key, { ...row, bytes });
      } else {
        const forged = new Error("secret-initial-read-message");
        forged.name = "OfflineVectorOutcomeUnknownError";
        // First readonly transaction follows the save transaction.
        if (transactionNumber >= 2) throw forged;
      }
    };
    const result = await runDeviceFont({ store: undefined, indexedDB });
    assert.equal(result.stored, false, variant);
    assert.equal(result.inventoryVerified, false, variant);
    assert.equal(result.stage, "read-back", variant);
    assert.equal(typeof result.reason, "string", variant);
    assert.equal(result.evidence.storedBytes, null, variant);
    assert.equal(result.evidence.savedAt, null, variant);
    assert.equal(typeof result.evidence.candidateStoredBytes, "number", variant);
    assert.equal(JSON.stringify(result).includes("secret-initial-read-message"), false);
    const calls = [];
    const next = await runDeviceFont({
      store: undefined, indexedDB, fetchImpl: deviceFontFetch(calls),
    });
    assert.equal(next.stored, false, variant);
    assert.equal(next.reason, "indexeddb-unavailable", variant);
    assert.equal(calls.length, 0, variant);
  }
});

test("offline vector acceptance: renderer rejection preserves verified save; invalid renderer distinct", async () => {
  const indexedDB = fakeIndexedDb();
  let readonly = 0;
  indexedDB.beforeTransaction = ({ mode }) => {
    if (mode === "readonly") readonly += 1;
  };
  const rejected = await runDeviceFont({
    store: undefined, indexedDB,
    renderAdapter: { renderLocal() {
      throw new Error("secret-renderer-failure-message");
    } },
  });
  assert.equal(rejected.stored, true);
  assert.equal(rejected.inventoryVerified, true);
  assert.equal(rejected.offlineConsumed, false);
  assert.equal(rejected.renderingVerified, false);
  assert.equal(rejected.stage, "offline-render");
  assert.equal(rejected.reason, "renderer-adapter-failed");
  assert.equal(rejected.evidence.storedBytes > 0, true);
  assert.equal(rejected.evidence.savedAt, savedAt);
  assert.equal(typeof rejected.evidence.candidateStoredBytes, "number");
  assert.equal(JSON.stringify(rejected).includes("secret-renderer-failure-message"), false);
  assert.equal(readonly, 2);
  const missing = await runDeviceFont({
    store: undefined, indexedDB, renderAdapter: {},
  });
  assert.equal(missing.stored, true);
  assert.equal(missing.inventoryVerified, true);
  assert.equal(missing.offlineConsumed, false);
  assert.equal(missing.stage, "offline-render");
  assert.equal(missing.reason, "invalid-renderer-adapter");
  assert.equal(missing.renderingVerified, false);
  assert.equal(readonly, 3);
  const calls = [];
  const again = await runDeviceFont({
    store: undefined, indexedDB,
    renderAdapter: { renderLocal(renderPlan, resolveLocal) {
      resolveLocal(renderPlan.styleKey);
    } },
    fetchImpl: deviceFontFetch(calls),
  });
  assert.equal(again.stored, true, again.reason + " @ " + again.stage);
  assert.equal(again.offlineConsumed, true);
  assert.ok(calls.length > 0);
});

test("offline vector acceptance: known IDB abort releases factory; unknown cannot reuse", async () => {
  const indexedDB = fakeIndexedDb();
  indexedDB.failNextReadwrite =
    new DOMException("quota", "QuotaExceededError");
  const aborted = await runDeviceFont({ store: undefined, indexedDB });
  assert.equal(aborted.stored, false);
  assert.equal(aborted.stage, "save");
  assert.equal(aborted.reason, "save-failed");
  assert.equal(aborted.offlineConsumed, false);
  assert.equal(aborted.evidence.storedBytes, null);
  assert.equal(aborted.evidence.savedAt, null);
  assert.equal(typeof aborted.evidence.candidateStoredBytes, "number");
  assert.notEqual(aborted.errorName, "OfflineVectorOutcomeUnknownError");
  const calls = [];
  const retried = await runDeviceFont({
    store: undefined, indexedDB, fetchImpl: deviceFontFetch(calls),
  });
  assert.equal(retried.stored, true, retried.reason + " @ " + retried.stage);
  assert.ok(calls.length > 0);

  const unknownFactory = fakeIndexedDb();
  unknownFactory.holdNextReadwrite = true;
  const timed = await runDeviceFont({
    store: undefined, indexedDB: unknownFactory, operationTimeoutMs: 30,
  });
  assert.equal(timed.stored, false);
  assert.equal(timed.stage, "save");
  assert.equal(timed.errorName, "OfflineVectorOutcomeUnknownError");
  assert.equal(timed.evidence.storedBytes, null);
  assert.equal(timed.evidence.savedAt, null);
  assert.equal(typeof timed.evidence.candidateStoredBytes, "number");
  const nextCalls = [];
  const blocked = await runDeviceFont({
    store: undefined, indexedDB: unknownFactory,
    fetchImpl: deviceFontFetch(nextCalls),
  });
  assert.equal(blocked.stored, false);
  assert.equal(blocked.reason, "indexeddb-unavailable");
  assert.equal(nextCalls.length, 0);
  unknownFactory.releaseReadwrite?.();
  await new Promise(resolve => setImmediate(resolve));
});

test("offline vector acceptance: acknowledged abort proof is exact-adapter and single-use", async () => {
  const factory = fakeIndexedDb();
  const actual = createOfflineVectorDeviceFontIndexedDbStore({ indexedDB: factory });
  const other = createOfflineVectorDeviceFontIndexedDbStore({ indexedDB: factory });
  const meta = { profileId: DEVICE_FONT_PROFILE_ID, resourceCount: 1, totalBytes: 1, savedAt };
  await actual.writeResource("tile", "12/1/2", Uint8Array.of(1));
  factory.failNextReadwrite = new DOMException("quota", "QuotaExceededError");
  let genuine;
  await assert.rejects(actual.commit(meta), error => {
    genuine = error;
    return error.name === "OfflineVectorDeviceFontIdbAbortError";
  });
  assert.equal(acknowledgeOfflineVectorDeviceFontCommitAbort(genuine, other), false);
  assert.equal(consumeOfflineVectorDeviceFontSaveAbort(genuine, actual), false);

  // An arbitrary staging adapter throwing a captured genuine onabort
  // or a spoofed name cannot establish its own acknowledged rollback.
  const acquired = await acquireOfflineVectorBundle({
    plan, estimatedBytes: 1_000_000, destination, confirmation,
    fetchImpl: deviceFontFetch(), syntheticOnly: true, profileId: DEVICE_FONT_PROFILE_ID,
  });
  assert.equal(acquired.acquired, true, acquired.reason);
  const spoof = new Error("private marker");
  spoof.name = genuine.name;
  const storeFor = error => ({
    async writeResource() {},
    async commit() { throw error; },
    async discard() {},
  });
  const save = store => saveOfflineVectorDeviceFontBundle({
    plan, resources: acquired.resources, entries: acquired.entries,
    session: acquired.session, blobs: acquired.blobs, savedAt, nowMs, store,
  });
  for (const error of [genuine, spoof]) {
    const arbitrary = storeFor(error);
    await assert.rejects(save(arbitrary), { name: "OfflineVectorOutcomeUnknownError" });
    await assert.rejects(save(arbitrary), /busy or fenced/);
  }
  assert.equal(acknowledgeOfflineVectorDeviceFontCommitAbort(genuine, actual), true);
  assert.equal(acknowledgeOfflineVectorDeviceFontCommitAbort(genuine, actual), false);
  assert.equal(consumeOfflineVectorDeviceFontSaveAbort(genuine, other), false);
  assert.equal(consumeOfflineVectorDeviceFontSaveAbort(genuine, actual), true);
  assert.equal(consumeOfflineVectorDeviceFontSaveAbort(genuine, actual), false);
});

test("offline vector acceptance: caller input cannot mint real authority (F2)", async () => {
  // Counterexample: a real-acceptance flag, a bare always-ok
  // callback, a hand-made session object, or a preflight record
  // must not create real-communication or real-save authority in
  // this generic API. Every variant is refused before acquisition,
  // so no request starts and nothing is saved; only the
  // non-distributed QA runner confirms/saves after its own
  // external CDP ledger confirmComplete().
  const alwaysOk = async () => ({ ok: true, reason: null });
  for (const extra of [
    { realAcceptance: true, profileId: DEVICE_FONT_PROFILE_ID,
      fetchImpl: undefined, syntheticOnly: false },
    { realAcceptance: true, profileId: DEVICE_FONT_PROFILE_ID,
      indexedDB: {}, store: undefined, syntheticOnly: false },
    { realAcceptance: true, realWitness: alwaysOk },
    { realAcceptance: true,
      realWitnessSession: Object.freeze({ verdictChannel: alwaysOk }) },
    { realWitness: alwaysOk },
    { realWitnessSession: { ok: true } },
    { realPreflight: { termsConfirmed: true } },
  ]) {
    const result = await runWith(extra);
    assert.equal(result.stored, false);
    assert.equal(result.reason, "real-acquisition-unapproved");
    assert.equal(result.stage, "confirmation");
    assert.equal(result.evidence, null);
  }
});

test("offline vector acceptance: Node global-fetch spoof and fake IndexedDB never run real route", async () => {
  const calls = [];
  let opens = 0;
  const original = globalThis.fetch;
  globalThis.fetch = deviceFontFetch(calls);
  const injected = fakeIndexedDb();
  const factory = { open(...args) { opens++; return injected.open(...args); } };
  try {
    for (const extra of [{}, { renderAdapter: { renderLocal() {} } },
      { renderTimeoutMs: 100 }, { syntheticOnly: 1 }]) {
      const rejected = await runDeviceFont({ realAcceptance: true,
        syntheticOnly: false, fetchImpl: undefined, store: undefined,
        indexedDB: factory, ...extra });
      assert.equal(rejected.stored, false);
      assert.equal(rejected.evidence, null);
      assert.equal(rejected.stage, "confirmation");
      assert.equal(calls.length, 0);
      assert.equal(opens, 0);
    }
  } finally { globalThis.fetch = original; }
});

test("offline vector acceptance: storage-only scope cannot be selected", async () => {
  const calls = [];
  const result = await runDeviceFont({
    storageScope: "storage-only-v1",
    fetchImpl: deviceFontFetch(calls),
  });
  assert.equal(result.stored, false);
  assert.equal(result.reason, "storage-scope-unapproved");
  assert.equal(result.stage, "confirmation");
  assert.equal(calls.length, 0);
});
