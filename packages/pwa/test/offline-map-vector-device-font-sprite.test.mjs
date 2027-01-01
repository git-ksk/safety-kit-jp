import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { OFFLINE_VECTOR_SPRITE_LIMITS }
  from "../experiments/offline-map/offline-map-vector-sprite.mjs";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { buildOfflineVectorDeviceFontResourceList }
  from "../experiments/offline-map/offline-map-vector-resources.mjs";
import { verifyOfflineVectorDeviceFontSprite,
  verifyOfflineVectorDeviceFontStorageOnlySprite,
  classifyOfflineVectorStorageOnlyImageReferences }
  from "../experiments/offline-map/offline-map-vector-device-font-sprite.mjs";

const host = "https://tiles.openfreemap.org";
const encoder = new TextEncoder();
const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000,
  minZoom: 12, maxZoom: 14,
});
const encode = value => encoder.encode(JSON.stringify(value));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function styleBytes(iconImage = "shield", layers = null) {
  return encode({
    version: 8,
    sources: { openmaptiles: { type: "vector", url: `${host}/planet`, minzoom: 0, maxzoom: 14 } },
    sprite: `${host}/sprites/ofm_f384/ofm`,
    glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
    layers: layers ?? [
      { id: "background", type: "background" },
      { id: "label", type: "symbol", source: "openmaptiles",
        "source-layer": "place",
        layout: { "text-field": "{name:ja}",
          "text-font": ["Noto Sans Regular"], "icon-image": iconImage } },
    ],
  });
}

const index1x = {
  shield: { width: 20, height: 20, x: 0, y: 0, pixelRatio: 1 },
  dot: { width: 8, height: 8, x: 20, y: 0, pixelRatio: 1, sdf: true },
};
const index2x = {
  shield: { width: 40, height: 40, x: 0, y: 0, pixelRatio: 2 },
  dot: { width: 16, height: 16, x: 40, y: 0, pixelRatio: 2, sdf: true },
};

const rawBytes = value => value instanceof Uint8Array ? value
  : typeof value === "string" ? encoder.encode(value) : encode(value);

function fixture({ iconImage = "shield", one = index1x, two = index2x, layers = null } = {}) {
  const style = styleBytes(iconImage, layers);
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
    else if (resource.id === "ofm.json") bytes = rawBytes(one);
    else if (resource.id === "ofm@2x.json") bytes = rawBytes(two);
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
  return { resources: built.resources, blobs, entries, session, style };
}

function assertUnverified(result, reason) {
  assert.equal(result.spriteVerified, false);
  assert.equal(result.reason, reason);
  assert.equal(result.profileId, "device-font-6.23.1-v1");
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.renderingVerified, false);
  assert.equal(Object.isFrozen(result), true);
}

test("device-font sprite: both indexes cover the requested icon", async () => {
  const { resources, blobs, entries, session, style } = fixture();
  const callerBytes = blobs.map(blob => blob.bytes);
  const callerValues = callerBytes.map(bytes => bytes.slice());
  blobs.forEach(Object.freeze);
  const result = await verifyOfflineVectorDeviceFontSprite(
    plan, resources, entries, session, blobs, style);
  assert.equal(result.ledgerVerified, true);
  assert.equal(result.bytesVerified, true);
  assert.equal(result.spriteVerified, true);
  assert.equal(result.reason, null);
  assert.equal(result.iconCount, 2);
  assert.equal(result.iconReferenceCount, 1);
  assert.equal(result.missingIconCount, 0);
  assert.equal(result.unhandledIconReferenceCount, 0);
  assert.equal(result.sheetWidth, 28);
  assert.equal(result.sheetHeight, 20);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.renderingVerified, false);
  for (let i = 0; i < blobs.length; i += 1) {
    assert.equal(blobs[i].bytes, callerBytes[i]);
    assert.deepEqual(blobs[i].bytes, callerValues[i]);
  }
});

test("device-font sprite: an oversized index is rejected before byte verification", async () => {
  for (const id of ["ofm.json", "ofm@2x.json"]) {
    const { resources, blobs, entries, session, style } = fixture();
    const oversized = new Uint8Array(OFFLINE_VECTOR_SPRITE_LIMITS.maxSpriteIndexBytes + 1);
    const matches = item => item.kind === "sprite" && item.id === id;
    const blob = blobs.find(matches);
    const entry = entries.find(matches);
    session.receivedBytes += oversized.byteLength - blob.bytes.byteLength;
    blob.bytes = oversized;
    entry.byteCount = oversized.byteLength;
    entry.sha256 = sha256(oversized);
    const result = await verifyOfflineVectorDeviceFontSprite(
      plan, resources, entries, session, blobs, style);
    assertUnverified(result, "sprite-too-large");
    assert.equal(result.ledgerVerified, false);
    assert.equal(result.bytesVerified, false);
    assert.equal(blob.bytes, oversized);
  }
});

