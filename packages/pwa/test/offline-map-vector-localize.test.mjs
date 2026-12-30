import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { localizeOfflineVectorBundle } from
  "../experiments/offline-map/offline-map-vector-localize.mjs";

const host = "https://tiles.openfreemap.org";
const encoder = new TextEncoder();
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

function bundle(styleExtra = {}) {
  const style = {
    version: 8,
    name: "Liberty",
    sources: {
      openmaptiles: {
        type: "vector", url: `${host}/planet`, maxzoom: 14,
      },
    },
    sprite: `${host}/sprites/ofm_f384/ofm`,
    glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
    layers: [
      { id: "background", type: "background" },
      { id: "place", type: "symbol", source: "openmaptiles",
        layout: { "text-field": "{name:ja}",
          "text-font": ["Noto Sans Regular"] } },
    ],
    ...styleExtra,
  };
  const resources = [
    ["style", "liberty", encoder.encode(JSON.stringify(style, null, 2))],
    ["sprite", "ofm.json",
      encoder.encode(JSON.stringify({ park: { width: 1 } }, null, 2))],
    ["sprite", "ofm.png", new Uint8Array([137, 80, 78, 71])],
    ["sprite", "ofm@2x.json",
      encoder.encode(JSON.stringify({ park: { width: 2 } }, null, 2))],
    ["sprite", "ofm@2x.png", new Uint8Array([137, 80, 78, 72])],
    ["glyph", "Noto Sans Regular/0-255", new Uint8Array([1, 2, 3])],
    ["tile", "14/14552/6451", new Uint8Array([4, 5, 6])],
  ];
  return {
    entries: resources.map(([kind, id, bytes]) => ({
      kind, id, byteCount: bytes.length, sha256: sha(bytes),
    })),
    blobs: resources.map(([kind, id, bytes]) => ({ kind, id, bytes })),
  };
}

test("offline vector localize: fetched ids become local gate ids", async () => {
  const input = bundle();
  const before = JSON.stringify(input.entries);
  const result = await localizeOfflineVectorBundle(input);
  assert.equal(result.localized, true);
  assert.equal(result.reason, null);
  assert.equal(JSON.stringify(input.entries), before);
  const ids = result.entries.map(e => `${e.kind}:${e.id}`);
  assert.ok(ids.includes("sprite:sprite:ofm"));
  assert.ok(ids.includes("sprite:sprite:ofm.png"));
  assert.ok(ids.includes("sprite:sprite:ofm@2x.json"));
  assert.ok(ids.includes("sprite:sprite:ofm@2x.png"));
  assert.ok(ids.includes("glyph:glyph:ofm/Noto Sans Regular/0-255"));
  assert.ok(ids.includes("tile:14/14552/6451"));
  for (const entry of result.entries) {
    const blob = result.blobs.find(
      b => b.kind === entry.kind && b.id === entry.id);
    assert.equal(entry.byteCount, blob.bytes.length);
    assert.equal(entry.sha256, sha(blob.bytes));
  }
  const styleBlob = result.blobs.find(b => b.kind === "style");
  const styleText = new TextDecoder().decode(styleBlob.bytes);
  assert.ok(!styleText.includes("http"));
  const style = JSON.parse(styleText);
  assert.deepEqual(style.sources.openmaptiles.tiles, ["{z}/{x}/{y}"]);
  assert.equal(style.sources.openmaptiles.url, undefined);
  assert.equal(style.sources.openmaptiles.maxzoom, 14);
  assert.ok(style.sources.openmaptiles.attribution
    .includes("OpenFreeMap"));
  assert.ok(style.sources.openmaptiles.attribution
    .includes("OpenMapTiles"));
  assert.ok(style.sources.openmaptiles.attribution
    .includes("OpenStreetMap"));
  assert.equal(style.sprite, "sprite:ofm");
  assert.equal(style.glyphs, "glyph:ofm/{fontstack}/{range}");
  // Sprite index is canonical compact JSON for the sprite gate.
  const indexBlob = result.blobs.find(b => b.id === "sprite:ofm");
  const indexText = new TextDecoder().decode(indexBlob.bytes);
  assert.equal(JSON.stringify(JSON.parse(indexText)), indexText);
});

