import { test } from "node:test";
import assert from "node:assert/strict";

import { validateOfflineMapMeta } from "../experiments/offline-map/offline-map-meta.mjs";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import {
  OfflineMapOutcomeUnknownError,
  deleteOfflineMap,
  saveOfflineMap,
} from "../experiments/offline-map/offline-map-store.mjs";

const PLAN = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
});
const BASE = {
  plan: PLAN,
  layer: "blank",
  attribution: "国土地理院（地理院タイル）",
  maxBytes: 10 * 1024 * 1024,
  savedAt: "2026-12-27T22:00:00.000Z",
  nowMs: Date.parse("2026-12-27T22:00:00.000Z"),
};

function fakeStore(overrides = {}) {
  const store = {
    previous: { savedAt: "2026-12-20T00:00:00Z" },
    staged: new Map(),
    committed: null,
    discarded: 0,
    deleted: 0,
    async writeTile(key, bytes) { store.staged.set(key, bytes); },
    async commit(meta) {
      store.committed = meta;
      store.previous = meta;
      store.staged.clear();
    },
    async discard() { store.discarded += 1; store.staged.clear(); },
    async deleteSaved() { store.deleted += 1; store.previous = null; },
    ...overrides,
  };
  return store;
}

test("offline map fake store: complete tally commits raw metadata once, previous intact until then", async () => {
  const store = fakeStore();
  let inFlight = 0;
  let maxInFlight = 0;
  const meta = await saveOfflineMap({
    ...BASE,
    store,
    concurrency: 2,
    fetchTile: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      assert.equal(store.committed, null);
      assert.equal(store.previous.savedAt, "2026-12-20T00:00:00Z");
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return new Uint8Array(100);
    },
  });
  assert.ok(maxInFlight <= 2);
  assert.equal(meta.plannedTileCount, PLAN.tileCount);
  assert.equal(meta.inventoryVerified, false);
  assert.equal(store.committed.tileCount, PLAN.tileCount);
  assert.equal(store.committed.byteCount, PLAN.tileCount * 100);
  assert.equal(Object.hasOwn(store.committed, "inventoryVerified"), false);
  assert.deepEqual(store.committed.center, PLAN.center);
  assert.deepEqual(validateOfflineMapMeta(JSON.parse(JSON.stringify(store.committed)), BASE.nowMs), meta);
  assert.equal(store.discarded, 0);
});

test("offline map store: a mid-save fetch failure keeps the previous save", async () => {
  const store = fakeStore();
  const boom = new Error("network down");
  let calls = 0;
  await assert.rejects(saveOfflineMap({
    ...BASE,
    store,
    concurrency: 1,
    fetchTile: async () => {
      calls += 1;
      if (calls === PLAN.tileCount) throw boom;
      return new Uint8Array(100);
    },
  }), (error) => error === boom);
  assert.equal(store.committed, null);
  assert.equal(store.previous.savedAt, "2026-12-20T00:00:00Z");
  assert.equal(store.discarded, 1);
  assert.equal(store.staged.size, 0);
});

test("offline map store: cleanup that never returns still surfaces the original error", async () => {
  const store = fakeStore({ discard: () => new Promise(() => {}) });
  const boom = new Error("fetch failed");
  await assert.rejects(saveOfflineMap({
    ...BASE,
    store,
    cleanupTimeoutMs: 20,
    fetchTile: async () => { throw boom; },
  }), (error) => error === boom);
  assert.equal(store.committed, null);
  assert.equal(store.previous.savedAt, "2026-12-20T00:00:00Z");
});

test("offline map store: empty tiles and byte-cap overflow never commit", async () => {
  const emptyStore = fakeStore();
  await assert.rejects(saveOfflineMap({
    ...BASE, store: emptyStore, fetchTile: async () => new Uint8Array(0),
  }), RangeError);
  assert.equal(emptyStore.committed, null);
  assert.equal(emptyStore.discarded, 1);

  const capStore = fakeStore();
  await assert.rejects(saveOfflineMap({
    ...BASE,
    store: capStore,
    maxBytes: 150,
    concurrency: 1,
    fetchTile: async () => new Uint8Array(100),
  }), RangeError);
  assert.equal(capStore.committed, null);
  assert.equal(capStore.previous.savedAt, "2026-12-20T00:00:00Z");
});

test("offline map store: invalid concurrency is refused before any fetch", async () => {
  let fetched = 0;
  for (const concurrency of [0, 9, 1.5]) {
    await assert.rejects(saveOfflineMap({
      ...BASE,
      store: fakeStore(),
      concurrency,
      fetchTile: async () => { fetched += 1; return new Uint8Array(1); },
    }), RangeError);
  }
  assert.equal(fetched, 0);
});

test("offline map store: deletion goes through the adapter and errors propagate", async () => {
  const store = fakeStore();
  assert.equal(await deleteOfflineMap(store), true);
  assert.equal(store.deleted, 1);
  assert.equal(store.previous, null);

  const boom = new Error("storage locked");
  await assert.rejects(
    deleteOfflineMap(fakeStore({ deleteSaved: async () => { throw boom; } })),
    (error) => error instanceof OfflineMapOutcomeUnknownError && error.cause === boom);
  await assert.rejects(deleteOfflineMap(null), TypeError);
});


