import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { verifyOfflineVectorBytes } from "../experiments/offline-map/offline-map-vector-bytes.mjs";

const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
});
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
// Deterministic synthetic payloads; no real map resource is used.
const payload = (seed, length) =>
  Uint8Array.from({ length }, (_, i) => (seed + i * 31) % 256);
const fixture = () => {
  const blobs = [
    ...plan.tiles.map((tile, i) => ({
      kind: "tile", id: `${tile.z}/${tile.x}/${tile.y}`,
      bytes: payload(i + 1, 64 + i),
    })),
    { kind: "style", id: "style:synthetic", bytes: payload(201, 128) },
    { kind: "sprite", id: "sprite:synthetic", bytes: payload(202, 128) },
    { kind: "glyph", id: "glyph:synthetic/0-255", bytes: payload(203, 80) },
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

test("offline vector bytes: exact synthetic bytes verify, storage and rendering do not", async () => {
  const { blobs, entries, session, total } = fixture();
  const verified = await verifyOfflineVectorBytes(
    JSON.parse(JSON.stringify(plan)), entries, session, [...blobs].reverse());
  assert.equal(verified.ledgerVerified, true);
  assert.equal(verified.bytesVerified, true);
  assert.equal(verified.inventoryVerified, false);
  assert.equal(verified.renderingVerified, false);
  assert.equal(verified.reason, null);
  assert.equal(verified.missingCount, 0);
  assert.equal(verified.extraCount, 0);
  assert.equal(verified.duplicateCount, 0);
  assert.equal(verified.mismatchCount, 0);
  assert.equal(verified.totalBytes, total);
  assert.equal(Object.hasOwn(verified, "saved"), false);
  assert.equal(Object.hasOwn(verified, "covered"), false);
  assert.ok(Object.isFrozen(verified));
});

test("offline vector bytes: a same-length one-byte change never verifies", async () => {
  const { blobs, entries, session } = fixture();
  // Counterexample for the success line: break exactly the digest
  // condition, keeping kind, id, and byte length identical.
  const tampered = blobs.map(blob => blob.kind === "glyph"
    ? { ...blob, bytes: Uint8Array.from(blob.bytes, (b, i) => i === 0 ? b ^ 1 : b) }
    : blob);
  const result = await verifyOfflineVectorBytes(plan, entries, session, tampered);
  assert.equal(result.ledgerVerified, true);
  assert.equal(result.bytesVerified, false);
  assert.equal(result.reason, "digest-mismatch");
  assert.equal(result.mismatchCount, 1);

  // Swapping two resources' bytes is likewise a digest mismatch,
  // not a pass by total length.
  const style = blobs.find(b => b.kind === "style");
  const sprite = blobs.find(b => b.kind === "sprite");
  const swapped = blobs.map(blob =>
    blob === style ? { ...blob, bytes: sprite.bytes } :
    blob === sprite ? { ...blob, bytes: style.bytes } : blob);
  const swappedResult = await verifyOfflineVectorBytes(plan, entries, session, swapped);
  assert.equal(swappedResult.bytesVerified, false);
  assert.equal(swappedResult.reason, "digest-mismatch");
  assert.equal(swappedResult.mismatchCount, 2);
});

test("offline vector bytes: canonical colon IDs pass but unknown-kind aliases do not", async () => {
  const { blobs, entries, session } = fixture();
  const canonical = await verifyOfflineVectorBytes(plan, entries, session, blobs);
  assert.equal(canonical.bytesVerified, true);
  const aliased = blobs.map(blob => blob.kind === "style"
    ? { ...blob, kind: "style:style", id: "synthetic" }
    : blob);
  const result = await verifyOfflineVectorBytes(plan, entries, session, aliased);
  assert.equal(result.ledgerVerified, true);
  assert.equal(result.bytesVerified, false);
  assert.equal(result.reason, "invalid-blob");
});

test("offline vector bytes: missing, duplicate, and extra blobs fail closed", async () => {
  const { blobs, entries, session } = fixture();
  const missing = await verifyOfflineVectorBytes(
    plan, entries, session, blobs.filter(b => b.kind !== "glyph"));
  assert.equal(missing.bytesVerified, false);
  assert.equal(missing.reason, "bytes-incomplete");
  assert.equal(missing.missingCount, 1);

  const duplicated = [...blobs.slice(0, -1), blobs[0]];
  const duplicate = await verifyOfflineVectorBytes(plan, entries, session, duplicated);
  assert.equal(duplicate.bytesVerified, false);
  assert.equal(duplicate.reason, "bytes-incomplete");
  assert.equal(duplicate.duplicateCount, 1);
  assert.equal(duplicate.missingCount, 1);

  const extra = [...blobs, { kind: "glyph", id: "glyph:synthetic/256-511",
    bytes: payload(204, 16) }];
  const withExtra = await verifyOfflineVectorBytes(plan, entries, session, extra);
  assert.equal(withExtra.bytesVerified, false);
  assert.equal(withExtra.reason, "bytes-incomplete");
  assert.equal(withExtra.extraCount, 1);
});

test("offline vector bytes: length mismatch and unverified ledger fail closed", async () => {
  const { blobs, entries, session } = fixture();
  const short = blobs.map(blob => blob.kind === "style"
    ? { ...blob, bytes: blob.bytes.subarray(0, blob.bytes.byteLength - 1) }
    : blob);
  const shortResult = await verifyOfflineVectorBytes(plan, entries, session, short);
  assert.equal(shortResult.bytesVerified, false);
  assert.equal(shortResult.reason, "byte-mismatch");

  // Bytes matching every present entry cannot rescue a ledger
  // that is itself incomplete (glyph kind absent).
  const noGlyphEntries = entries.filter(e => e.kind !== "glyph");
  const noGlyphBlobs = blobs.filter(b => b.kind !== "glyph");
  const total = noGlyphEntries.reduce((sum, e) => sum + e.byteCount, 0);
  const ledgerResult = await verifyOfflineVectorBytes(plan, noGlyphEntries,
    { tileFetchStarts: plan.tileCount, maxConcurrency: 4, receivedBytes: total },
    noGlyphBlobs);
  assert.equal(ledgerResult.ledgerVerified, false);
  assert.equal(ledgerResult.bytesVerified, false);
  assert.equal(ledgerResult.reason, "ledger-incomplete");
});

test("offline vector bytes: subarray views pass, accessors and shared memory do not", async () => {
  const { blobs, entries, session } = fixture();
  // A legitimate view into a larger buffer still verifies.
  const viewed = blobs.map(blob => {
    const backing = new Uint8Array(blob.bytes.byteLength + 8);
    backing.set(blob.bytes, 4);
    return { ...blob, bytes: backing.subarray(4, 4 + blob.bytes.byteLength) };
  });
  const viewedResult = await verifyOfflineVectorBytes(plan, entries, session, viewed);
  assert.equal(viewedResult.bytesVerified, true);

  // A non-Uint8Array payload is an invalid blob, not a reason
  // to discard the already-verified ledger result.
  for (const bytes of [null, "synthetic", [1, 2, 3]]) {
    const invalid = blobs.map(blob => blob.kind === "style"
      ? { ...blob, bytes } : blob);
    const invalidResult = await verifyOfflineVectorBytes(
      plan, entries, session, invalid);
    assert.equal(invalidResult.ledgerVerified, true);
    assert.equal(invalidResult.bytesVerified, false);
    assert.equal(invalidResult.reason, "invalid-blob");
  }

  const accessor = [...blobs];
  Object.defineProperty(accessor, "0",
    { enumerable: true, get: () => blobs[0] });
  const accessorResult = await verifyOfflineVectorBytes(plan, entries, session, accessor);
  assert.equal(accessorResult.bytesVerified, false);
  assert.equal(accessorResult.reason, "invalid-blob");

  if (typeof SharedArrayBuffer === "function") {
    const shared = blobs.map(blob => {
      if (blob.kind !== "style") return blob;
      const bytes = new Uint8Array(new SharedArrayBuffer(blob.bytes.byteLength));
      bytes.set(blob.bytes);
      return { ...blob, bytes };
    });
    const sharedResult = await verifyOfflineVectorBytes(plan, entries, session, shared);
    assert.equal(sharedResult.bytesVerified, false);
    assert.equal(sharedResult.reason, "invalid-blob");
  }
});

test("offline vector bytes: caller mutation after the call cannot change the outcome", async () => {
  const { blobs, entries, session } = fixture();
  const pending = verifyOfflineVectorBytes(plan, entries, session, blobs);
  // Entries and bytes are snapshotted synchronously before the
  // first await, so this later tampering must not matter.
  blobs[0].bytes[0] ^= 1;
  entries[0].sha256 = "0".repeat(64);
  const result = await pending;
  assert.equal(result.bytesVerified, true);
});