test("device-font sprite: a requested icon absent from the index is not success", async () => {
  // Counterexample: ledger and digests all match the supplied
  // bytes; only the requested icon is missing, so the outcome
  // must not report success.
  const one = { dot: index1x.dot };
  const two = { dot: index2x.dot };
  const { resources, blobs, entries, session, style } =
    fixture({ one, two });
  const result = await verifyOfflineVectorDeviceFontSprite(
    plan, resources, entries, session, blobs, style);
  assertUnverified(result, "missing-sprite-icon");
  assert.equal(result.bytesVerified, true);
  assert.equal(result.missingIconCount, 1);
});

test("device-font sprite: 1x/2x mismatch, overlap, and template icons fail closed", async () => {
  const mismatched = fixture({
    two: { shield: index2x.shield, other: index2x.dot },
  });
  assertUnverified(await verifyOfflineVectorDeviceFontSprite(
    plan, mismatched.resources, mismatched.entries, mismatched.session,
    mismatched.blobs, mismatched.style), "sprite-index-mismatch");

  const overlapping = fixture({
    one: { shield: index1x.shield,
      dot: { width: 8, height: 8, x: 4, y: 4, pixelRatio: 1 } },
  });
  assertUnverified(await verifyOfflineVectorDeviceFontSprite(
    plan, overlapping.resources, overlapping.entries, overlapping.session,
    overlapping.blobs, overlapping.style), "sprite-icon-overlap");

  const template = fixture({ iconImage: "{icon}" });
  const templateResult = await verifyOfflineVectorDeviceFontSprite(
    plan, template.resources, template.entries, template.session,
    template.blobs, template.style);
  assertUnverified(templateResult, "unhandled-icon-reference");
  assert.equal(templateResult.unhandledIconReferenceCount, 1);
});

test("device-font sprite: tampered bytes and a foreign style never reach success", async () => {
  const { resources, blobs, entries, session, style } = fixture();
  const tampered = blobs.map(blob => blob.id === "ofm.json"
    ? { ...blob, bytes: Uint8Array.from(blob.bytes,
        (value, i) => i === 2 ? value ^ 1 : value) }
    : blob);
  const tamperedResult = await verifyOfflineVectorDeviceFontSprite(
    plan, resources, entries, session, tampered, style);
  assertUnverified(tamperedResult, "digest-mismatch");
  assert.equal(tamperedResult.bytesVerified, false);

  // A different, itself-valid provider style must not lend its
  // icon references to the verified bundle.
  const foreign = await verifyOfflineVectorDeviceFontSprite(
    plan, resources, entries, session, blobs, styleBytes("dot"));
  assertUnverified(foreign, "style-mismatch");
  assert.equal(foreign.bytesVerified, true);

  const withGlyph = [...blobs, {
    kind: "glyph", id: "Noto Sans Regular/0-255",
    bytes: encoder.encode("glyph-bytes"),
  }];
  assertUnverified(await verifyOfflineVectorDeviceFontSprite(
    plan, resources, entries, session, withGlyph, style),
    "bytes-incomplete");
  const glyphStorage =
    await verifyOfflineVectorDeviceFontStorageOnlySprite(
      plan, resources, entries, session, withGlyph, style);
  assert.equal(glyphStorage.storageOnlySpriteVerified, false);
  assert.equal(glyphStorage.reason, "bytes-incomplete");
});