test("offline map store: forged plan and future timestamp never invoke fetch or adapter", async () => {
  let fetched = 0, writes = 0;
  const store = fakeStore({ async writeTile() { writes++; } });
  const fetchTile = async () => { fetched++; return new Uint8Array(1); };
  for (const overrides of [
    { plan: { ...PLAN, tiles: [{ z: 12, x: 0, y: 0 }], tileCount: 1 } },
    { plan: { ...PLAN, tiles: PLAN.tiles.map((t,i) => i ? t : {z:t.z,x:0,y:0}) } },
    { savedAt: "2099-01-01T00:00:00.000Z" },
  ]) await assert.rejects(saveOfflineMap({ ...BASE, ...overrides, store, fetchTile }), RangeError);
  assert.equal(fetched,0); assert.equal(writes,0); assert.equal(store.discarded,0);
});

test("offline map store: reserve cap before write even with workers in flight", async () => {
  let stagedBytes = 0;
  const store = fakeStore({ async writeTile(key, bytes) { stagedBytes += bytes.byteLength; } });
  await assert.rejects(saveOfflineMap({ ...BASE, store, maxBytes: 1, fetchTile: async () => new Uint8Array(100) }), /byte cap/);
  assert.equal(stagedBytes,0); assert.equal(store.committed,null);
  await assert.rejects(saveOfflineMap({ ...BASE, store, maxBytes: 150, concurrency: 4, fetchTile: async () => new Uint8Array(100) }), /byte cap/);
  assert.equal(stagedBytes,100); assert.equal(store.committed,null);
});

function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

test("offline map store: falsey rejection poisons tally, waits inflight write before discard", async () => {
  const started = deferred(), finish = deferred(), failedFetch = deferred();
  let calls = 0, writeFinished = false, discardChecked = false;
  const store = fakeStore({ async writeTile() { started.resolve(); await finish.promise; writeFinished = true; },
    async discard() { assert.equal(writeFinished,true); discardChecked = true; } });
  const result = saveOfflineMap({ ...BASE, store, concurrency:2, fetchTile: async () => {
    if (++calls === 1) return new Uint8Array(100);
    await started.promise; failedFetch.resolve(); throw undefined;
  } }).then(() => ({ok:true}), error => ({ok:false,error}));
  await failedFetch.promise;
  assert.equal(discardChecked,false); assert.equal(store.committed,null);
  finish.resolve(); assert.deepEqual(await result,{ok:false,error:undefined});
  assert.equal(discardChecked,true); assert.equal(store.previous.savedAt,"2026-12-20T00:00:00Z");
});

test("offline map store: a write rejection after staging poisons tally and preserves old mock state", async () => {
  const store = fakeStore(); const boom = new Error("write failed");
  store.writeTile = async (key, bytes) => { store.staged.set(key,bytes); throw boom; };
  await assert.rejects(saveOfflineMap({ ...BASE, store, fetchTile: async () => new Uint8Array(100) }), e => e === boom);
  assert.equal(store.staged.size,0); assert.equal(store.committed,null); assert.equal(store.discarded,1);
  assert.equal(store.previous.savedAt,"2026-12-20T00:00:00Z");
});

test("offline map store: commit post-effect rejection is unknown and prevents reuse/discard", async () => {
  const store = fakeStore(); const boom = new Error("after commit effect");
  store.commit = async raw => { store.committed = raw; store.previous = raw; throw boom; };
  const opts = { ...BASE, store, fetchTile: async () => new Uint8Array(100) };
  await assert.rejects(saveOfflineMap(opts), e => e instanceof OfflineMapOutcomeUnknownError && e.cause === boom);
  assert.notEqual(store.committed,null); assert.equal(store.discarded,0);
  await assert.rejects(saveOfflineMap(opts), /busy or fenced/);
  await assert.rejects(deleteOfflineMap(store), /busy or fenced/);
});

test("offline map store: busy save/write and delayed discard timeout block concurrent save/delete and all later reuse", async () => {
  const started = deferred(), finish = deferred(), discardStarted = deferred(), discardFinish = deferred();
  const store = fakeStore({ async writeTile() { started.resolve(); await finish.promise; throw new Error("write boom"); },
    async discard() { discardStarted.resolve(); await discardFinish.promise; store.discarded++; } });
  const opts = { ...BASE, store, concurrency:1, cleanupTimeoutMs:20, fetchTile:async()=>new Uint8Array(100) };
  const current = saveOfflineMap(opts).catch(e=>e);
  await started.promise;
  await assert.rejects(saveOfflineMap(opts), /busy or fenced/);
  await assert.rejects(deleteOfflineMap(store), /busy or fenced/);
  finish.resolve(); await discardStarted.promise;
  await assert.rejects(deleteOfflineMap(store), /busy or fenced/);
  assert.equal((await current).message,"write boom");
  await assert.rejects(saveOfflineMap(opts), /busy or fenced/);
  discardFinish.resolve(); await discardFinish.promise;
  await assert.rejects(deleteOfflineMap(store), /busy or fenced/);
});

test("offline map store: timed-out write is fenced, not discarded while late write still exists", async () => {
  const finish = deferred(); const store = fakeStore({ async writeTile() { await finish.promise; } });
  const opts = { ...BASE, store, operationTimeoutMs:20, fetchTile:async()=>new Uint8Array(100) };
  await assert.rejects(saveOfflineMap(opts), /timed out/);
  assert.equal(store.discarded,0); assert.equal(store.committed,null);
  await assert.rejects(deleteOfflineMap(store), /busy or fenced/); finish.resolve();
});
