import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { buildOfflineVectorDeviceFontResourceList }
  from "../experiments/offline-map/offline-map-vector-resources.mjs";
import { verifyOfflineVectorDeviceFontBytes }
  from "../experiments/offline-map/offline-map-vector-device-font-bytes.mjs";

const host = "https://tiles.openfreemap.org";
const encoder = new TextEncoder();
const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000,
  minZoom: 12, maxZoom: 14,
});
const encode = value => encoder.encode(JSON.stringify(value));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function built() {
  const result = buildOfflineVectorDeviceFontResourceList({
    plan,
    styleBytes: encode({
      version: 8,
      sources: { openmaptiles: { type: "vector", url: `${host}/planet`, minzoom: 0, maxzoom: 14 } },
      sprite: `${host}/sprites/ofm_f384/ofm`,
      glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
      layers: [
        { id: "background", type: "background" },
        { id: "label", type: "symbol", source: "openmaptiles",
          "source-layer": "place",
          layout: { "text-field": "{name:ja}", "text-font": ["Noto Sans Regular"] } },
      ],
    }),
    tilejsonBytes: encode({
      tilejson: "3.0.0",
      tiles: [`${host}/planet/20261227_080001_pt/{z}/{x}/{y}.pbf`],
      attribution: "© OpenMapTiles Data from OpenStreetMap",
      minzoom: 0, maxzoom: 14,
    }),
  });
  assert.equal(result.built, true);
  return result.resources;
}

function fixture() {
  const resources = built();
  const blobs = resources.map((r, i) => ({
    kind: r.kind, id: r.id,
    bytes: encoder.encode(`synthetic-${i}-${r.kind}-${r.id}`),
  }));
  const entries = blobs.map(b => ({
    kind: b.kind, id: b.id,
    byteCount: b.bytes.byteLength, sha256: sha256(b.bytes),
  }));
  const session = {
    tileFetchStarts: plan.tileCount,
    maxConcurrency: 4,
    receivedBytes: entries.reduce((sum, e) => sum + e.byteCount, 0),
  };
  return { resources, blobs, entries, session };
}

function assertUnverified(result, reason) {
  assert.equal(result.bytesVerified, false);
  assert.equal(result.reason, reason);
  assert.equal(result.profileId, "device-font-6.23.1-v1");
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.renderingVerified, false);
  assert.equal(Object.isFrozen(result), true);
}

test("device-font bytes: exact cover with matching digests verifies", async () => {
  const { resources, blobs, entries, session } = fixture();
  const result = await verifyOfflineVectorDeviceFontBytes(
    plan, resources, entries, session, blobs);
  assert.equal(result.ledgerVerified, true);
  assert.equal(result.bytesVerified, true);
  assert.equal(result.reason, null);
  assert.equal(result.entryCount, resources.length);
  assert.equal(result.blobCount, resources.length);
  assert.equal(result.missingCount, 0);
  assert.equal(result.extraCount, 0);
  assert.equal(result.duplicateCount, 0);
  assert.equal(result.mismatchCount, 0);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.renderingVerified, false);
});

test("device-font bytes: same-length tampering breaks the digest, not success", async () => {
  const { resources, blobs, entries, session } = fixture();
  // Counterexample: every condition holds except one byte of
  // content, so the outcome must not report success.
  const tampered = blobs.map((b, i) => i === 0
    ? { ...b, bytes: Uint8Array.from(b.bytes, (v, j) => j === 0 ? v ^ 1 : v) }
    : b);
  const result = await verifyOfflineVectorDeviceFontBytes(
    plan, resources, entries, session, tampered);
  assertUnverified(result, "digest-mismatch");
  assert.equal(result.ledgerVerified, true);
  assert.equal(result.mismatchCount, 1);
});

test("device-font bytes: glyph, missing, duplicate, and length mismatch fail closed", async () => {
  const { resources, blobs, entries, session } = fixture();
  const verify = list => verifyOfflineVectorDeviceFontBytes(
    plan, resources, entries, session, list);

  const withGlyph = [...blobs, {
    kind: "glyph", id: "Noto Sans Regular/0-255",
    bytes: encoder.encode("glyph-bytes"),
  }];
  const glyphResult = await verify(withGlyph);
  assertUnverified(glyphResult, "bytes-incomplete");
  assert.equal(glyphResult.extraCount, 1);

  const missingResult = await verify(blobs.slice(1));
  assertUnverified(missingResult, "bytes-incomplete");
  assert.equal(missingResult.missingCount, 1);

  const duplicateResult = await verify([...blobs, blobs[0]]);
  assertUnverified(duplicateResult, "bytes-incomplete");
  assert.equal(duplicateResult.duplicateCount, 1);

  const short = blobs.map((b, i) => i === 0
    ? { ...b, bytes: b.bytes.slice(1) } : b);
  assertUnverified(await verify(short), "byte-mismatch");

  assertUnverified(await verify("not-an-array"), "invalid-blobs");
  assertUnverified(await verify(
    blobs.map((b, i) => i === 0 ? { ...b, bytes: [1, 2, 3] } : b)),
    "invalid-blob");
});

test("device-font bytes: an unverified ledger never reaches byte success", async () => {
  const { resources, blobs, entries, session } = fixture();
  // A glyph entry in the ledger is the wrong profile entirely.
  const glyphEntries = [...entries, {
    kind: "glyph", id: "Noto Sans Regular/0-255",
    byteCount: 11, sha256: sha256(encoder.encode("glyph-bytes")),
  }];
  const glyphResult = await verifyOfflineVectorDeviceFontBytes(
    plan, resources, glyphEntries,
    { ...session, receivedBytes: session.receivedBytes + 11 }, blobs);
  assertUnverified(glyphResult, "unexpected-glyph");
  assert.equal(glyphResult.ledgerVerified, false);

  // Fabricated manifest copy: ledger gate rejects before bytes.
  const fabricated = await verifyOfflineVectorDeviceFontBytes(
    plan, resources.map(r => ({ ...r })), entries, session, blobs);
  assertUnverified(fabricated, "invalid-resources");
  assert.equal(fabricated.ledgerVerified, false);
});