test("device-font sprite: non-canonical provider JSON is accepted on both indexes", async () => {
  // F4: real provider indexes need not be compact JSON.stringify
  // output. Pretty printing, a trailing newline, key order,
  // equivalent escapes, and non-canonical number spellings of the
  // same values must verify on either index (the other stays
  // compact), with the ledger bound to the raw supplied bytes.
  const pretty1x = JSON.stringify(index1x, null, 2) + "\n";
  const escaped2x = '{ "dot" : { "sdf" : true, "pixelRatio" : 2.0,'
    + ' "y" : 0e0, "x" : 40, "height" : 16.0, "widt\\u0068" : 16 },'
    + ' "shiel\\u0064" : { "pixelRatio" : 2, "y" : 0, "x" : 0,'
    + ' "height" : 40, "width" : 40 } }\r\n';
  const pretty2x = "\t" + JSON.stringify(index2x, null, 4) + "\n\n";
  const escaped1x = '{"shiel\\u0064":{"width":20.0,"height":2e1,'
    + '"x":0,"y":0,"pixelRatio":1},"dot":{"width":8,"height":8,'
    + '"x":20,"y":0,"pixelRatio":1.0,"sdf":true}}';
  for (const fixtureInput of [
    { one: pretty1x, two: escaped2x },
    { one: escaped1x, two: pretty2x },
  ]) {
    const { resources, blobs, entries, session, style } =
      fixture(fixtureInput);
    const result = await verifyOfflineVectorDeviceFontSprite(
      plan, resources, entries, session, blobs, style);
    assert.equal(result.spriteVerified, true, result.reason);
    assert.equal(result.iconCount, 2);
    assert.equal(result.spriteFailureIndex, null);
    assert.equal(result.spriteFailureKind, null);
  }
});

test("device-font sprite: duplicate, syntax, and structure failures are classified per index", async () => {
  const icon1x = JSON.stringify(index1x.shield);
  const icon2x = JSON.stringify(index2x.shield);
  const cases = [
    // Duplicate root/member keys, including escaped aliases.
    ["ofm.json", { one: `{"shield":${icon1x},"shield":${icon1x}}` },
      "invalid-sprite-json", "duplicate"],
    ["ofm.json", { one: '{"shield":{"width":1,"width":20,"height":20,'
      + '"x":0,"y":0,"pixelRatio":1}}' },
      "invalid-sprite-json", "duplicate"],
    ["ofm@2x.json", { two: `{"shield":${icon2x},"shiel\\u0064":${icon2x}}` },
      "invalid-sprite-json", "duplicate"],
    ["ofm@2x.json", { two: '{"shield":{"width":40,"widt\\u0068":40,'
      + '"height":40,"x":0,"y":0,"pixelRatio":2}}' },
      "invalid-sprite-json", "duplicate"],
    // Malformed JSON, a BOM, and malformed UTF-8 are syntax.
    ["ofm.json", { one: '{"shield":' },
      "invalid-sprite-json", "syntax"],
    ["ofm@2x.json", { two: "\ufeff" + JSON.stringify(index2x) },
      "invalid-sprite-json", "syntax"],
    ["ofm.json", { one: Uint8Array.from([0x7b, 0xff, 0x7d]) },
      "invalid-sprite-json", "syntax"],
    // Shape violations stay structure failures on that index.
    ["ofm.json", { one: { shield: { ...index1x.shield, extra: 1 },
        dot: index1x.dot } },
      "invalid-sprite-icon", "structure"],
    ["ofm@2x.json", { two: { shield: { ...index2x.shield, pixelRatio: 1 },
        dot: index2x.dot } },
      "invalid-sprite-icon", "structure"],
    ["ofm@2x.json", { two: "[1,2]" },
      "invalid-sprite-index", "structure"],
  ];
  for (const [indexId, fixtureInput, reason, kind] of cases) {
    const { resources, blobs, entries, session, style } =
      fixture(fixtureInput);
    const result = await verifyOfflineVectorDeviceFontSprite(
      plan, resources, entries, session, blobs, style);
    assertUnverified(result, reason);
    assert.equal(result.bytesVerified, true, indexId);
    assert.equal(result.spriteFailureIndex, indexId);
    assert.equal(result.spriteFailureKind, kind);
  }
});

