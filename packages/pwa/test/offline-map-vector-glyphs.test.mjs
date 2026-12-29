import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { verifyOfflineVectorGlyphs } from "../experiments/offline-map/offline-map-vector-glyphs.mjs";

const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
});
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const payload = (seed, length) =>
  Uint8Array.from({ length }, (_, i) => (seed + i * 31) % 256);
const encoder = new TextEncoder();

// Every required aligned block for one fontstack.
const requiredStarts = () => {
  const starts = [0, 12288, 65280];
  for (let start = 19968; start <= 40704; start += 256) starts.push(start);
  return starts.sort((a, b) => a - b);
};

const syntheticStyle = () => ({
  version: 8,
  sources: { synthetic: { type: "vector", tiles: ["{z}/{x}/{y}"],
    attribution: "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors" } },
  sprite: "sprite:synthetic",
  glyphs: "glyph:synthetic/{fontstack}/{range}",
  layers: [
    { id: "background", type: "background" },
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
const fixture = (glyphStarts = requiredStarts(), {
  style = syntheticStyle(),
  glyphIds = glyphStarts.map(start => `glyph:synthetic/Noto Sans JP/${start}-${start + 255}`),
} = {}) => {
  const blobs = [
    ...plan.tiles.map((tile, i) => ({
      kind: "tile", id: `${tile.z}/${tile.x}/${tile.y}`,
      bytes: payload(i + 1, 64 + i),
    })),
    { kind: "style", id: "style:synthetic",
      bytes: encoder.encode(JSON.stringify(style)) },
    { kind: "sprite", id: "sprite:synthetic", bytes: payload(202, 128) },
    ...glyphIds.map((id, i) => ({
      kind: "glyph",
      id,
      bytes: payload(203 + i, 80),
    })),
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

test("offline vector glyphs: full Japanese block coverage verifies", async () => {
  const { blobs, entries, session, total } = fixture();
  const verified = await verifyOfflineVectorGlyphs(
    JSON.parse(JSON.stringify(plan)), entries, session, [...blobs].reverse());
  assert.equal(verified.styleVerified, true);
  assert.equal(verified.glyphsVerified, true);
  assert.equal(verified.inventoryVerified, false);
  assert.equal(verified.renderingVerified, false);
  assert.equal(verified.reason, null);
  assert.equal(verified.fontstackCount, 1);
  assert.equal(verified.requiredBlockCount, 85);
  assert.equal(verified.coveredBlockCount, 85);
  assert.equal(verified.missingBlockCount, 0);
  assert.equal(verified.totalBytes, total);
  assert.ok(Object.isFrozen(verified));
});

test("offline vector glyphs: ASCII-only glyphs never verify as Japanese", async () => {
  // The slice-12 fixture shape: style references resolve, but
  // no Japanese codepoint block is present.
  const { blobs, entries, session } = fixture([0]);
  const result = await verifyOfflineVectorGlyphs(plan, entries, session, blobs);
  assert.equal(result.styleVerified, true);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.reason, "missing-glyph-coverage");
  assert.equal(result.coveredBlockCount, 1);
  assert.equal(result.missingBlockCount, 84);
});

test("offline vector glyphs: one missing kanji block fails closed", async () => {
  // Counterexample for the success line: break exactly the
  // coverage condition, keeping ledger and bytes consistent.
  const starts = requiredStarts().filter(start => start !== 19968);
  const { blobs, entries, session } = fixture(starts);
  const result = await verifyOfflineVectorGlyphs(plan, entries, session, blobs);
  assert.equal(result.styleVerified, true);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.reason, "missing-glyph-coverage");
  assert.equal(result.missingBlockCount, 1);
});

test("offline vector glyphs: unaligned glyph range is rejected, not credited", async () => {
  const { blobs, entries, session } = fixture();
  const shifted = blobs.map(blob => blob.id.endsWith("/12288-12543")
    ? { ...blob, id: "glyph:synthetic/Noto Sans JP/12289-12544" } : blob);
  const shiftedEntries = shifted.map(blob => ({
    kind: blob.kind, id: blob.id,
    byteCount: blob.bytes.byteLength, sha256: sha256(blob.bytes),
  }));
  const result = await verifyOfflineVectorGlyphs(
    plan, shiftedEntries, session, shifted);
  assert.equal(result.styleVerified, true);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.reason, "invalid-glyph-range");
});

test("offline vector glyphs: extra non-required blocks still verify", async () => {
  // Official-exception pairing: blocks outside the required
  // set (e.g. Cyrillic) are allowed extras, not rejections.
  const { blobs, entries, session } = fixture([...requiredStarts(), 1024]);
  const result = await verifyOfflineVectorGlyphs(plan, entries, session, blobs);
  assert.equal(result.glyphsVerified, true);
  assert.equal(result.coveredBlockCount, 85);
});

const glyphIdsFor = (fontstack, starts = requiredStarts()) =>
  starts.map(start => `glyph:synthetic/${fontstack}/${start}-${start + 255}`);

test("offline vector glyphs: one ledger snapshot binds coverage to digested bytes", async () => {
  const complete = fixture();
  const missing = fixture(requiredStarts().map(start => start === 19968 ? 1024 : start));
  const index = complete.entries.findIndex(entry =>
    entry.id === "glyph:synthetic/Noto Sans JP/19968-20223");
  let reads = 0;
  const deceptive = new Proxy(missing.entries, {
    getOwnPropertyDescriptor(target, key) {
      const d = Reflect.getOwnPropertyDescriptor(target, key);
      if (key === String(index) && ++reads === 1) {
        return { ...d, value: complete.entries[index] };
      }
      return d;
    },
  });
  const result = await verifyOfflineVectorGlyphs(plan, deceptive,
    missing.session, missing.blobs);
  assert.equal(reads, 1);
  assert.equal(result.bytesVerified, false);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.reason, "bytes-incomplete");
});

test("offline vector glyphs: padded-only required key is invalid", async () => {
  const glyphIds = glyphIdsFor("Noto Sans JP").map(id =>
    id.endsWith("/0-255") ? "glyph:synthetic/Noto Sans JP/000-0255" : id);
  const { blobs, entries, session } = fixture(undefined, { glyphIds });
  const result = await verifyOfflineVectorGlyphs(plan, entries, session, blobs);
  assert.equal(result.styleVerified, true);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.reason, "invalid-glyph-range");
});