test("offline vector localize: external references build nothing", async () => {
  const cases = [
    // Counterexample: a second source would keep a network
    // pointer the single-source rewrite does not cover.
    [bundle({ sources: {
      openmaptiles: { type: "vector", url: `${host}/planet` },
      other: { type: "vector", url: "https://example.com/tiles" },
    } }), "invalid-style"],
    // A hidden external reference in layer metadata.
    [bundle({ layers: [
      { id: "background", type: "background",
        metadata: { credit: "https://example.com/credit" } },
    ] }), "external-reference"],
    [bundle({ sprite: "https://example.com/sprite" }), "invalid-style"],
  ];
  for (const [input, reason] of cases) {
    const result = await localizeOfflineVectorBundle(input);
    assert.equal(result.localized, false);
    assert.equal(result.reason, reason);
    assert.equal(result.entries.length, 0);
    assert.equal(result.blobs.length, 0);
  }
});

test("offline vector localize: incomplete sets build nothing", async () => {
  const missing = bundle();
  missing.entries = missing.entries.filter(e => e.id !== "ofm@2x.png");
  missing.blobs = missing.blobs.filter(b => b.id !== "ofm@2x.png");
  const missingResult = await localizeOfflineVectorBundle(missing);
  assert.equal(missingResult.localized, false);
  assert.equal(missingResult.reason, "invalid-sprite-set");
  assert.equal(missingResult.entries.length, 0);

  const mismatched = bundle();
  mismatched.blobs = mismatched.blobs.map(b =>
    b.kind === "tile" ? { ...b, bytes: new Uint8Array([9]) } : b);
  const mismatchResult = await localizeOfflineVectorBundle(mismatched);
  assert.equal(mismatchResult.localized, false);
  assert.equal(mismatchResult.reason, "invalid-bundle");
  assert.equal(mismatchResult.blobs.length, 0);
});

test("offline vector localize: every source digest must match before rewriting", async () => {
  for (const kind of ["style", "sprite", "glyph", "tile"]) {
    const input = bundle();
    input.entries.find(e => e.kind === kind).sha256 = "0".repeat(64);
    const result = await localizeOfflineVectorBundle(input);
    assert.equal(result.reason, "digest-mismatch");
    assert.deepEqual(result.blobs, []);
  }
  const wrong = bundle({ sprite: host + "/other/ofm" });
  assert.equal((await localizeOfflineVectorBundle(wrong)).localized, false);
});

test("offline vector localize: async digest never revisits caller ledger or bytes", async () => {
  const input = bundle();
  const expected = await localizeOfflineVectorBundle(bundle());
  const pending = localizeOfflineVectorBundle(input);
  for (const entry of input.entries) entry.sha256 = "0".repeat(64);
  for (const blob of input.blobs) blob.bytes.fill(0);
  input.entries.length = input.blobs.length = 0;
  const result = await pending;
  assert.equal(result.localized, true);
  assert.deepEqual(result.entries, expected.entries);
  assert.deepEqual(result.blobs, expected.blobs);
  const malformed = bundle();
  malformed.blobs.extra = true;
  assert.equal((await localizeOfflineVectorBundle(malformed)).localized, false);
});

function replaceRaw(input, id, json) {
  const bytes = encoder.encode(json);
  const entry = input.entries.find(e => e.id === id);
  const blob = input.blobs.find(b => b.id === id);
  blob.bytes = bytes;
  Object.assign(entry, { byteCount: bytes.length, sha256: sha(bytes) });
  return input;
}

test("offline vector localize: reject unsupported style extensions and path references", async () => {
  for (const styleExtra of [
    { imports: [{ id: "x", url: "/outside" }] },
    { imports: [{ id: "x", url: "https:outside" }] },
    { imports: [{ id: "x", url: "unrecognized" }] },
    { layers: [{ id: "background", type: "background", ref: "unknown" }] },
    { layers: [{ id: "background", type: "background", metadata: { url: "relative" } }] },
    { layers: [{ id: "place", type: "symbol", source: "openmaptiles",
      layout: { "icon-image": "../outside" } }] },
    { layers: [{ id: "place", type: "symbol", source: "openmaptiles",
      layout: { "icon-image": "https:outside" } }] },
    { layers: [{ id: "place", type: "symbol", source: "openmaptiles",
      layout: { unknown: "not-a-reference" } }] },
  ]) {
    const rejected = await localizeOfflineVectorBundle(bundle(styleExtra));
    assert.equal(rejected.localized, false, JSON.stringify(styleExtra));
    assert.deepEqual(rejected.entries, []);
  }
});

