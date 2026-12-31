import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { buildOfflineVectorDeviceFontResourceList }
  from "../experiments/offline-map/offline-map-vector-resources.mjs";
import { verifyOfflineVectorDeviceFontStoredBundle }
  from "../experiments/offline-map/offline-map-vector-device-font-readback.mjs";
import {
  deleteOfflineVectorBundle, verifyOfflineVectorStoredBundle,
  OfflineVectorOutcomeUnknownError,
} from "../experiments/offline-map/offline-map-vector-store.mjs";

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

const index1x = {
  shield: { width: 20, height: 20, x: 0, y: 0, pixelRatio: 1 },
};
const index2x = {
  shield: { width: 40, height: 40, x: 0, y: 0, pixelRatio: 2 },
};

function fixture({ one = index1x, two = index2x } = {}) {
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
    else if (resource.id === "ofm.json") bytes = encode(one);
    else if (resource.id === "ofm@2x.json") bytes = encode(two);
    else bytes = encoder.encode(`synthetic-${resource.kind}-${resource.id}`);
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
  const meta = {
    profileId: "device-font-6.23.1-v1",
    savedAt,
    resourceCount: blobs.length,
    totalBytes: session.receivedBytes,
  };
  return { resources: built.resources, blobs, entries, session, meta };
}

function storeOf(stored, onRead) {
  return {
    reads: 0,
    async readSaved() {
      this.reads += 1;
      if (onRead) onRead();
      return stored;
    },
  };
}

function verify(fx, store, extra = {}) {
  return verifyOfflineVectorDeviceFontStoredBundle({
    plan, resources: fx.resources, entries: fx.entries,
    session: fx.session, nowMs, store, ...extra,
  });
}

function assertUnverified(result, reason) {
  assert.equal(result.readbackVerified, false);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.reason, reason);
  assert.equal(result.profileId, "device-font-6.23.1-v1");
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.renderingVerified, false);
  assert.equal(Object.isFrozen(result), true);
}

test("device-font readback: stored bytes and meta verify in one read", async () => {
  const fx = fixture();
  const store = storeOf({ meta: fx.meta, blobs: fx.blobs });
  const result = await verify(fx, store);
  assert.equal(store.reads, 1);
  assert.equal(result.ledgerVerified, true);
  assert.equal(result.bytesVerified, true);
  assert.equal(result.spriteVerified, true);
  assert.equal(result.readbackVerified, true);
  assert.equal(result.inventoryVerified, true);
  assert.equal(result.reason, null);
  assert.equal(result.savedAt, savedAt);
  assert.equal(result.resourceCount, fx.blobs.length);
  assert.equal(result.totalBytes, fx.meta.totalBytes);
  assert.equal(result.iconCount, 1);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.renderingVerified, false);
});

test("device-font readback: one flipped stored byte is not success", async () => {
  // Counterexample: profile, saved-at, count, and total all
  // match; only one stored tile byte differs from the ledger,
  // so the outcome must not report verified readback.
  const fx = fixture();
  const blobs = fx.blobs.slice();
  const lastTile = blobs.findLastIndex(blob => blob.kind === "tile");
  assert.ok(lastTile >= 0);
  const bytes = blobs[lastTile].bytes.slice();
  bytes[0] ^= 1;
  blobs[lastTile] = { ...blobs[lastTile], bytes };
  const result = await verify(fx, storeOf({ meta: fx.meta, blobs }));
  assertUnverified(result, "digest-mismatch");
  assert.equal(result.bytesVerified, false);
});

test("device-font readback: foreign profile and meta mismatch fail closed", async () => {
  const fx = fixture();
  for (const meta of [
    { ...fx.meta, profileId: "glyph-required" },
    { ...fx.meta, resourceCount: fx.meta.resourceCount + 1 },
    { ...fx.meta, totalBytes: fx.meta.totalBytes + 1 },
    { ...fx.meta, savedAt: "2026-12-31T09:00:00.000Z" },
    { ...fx.meta, savedAt: "2026-12-31 07:00:00" },
  ]) {
    const result = await verify(fx, storeOf({ meta, blobs: fx.blobs }));
    assertUnverified(result, "stored-meta-mismatch");
    assert.equal(result.spriteVerified, true);
  }
});

test("device-font readback: absent, glyph, and icon-missing stores fail closed", async () => {
  const fx = fixture();
  assertUnverified(await verify(fx, storeOf(null)), "no-saved-bundle");

  const withGlyph = [...fx.blobs, {
    kind: "glyph", id: "Noto Sans Regular/0-255",
    bytes: encoder.encode("glyph-bytes"),
  }];
  const glyphMeta = { ...fx.meta, resourceCount: withGlyph.length };
  assertUnverified(
    await verify(fx, storeOf({ meta: glyphMeta, blobs: withGlyph })),
    "bytes-incomplete");

  const iconMissing = fixture({
    one: { dot: { width: 8, height: 8, x: 0, y: 0, pixelRatio: 1 } },
    two: { dot: { width: 16, height: 16, x: 0, y: 0, pixelRatio: 2 } },
  });
  assertUnverified(
    await verify(iconMissing,
      storeOf({ meta: iconMissing.meta, blobs: iconMissing.blobs })),
    "missing-sprite-icon");
});

