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

// F5/F7: a local fixture modeled on known upstream-style
// image-reference shapes (14 icon-image: literal 3, match 3,
// to-string 1, concat 3, step 4; plus 2 fill-pattern
// literals); it is not claimed identical to any real provider
// style. No provider communication. The match selector and
// its selected branch both read "subclass", so the branch
// labels florist/furniture are finitely determined required
// names, while the ["get", "class"] fallback stays dynamic.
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
  "wetland_bg_11", "pedestrian_polygon", "florist", "furniture"];
// Classify a single icon-image value in isolation.
const classifyValue = value =>
  classifyOfflineVectorStorageOnlyImageReferences(
    { layers: [{ id: "x", type: "symbol",
      layout: { "icon-image": value } }] });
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
  assert.equal(classified.staticImageNameCount, 7);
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
  assert.equal(result.iconCount, 7);
  assert.equal(result.iconReferenceCount, 14);
  assert.equal(result.staticIconReferenceCount, 7);
  assert.equal(result.dynamicIconReferenceCount, 7);
  assert.equal(result.patternReferenceCount, 2);
  assert.equal(result.staticImageNameCount, 7);

  // The same bundle under the strict gate still fails closed.
  const strict = await verifyOfflineVectorDeviceFontSprite(
    plan, fx.resources, fx.entries, fx.session, fx.blobs, fx.style);
  assertUnverified(strict, "unhandled-icon-reference");
  assert.equal(strict.unhandledIconReferenceCount, 11);
});