test("offline vector localize: raw JSON duplicate keys and excessive nesting cannot normalize into success", async () => {
  const ordinary = bundle();
  const styleText = new TextDecoder().decode(ordinary.blobs.find(b => b.id === "liberty").bytes);
  for (const [id, raw] of [
    ["liberty", styleText.replace('"version": 8', '"version": 8, "\\u0076ersion": 8')],
    ["liberty", styleText.replace('"text-font": [', '"text-font": [], "text-font": [')],
    ["liberty", styleText.replace('"version": 8', '"version": 8, "zoom": 1e999')],
    ["liberty", styleText.replace('"version": 8', '"version": 8, "metadata": ' + "[".repeat(34) + "0" + "]".repeat(34))],
    ["ofm.json", '{"park":{"width":1,"width":2}}'],
    ["ofm@2x.json", '{"park":{"width":1,"\\u0077idth":2}}'],
    ["ofm.json", '{"park":{"size":{"width":1,"width":2}}}'],
  ]) {
    const rejected = await localizeOfflineVectorBundle(replaceRaw(bundle(), id, raw));
    assert.equal(rejected.localized, false, id);
    assert.deepEqual(rejected.blobs, []);
  }
  const valid = replaceRaw(bundle(), "ofm.json", ' \n { "park": { "width": 1 }, "other": { "width": 2 } } \t');
  assert.equal((await localizeOfflineVectorBundle(valid)).localized, true);
});

const rasterPair = {
  sources: {
    openmaptiles: { type: "vector", url: `${host}/planet`, maxzoom: 14 },
    ne2_shaded: { type: "raster", tileSize: 256, maxzoom: 6,
      tiles: [`${host}/natural_earth/ne2sr/{z}/{x}/{y}.png`] },
  },
  layers: [
    { id: "background", type: "background" },
    { id: "natural_earth", type: "raster", source: "ne2_shaded",
      maxzoom: 7, paint: { "raster-opacity": 0.5 } },
    { id: "place", type: "symbol", source: "openmaptiles",
      layout: { "text-field": ["concat", ["get", "name:latin"], "\n",
        ["get", "name:nonlatin"]],
        "text-font": ["Noto Sans Regular"] } },
  ],
};

test("offline vector localize: reviewed raster pair is dropped", async () => {
  // Provider style shape observed 2026-12-30 (slice 37). The plain
  // synthetic style without raster keeps localizing as before.
  const result = await localizeOfflineVectorBundle(bundle(rasterPair));
  assert.equal(result.localized, true, result.reason);
  const styleBlob = result.blobs.find(b => b.kind === "style");
  const stored = JSON.parse(new TextDecoder().decode(styleBlob.bytes));
  assert.deepEqual(Object.keys(stored.sources), ["openmaptiles"]);
  assert.ok(stored.layers.every(layer => layer.type !== "raster"));
  assert.ok(!JSON.stringify(stored).includes("ne2_shaded"));
  assert.ok(!JSON.stringify(stored).includes("natural_earth"));
});

test("offline vector localize: raster deviations fail closed", async () => {
  const deviations = [
    // Raster tiles from another path.
    { ...rasterPair, sources: { ...rasterPair.sources,
      ne2_shaded: { ...rasterPair.sources.ne2_shaded,
        tiles: [`${host}/other/{z}/{x}/{y}.png`] } } },
    // Raster layer pointing at the vector source.
    { ...rasterPair, layers: rasterPair.layers.map(layer =>
      layer.type === "raster" ? { ...layer, source: "openmaptiles" }
        : layer) },
    // Symbol layer referencing the raster source.
    { ...rasterPair, layers: [...rasterPair.layers,
      { id: "bad", type: "symbol", source: "ne2_shaded",
        layout: { "text-font": ["Noto Sans Regular"] } }] },
    // Raster source without its layer, and vice versa.
    { sources: rasterPair.sources },
    { layers: rasterPair.layers },
    // Scheme-like strings are still external references.
    { ...rasterPair, layers: rasterPair.layers.map(layer =>
      layer.id === "place" ? { ...layer, layout: {
        ...layer.layout, "text-field": "https:evil" } } : layer) },
  ];
  for (const extra of deviations) {
    const result = await localizeOfflineVectorBundle(bundle(extra));
    assert.equal(result.localized, false);
    assert.equal(result.entries.length, 0);
    assert.equal(result.blobs.length, 0);
  }
});
