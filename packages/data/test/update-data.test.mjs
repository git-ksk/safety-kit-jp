import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isDataUnchanged,
  manifestsEqualIgnoringRetrievedAt,
  parseCsv,
} from "../scripts/update-data.mjs";

const manifest = (overrides = {}) => ({
  source: { name: "GSI" },
  retrievedAt: "2026-12-08T00:00:00.000Z",
  counts: { emergency: 10, shelter: 5 },
  ...overrides,
});

test("manifests differing only by retrievedAt are equal", () => {
  assert.equal(
    manifestsEqualIgnoringRetrievedAt(
      manifest(),
      manifest({ retrievedAt: "2026-12-15T00:00:00.000Z" }),
    ),
    true,
  );
});

test("manifests with different counts are not equal", () => {
  assert.equal(
    manifestsEqualIgnoringRetrievedAt(
      manifest(),
      manifest({ counts: { emergency: 11, shelter: 5 } }),
    ),
    false,
  );
  assert.equal(manifestsEqualIgnoringRetrievedAt(null, manifest()), false);
});

test("isDataUnchanged requires identical files and manifest", () => {
  const base = {
    existingManifest: manifest(),
    nextManifest: manifest({ retrievedAt: "2026-12-15T00:00:00.000Z" }),
    existingFiles: ["a", "b"],
    nextFiles: ["a", "b"],
  };
  assert.equal(isDataUnchanged(base), true);
  assert.equal(isDataUnchanged({ ...base, nextFiles: ["a", "c"] }), false);
  assert.equal(isDataUnchanged({ ...base, existingFiles: ["a"] }), false);
  assert.equal(isDataUnchanged({ ...base, existingManifest: null }), false);
});

test("parseCsv handles quoted fields with commas", () => {
  assert.deepEqual(parseCsv('a,"b,c"\r\nd,e\n'), [
    ["a", "b,c"],
    ["d", "e"],
  ]);
});