test("device-font readback: mutation during and after the read cannot move the verdict", async () => {
  const fx = fixture();
  const storedBlobs = fx.blobs.map(blob => ({ ...blob, bytes: blob.bytes.slice() }));
  const store = storeOf({ meta: { ...fx.meta }, blobs: storedBlobs }, () => {
    // Caller-side expectation mutated while the read runs.
    fx.entries[0].sha256 = "0".repeat(64);
    fx.session.receivedBytes = 0;
    // Adapter-side views mutated after the read resolves.
    setTimeout(() => {
      for (const blob of storedBlobs) blob.bytes.fill(0);
    }, 0);
  });
  const result = await verify(fx, store);
  assert.equal(result.readbackVerified, true);
  assert.equal(result.inventoryVerified, true);
});

test("device-font readback: read failure propagates and timeout fences", async () => {
  const fx = fixture();
  const failure = new Error("synthetic read failure");
  const failing = { async readSaved() { throw failure; } };
  await assert.rejects(verify(fx, failing), error => error === failure);

  const hanging = { readSaved: () => new Promise(() => {}) };
  await assert.rejects(
    verify(fx, hanging, { operationTimeoutMs: 5 }),
    /timed out; adapter fenced/);
  // The fenced identity is never reused for a second read.
  await assert.rejects(verify(fx, hanging), /busy or fenced/);
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function gatedStore(fx, held) {
  const entered = deferred(), gate = deferred(), settled = deferred();
  const calls = [];
  let enteredHold = false;
  async function record(kind) {
    calls.push(kind);
    if (kind === held && !enteredHold) {
      enteredHold = true;
      entered.resolve();
      await gate.promise;
      settled.resolve();
    }
  }
  return {
    calls, entered, gate, settled,
    store: {
      async readSaved() {
        await record("read");
        return { meta: fx.meta, blobs: fx.blobs };
      },
      async deleteSaved() { await record("delete"); },
    },
  };
}

async function rejectLegacyReuse(fx, store) {
  await assert.rejects(deleteOfflineVectorBundle(store), /busy or fenced/);
  await assert.rejects(verifyOfflineVectorStoredBundle({
    plan, entries: fx.entries, session: fx.session, nowMs, store,
  }), /busy or fenced/);
}

test("vector adapter lease: a device-font read excludes legacy operations and releases", async () => {
  const fx = fixture();
  const { store, entered, gate, calls } = gatedStore(fx, "read");
  const reading = verify(fx, store);
  try {
    await entered.promise;
    await rejectLegacyReuse(fx, store);
    assert.deepEqual(calls, ["read"]);
  } finally {
    gate.resolve();
    assert.equal((await reading).readbackVerified, true);
  }
  assert.equal(await deleteOfflineVectorBundle(store), true);
  assert.deepEqual(calls, ["read", "delete"]);
});

test("vector adapter lease: a legacy delete excludes device-font reads and releases", async () => {
  const fx = fixture();
  const { store, entered, gate, calls } = gatedStore(fx, "delete");
  const deleting = deleteOfflineVectorBundle(store);
  try {
    await entered.promise;
    await assert.rejects(verify(fx, store), /busy or fenced/);
    assert.deepEqual(calls, ["delete"]);
  } finally {
    gate.resolve();
    assert.equal(await deleting, true);
  }
  assert.equal((await verify(fx, store)).readbackVerified, true);
  assert.deepEqual(calls, ["delete", "read"]);
});

test("vector adapter fence: a device-font read timeout blocks legacy operations after late settlement", async () => {
  const fx = fixture();
  const { store, entered, gate, settled, calls } = gatedStore(fx, "read");
  const timedOut = assert.rejects(
    verify(fx, store, { operationTimeoutMs: 5 }),
    { name: "OfflineVectorAdapterTimeout" });
  try {
    await entered.promise;
    await timedOut;
    await rejectLegacyReuse(fx, store);
  } finally {
    gate.resolve();
    await settled.promise;
  }
  await rejectLegacyReuse(fx, store);
  assert.deepEqual(calls, ["read"]);
});

test("vector adapter fence: a legacy delete timeout blocks device-font reads after late settlement", async () => {
  const fx = fixture();
  const { store, entered, gate, settled, calls } = gatedStore(fx, "delete");
  const timedOut = assert.rejects(deleteOfflineVectorBundle(store, 5),
    error => error instanceof OfflineVectorOutcomeUnknownError &&
      error.cause?.name === "OfflineVectorAdapterTimeout");
  try {
    await entered.promise;
    await timedOut;
    await assert.rejects(verify(fx, store), /busy or fenced/);
  } finally {
    gate.resolve();
    await settled.promise;
  }
  await assert.rejects(verify(fx, store), /busy or fenced/);
  assert.deepEqual(calls, ["delete"]);
});
