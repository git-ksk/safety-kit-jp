/**
 * Offline vector-map Japanese glyph coverage (ROADMAP
 * 2026-12-28, OpenFreeMap design, slice 13). Not shipped in
 * the PWA build; no fetch, storage, URL generation, or
 * rendering here.
 *
 * Success means only this: the slice-12 style verification
 * passes, and for every fontstack a Japanese label layer
 * declares, the glyph ledger entries under the style's local
 * glyph prefix cover every required 256-codepoint block:
 * ASCII (0-255), CJK symbols/hiragana/katakana
 * (12288-12543), CJK unified ideographs (19968-40959), and
 * fullwidth forms (65280-65535). A glyph entry counts only
 * when its range is exactly one aligned block
 * (start % 256 === 0, end === start + 255, within the BMP);
 * anything else under a required fontstack is rejected rather
 * than partially credited; unsupported or implicit Japanese
 * label fontstacks also keep glyphsVerified false,
 * so a ledger that names the right font but holds only, say,
 * the ASCII block cannot verify as Japanese-capable. This
 * does not prove the glyph bytes decode as valid SDF data,
 * that extension-A or non-BMP characters render, that tiles
 * decode, or that anything renders offline;
 * inventoryVerified and renderingVerified therefore remain
 * false. Real acquisition, persistent-storage acceptance,
 * and publication each need their own approval.
 */
import { readPlainRecord } from "./offline-map-plan.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";
import { verifyOfflineVectorStyle } from "./offline-map-vector-style.mjs";

const ENTRY_KEYS = ["kind", "id", "byteCount", "sha256"];

// Required aligned blocks, as [firstBlockStart, lastBlockStart].
const REQUIRED_BLOCK_SPANS = Object.freeze([
  [0, 0],            // ASCII / Latin-1
  [12288, 12288],    // 0x3000-0x30FF symbols, hiragana, katakana
  [19968, 40704],    // 0x4E00-0x9FFF CJK unified ideographs
  [65280, 65280],    // 0xFF00-0xFFFF fullwidth forms
]);

export const OFFLINE_VECTOR_GLYPH_LIMITS = Object.freeze({
  blockSize: 256,
  requiredBlocksPerFontstack: REQUIRED_BLOCK_SPANS.reduce(
    (sum, [first, last]) => sum + (last - first) / 256 + 1, 0),
});

function result(fields) {
  return Object.freeze({
    ledgerVerified: false, bytesVerified: false,
    styleVerified: false, glyphsVerified: false,
    inventoryVerified: false, renderingVerified: false,
    reason: null, fontstackCount: null,
    requiredBlockCount: null, coveredBlockCount: null,
    missingBlockCount: null, totalBytes: null,
    ...fields,
  });
}

// One bounded plain snapshot of the ledger metadata, taken
// before any await, so caller mutation during the style
// gate cannot change which glyph entries are credited.
function snapshotEntries(entries) {
  if (!Array.isArray(entries)) return null;
  const count = Object.getOwnPropertyDescriptor(entries, "length")?.value;
  if (!Number.isSafeInteger(count) || count < 0 ||
      count > OFFLINE_VECTOR_LIMITS.maxEntries ||
      Reflect.ownKeys(entries).length !== count + 1) return null;
  const snapshot = [];
  for (let i = 0; i < count; i += 1) {
    const d = Object.getOwnPropertyDescriptor(entries, String(i));
    const record = d && d.enumerable && Object.hasOwn(d, "value")
      ? readPlainRecord(d.value, ENTRY_KEYS) : null;
    if (!record) return null;
    snapshot.push(record);
  }
  return snapshot;
}

function requiredBlockStarts() {
  const starts = [];
  for (const [first, last] of REQUIRED_BLOCK_SPANS) {
    for (let start = first; start <= last; start += 256) {
      starts.push(start);
    }
  }
  return starts;
}

/**
 * Verify Japanese glyph-block coverage against a ledger
 * whose style references verify. Fail-closed: an unverified
 * style, a malformed or unaligned glyph range for a required
 * fontstack, or any missing required block keeps
 * glyphsVerified false with a finite reason code.
 * inventoryVerified and renderingVerified remain false.
 */
export async function verifyOfflineVectorGlyphs(plan, entries, session, blobs) {
  try {
    const ledger = snapshotEntries(entries);
    if (!ledger) return result({ reason: "invalid-entries" });
    const style = await verifyOfflineVectorStyle(plan, ledger, session, blobs);
    const base = {
      ledgerVerified: style.ledgerVerified,
      bytesVerified: style.bytesVerified,
      styleVerified: style.styleVerified,
      totalBytes: style.totalBytes,
    };
    if (!style.styleVerified) {
      return result({ ...base, reason: style.reason ?? "style-not-verified" });
    }
    if (style.unhandledJapaneseLabelLayerCount !== 0) {
      return result({ ...base, reason: "unsupported-japanese-fontstack" });
    }
    const fontstacks = style.japaneseFontstacks;
    const glyphPrefix = style.glyphPrefix;
    if (!Array.isArray(fontstacks) || fontstacks.length < 1 ||
        typeof glyphPrefix !== "string") {
      return result({ ...base, reason: "style-not-verified" });
    }
    const required = requiredBlockStarts();
    const counts = {
      fontstackCount: fontstacks.length,
      requiredBlockCount: required.length * fontstacks.length,
    };
    let coveredBlockCount = 0;
    for (const fontstack of fontstacks) {
      const covered = new Set();
      const stackPrefix = glyphPrefix + fontstack + "/";
      for (const entry of ledger) {
        if (entry.kind !== "glyph" ||
            typeof entry.id !== "string" ||
            !entry.id.startsWith(stackPrefix)) continue;
        // Once the required fontstack is identified, malformed
        // suffixes are errors rather than unrelated entries.
        const range = entry.id.slice(stackPrefix.length);
        const match = /^(0|[1-9]\d*)-(0|[1-9]\d*)$/.exec(range);
        const start = match ? Number(match[1]) : NaN;
        const end = match ? Number(match[2]) : NaN;
        // Only an exact aligned BMP block is creditable; a
        // partial or shifted range for this fontstack is a
        // malformed glyph claim, not partial coverage.
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
            range !== `${start}-${end}` || start < 0 ||
            start % 256 !== 0 || end !== start + 255 || end > 65535) {
          return result({ ...base, ...counts,
            coveredBlockCount, reason: "invalid-glyph-range" });
        }
        covered.add(start);
      }
      for (const start of required) {
        if (covered.has(start)) coveredBlockCount += 1;
      }
    }
    const missingBlockCount = counts.requiredBlockCount - coveredBlockCount;
    if (missingBlockCount > 0) {
      return result({ ...base, ...counts, coveredBlockCount,
        missingBlockCount, reason: "missing-glyph-coverage" });
    }
    return result({ ...base, ...counts, coveredBlockCount,
      missingBlockCount: 0, glyphsVerified: true });
  } catch {
    return result({ reason: "invalid-glyphs" });
  }
}