test("offline vector glyphs: malformed in-scope extras invalidate full coverage", async () => {
  for (const suffix of ["bad", "0-255.pbf", "0-255/extra", "", "0-0255",
    "65536-65791", "0-511", "1-256"]) {
    const glyphIds = [...glyphIdsFor("Noto Sans JP"),
      "glyph:synthetic/Noto Sans JP/" + suffix];
    const { blobs, entries, session } = fixture(undefined, { glyphIds });
    const result = await verifyOfflineVectorGlyphs(plan, entries, session, blobs);
    assert.equal(result.styleVerified, true, suffix);
    assert.equal(result.glyphsVerified, false, suffix);
    assert.equal(result.reason, "invalid-glyph-range", suffix);
  }
});

test("offline vector glyphs: unrelated fontstack extras are not credited or rejected", async () => {
  const glyphIds = [...glyphIdsFor("Noto Sans JP"),
    "glyph:synthetic/Noto Sans JP Extra/not-a-range",
    "glyph:other/Noto Sans JP/not-a-range"];
  const { blobs, entries, session } = fixture(undefined, { glyphIds });
  const result = await verifyOfflineVectorGlyphs(plan, entries, session, blobs);
  assert.equal(result.glyphsVerified, true);
  assert.equal(result.coveredBlockCount, 85);
});

test("offline vector glyphs: each distinct ordered stack needs independent coverage", async () => {
  const style = syntheticStyle();
  style.layers[1].layout["text-font"] = ["Noto Sans JP", "Fallback"];
  style.layers.push({
    id: "second-japanese-label", type: "symbol", source: "synthetic",
    layout: { "text-field": "{name:ja}", "text-font": ["Fallback", "Noto Sans JP"] },
  });
  const stackA = "Noto Sans JP,Fallback";
  const stackB = "Fallback,Noto Sans JP";
  const a = glyphIdsFor(stackA);
  const b = glyphIdsFor(stackB);
  const split = fixture(undefined, { style, glyphIds: [...a.slice(0, 42), ...b.slice(42)] });
  const incomplete = await verifyOfflineVectorGlyphs(plan, split.entries,
    split.session, split.blobs);
  assert.equal(incomplete.styleVerified, true);
  assert.equal(incomplete.glyphsVerified, false);
  assert.equal(incomplete.requiredBlockCount, 170);
  assert.equal(incomplete.missingBlockCount, 85);
  const full = fixture(undefined, { style, glyphIds: [...a, ...b] });
  const verified = await verifyOfflineVectorGlyphs(plan, full.entries, full.session, full.blobs);
  assert.equal(verified.glyphsVerified, true);
  assert.equal(verified.fontstackCount, 2);
  assert.equal(verified.coveredBlockCount, 170);
  assert.equal(verified.inventoryVerified, false);
  assert.equal(verified.renderingVerified, false);
});

test("offline vector glyphs: mixed unhandled Japanese label fontstack fails closed", async () => {
  for (const fonts of [undefined, [], ["get", "font"], ["case", true, ["literal", ["Other Font"]]],
    ["Noto Sans JP,Other Font"]]) {
    const style = syntheticStyle();
    const layout = { "text-field": "{name:ja}" };
    if (fonts !== undefined) layout["text-font"] = fonts;
    style.layers.push({ id: "unsupported", type: "symbol", source: "synthetic", layout });
    const { blobs, entries, session } = fixture(undefined, { style });
    const result = await verifyOfflineVectorGlyphs(plan, entries, session, blobs);
    assert.equal(result.styleVerified, true);
    assert.equal(result.glyphsVerified, false);
    assert.equal(result.reason, "unsupported-japanese-fontstack");
  }
});