test("storage-only sprite: every required name must exist in both indexes", async () => {
  // Missing-name negatives for every required-name category:
  // determined match labels (florist/furniture), known static
  // names (arrow/airport_11/circle_11_black, the last a step
  // output), pattern names, and -- in a dedicated fixture --
  // a match branch output, a match fallback, and a step
  // branch output. Each name missing from both indexes is
  // missing-sprite-icon; missing from one side only, the
  // indexes disagree first (sprite-index-mismatch).
  const dedicatedLayers = () => [
    { id: "background", type: "background" },
    { id: "label", type: "symbol", source: "openmaptiles",
      "source-layer": "place",
      layout: { "text-field": "{name:ja}",
        "text-font": ["Noto Sans Regular"] } },
    { id: "branch", type: "symbol", source: "openmaptiles",
      "source-layer": "poi",
      layout: { "icon-image": ["match", ["get", "subclass"],
        "museum", "match_branch_name", "match_fallback_name"] } },
    { id: "stepped", type: "symbol", source: "openmaptiles",
      "source-layer": "place",
      layout: { "icon-image": ["step", ["zoom"],
        "step_low_name", 10, "step_high_name"] } },
  ];
  const dedicatedNames = ["match_branch_name", "match_fallback_name",
    "step_low_name", "step_high_name"];
  const tables = [
    { layers: upstreamLayers, names: upstreamNames },
    { layers: dedicatedLayers, names: dedicatedNames },
  ];
  for (const { layers, names } of tables) {
    for (const missing of names) {
      const without = names.filter(name => name !== missing);
      const both = fixture({ layers: layers(),
        one: indexOf(without, 1), two: indexOf(without, 2) });
      const bothResult =
        await verifyOfflineVectorDeviceFontStorageOnlySprite(
          plan, both.resources, both.entries, both.session,
          both.blobs, both.style);
      assert.equal(bothResult.storageOnlySpriteVerified, false, missing);
      assert.equal(bothResult.spriteVerified, false, missing);
      assert.equal(bothResult.reason, "missing-sprite-icon", missing);
      assert.equal(bothResult.missingIconCount, 1, missing);
      assert.equal(bothResult.iconReferenceCoverageVerified, false,
        missing);
      assert.equal(bothResult.renderingVerified, false, missing);

      for (const side of ["one", "two"]) {
        const oneSided = fixture({ layers: layers(),
          one: indexOf(side === "one" ? without : names, 1),
          two: indexOf(side === "two" ? without : names, 2) });
        const oneResult =
          await verifyOfflineVectorDeviceFontStorageOnlySprite(
            plan, oneSided.resources, oneSided.entries,
            oneSided.session, oneSided.blobs, oneSided.style);
        assert.equal(oneResult.storageOnlySpriteVerified, false,
          `${missing} ${side}`);
        assert.equal(oneResult.spriteVerified, false,
          `${missing} ${side}`);
        assert.equal(oneResult.reason, "sprite-index-mismatch",
          `${missing} ${side}`);
      }
    }
  }
  // A finite match whose outputs are all static verifies, and
  // its dynamic count does not grow.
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

test("storage-only classification: determined match labels (F7)", () => {
  const namesOf = classified => [...classified.staticNames].sort();
  // Same-getter selected branch + unknown fallback: the labels
  // are required names, the reference stays dynamic.
  let classified = classifyValue(["match", ["get", "subclass"],
    ["florist", "furniture"], ["get", "subclass"], ["get", "class"]]);
  assert.equal(classified.classified, true, classified.reason);
  assert.equal(classified.dynamicIconReferenceCount, 1);
  assert.equal(classified.staticIconReferenceCount, 0);
  assert.deepEqual(namesOf(classified), ["florist", "furniture"]);

  // Same-getter branch + static fallback: fully enumerated.
  classified = classifyValue(["match", ["get", "subclass"],
    ["florist", "furniture"], ["get", "subclass"], "fallback_name"]);
  assert.equal(classified.classified, true, classified.reason);
  assert.equal(classified.staticIconReferenceCount, 1);
  assert.equal(classified.dynamicIconReferenceCount, 0);
  assert.deepEqual(namesOf(classified),
    ["fallback_name", "florist", "furniture"]);

  // A scalar determined label works the same way.
  classified = classifyValue(["match", ["get", "subclass"],
    "florist", ["get", "subclass"], "fallback_name"]);
  assert.equal(classified.classified, true, classified.reason);
  assert.deepEqual(namesOf(classified), ["fallback_name", "florist"]);

  // Different-getter branch: its label is not a required name.
  classified = classifyValue(["match", ["get", "subclass"],
    ["florist", "furniture"], ["get", "class"], "fallback_name"]);
  assert.equal(classified.classified, true, classified.reason);
  assert.equal(classified.dynamicIconReferenceCount, 1);
  assert.deepEqual(namesOf(classified), ["fallback_name"]);

  // A same-getter fallback is not determined: it runs exactly
  // when no label matched, so no label becomes a name.
  classified = classifyValue(["match", ["get", "subclass"],
    "museum", "museum_name", ["get", "subclass"]]);
  assert.equal(classified.classified, true, classified.reason);
  assert.equal(classified.dynamicIconReferenceCount, 1);
  assert.deepEqual(namesOf(classified), ["museum_name"]);

  // to-string of the same getter is not the bare getter.
  classified = classifyValue(["match", ["get", "subclass"],
    ["florist", "furniture"],
    ["to-string", ["get", "subclass"]], "fallback_name"]);
  assert.equal(classified.classified, true, classified.reason);
  assert.equal(classified.dynamicIconReferenceCount, 1);
  assert.deepEqual(namesOf(classified), ["fallback_name"]);

  // "" is an accepted determined label but names no image.
  classified = classifyValue(["match", ["get", "subclass"],
    ["", "florist"], ["get", "subclass"], "fallback_name"]);
  assert.equal(classified.classified, true, classified.reason);
  assert.equal(classified.staticIconReferenceCount, 1);
  assert.deepEqual(namesOf(classified), ["fallback_name", "florist"]);
  classified = classifyValue(["match", ["get", "subclass"],
    "", ["get", "subclass"], "fallback_name"]);
  assert.equal(classified.classified, true, classified.reason);
  assert.deepEqual(namesOf(classified), ["fallback_name"]);

  // A numeric label on a same-getter branch is invalid, as is
  // a determined label that is not a valid image name.
  for (const value of [
    ["match", ["get", "level"], 1, ["get", "level"], "fallback_name"],
    ["match", ["get", "level"], [1, 2], ["get", "level"], ""],
    ["match", ["get", "subclass"], "icons/florist",
      ["get", "subclass"], "fallback_name"],
    ["match", ["get", "subclass"], ["florist", "{class}"],
      ["get", "subclass"], "fallback_name"],
    ["match", ["get", "subclass"], "https:florist",
      ["get", "subclass"], "fallback_name"],
  ]) {
    const rejected = classifyValue(value);
    assert.equal(rejected.classified, false, JSON.stringify(value));
    assert.equal(rejected.reason, "invalid-image-reference");
  }
  // Numeric labels stay valid when no branch is determined.
  classified = classifyValue(["match", ["get", "level"],
    1, "level_one", 2, "level_two", "fallback_name"]);
  assert.equal(classified.classified, true, classified.reason);
  assert.equal(classified.staticIconReferenceCount, 1);
  assert.deepEqual(namesOf(classified),
    ["fallback_name", "level_one", "level_two"]);
});

test("storage-only classification: label homogeneity, duplicates, arity", () => {
  const badValues = [
    // Type mixing across branches, within an array label, and
    // between an array label and a scalar label.
    ["match", ["get", "c"], "a", "arrow", 1, "dot", ""],
    ["match", ["get", "c"], ["a", 1], "arrow", ""],
    ["match", ["get", "c"], ["a", "b"], "arrow", 1, "dot", ""],
    ["match", ["get", "c"], 1, "arrow", "b", "dot", ""],
    // Duplicates within an array, across branches, and between
    // an array label and a scalar label.
    ["match", ["get", "c"], ["a", "a"], "arrow", ""],
    ["match", ["get", "c"], "a", "arrow", "a", "dot", ""],
    ["match", ["get", "c"], ["a", "b"], "arrow", "b", "dot", ""],
    ["match", ["get", "c"], [1, 2], "arrow", 2, "dot", ""],
    // Arity: no fallback, label without output, empty label
    // array, step without output / with a dangling stop.
    ["match", ["get", "c"], "a", "arrow"],
    ["match", ["get", "c"], "arrow"],
    ["match", ["get", "c"]],
    ["match", ["get", "c"], [], "arrow", ""],
    ["step", ["zoom"]],
    ["step", ["zoom"], "arrow"], // no stop/output pair
    ["step", ["zoom"], "arrow", 10],
    ["concat"],
    ["get", "c", "extra"],
    ["to-string", ["get", "c"], "extra"],
    // Non-string/number and non-finite labels.
    ["match", ["get", "c"], true, "arrow", ""],
    ["match", ["get", "c"], null, "arrow", ""],
    ["match", ["get", "c"], ["a", {}], "arrow", ""],
    ["match", ["get", "c"], Number.NaN, "arrow", ""],
    ["match", ["get", "c"], Infinity, "arrow", ""],
  ];
  for (const value of badValues) {
    const classified = classifyValue(value);
    assert.equal(classified.classified, false, JSON.stringify(value));
    assert.equal(classified.reason, "invalid-image-reference",
      JSON.stringify(value));
  }
});

test("storage-only classification: branch and label bounds at 32/33", () => {
  // Match outputs (branches + fallback): 32 accepted, 33 refused.
  const matchOutputs = count => ["match", ["get", "c"],
    ...Array.from({ length: count - 1 }, (_, i) => [`l${i}`, "arrow"])
      .flat(), "arrow"];
  assert.equal(classifyValue(matchOutputs(32)).classified, true);
  let rejected = classifyValue(matchOutputs(33));
  assert.equal(rejected.classified, false);
  assert.equal(rejected.reason, "image-reference-too-complex");

  // Step outputs: 32 accepted, 33 refused.
  const stepOutputs = count => ["step", ["zoom"], "arrow",
    ...Array.from({ length: count - 1 }, (_, i) => [i + 1, "arrow"])
      .flat()];
  assert.equal(classifyValue(
    ["step", ["zoom"], "arrow", 10, "dot"]).classified, true);
  assert.equal(classifyValue(stepOutputs(32)).classified, true);
  rejected = classifyValue(stepOutputs(33));
  assert.equal(rejected.classified, false);
  assert.equal(rejected.reason, "image-reference-too-complex");

  // Labels in one array: 32 accepted, 33 refused.
  const labelArray = count => ["match", ["get", "c"],
    Array.from({ length: count }, (_, i) => `label_${i}`),
    "arrow", "fallback_name"];
  assert.equal(classifyValue(labelArray(32)).classified, true);
  rejected = classifyValue(labelArray(33));
  assert.equal(rejected.classified, false);
  assert.equal(rejected.reason, "image-reference-too-complex");

  // Cumulative labels across nesting: 16 + 16 accepted,
  // 17 + 16 refused, and sibling nested matches accumulate
  // with their outer labels too.
  const nestedLabels = (outer, inner) => ["match", ["get", "c"],
    Array.from({ length: outer }, (_, i) => `outer_${i}`),
    labelArray(inner), "fallback_name"];
  assert.equal(classifyValue(nestedLabels(16, 16)).classified, true);
  rejected = classifyValue(nestedLabels(17, 16));
  assert.equal(rejected.classified, false);
  assert.equal(rejected.reason, "image-reference-too-complex");
  rejected = classifyValue(["match", ["get", "c"],
    "a", labelArray(17), "b", labelArray(17), "fallback_name"]);
  assert.equal(rejected.classified, false);
  assert.equal(rejected.reason, "image-reference-too-complex");

  // Cumulative branches across nesting: a determined branch
  // still counts, so 31 outer outputs plus a nested match
  // output pair exceeds the branch budget.
  const outer31 = ["match", ["get", "subclass"],
    ["florist", "furniture"], ["get", "subclass"],
    ...Array.from({ length: 29 }, (_, i) => [`l${i}`, "arrow"]).flat(),
    ["match", ["get", "c"], "a", "arrow", "fallback_name"]];
  rejected = classifyValue(outer31);
  assert.equal(rejected.classified, false);
  assert.equal(rejected.reason, "image-reference-too-complex");
});

test("storage-only classification: dynamic concat fragments (F7)", () => {
  const get = property => ["get", property];
  // The two known dynamic forms, bare-get and to-string alike.
  for (const value of [
    ["concat", "road_", get("ref_length")],
    ["concat", "a_", get("ref_length")],
    ["concat", "road-shield_", ["to-string", get("ref_length")]],
    ["concat", get("network"), "_", get("ref_length")],
    ["concat", ["to-string", get("network")], "_",
      ["to-string", get("ref_length")]],
  ]) {
    const classified = classifyValue(value);
    assert.equal(classified.classified, true, JSON.stringify(value));
    assert.equal(classified.dynamicIconReferenceCount, 1);
    assert.deepEqual([...classified.staticNames], []);
  }
  // All-string concat is unchanged: fragmented static names.
  let classified = classifyValue(["concat", "ar", "row"]);
  assert.equal(classified.classified, true, classified.reason);
  assert.equal(classified.staticIconReferenceCount, 1);
  assert.deepEqual([...classified.staticNames], ["arrow"]);
  classified = classifyValue(["concat", "road", "_11"]);
  assert.equal(classified.classified, true, classified.reason);
  assert.deepEqual([...classified.staticNames], ["road_11"]);

  // Every other dynamic fragment form is refused: scheme-,
  // path-, and control-constructible fragments, a bare word
  // without the trailing underscore, empty/multiple fragments,
  // and suffix forms.
  const badValues = [
    ["concat", ":", get("c")],
    ["concat", "..", get("c")],
    ["concat", "%2e%2e%2f", get("c")],
    ["concat", "https", get("c")],
    ["concat", "https:", get("c")],
    ["concat", "https://", get("c")],
    ["concat", "road", get("ref_length")],
    ["concat", "", get("c")],
    ["concat", "road_", "extra_", get("c")],
    ["concat", "road_", get("c"), "_11"],
    ["concat", get("c"), "_11"],
    ["concat", get("c"), "_"],
    ["concat", get("a"), get("b")],
    ["concat", get("a"), "__", get("b")],
    ["concat", get("a"), "-", get("b")],
    ["concat", get("a"), "_", "suffix"],
    ["concat", "_", get("a"), get("b")],
    ["concat", "1road_", get("c")],
    ["concat", "road__", get("c")],
    ["concat", "road_name_", get("c")],
    ["concat", "icons/road_", get("c")],
    ["concat", get("c")],
    ["concat", "road_", 42],
    ["concat", "road_", ["match", get("c"), "a", "b", "c"]],
  ];
  for (const value of badValues) {
    const rejected = classifyValue(value);
    assert.equal(rejected.classified, false, JSON.stringify(value));
    assert.equal(rejected.reason, "invalid-image-reference",
      JSON.stringify(value));
  }
});

test("storage-only classification: unknown/dynamic mixtures fail or stay unverified", () => {
  // A mixture of determined, static, and dynamic outputs in
  // one match: names are required, the reference is dynamic.
  const mixed = classifyValue(["match", ["get", "subclass"],
    ["florist", "furniture"], ["get", "subclass"],
    "museum", "museum_name",
    "transit", ["get", "class"],
    "fallback_name"]);
  assert.equal(mixed.classified, true, mixed.reason);
  assert.equal(mixed.dynamicIconReferenceCount, 1);
  assert.deepEqual([...mixed.staticNames].sort(),
    ["fallback_name", "florist", "furniture", "museum_name"]);

  // Across layers, static, determined, dynamic, and pattern
  // references count separately; an unknown shape anywhere
  // refuses the whole classification.
  const layers = [
    { id: "static", type: "symbol",
      layout: { "icon-image": "arrow" } },
    { id: "determined", type: "symbol",
      layout: { "icon-image": ["match", ["get", "subclass"],
        ["florist", "furniture"], ["get", "subclass"],
        ["get", "class"]] } },
    { id: "dynamic", type: "symbol",
      layout: { "icon-image": ["concat", "road_",
        ["get", "ref_length"]] } },
    { id: "pattern", type: "fill",
      paint: { "fill-pattern": "wetland_bg_11" } },
  ];
  const classified = classifyOfflineVectorStorageOnlyImageReferences(
    { layers });
  assert.equal(classified.classified, true, classified.reason);
  assert.equal(classified.iconReferenceCount, 3);
  assert.equal(classified.staticIconReferenceCount, 1);
  assert.equal(classified.dynamicIconReferenceCount, 2);
  assert.equal(classified.patternReferenceCount, 1);
  assert.deepEqual([...classified.staticNames].sort(),
    ["arrow", "florist", "furniture", "wetland_bg_11"]);

  const withUnknown = classifyOfflineVectorStorageOnlyImageReferences(
    { layers: [...layers,
      { id: "unknown", type: "symbol",
        layout: { "icon-image": ["image", ["get", "class"]] } }] });
  assert.equal(withUnknown.classified, false);
  assert.equal(withUnknown.reason, "unknown-image-expression");
});

test("storage-only classification: untrusted objects are snapshotted (F7-1)", () => {
  // The exported classifier is a strict untrusted-input
  // boundary: accessor, sparse, extra-property, and
  // custom-iterator inputs are rejected from descriptors
  // alone, without invoking any getter or iterator, so a
  // flipping accessor cannot make the match selector and a
  // branch output read different properties.
  const classify = classifyOfflineVectorStorageOnlyImageReferences;
  const flippingGet = counter => {
    const get = ["get"];
    Object.defineProperty(get, "1", { enumerable: true,
      get() {
        counter.calls += 1;
        return counter.calls === 1 ? "subclass" : "class";
      } });
    return get;
  };
  const selectorCounter = { calls: 0 };
  const outputCounter = { calls: 0 };
  let classified = classifyValue(["match",
    flippingGet(selectorCounter),
    ["florist", "furniture"], flippingGet(outputCounter),
    "fallback_name"]);
  assert.equal(classified.classified, false);
  assert.equal(classified.reason, "invalid-image-reference");
  assert.equal(selectorCounter.calls, 0);
  assert.equal(outputCounter.calls, 0);

  // An infinite custom iterator is never consumed, on a
  // label array, an expression array, or the layers array.
  const withInfiniteIterator = (array, counter) => {
    Object.defineProperty(array, Symbol.iterator, {
      value: function* () {
        counter.calls += 1;
        while (true) yield "florist";
      },
    });
    return array;
  };
  const labelCounter = { calls: 0 };
  classified = classifyValue(["match", ["get", "subclass"],
    withInfiniteIterator(["florist", "furniture"], labelCounter),
    ["get", "subclass"], "fallback_name"]);
  assert.equal(classified.classified, false);
  assert.equal(classified.reason, "invalid-image-reference");
  assert.equal(labelCounter.calls, 0);

  const expressionCounter = { calls: 0 };
  classified = classifyValue(
    withInfiniteIterator(["get", "class"], expressionCounter));
  assert.equal(classified.classified, false);
  assert.equal(classified.reason, "invalid-image-reference");
  assert.equal(expressionCounter.calls, 0);

  const layersCounter = { calls: 0 };
  classified = classify({ layers: withInfiniteIterator(
    [{ id: "x", type: "symbol", layout: { "icon-image": "arrow" } }],
    layersCounter) });
  assert.equal(classified.classified, false);
  assert.equal(classified.reason, "invalid-image-reference");
  assert.equal(layersCounter.calls, 0);

  // Accessors on the style's layers, a layer's layout, and
  // the icon-image itself are rejected uninvoked.
  for (const makeStyle of [
    counter => {
      const style = {};
      Object.defineProperty(style, "layers", { enumerable: true,
        get() { counter.calls += 1; return []; } });
      return style;
    },
    counter => {
      const layer = { id: "x", type: "symbol" };
      Object.defineProperty(layer, "layout", { enumerable: true,
        get() {
          counter.calls += 1;
          return { "icon-image": "arrow" };
        } });
      return { layers: [layer] };
    },
    counter => {
      const layout = {};
      Object.defineProperty(layout, "icon-image", { enumerable: true,
        get() { counter.calls += 1; return "arrow"; } });
      return { layers: [{ id: "x", type: "symbol", layout }] };
    },
  ]) {
    const counter = { calls: 0 };
    classified = classify(makeStyle(counter));
    assert.equal(classified.classified, false);
    assert.equal(classified.reason, "invalid-image-reference");
    assert.equal(counter.calls, 0);
  }

  // Sparse expression, label, and layers arrays, and an
  // expression array with an extra property, are rejected.
  const sparseExpression = new Array(2);
  sparseExpression[0] = "get";
  const sparseLabel = new Array(2);
  sparseLabel[0] = "florist";
  const extraProperty = ["get", "class"];
  extraProperty.extra = true;
  for (const value of [
    sparseExpression,
    ["match", ["get", "subclass"], sparseLabel,
      ["get", "subclass"], "fallback_name"],
    extraProperty,
  ]) {
    classified = classifyValue(value);
    assert.equal(classified.classified, false);
    assert.equal(classified.reason, "invalid-image-reference");
  }
  classified = classify({ layers: new Array(1) });
  assert.equal(classified.classified, false);
  assert.equal(classified.reason, "invalid-image-reference");

  // The dynamic concat literal prefix is bounded by
  // maxFragmentChars (64): 64 accepted, 65 refused.
  classified = classifyValue(
    ["concat", `${"a".repeat(63)}_`, ["get", "ref_length"]]);
  assert.equal(classified.classified, true, classified.reason);
  assert.equal(classified.dynamicIconReferenceCount, 1);
  classified = classifyValue(
    ["concat", `${"a".repeat(64)}_`, ["get", "ref_length"]]);
  assert.equal(classified.classified, false);
  assert.equal(classified.reason, "invalid-image-reference");
});
