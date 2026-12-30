import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { verifyOfflineVectorSprite } from "../experiments/offline-map/offline-map-vector-sprite.mjs";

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

// Two icons sharing an edge; touching is not overlapping.
const syntheticIndex = () => ({
  shelter: { width: 24, height: 24, x: 0, y: 0, pixelRatio: 2, sdf: true },
  hospital: { width: 24, height: 24, x: 24, y: 0, pixelRatio: 1 },
});

// Deterministic synthetic resources; no real map resource is used.
const fixture = ({ style = syntheticStyle(), spriteBytes } = {}) => {
  const blobs = [
    ...plan.tiles.map((tile, i) => ({
      kind: "tile", id: `${tile.z}/${tile.x}/${tile.y}`,
      bytes: payload(i + 1, 64 + i),
    })),
    { kind: "style", id: "style:synthetic",
      bytes: encoder.encode(JSON.stringify(style)) },
    { kind: "sprite", id: "sprite:synthetic",
      bytes: spriteBytes ?? encoder.encode(JSON.stringify(syntheticIndex())) },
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

test("offline vector sprite: a bounded index with touching icons verifies", async () => {
  const { blobs, entries, session, total } = fixture();
  const verified = await verifyOfflineVectorSprite(
    JSON.parse(JSON.stringify(plan)), entries, session, [...blobs].reverse());
  assert.equal(verified.ledgerVerified, true);
  assert.equal(verified.bytesVerified, true);
  assert.equal(verified.styleVerified, true);
  assert.equal(verified.spriteVerified, true);
  assert.equal(verified.inventoryVerified, false);
  assert.equal(verified.renderingVerified, false);
  assert.equal(verified.reason, null);
  assert.equal(verified.spriteId, "sprite:synthetic");
  assert.equal(verified.iconCount, 2);
  assert.equal(verified.sheetWidth, 48);
  assert.equal(verified.sheetHeight, 24);
  assert.equal(verified.totalBytes, total);
  assert.ok(Object.isFrozen(verified));
});

test("offline vector sprite: digest-consistent non-index bytes fail closed", async () => {
  // Counterexample for the success line: break exactly the
  // sprite-index condition, keeping ledger and digests
  // consistent, as an HTML error page saved as the sprite
  // would. It must not report success.
  const html = fixture({
    spriteBytes: encoder.encode("<html><body>not found</body></html>"),
  });
  const htmlResult = await verifyOfflineVectorSprite(
    plan, html.entries, html.session, html.blobs);
  assert.equal(htmlResult.bytesVerified, true);
  assert.equal(htmlResult.styleVerified, true);
  assert.equal(htmlResult.spriteVerified, false);
  assert.equal(htmlResult.reason, "invalid-sprite-json");

  const empty = fixture({ spriteBytes: encoder.encode("{}") });
  const emptyResult = await verifyOfflineVectorSprite(
    plan, empty.entries, empty.session, empty.blobs);
  assert.equal(emptyResult.spriteVerified, false);
  assert.equal(emptyResult.reason, "invalid-sprite-index");
});

test("offline vector sprite: overlapping or malformed icons fail closed", async () => {
  const overlap = syntheticIndex();
  overlap.hospital.x = 12;
  const overlapFixture = fixture({
    spriteBytes: encoder.encode(JSON.stringify(overlap)),
  });
  const overlapResult = await verifyOfflineVectorSprite(
    plan, overlapFixture.entries, overlapFixture.session, overlapFixture.blobs);
  assert.equal(overlapResult.spriteVerified, false);
  assert.equal(overlapResult.reason, "sprite-icon-overlap");

  for (const mutate of [
    index => { index.shelter.width = 0; },
    index => { index.shelter.x = -1; },
    index => { index.shelter.pixelRatio = 3; },
    index => { delete index.shelter.pixelRatio; },
    index => { index.shelter.sdf = "yes"; },
    index => { index.shelter.url = "https://example.invalid/icon.png"; },
    index => { delete index.shelter.height; },
  ]) {
    const index = syntheticIndex();
    mutate(index);
    const { blobs, entries, session } = fixture({
      spriteBytes: encoder.encode(JSON.stringify(index)),
    });
    const result = await verifyOfflineVectorSprite(plan, entries, session, blobs);
    assert.equal(result.spriteVerified, false);
    assert.equal(result.reason, "invalid-sprite-icon");
  }
});

test("offline vector sprite: an unverified style never verifies the sprite", async () => {
  const style = syntheticStyle();
  style.sprite = "https://example.invalid/sprite";
  const { blobs, entries, session } = fixture({ style });
  const result = await verifyOfflineVectorSprite(plan, entries, session, blobs);
  assert.equal(result.bytesVerified, true);
  assert.equal(result.styleVerified, false);
  assert.equal(result.spriteVerified, false);
  assert.equal(result.reason, "external-reference");
  assert.equal(result.spriteId, null);
});

test("offline vector sprite: duplicate names and noncanonical fixture JSON fail closed", async () => {
  const icon = JSON.stringify(syntheticIndex().shelter);
  const valid = JSON.stringify(syntheticIndex());
  for (const text of [
    `{"shelter":${icon},"shelter":${icon}}`,
    `{"shelter":${icon},"shelte\\u0072":${icon}}`,
    '{"shelter":{"width":0,"width":24,"height":24,"x":0,"y":0,"pixelRatio":2}}',
    '{"shelter":{"width":0,"widt\\u0068":24,"height":24,"x":0,"y":0,"pixelRatio":2}}',
    JSON.stringify(syntheticIndex(), null, 2),
    "\ufeff" + valid,
  ]) {
    const { blobs, entries, session } = fixture({ spriteBytes: encoder.encode(text) });
    const result = await verifyOfflineVectorSprite(plan, entries, session, blobs);
    assert.equal(result.bytesVerified, true);
    assert.equal(result.styleVerified, true);
    assert.equal(result.spriteVerified, false);
    assert.equal(result.reason, "invalid-sprite-json");
    assert.equal(result.spriteId, "sprite:synthetic");
  }
});

test("offline vector sprite: unverified input ids are never echoed", async () => {
  const { blobs, entries, session } = fixture();
  const callerId = "sprite:caller-private-value";
  blobs.find(blob => blob.kind === "sprite").id = callerId;
  entries.find(entry => entry.kind === "sprite").id = callerId;
  const result = await verifyOfflineVectorSprite(plan, entries, session, blobs);
  assert.equal(result.styleVerified, false);
  assert.equal(result.spriteVerified, false);
  assert.equal(result.spriteId, null);
  assert.ok(!JSON.stringify(result).includes(callerId));
});

test("offline vector sprite: caller mutation after the call cannot swap bytes", async () => {
  const { blobs, entries, session } = fixture();
  const spriteBlob = blobs.find(blob => blob.kind === "sprite");
  const pending = verifyOfflineVectorSprite(plan, entries, session, blobs);
  // Corrupt the caller's copy synchronously, before any await
  // inside the gate can complete; the snapshot must be immune.
  spriteBlob.bytes.fill(0x21);
  const result = await pending;
  assert.equal(result.spriteVerified, true);
  assert.equal(result.iconCount, 2);
});

test("offline vector sprite: style icon references must exist in the index", async () => {
  const withIcon = iconImage => {
    const style = syntheticStyle();
    style.layers.push({
      id: "poi-icons", type: "symbol", source: "synthetic",
      layout: { "icon-image": iconImage },
    });
    return fixture({ style });
  };

  // A requested icon that the index contains still verifies,
  // and duplicate references count once.
  const presentStyle = syntheticStyle();
  for (const id of ["poi-icons", "poi-icons-2"]) {
    presentStyle.layers.push({
      id, type: "symbol", source: "synthetic",
      layout: { "icon-image": "shelter" },
    });
  }
  const present = fixture({ style: presentStyle });
  const presentResult = await verifyOfflineVectorSprite(
    plan, present.entries, present.session, present.blobs);
  assert.equal(presentResult.spriteVerified, true);
  assert.equal(presentResult.iconReferenceCount, 1);
  assert.equal(presentResult.missingIconCount, 0);
  assert.equal(presentResult.unhandledIconReferenceCount, 0);

  // Counterexample: break exactly the icon-coverage condition.
  // Ledger, digests, style and index are all consistent, but
  // the layer requests an icon the index does not contain, so
  // it must not report success.
  const missing = withIcon("school");
  const missingResult = await verifyOfflineVectorSprite(
    plan, missing.entries, missing.session, missing.blobs);
  assert.equal(missingResult.styleVerified, true);
  assert.equal(missingResult.spriteVerified, false);
  assert.equal(missingResult.reason, "missing-sprite-icon");
  assert.equal(missingResult.iconReferenceCount, 1);
  assert.equal(missingResult.missingIconCount, 1);

  // Template and expression icon names cannot be enumerated
  // here, so they fail closed as unhandled.
  for (const iconImage of ["{icon}", ["get", "icon"], 42]) {
    const unhandled = withIcon(iconImage);
    const unhandledResult = await verifyOfflineVectorSprite(
      plan, unhandled.entries, unhandled.session, unhandled.blobs);
    assert.equal(unhandledResult.spriteVerified, false);
    assert.equal(unhandledResult.reason, "unhandled-icon-reference");
    assert.equal(unhandledResult.unhandledIconReferenceCount, 1);
  }

  // The style-spec default "" means no icon and still verifies
  // exactly as a style without icon-image did before.
  const empty = withIcon("");
  const emptyResult = await verifyOfflineVectorSprite(
    plan, empty.entries, empty.session, empty.blobs);
  assert.equal(emptyResult.spriteVerified, true);
  assert.equal(emptyResult.iconReferenceCount, 0);
  assert.equal(emptyResult.missingIconCount, 0);
});


test("offline vector sprite: present malformed layout is not no-icon evidence", async () => {
  const withExtra = extra => {
    const style = syntheticStyle();
    style.layers.push({ id: "extra-symbol", type: "symbol", source: "synthetic", ...extra });
    return fixture({ style });
  };
  for (const layout of [null, [], "malformed"]) {
    const candidate = withExtra({ layout });
    const checked = await verifyOfflineVectorSprite(
      plan, candidate.entries, candidate.session, candidate.blobs);
    assert.equal(checked.styleVerified, true);
    assert.equal(checked.spriteVerified, false);
    assert.equal(checked.reason, "unhandled-icon-reference");
    assert.equal(checked.unhandledIconReferenceCount, 1);
  }
  for (const extra of [{}, { layout: {} }, { layout: { "icon-image": "" } }]) {
    const candidate = withExtra(extra);
    const checked = await verifyOfflineVectorSprite(
      plan, candidate.entries, candidate.session, candidate.blobs);
    assert.equal(checked.styleVerified, true);
    assert.equal(checked.spriteVerified, true);
    assert.equal(checked.iconReferenceCount, 0);
    assert.equal(checked.unhandledIconReferenceCount, 0);
  }
});

test("offline vector sprite: sheet companions verify, strangers do not", async () => {
  const withCompanions = fixture();
  for (const suffix of [".png", "@2x.json", "@2x.png"]) {
    const bytes = payload(90 + suffix.length, 40);
    withCompanions.blobs.push({
      kind: "sprite", id: `sprite:synthetic${suffix}`, bytes,
    });
    withCompanions.entries.push({
      kind: "sprite", id: `sprite:synthetic${suffix}`,
      byteCount: bytes.byteLength, sha256: sha256(bytes),
    });
    withCompanions.session.receivedBytes += bytes.byteLength;
  }
  const verified = await verifyOfflineVectorSprite(
    JSON.parse(JSON.stringify(plan)),
    withCompanions.entries, withCompanions.session,
    withCompanions.blobs);
  assert.equal(verified.spriteVerified, true);
  assert.equal(verified.spriteCompanionCount, 3);
  assert.equal(verified.spriteId, "sprite:synthetic");

  // Counterexample: an unrelated extra sprite entry is not a
  // sheet companion and must not verify.
  const stranger = fixture();
  const bytes = payload(7, 40);
  stranger.blobs.push({ kind: "sprite", id: "sprite:other", bytes });
  stranger.entries.push({
    kind: "sprite", id: "sprite:other",
    byteCount: bytes.byteLength, sha256: sha256(bytes),
  });
  stranger.session.receivedBytes += bytes.byteLength;
  const refused = await verifyOfflineVectorSprite(
    JSON.parse(JSON.stringify(plan)),
    stranger.entries, stranger.session, stranger.blobs);
  assert.equal(refused.spriteVerified, false);
  assert.equal(refused.reason, "invalid-sprite-count");
});
