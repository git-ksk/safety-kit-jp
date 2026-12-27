import { test } from "node:test";
import assert from "node:assert/strict";

import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import {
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
  savedAt: "2026-12-27T22:00:00Z",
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

test("offline map store: complete save commits once, previous intact until then", async () => {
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
  assert.equal(meta.tileCount, PLAN.tileCount);
  assert.equal(store.committed, meta);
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
    (error) => error === boom);
  await assert.rejects(deleteOfflineMap(null), TypeError);
});
