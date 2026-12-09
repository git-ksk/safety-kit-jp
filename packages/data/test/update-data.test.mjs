import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DOWNLOAD_TIMEOUT_MS,
  downloadCsv,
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

test("downloadCsv bounds the download with a timeout signal", async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return { ok: true, status: 200, text: async () => "a,b\n" };
  };
  assert.equal(await downloadCsv("https://example.invalid/x.csv", fetchImpl), "a,b\n");
  assert.ok(seen.init.signal instanceof AbortSignal);
  assert.equal(seen.init.signal.aborted, false);
  assert.ok(DOWNLOAD_TIMEOUT_MS > 0);
});

test("downloadCsv fails closed on HTTP errors", async () => {
  const fetchImpl = async () => ({ ok: false, status: 503, text: async () => "" });
  await assert.rejects(
    downloadCsv("https://example.invalid/x.csv", fetchImpl),
    /HTTP 503/,
  );
});
