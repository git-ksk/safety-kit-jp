import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planOfflineMapTiles } from
  "../experiments/offline-map/offline-map-plan.mjs";
import { createOfflineVectorIndexedDbStore, createOfflineVectorFixtureBackend, beginOfflineVectorFixtureAcceptance } from
  "../experiments/offline-map/offline-map-vector-idb.mjs";
import {
  saveOfflineVectorBundle, verifyOfflineVectorStoredBundle,
  deleteOfflineVectorBundle,
} from "../experiments/offline-map/offline-map-vector-store.mjs";

const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000,
  minZoom: 12, maxZoom: 13,
});
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const encoder = new TextEncoder();
const payload = (seed, length) =>
  Uint8Array.from({ length }, (_, i) => (seed + i * 31) % 256);

// Localized bundle fixture (local ids, Japanese label
// layer, sprite icon) like the bundle-gate fixture.
function fixture() {
  const starts = [0, 12288, 65280];
  for (let s = 19968; s <= 40704; s += 256) starts.push(s);
  const style = {
    version: 8,
    sources: { openmaptiles: { type: "vector",
      tiles: ["{z}/{x}/{y}"],
      attribution:
        "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors" } },
    sprite: "sprite:ofm",
    glyphs: "glyph:ofm/{fontstack}/{range}",
    layers: [
      { id: "background", type: "background" },
      { id: "place", type: "symbol", source: "openmaptiles",
        layout: { "text-field": ["get", "name:ja"],
          "text-font": ["Noto Sans Regular"],
          "icon-image": "park" } },
    ],
  };
  const blobs = [
    ...plan.tiles.map((tile, i) => ({
      kind: "tile", id: `${tile.z}/${tile.x}/${tile.y}`,
      bytes: payload(i + 1, 64 + i),
    })),
    { kind: "style", id: "liberty",
      bytes: encoder.encode(JSON.stringify(style)) },
    { kind: "sprite", id: "sprite:ofm",
      bytes: encoder.encode(JSON.stringify({
        park: { width: 24, height: 24, x: 0, y: 0, pixelRatio: 1 },
      })) },
    { kind: "sprite", id: "sprite:ofm.png", bytes: payload(9, 40) },
    { kind: "sprite", id: "sprite:ofm@2x.json",
      bytes: encoder.encode(JSON.stringify({
        park: { width: 48, height: 48, x: 0, y: 0, pixelRatio: 2 },
      })) },
    { kind: "sprite", id: "sprite:ofm@2x.png", bytes: payload(10, 50) },
    ...starts.map((start, i) => ({
      kind: "glyph",
      id: `glyph:ofm/Noto Sans Regular/${start}-${start + 255}`,
      bytes: payload(203 + i, 80),
    })),
  ];
  const entries = blobs.map(blob => ({
    kind: blob.kind, id: blob.id,
    byteCount: blob.bytes.byteLength, sha256: sha256(blob.bytes),
  }));
  const total = entries.reduce((sum, e) => sum + e.byteCount, 0);
  const session = { tileFetchStarts: plan.tileCount,
    maxConcurrency: 4, receivedBytes: total };
  return { blobs, entries, session, total };
}
const savedAt = "2026-12-30T02:00:00.000Z";
const nowMs = Date.parse("2026-12-30T03:00:00Z");

test("offline vector idb: save, read-back verify, delete round trip", async () => {
  const { blobs, entries, session } = fixture();
  const store = createOfflineVectorIndexedDbStore({
    fixtureBackend: createOfflineVectorFixtureBackend(),
  });
  const empty = await verifyOfflineVectorStoredBundle({
    plan, entries, session, nowMs, store,
  });
  assert.equal(empty.reason, "no-saved-bundle");

  const saved = await saveOfflineVectorBundle({
    plan, entries, session, blobs, savedAt, nowMs, store,
  });
  assert.equal(saved.saved, true, saved.reason);
  assert.equal(saved.resourceCount, blobs.length);

  const verified = await verifyOfflineVectorStoredBundle({
    plan, entries, session, nowMs, store,
  });
  assert.equal(verified.inventoryVerified, true);
  assert.equal(verified.savedAt, savedAt);
  assert.equal(verified.resourceCount, blobs.length);

  // Read-back copies are independent of later mutation.
  const first = await store.readSaved();
  first.blobs[0].bytes[0] ^= 0xff;
  const second = await store.readSaved();
  assert.notEqual(first.blobs[0].bytes[0], second.blobs[0].bytes[0]);

  await deleteOfflineVectorBundle(store);
  const afterDelete = await verifyOfflineVectorStoredBundle({
    plan, entries, session, nowMs, store,
  });
  assert.equal(afterDelete.reason, "no-saved-bundle");
  assert.equal(afterDelete.inventoryVerified, false);
});

