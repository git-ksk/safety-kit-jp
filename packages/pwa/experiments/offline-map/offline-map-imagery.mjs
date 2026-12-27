/**
 * Offline map imagery gate (ROADMAP 2026-12-27, slice 7).
 * Not shipped in the PWA build; no fetch or storage here.
 *
 * Slice 6 verifies only the inventory ledger: declared byte counts
 * and well-formed SHA-256 strings. This gate additionally requires
 * the actual tile bytes, supplied in memory by the caller, to match
 * the ledger exactly: every planned tile once, no extras or
 * duplicates, each byte length equal to the declared count, and
 * each SHA-256 recomputed from the supplied bytes equal to the
 * ledger digest. Only then is imageryVerified true.
 *
 * Supplied in-memory bytes do not prove durable storage, so
 * inventoryVerified remains false, and nothing here claims the map
 * is saved or covered. PNG structure/decodability, provider terms,
 * real acquisition, persistence and offline display remain
 * unverified. Entries and bytes are copied synchronously before
 * the first await, so later caller mutation cannot change the
 * outcome of a verification already started.
 */
import { OFFLINE_MAP_PLAN_LIMITS, readPlainRecord } from "./offline-map-plan.mjs";
import { verifyOfflineMapInventory } from "./offline-map-inventory.mjs";

const ENTRY_KEYS = ["z", "x", "y", "byteCount", "sha256"];
const TILE_KEYS = ["z", "x", "y", "bytes"];
const tileKey = tile => `${tile.z}/${tile.x}/${tile.y}`;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayName = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayProto, "byteLength").get;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, "buffer").get;
const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
const typedArraySet = typedArrayProto.set;

function snapshotLedgerEntries(entries) {
  if (!Array.isArray(entries)) return null;
  const count = Object.getOwnPropertyDescriptor(entries, "length")?.value;
  if (!Number.isSafeInteger(count) || count < 0 ||
      count > OFFLINE_MAP_PLAN_LIMITS.maxTiles ||
      Reflect.ownKeys(entries).length !== count + 1) return null;
  const snapshot = [];
  for (let i = 0; i < count; i += 1) {
    const d = Object.getOwnPropertyDescriptor(entries, String(i));
    snapshot.push(d && d.enumerable && Object.hasOwn(d, "value")
      ? readPlainRecord(d.value, ENTRY_KEYS) : null);
  }
  return snapshot;
}

function tileByteLength(bytes) {
  if (typedArrayName.call(bytes) !== "Uint8Array") return null;
  try {
    // Require an ordinary ArrayBuffer, not shared memory that can mutate
    // during a synchronous copy. These getters ignore instance properties.
    arrayBufferLength.call(typedArrayBuffer.call(bytes));
    return typedArrayLength.call(bytes);
  } catch {
    return null;
  }
}

function result(fields) {
  return Object.freeze({ ledgerVerified: false, inventoryVerified: false,
    imageryVerified: false, reason: null, tileCount: null, blobCount: null,
    missingCount: null, extraCount: null, duplicateCount: null,
    mismatchCount: null, totalBytes: null, ...fields });
}

