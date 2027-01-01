import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { OFFLINE_VECTOR_SPRITE_LIMITS }
  from "../experiments/offline-map/offline-map-vector-sprite.mjs";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { buildOfflineVectorDeviceFontResourceList }
  from "../experiments/offline-map/offline-map-vector-resources.mjs";
import { verifyOfflineVectorDeviceFontSprite }
  from "../experiments/offline-map/offline-map-vector-device-font-sprite.mjs";

const host = "https://tiles.openfreemap.org";
const encoder = new TextEncoder();
const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000,
  minZoom: 12, maxZoom: 14,
});
const encode = value => encoder.encode(JSON.stringify(value));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function styleBytes(iconImage = "shield") {
  return encode({
    version: 8,
    sources: { openmaptiles: { type: "vector", url: `${host}/planet`, minzoom: 0, maxzoom: 14 } },
    sprite: `${host}/sprites/ofm_f384/ofm`,
    glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
    layers: [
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

function fixture({ iconImage = "shield", one = index1x, two = index2x } = {}) {
  const style = styleBytes(iconImage);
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