// F5: the fixed upstream Liberty style's image references
// (14 icon-image: literal 3, match 3, to-string 1, concat 3,
// step 4; plus 2 fill-pattern literals), mirrored as a local
// fixture. No provider communication.
const upstreamLayers = () => {
  const symbol = (id, iconImage, extra = {}) => ({
    id, type: "symbol", source: "openmaptiles", "source-layer": "poi",
    layout: { "icon-image": iconImage, ...extra },
  });
  const matchIcon = ["match", ["get", "subclass"],
    ["florist", "furniture"], ["get", "subclass"], ["get", "class"]];
  return [
    { id: "background", type: "background" },
    { id: "landcover_wetland", type: "fill", source: "openmaptiles",
      "source-layer": "landcover",
      paint: { "fill-pattern": "wetland_bg_11" } },
    { id: "road_area_pattern", type: "fill", source: "openmaptiles",
      "source-layer": "transportation",
      paint: { "fill-pattern": "pedestrian_polygon" } },
    symbol("road_one_way_arrow", "arrow"),
    symbol("road_one_way_arrow_opposite", "arrow"),
    symbol("poi_r20", matchIcon),
    symbol("poi_r7", matchIcon),
    symbol("poi_r1", matchIcon),
    symbol("poi_transit", ["to-string", ["get", "class"]]),
    symbol("highway-shield-non-us", ["concat", "road_", ["get", "ref_length"]]),
    symbol("highway-shield-us-interstate",
      ["concat", ["get", "network"], "_", ["get", "ref_length"]]),
    symbol("road_shield_us",
      ["concat", ["get", "network"], "_", ["get", "ref_length"]]),
    symbol("airport", "airport_11",
      { "text-field": "{name:ja}", "text-font": ["Noto Sans Regular"] }),
    symbol("label_village", ["step", ["zoom"], "circle_11_black", 10, ""]),
    symbol("label_town", ["step", ["zoom"], "circle_11_black", 10, ""]),
    symbol("label_city", ["step", ["zoom"], "circle_11_black", 9, ""]),
    symbol("label_city_capital",
      ["step", ["zoom"], "circle_11_black", 9, ""]),
  ];
};
const upstreamNames = ["arrow", "airport_11", "circle_11_black",
  "wetland_bg_11", "pedestrian_polygon"];
const indexOf = (names, ratio) => Object.fromEntries(names.map(
  (name, i) => [name, { width: 10 * ratio, height: 10 * ratio,
    x: i * 10 * ratio, y: 0, pixelRatio: ratio }]));

test("storage-only sprite: upstream shapes classify, strict still refuses", async () => {
  const layers = upstreamLayers();
  const classified = classifyOfflineVectorStorageOnlyImageReferences(
    { layers });
  assert.equal(classified.classified, true, classified.reason);
  assert.equal(classified.iconReferenceCount, 14);
  assert.equal(classified.staticIconReferenceCount, 7);
  assert.equal(classified.dynamicIconReferenceCount, 7);
  assert.equal(classified.patternReferenceCount, 2);
  assert.deepEqual([...classified.staticNames].sort(),
    [...upstreamNames].sort());

  const fx = fixture({ layers, one: indexOf(upstreamNames, 1),
    two: indexOf(upstreamNames, 2) });
  const result = await verifyOfflineVectorDeviceFontStorageOnlySprite(
    plan, fx.resources, fx.entries, fx.session, fx.blobs, fx.style);
  assert.equal(result.storageOnlySpriteVerified, true, result.reason);
  assert.equal(result.scope, "storage-only-v1");
  assert.equal(result.ledgerVerified, true);
  assert.equal(result.bytesVerified, true);
  // Storage-only success never promotes strict/coverage/render flags.
  assert.equal(result.spriteVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.iconReferenceCoverageVerified, false);
  assert.equal(result.renderingVerified, false);
  assert.equal(result.missingIconCount, 0);
  assert.equal(result.dynamicIconReferenceCount, 7);

  // The same bundle under the strict gate still fails closed.
  const strict = await verifyOfflineVectorDeviceFontSprite(
    plan, fx.resources, fx.entries, fx.session, fx.blobs, fx.style);
  assertUnverified(strict, "unhandled-icon-reference");
  assert.equal(strict.unhandledIconReferenceCount, 11);
});

test("storage-only sprite: static candidates must exist in both indexes", async () => {
  // Missing a pattern, a step output, a match literal branch,
  // and a name present at 1x but absent at 2x all fail.
  const cases = [
    upstreamNames.filter(name => name !== "wetland_bg_11"),
    upstreamNames.filter(name => name !== "circle_11_black"),
    upstreamNames.filter(name => name !== "arrow"),
  ];
  for (const names of cases) {
    const fx = fixture({ layers: upstreamLayers(),
      one: indexOf(names, 1), two: indexOf(names, 2) });
    const result = await verifyOfflineVectorDeviceFontStorageOnlySprite(
      plan, fx.resources, fx.entries, fx.session, fx.blobs, fx.style);
    assert.equal(result.storageOnlySpriteVerified, false);
    assert.equal(result.spriteVerified, false);
    assert.equal(result.reason, "missing-sprite-icon");
    assert.equal(result.missingIconCount, 1);
  }
  const matchLayers = upstreamLayers();
  matchLayers.push({ id: "finite", type: "symbol",
    source: "openmaptiles", "source-layer": "poi",
    layout: { "icon-image": ["match", ["get", "class"],
      "a", "arrow", "b", "airport_11", "circle_11_black"] } });
  const finite = fixture({ layers: matchLayers,
    one: indexOf(upstreamNames, 1), two: indexOf(upstreamNames, 2) });
  const finiteResult =
    await verifyOfflineVectorDeviceFontStorageOnlySprite(
      plan, finite.resources, finite.entries, finite.session,
      finite.blobs, finite.style);
  assert.equal(finiteResult.storageOnlySpriteVerified, true,
    finiteResult.reason);
  assert.equal(finiteResult.dynamicIconReferenceCount, 7);
});