function hex(buffer) {
  return [...new Uint8Array(buffer)]
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Verify supplied tile bytes against a ledger that itself verifies
 * against the metadata candidate's recomputed plan. Fail-closed:
 * an unverified ledger, malformed/missing/extra/duplicated blobs,
 * a byte-length mismatch, or any recomputed digest differing from
 * the ledger keeps imageryVerified false with a finite reason code.
 */
export async function verifyOfflineMapImagery(meta, entries, tiles, nowMs) {
  try {
    // Validate and derive expectations from the same bounded plain snapshot.
    const snapshot = snapshotLedgerEntries(entries);
    const ledger = verifyOfflineMapInventory(meta, snapshot, nowMs);
    if (!ledger.ledgerVerified) {
      return result({ reason: ledger.reason ?? "invalid-entries",
        tileCount: ledger.tileCount, totalBytes: ledger.totalBytes });
    }
    const expected = new Map(snapshot.map(entry => [tileKey(entry), entry]));
    if (!Array.isArray(tiles)) {
      return result({ ledgerVerified: true, reason: "invalid-tiles",
        tileCount: ledger.tileCount, totalBytes: ledger.totalBytes });
    }
    // Bound the untrusted blob list before enumerating or touching it.
    const blobCount = Object.getOwnPropertyDescriptor(tiles, "length")?.value;
    if (!Number.isSafeInteger(blobCount) || blobCount < 0 ||
        blobCount > OFFLINE_MAP_PLAN_LIMITS.maxTiles ||
        Reflect.ownKeys(tiles).length !== blobCount + 1) {
      return result({ ledgerVerified: true, reason: "invalid-tiles",
        tileCount: ledger.tileCount, totalBytes: ledger.totalBytes });
    }
    const seen = new Set();
    const copies = [];
    let extraCount = 0, duplicateCount = 0, copiedBytes = 0;
    for (let i = 0; i < blobCount; i += 1) {
      const d = Object.getOwnPropertyDescriptor(tiles, String(i));
      const tile = d && d.enumerable && Object.hasOwn(d, "value")
        ? readPlainRecord(d.value, TILE_KEYS) : null;
      const byteLength = tile ? tileByteLength(tile.bytes) : null;
      if (!tile || ![tile.z, tile.x, tile.y].every(Number.isInteger) || byteLength === null) {
        return result({ ledgerVerified: true, reason: "invalid-tile",
          tileCount: ledger.tileCount, blobCount,
          totalBytes: ledger.totalBytes });
      }
      const key = tileKey(tile);
      const claim = expected.get(key);
      if (!claim) { extraCount += 1; continue; }
      if (seen.has(key)) { duplicateCount += 1; continue; }
      seen.add(key);
      // The validated ledger total is already capped at 100 MiB.
      if (byteLength !== claim.byteCount || byteLength > ledger.totalBytes - copiedBytes) {
        return result({ ledgerVerified: true, reason: "byte-mismatch",
          tileCount: ledger.tileCount, blobCount,
          totalBytes: ledger.totalBytes });
      }
      // Native typed-array copy reads only the branded view, not a caller's iterator.
      const bytes = new Uint8Array(byteLength);
      typedArraySet.call(bytes, tile.bytes);
      if (typedArrayLength.call(bytes) !== claim.byteCount) {
        return result({ ledgerVerified: true, reason: "byte-mismatch",
          tileCount: ledger.tileCount, blobCount,
          totalBytes: ledger.totalBytes });
      }
      copiedBytes += byteLength;
      copies.push({ sha256: claim.sha256, bytes });
    }
    const counts = { tileCount: ledger.tileCount, blobCount,
      missingCount: ledger.tileCount - seen.size, extraCount, duplicateCount,
      totalBytes: ledger.totalBytes };
    if (counts.missingCount > 0 || extraCount > 0 || duplicateCount > 0) {
      return result({ ledgerVerified: true, reason: "imagery-incomplete", ...counts });
    }
    const subtle = globalThis.crypto?.subtle;
    if (!subtle || typeof subtle.digest !== "function") {
      return result({ ledgerVerified: true, reason: "digest-unavailable", ...counts });
    }
    let mismatchCount = 0;
    for (const copy of copies) {
      const digest = hex(await subtle.digest("SHA-256", copy.bytes));
      if (digest !== copy.sha256) mismatchCount += 1;
    }
    if (mismatchCount > 0) {
      return result({ ledgerVerified: true, reason: "digest-mismatch",
        mismatchCount, ...counts });
    }
    return result({ ledgerVerified: true, imageryVerified: true,
      mismatchCount: 0, ...counts });
  } catch {
    return result({ reason: "invalid-tiles" });
  }
}
