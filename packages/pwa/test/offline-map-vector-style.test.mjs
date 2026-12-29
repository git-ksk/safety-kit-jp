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
    synthetic: { type: "vector", tiles: ["{z}/{x}/{y}"],
      attribution: "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors" },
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
const fixture = (style = syntheticStyle(), {
  spriteId = "sprite:synthetic", glyphId = "glyph:synthetic/Noto Sans JP/0-255",
} = {}) => {
  const blobs = [
    ...plan.tiles.map((tile, i) => ({
      kind: "tile", id: `${tile.z}/${tile.x}/${tile.y}`,
      bytes: payload(i + 1, 64 + i),
    })),
    { kind: "style", id: "style:synthetic",
      bytes: encoder.encode(JSON.stringify(style)) },
    { kind: "sprite", id: spriteId, bytes: payload(202, 128) },
    { kind: "glyph", id: glyphId,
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
  assert.equal(verified.attributionVerified, true);
  assert.equal(verified.attribution, "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors");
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

test("offline vector style: matching external ledger ids are not local references", async () => {
  for (const spriteId of ["https://example.invalid/sprite", "/assets/sprite",
    "//example.invalid/sprite", "assets/sprite", "sprite:../sprite"]) {
    const style = syntheticStyle();
    style.sprite = spriteId;
    const { blobs, entries, session } = fixture(style, { spriteId });
    const result = await verifyOfflineVectorStyle(plan, entries, session, blobs);
    assert.equal(result.bytesVerified, true, spriteId);
    assert.equal(result.styleVerified, false, spriteId);
  }
  for (const prefix of ["https://example.invalid/fonts/", "/fonts/",
    "fonts/", "glyph:/", "glyph:../fonts/"]) {
    const style = syntheticStyle();
    style.glyphs = prefix + "{fontstack}/{range}";
    const { blobs, entries, session } = fixture(style,
      { glyphId: prefix + "Noto Sans JP/0-255" });
    const result = await verifyOfflineVectorStyle(plan, entries, session, blobs);
    assert.equal(result.bytesVerified, true, prefix);
    assert.equal(result.styleVerified, false, prefix);
  }
});

test("offline vector style: literal or substring Japanese names do not count", async () => {
  for (const field of ["name:ja", "not-name:ja", "literal {name:ja}",
    ["literal", "name:ja"], ["get", "other-name:ja"],
    ["get", "name:ja", ["literal", {}]], ["coalesce", ["get", "name:ja"]]]) {
    const style = syntheticStyle();
    style.layers[2].layout["text-field"] = field;
    const { blobs, entries, session } = fixture(style);
    const result = await verifyOfflineVectorStyle(plan, entries, session, blobs);
    assert.equal(result.bytesVerified, true);
    assert.equal(result.styleVerified, false);
    assert.equal(result.reason, "missing-japanese-label");
  }
});

test("offline vector style: Japanese layer must have its own exact fontstack", async () => {
  const style = syntheticStyle();
  style.layers[2].layout["text-font"] = ["Other Font"];
  style.layers.push({
    id: "english-labels", type: "symbol", source: "synthetic",
    layout: { "text-field": ["get", "name:en"], "text-font": ["Noto Sans JP"] },
  });
  const unrelated = fixture(style);
  const result = await verifyOfflineVectorStyle(plan, unrelated.entries,
    unrelated.session, unrelated.blobs);
  assert.equal(result.bytesVerified, true);
  assert.equal(result.styleVerified, false);
  assert.equal(result.reason, "unresolved-reference");

  // A renderer requests the complete comma-joined ordered fontstack.
  style.layers[2].layout["text-font"] = ["Noto Sans JP", "Fallback"];
  const incomplete = fixture(style);
  const missing = await verifyOfflineVectorStyle(plan, incomplete.entries,
    incomplete.session, incomplete.blobs);
  assert.equal(missing.styleVerified, false);
  const complete = fixture(style,
    { glyphId: "glyph:synthetic/Noto Sans JP,Fallback/0-255" });
  const verified = await verifyOfflineVectorStyle(plan, complete.entries,
    complete.session, complete.blobs);
  assert.equal(verified.styleVerified, true);
  assert.equal(verified.inventoryVerified, false);
  assert.equal(verified.renderingVerified, false);
});

test("offline vector style: parse and digest use the same descriptor snapshot", async () => {
  const external = syntheticStyle();
  external.sprite = "https://bad.test";
  const actual = fixture(external);
  const benign = fixture();
  const index = actual.blobs.findIndex(blob => blob.kind === "style");
  assert.equal(actual.blobs[index].bytes.length, benign.blobs[index].bytes.length);
  let reads = 0;
  const deceptive = new Proxy(actual.blobs, {
    getOwnPropertyDescriptor(target, key) {
      const d = Reflect.getOwnPropertyDescriptor(target, key);
      if (key === String(index) && ++reads === 1) {
        return { ...d, value: benign.blobs[index] };
      }
      return d;
    },
  });
  const result = await verifyOfflineVectorStyle(plan, actual.entries,
    actual.session, deceptive);
  assert.equal(reads, 1);
  assert.equal(result.bytesVerified, false);
  assert.equal(result.styleVerified, false);
  assert.equal(result.reason, "digest-mismatch");
});

test("offline vector style: duplicate, extra or mismatched style rejected before copy", async () => {
  const { blobs, entries, session } = fixture();
  const style = blobs.find(blob => blob.kind === "style");
  // A duplicate style with an oversized view must not be copied.
  const duplicate = [...blobs, { ...style, bytes: new Uint8Array(2_000_001) }];
  const bad = await verifyOfflineVectorStyle(plan, entries, session, duplicate);
  assert.equal(bad.styleVerified, false);
  assert.equal(bad.reason, "invalid-style-count");
  const wrongId = blobs.map(blob => blob.kind === "style"
    ? { ...blob, id: "style:other" } : blob);
  const mismatch = await verifyOfflineVectorStyle(plan, entries, session, wrongId);
  assert.equal(mismatch.styleVerified, false);
  assert.equal(mismatch.reason, "invalid-style-blob");
  const oversized = blobs.map(blob => blob.kind === "style"
    ? { ...blob, bytes: new Uint8Array(2_000_001) } : blob);
  const oversizedEntries = oversized.map(blob => ({ kind: blob.kind, id: blob.id,
    byteCount: blob.bytes.length, sha256: sha256(blob.bytes) }));
  const cap = await verifyOfflineVectorStyle(plan, oversizedEntries, session, oversized);
  assert.equal(cap.styleVerified, false);
  assert.equal(cap.reason, "style-too-large");
});

test("offline vector style: provider attribution must name all three credits as plain text", async () => {
  // Counterexample for the success line: ledger and bytes stay
  // consistent, only the OpenStreetMap credit is dropped.
  const dropped = syntheticStyle();
  dropped.sources.synthetic.attribution =
    "© OpenFreeMap © OpenMapTiles";
  const droppedFixture = fixture(dropped);
  const droppedResult = await verifyOfflineVectorStyle(
    plan, droppedFixture.entries, droppedFixture.session,
    droppedFixture.blobs);
  assert.equal(droppedResult.bytesVerified, true);
  assert.equal(droppedResult.styleVerified, false);
  assert.equal(droppedResult.attributionVerified, false);
  assert.equal(droppedResult.attribution, null);
  assert.equal(droppedResult.reason, "missing-attribution");

  // No attribution at all is the same missing-credit failure,
  // never a silent pass.
  const absent = syntheticStyle();
  delete absent.sources.synthetic.attribution;
  const absentFixture = fixture(absent);
  const absentResult = await verifyOfflineVectorStyle(
    plan, absentFixture.entries, absentFixture.session,
    absentFixture.blobs);
  assert.equal(absentResult.styleVerified, false);
  assert.equal(absentResult.reason, "missing-attribution");

  // Markup naming all three credits is still rejected: the
  // supported subset is plain text a display layer can show
  // verbatim offline, not style-supplied HTML to interpret.
  const markup = syntheticStyle();
  markup.sources.synthetic.attribution =
    '<a href="https://example.invalid">© OpenFreeMap</a> ' +
    "© OpenMapTiles © OpenStreetMap contributors";
  const markupFixture = fixture(markup);
  const markupResult = await verifyOfflineVectorStyle(
    plan, markupFixture.entries, markupFixture.session,
    markupFixture.blobs);
  assert.equal(markupResult.bytesVerified, true);
  assert.equal(markupResult.styleVerified, false);
  assert.equal(markupResult.reason, "invalid-attribution");

  // A second source crediting a different line is outside the
  // one-credit-line subset, even when both name all three.
  const disagreeing = syntheticStyle();
  disagreeing.sources.other = {
    type: "vector", tiles: ["{z}/{x}/{y}"],
    attribution: "OpenFreeMap / OpenMapTiles / OpenStreetMap",
  };
  const disagreeingFixture = fixture(disagreeing);
  const disagreeingResult = await verifyOfflineVectorStyle(
    plan, disagreeingFixture.entries, disagreeingFixture.session,
    disagreeingFixture.blobs);
  assert.equal(disagreeingResult.styleVerified, false);
  assert.equal(disagreeingResult.reason, "invalid-attribution");
});