test("storage-only sprite: unknown and malformed expressions fail closed", async () => {
  const badValues = [
    ["image", ["get", "class"]],               // unknown operator
    ["case", ["has", "class"], "arrow", ""],    // not a known shape
    ["coalesce", ["get", "class"], "arrow"],    // not a known shape
    ["literal", "arrow"],                       // not a known shape
    "{class}",                                  // template
    "https://example.invalid/arrow",            // URL
    "icons/arrow",                              // path
    ["get"], ["get", "a/b"], ["get", "class", "extra"],
    ["to-string", "arrow"], ["to-string", ["get", "class"], "x"],
    ["concat"], ["concat", "road_", ["match", ["get", "c"], "a", "b", "c"]],
    ["concat", "https://", ["get", "class"]],
    ["match", ["get", "class"], "a", "arrow"],  // no fallback
    ["match", "class", "a", "arrow", ""],       // input not get
    ["match", ["get", "class"], "a", "arrow", "a", "arrow", ""],
    ["step", ["get", "zoom"], "arrow", 10, ""], // input not zoom
    ["step", ["zoom"], "arrow", 10, "", 9, "arrow"], // stops decrease
    ["step", ["zoom"], "arrow", "10", ""],      // stop not numeric
    42, true, null, {}, ["get", "x".repeat(65)],
    "x".repeat(129),
    ["match", ["get", "class"],
      ...Array.from({ length: 40 }, (_, i) => [`l${i}`, "arrow"]), ""],
    // Nesting past the depth bound, however well-formed.
    ["step", ["zoom"],
      ["step", ["zoom"],
        ["step", ["zoom"],
          ["step", ["zoom"],
            ["step", ["zoom"],
              ["step", ["zoom"], "arrow", 1, ""], 2, ""], 3, ""], 4, ""],
          5, ""], 6, ""],
  ];
  for (const value of badValues) {
    const classified = classifyOfflineVectorStorageOnlyImageReferences(
      { layers: [{ id: "x", type: "symbol",
        layout: { "icon-image": value } }] });
    assert.equal(classified.classified, false, JSON.stringify(value));
    assert.ok(["invalid-image-reference", "unknown-image-expression",
      "image-reference-too-complex"].includes(classified.reason),
      classified.reason);
  }
  // A dynamic pattern with an unknown shape is refused too;
  // a known dynamic pattern classifies as pattern reference.
  const badPattern = classifyOfflineVectorStorageOnlyImageReferences(
    { layers: [{ id: "x", type: "fill",
      paint: { "fill-pattern": ["image", ["get", "class"]] } }] });
  assert.equal(badPattern.classified, false);
  const dynamicPattern = classifyOfflineVectorStorageOnlyImageReferences(
    { layers: [{ id: "x", type: "background",
      paint: { "background-pattern": ["get", "class"] } }] });
  assert.equal(dynamicPattern.classified, true);
  assert.equal(dynamicPattern.patternReferenceCount, 1);

  // End to end: one unknown expression refuses the whole bundle.
  const layers = upstreamLayers();
  layers.push({ id: "unknown", type: "symbol", source: "openmaptiles",
    "source-layer": "poi",
    layout: { "icon-image": ["image", ["get", "class"]] } });
  const fx = fixture({ layers, one: indexOf(upstreamNames, 1),
    two: indexOf(upstreamNames, 2) });
  const result = await verifyOfflineVectorDeviceFontStorageOnlySprite(
    plan, fx.resources, fx.entries, fx.session, fx.blobs, fx.style);
  assert.equal(result.storageOnlySpriteVerified, false);
  assert.equal(result.reason, "unknown-image-expression");
  assert.equal(result.scope, "storage-only-v1");
});
