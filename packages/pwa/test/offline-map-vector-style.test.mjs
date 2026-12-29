import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { verifyOfflineVectorStyle } from "../experiments/offline-map/offline-map-vector-style.mjs";

const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
});
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const payload = (seed, length) =>
  Uint8Array.from({ length }, (_, i) => (seed + i * 31) % 256);
const encoder = new TextEncoder();

const syntheticStyle = () => ({
  version: 8,
  sources: {
    synthetic: { type: "vector", tiles: ["{z}/{x}/{y}"] },
  },
  sprite: "sprite:synthetic",
  glyphs: "glyph:synthetic/{fontstack}/{range}",
  layers: [
    { id: "background", type: "background" },
    { id: "roads", type: "line", source: "synthetic" },
    {
      id: "place-labels", type: "symbol", source: "synthetic",
      layout: {
        "text-field": ["get", "name:ja"],
        "text-font": ["Noto Sans JP"],
      },
    },
  ],
});

// Deterministic synthetic resources; no real map resource is used.
const fixture = (style = syntheticStyle()) => {
  const blobs = [
    ...plan.tiles.map((tile, i) => ({
      kind: "tile", id: `${tile.z}/${tile.x}/${tile.y}`,
      bytes: payload(i + 1, 64 + i),
    })),
    { kind: "style", id: "style:synthetic",
      bytes: encoder.encode(JSON.stringify(style)) },
    { kind: "sprite", id: "sprite:synthetic", bytes: payload(202, 128) },
    { kind: "glyph", id: "glyph:synthetic/Noto Sans JP/0-255",
      bytes: payload(203, 80) },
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

test("offline vector style: ledger-resolved references and a Japanese label verify", async () => {
  const { blobs, entries, session, total } = fixture();
  const verified = await verifyOfflineVectorStyle(
    JSON.parse(JSON.stringify(plan)), entries, session, [...blobs].reverse());
  assert.equal(verified.ledgerVerified, true);
  assert.equal(verified.bytesVerified, true);
  assert.equal(verified.styleVerified, true);
  assert.equal(verified.inventoryVerified, false);
  assert.equal(verified.renderingVerified, false);
  assert.equal(verified.reason, null);
  assert.equal(verified.sourceCount, 1);
  assert.equal(verified.layerCount, 3);
  assert.equal(verified.symbolLayerCount, 1);
  assert.equal(verified.japaneseLabelLayerCount, 1);
  assert.equal(verified.totalBytes, total);
  assert.ok(Object.isFrozen(verified));

  // The legacy "{name:ja}" string form is the same label contract.
  const legacy = syntheticStyle();
  legacy.layers[2].layout["text-field"] = "{name:ja}";
  const legacyFixture = fixture(legacy);
  const legacyResult = await verifyOfflineVectorStyle(
    plan, legacyFixture.entries, legacyFixture.session, legacyFixture.blobs);
  assert.equal(legacyResult.styleVerified, true);
});

test("offline vector style: one external reference never verifies", async () => {
  // Counterexample for the success line: break exactly the
  // no-network condition, keeping bytes and ledger consistent.
  const external = syntheticStyle();
  external.glyphs = "https://example.invalid/fonts/{fontstack}/{range}";
  const { blobs, entries, session } = fixture(external);
  const result = await verifyOfflineVectorStyle(plan, entries, session, blobs);
  assert.equal(result.bytesVerified, true);
  assert.equal(result.styleVerified, false);
  assert.equal(result.reason, "external-reference");

  const tileJson = syntheticStyle();
  tileJson.sources.synthetic = {
    type: "vector", url: "https://example.invalid/tiles.json",
  };
  const tileJsonFixture = fixture(tileJson);
  const tileJsonResult = await verifyOfflineVectorStyle(
    plan, tileJsonFixture.entries, tileJsonFixture.session,
    tileJsonFixture.blobs);
  assert.equal(tileJsonResult.styleVerified, false);
  assert.equal(tileJsonResult.reason, "external-reference");
});

test("offline vector style: unresolved sprite, glyph font, and layer source fail closed", async () => {
  const sprite = syntheticStyle();
  sprite.sprite = "sprite:other";
  const spriteFixture = fixture(sprite);
  const spriteResult = await verifyOfflineVectorStyle(
    plan, spriteFixture.entries, spriteFixture.session, spriteFixture.blobs);
  assert.equal(spriteResult.styleVerified, false);
  assert.equal(spriteResult.reason, "unresolved-reference");

  // Glyph entries exist, but not for the font the label declares.
  const font = syntheticStyle();
  font.layers[2].layout["text-font"] = ["Other Font"];
  const fontFixture = fixture(font);
  const fontResult = await verifyOfflineVectorStyle(
    plan, fontFixture.entries, fontFixture.session, fontFixture.blobs);
  assert.equal(fontResult.styleVerified, false);
  assert.equal(fontResult.reason, "unresolved-reference");

  const source = syntheticStyle();
  source.layers[1].source = "missing";
  const sourceFixture = fixture(source);
  const sourceResult = await verifyOfflineVectorStyle(
    plan, sourceFixture.entries, sourceFixture.session, sourceFixture.blobs);
  assert.equal(sourceResult.styleVerified, false);
  assert.equal(sourceResult.reason, "unresolved-reference");
});

test("offline vector style: a style without Japanese labels does not verify", async () => {
  const english = syntheticStyle();
  english.layers[2].layout["text-field"] = ["get", "name:en"];
  const { blobs, entries, session } = fixture(english);
  const result = await verifyOfflineVectorStyle(plan, entries, session, blobs);
  assert.equal(result.bytesVerified, true);
  assert.equal(result.styleVerified, false);
  assert.equal(result.reason, "missing-japanese-label");
  assert.equal(result.japaneseLabelLayerCount, 0);
});

test("offline vector style: byte tampering and malformed styles stay unverified", async () => {
  const { blobs, entries, session } = fixture();
  const tampered = blobs.map(blob => blob.kind === "style"
    ? { ...blob,
        bytes: Uint8Array.from(blob.bytes, (b, i) => i === 0 ? b ^ 1 : b) }
    : blob);
  const tamperedResult = await verifyOfflineVectorStyle(
    plan, entries, session, tampered);
  assert.equal(tamperedResult.bytesVerified, false);
  assert.equal(tamperedResult.styleVerified, false);
  assert.equal(tamperedResult.reason, "digest-mismatch");

  const wrongVersion = syntheticStyle();
  wrongVersion.version = 7;
  const versionFixture = fixture(wrongVersion);
  const versionResult = await verifyOfflineVectorStyle(
    plan, versionFixture.entries, versionFixture.session,
    versionFixture.blobs);
  assert.equal(versionResult.styleVerified, false);
  assert.equal(versionResult.reason, "invalid-style");

  const duplicate = syntheticStyle();
  duplicate.layers.push({ id: "roads", type: "line", source: "synthetic" });
  const duplicateFixture = fixture(duplicate);
  const duplicateResult = await verifyOfflineVectorStyle(
    plan, duplicateFixture.entries, duplicateFixture.session,
    duplicateFixture.blobs);
  assert.equal(duplicateResult.styleVerified, false);
  assert.equal(duplicateResult.reason, "invalid-style-layer");
});