test("offline vector idb: failed commit keeps the previous bundle", async () => {
  // Counterexample: a write failure during commit must not
  // half-replace the saved bundle.
  const { blobs, entries, session } = fixture();
  const fake = createOfflineVectorFixtureBackend();
  const store = createOfflineVectorIndexedDbStore({ fixtureBackend: fake });
  await saveOfflineVectorBundle({
    plan, entries, session, blobs, savedAt, nowMs, store,
  });
  fake.failOnce("commit");
  await assert.rejects(
    saveOfflineVectorBundle({
      plan, entries, session, blobs,
      savedAt: "2026-12-30T02:30:00.000Z", nowMs, store,
    }),
    error => error.name === "OfflineVectorOutcomeUnknownError" ||
      /outcome unknown/.test(error.message));
  // The commit outcome was reported unknown (the store
  // layer fences this adapter), so verify through a fresh
  // adapter over the same database.
  const reopened = createOfflineVectorIndexedDbStore({
    fixtureBackend: fake,
  });
  const verified = await verifyOfflineVectorStoredBundle({
    plan, entries, session, nowMs, store: reopened,
  });
  assert.equal(verified.inventoryVerified, true);
  assert.equal(verified.savedAt, savedAt);
});

test("offline vector idb: discard drops staging, saved stays empty", async () => {
  const store = createOfflineVectorIndexedDbStore({
    fixtureBackend: createOfflineVectorFixtureBackend(),
  });
  await store.writeResource("tile", "12/1/2", new Uint8Array([1, 2]));
  await store.discard();
  assert.equal(await store.readSaved(), null);
  // Committing after discard sees the empty staging area
  // and refuses the count mismatch instead of saving air.
  await assert.rejects(
    store.commit({ savedAt, resourceCount: 1, totalBytes: 2 }),
    /staged count/);
  assert.equal(await store.readSaved(), null);
});

test("fixture store refuses actual browser factory without touching open", () => {
  const backend = createOfflineVectorFixtureBackend(); let opened = 0;
  assert.throws(() => createOfflineVectorIndexedDbStore({ fixtureBackend: backend,
    indexedDB: { get open() { opened++; return () => {}; } } }), /synthetic fixture/);
  assert.equal(opened, 0);
});

test("fixture store: two handles cannot mix same-count staging or clear each other", async () => {
  const fixtureBackend = createOfflineVectorFixtureBackend();
  const a = createOfflineVectorIndexedDbStore({ fixtureBackend });
  const b = createOfflineVectorIndexedDbStore({ fixtureBackend });
  const meta = { savedAt, resourceCount: 1, totalBytes: 2 };
  await a.writeResource("tile", "12/1/2", Uint8Array.of(1, 2));
  await b.writeResource("tile", "12/3/4", Uint8Array.of(3, 4));
  await a.commit(meta);
  assert.deepEqual((await b.readSaved()).blobs.map(x => x.id), ["12/1/2"]);
  await a.deleteSaved(); // must not touch b's private stage
  await b.commit(meta);
  assert.deepEqual((await a.readSaved()).blobs.map(x => x.id), ["12/3/4"]);
  await a.writeResource("tile", "12/5/6", Uint8Array.of(5, 6));
  await b.writeResource("tile", "12/7/8", Uint8Array.of(7, 8));
  await a.discard(); await b.commit(meta);
  assert.deepEqual((await a.readSaved()).blobs.map(x => x.id), ["12/7/8"]);
});

test("fixture store: same count wrong identity or bytes never replace previous saved", async () => {
  const fixtureBackend = createOfflineVectorFixtureBackend();
  const a = createOfflineVectorIndexedDbStore({ fixtureBackend });
  const meta = { savedAt, resourceCount: 1, totalBytes: 2 };
  await a.writeResource("tile", "12/1/2", Uint8Array.of(1, 2)); await a.commit(meta);
  for (const fault of ["same-count-stage", "stage-bytes"]) {
    await a.writeResource("tile", "12/3/4", Uint8Array.of(3, 4)); fixtureBackend.failOnce(fault);
    await assert.rejects(a.commit(meta), /staged (identity|digest) mismatch/);
    assert.deepEqual((await a.readSaved()).blobs.map(x => x.id), ["12/1/2"]);
    await a.discard();
  }
  await a.writeResource("tile", "12/3/4", Uint8Array.of(3, 4));
  await assert.rejects(a.commit({ ...meta, totalBytes: 3 }), /staged count or total/);
  await a.discard();
});

test("fixture store: bounded bytes and aggregate staging count across handles", async () => {
  const fixtureBackend = createOfflineVectorFixtureBackend();
  const a = createOfflineVectorIndexedDbStore({ fixtureBackend });
  const b = createOfflineVectorIndexedDbStore({ fixtureBackend });
  await assert.rejects(a.writeResource("tile", "12/1/2", new Uint8Array(50_000_001)), /byte cap/);
  for (let i = 0; i < 2048; i++) await a.writeResource("tile", `12/${i}/1`, Uint8Array.of(1));
  await assert.rejects(b.writeResource("tile", "12/1/2", Uint8Array.of(1)), /resource cap/);
  await a.discard(); await b.writeResource("tile", "12/1/2", Uint8Array.of(1)); await b.discard();
});

test("fixture store: whole-flow lease denies other handles and cannot be reused", async () => {
  const fixtureBackend = createOfflineVectorFixtureBackend();
  const a = createOfflineVectorIndexedDbStore({ fixtureBackend });
  const b = createOfflineVectorIndexedDbStore({ fixtureBackend });
  const lease = beginOfflineVectorFixtureAcceptance(a);
  await assert.rejects(a.readSaved(), /busy/);
  await assert.rejects(b.deleteSaved(), /busy/);
  assert.equal(await lease.store.readSaved(), null);
  lease.release();
  await assert.rejects(lease.store.readSaved(), /session closed/);
  assert.equal(await b.readSaved(), null);
});
