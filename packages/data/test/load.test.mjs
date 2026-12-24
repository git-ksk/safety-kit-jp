import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DATA_STALE_AFTER_DAYS,
  dataFreshness,
  dataUpdateCheck,
  dataUpdateCheckLabel,
  loadManifest,
  loadPetStatus,
  loadPrefectureRows,
  parsePetStatusOverlay,
  shelterConditionsFromRow,
  shelterRowFormatVersion,
} from "../dist/index.js";

function dataDirWith(files) {
  const dir = mkdtempSync(join(tmpdir(), "skj-data-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), JSON.stringify(content));
  }
  return dir;
}
const manifest = {
  source: {
    name: "テスト出典",
    publicPageUrl: "https://example.invalid/source",
  },
  retrievedAt: "2026-12-01T00:00:00.000Z",
  prefectureCounts: { "神奈川県": 1 },
};
const row = [0, "避難場所", "横浜市1-1", 35.46, 139.62, 16, "横浜市", "E1"];

test("loadPrefectureRows rejects non-JIS codes before touching the fs", () => {
  for (const code of ["../../x", "../manifest", "00", "48", "1", "14 ", "", 14, null]) {
    const res = loadPrefectureRows(code, "/nonexistent-dir");
    assert.equal(res.ok, false, JSON.stringify(code));
    assert.equal(res.error.kind, "invalid-input", JSON.stringify(code));
  }
});

test("loadPrefectureRows returns manifest attribution + retrieval date", () => {
  const dir = dataDirWith({
    "manifest.json": manifest,
    "14.json": { prefecture: "神奈川県", code: "14", rows: [row] },
  });
  const res = loadPrefectureRows("14", dir);
  assert.equal(res.ok, true);
  assert.equal(res.data.prefecture, "神奈川県");
  assert.equal(res.data.rows.length, 1);
  assert.equal(res.source.name, "テスト出典");
  assert.equal(res.source.retrievedAt, "2026-12-01T00:00:00.000Z");
});

test("loadPrefectureRows still exposes previously accepted condition text verbatim", (t) => {
  const remarks = "備考 \u1820\u180b\u2028別館\u20292階 a\u034f\u0301";
  const originalRow = [1, "避難所", "横浜市1-1", 35.46, 139.62, 0, "横浜市", "S1", remarks, "", ""];
  const dir = dataDirWith({
    "manifest.json": { ...manifest, rowFormatVersion: 2 },
    "14.json": { prefecture: "神奈川県", code: "14", rows: [originalRow] },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const loaded = loadPrefectureRows("14", dir);
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.data.rows, [originalRow]);
  assert.deepEqual(shelterConditionsFromRow(loaded.data.rows[0]).remarks, { status: "stated", text: remarks });
});

test("loadPrefectureRows fails closed without a readable manifest", () => {
  const dir = dataDirWith({ "14.json": { prefecture: "神奈川県", code: "14", rows: [row] } });
  const res = loadPrefectureRows("14", dir);
  assert.equal(res.ok, false);
});

test("loadPrefectureRows validates file shape instead of blind-casting", () => {
  const cases = [
    { prefecture: "東京都", code: "14", rows: [row] }, // wrong prefecture for code 14
    { prefecture: "神奈川県", code: "14" }, // rows missing
    { prefecture: "神奈川県", code: "14", rows: "nope" },
    { prefecture: "神奈川県", code: "14", rows: [[0, "x"]] }, // truncated row
    { prefecture: "神奈川県", code: "14", rows: [[2, "x", "y", 35, 139, 0, "m", "id"]] },
    { prefecture: "神奈川県", code: "14", rows: [[0, "x", "y", NaN, 139, 0, "m", "id"]] },
    "just a string",
  ];
  for (const content of cases) {
    const dir = dataDirWith({ "manifest.json": manifest, "14.json": content });
    const res = loadPrefectureRows("14", dir);
    assert.equal(res.ok, false, JSON.stringify(content));
    assert.equal(res.error.kind, "parse", JSON.stringify(content));
  }
});

test("loadPrefectureRows rejects control characters in row text (Q-09 slice 54)", (t) => {
  for (const badRow of [
    [0, "避難場所\u001b[2K", "横浜市1-1", 35.46, 139.62, 16, "横浜市", "E1"],
    [0, "避難場所\u0085", "横浜市1-1", 35.46, 139.62, 16, "横浜市", "E1"],
    [0, "避難場所\u202e", "横浜市1-1", 35.46, 139.62, 16, "横浜市", "E1"],
    [0, "避難場所\u061c", "横浜市1-1", 35.46, 139.62, 16, "横浜市", "E1"],
    [0, "避難場所\u2060", "横浜市1-1", 35.46, 139.62, 16, "横浜市", "E1"],
    [0, "避難場所\ufeff", "横浜市1-1", 35.46, 139.62, 16, "横浜市", "E1"],
    [1, "避難所", "横浜市1-1", 35.46, 139.62, 0, "横浜市", "S1", "備考\u0000", "", ""],
  ]) {
    const dir = dataDirWith({
      "manifest.json": { ...manifest, rowFormatVersion: badRow.length === 11 ? 2 : 1 },
      "14.json": { prefecture: "神奈川県", code: "14", rows: [badRow] },
    });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const res = loadPrefectureRows("14", dir);
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "parse");
  }
  // Tab and quoted-newline text from the official CSV stays valid.
  const dir = dataDirWith({
    "manifest.json": { ...manifest, rowFormatVersion: 2 },
    "14.json": {
      prefecture: "神奈川県", code: "14",
      rows: [[1, "避難所", "横浜市1-1", 35.46, 139.62, 0, "横浜市", "S1", "備考\t別館\r\n2階", "", ""]],
    },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(loadPrefectureRows("14", dir).ok, true);
});

test("loadPrefectureRows rejects disaster masks with unknown bits", (t) => {
  const fixture = (files) => {
    const dir = dataDirWith(files);
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const withMask = (mask) => [0, "避難場所", "横浜市1-1", 35.46, 139.62, mask, "横浜市", "E1"];
  // All 8 known bits, and no designation, still load as before.
  for (const mask of [0, 16, 255]) {
    const dir = fixture({
      "manifest.json": manifest,
      "14.json": { prefecture: "神奈川県", code: "14", rows: [withMask(mask)] },
    });
    assert.equal(loadPrefectureRows("14", dir).ok, true, `mask ${mask}`);
  }
  // Bits beyond the 8 disaster types are an unknown designation,
  // never silently dropped.
  for (const mask of [256, 511, -1, 1.5]) {
    const dir = fixture({
      "manifest.json": manifest,
      "14.json": { prefecture: "神奈川県", code: "14", rows: [withMask(mask)] },
    });
    const res = loadPrefectureRows("14", dir);
    assert.equal(res.ok, false, `mask ${mask}`);
    assert.equal(res.error.kind, "parse", `mask ${mask}`);
  }
});

test("loadPrefectureRows rejects shelter rows carrying a disaster mask", (t) => {
  const fixture = (files) => {
    const dir = dataDirWith(files);
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const shelterRow = (mask) =>
    [1, "指定避難所", "横浜市1-1", 35.46, 139.62, mask, "横浜市", "S1"];
  // Mask 0 (not designated per type) loads as before, as does an
  // emergency row with a designation mask.
  for (const rows of [[shelterRow(0)], [row]]) {
    const dir = fixture({
      "manifest.json": manifest,
      "14.json": { prefecture: "神奈川県", code: "14", rows },
    });
    assert.equal(loadPrefectureRows("14", dir).ok, true);
  }
  const dir = fixture({
    "manifest.json": manifest,
    "14.json": { prefecture: "神奈川県", code: "14", rows: [shelterRow(16)] },
  });
  const res = loadPrefectureRows("14", dir);
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "parse");
  assert.match(res.error.message, /shelter row carrying a disaster mask/);
});

test("loadManifest rejects a manifest without attribution/retrieval date", () => {
  for (const content of [
    {},
    { source: { name: "x" }, retrievedAt: "2026-12-01" },
    { source: manifest.source, retrievedAt: "" },
    { source: manifest.source, retrievedAt: "not-a-date" },
  ]) {
    const dir = dataDirWith({ "manifest.json": content });
    const res = loadManifest(dir);
    assert.equal(res.ok, false, JSON.stringify(content));
    assert.equal(res.error.kind, "parse");
    assert.ok(res.source.retrievedAt, "error carries attempt time");
  }
});

test("loadManifest rejects control characters in manifest text (Q-09 slice 56)", (t) => {
  for (const source of [
    { ...manifest.source, name: "出典\u001b[2K" },
    { ...manifest.source, publicPageUrl: "https://example.invalid/\u0007" },
    { ...manifest.source, attribution: "出典\u007f" },
    { ...manifest.source, licenseNote: "注記\u0000" },
    { ...manifest.source, attribution: ["文字列ではない出典"] },
    { ...manifest.source, emergencyCsvUrl: null },
  ]) {
    const dir = dataDirWith({ "manifest.json": { ...manifest, source } });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const res = loadManifest(dir);
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "parse");
    assert.ok(!res.error.message.includes("\u001b"), "diagnostic echoes no ESC");
  }
  // Tab/newline text and absent optional source fields stay valid,
  // exactly as before.
  const dir = dataDirWith({
    "manifest.json": {
      ...manifest,
      source: {
        name: manifest.source.name,
        publicPageUrl: manifest.source.publicPageUrl,
        attribution: "出典\t加工\r\n明記",
      },
    },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(loadManifest(dir).ok, true);
});

test("pet overlay source retrievedAt is never empty", () => {
  const empty = parsePetStatusOverlay({ version: 1, records: [] });
  assert.equal(empty.ok, true);
  assert.ok(!Number.isNaN(Date.parse(empty.source.retrievedAt)));
  const sourced = parsePetStatusOverlay({
    version: 1,
    records: [{
      commonId: "E1", name: "x", status: "allowed",
      source: { name: "s", url: "https://example.invalid", retrievedAt: "2026-12-09" },
    }],
  });
  assert.equal(sourced.source.retrievedAt, "2026-12-09");
  const missing = loadPetStatus(dataDirWith({}));
  assert.equal(missing.ok, true);
  assert.ok(!Number.isNaN(Date.parse(missing.source.retrievedAt)));
});

test("dataFreshness reports age and flags data older than the threshold", () => {
  const now = new Date("2026-12-09T00:00:00.000Z");
  assert.deepEqual(
    dataFreshness({ retrievedAt: "2026-12-08T11:36:02.612Z" }, now),
    { retrievedAt: "2026-12-08T11:36:02.612Z", ageDays: 0, stale: false, staleAfterDays: DATA_STALE_AFTER_DAYS },
  );
  const boundary = dataFreshness({ retrievedAt: "2026-11-09T00:00:00.000Z" }, now);
  assert.equal(boundary.ageDays, 30);
  assert.equal(boundary.stale, false);
  const stale = dataFreshness({ retrievedAt: "2026-11-08T00:00:00.000Z" }, now);
  assert.equal(stale.ageDays, 31);
  assert.equal(stale.stale, true);
  // Future retrievedAt is indeterminate, never fresh age 0.
  assert.equal(dataFreshness({ retrievedAt: "2027-01-01T00:00:00.000Z" }, now), null);
  assert.equal(dataFreshness({ retrievedAt: "2999-01-01T00:00:00.000Z" }, now), null);
});

test("dataFreshness fails closed (null) when freshness is undeterminable", () => {
  const now = new Date("2026-12-09T00:00:00.000Z");
  for (const m of [null, undefined, {}, { retrievedAt: "" }, { retrievedAt: "not-a-date" }, { retrievedAt: 42 }]) {
    assert.equal(dataFreshness(m, now), null, JSON.stringify(m));
  }
  assert.equal(dataFreshness({ retrievedAt: "2026-12-01T00:00:00.000Z" }, new Date("bad")), null);
});

test("dataUpdateCheck distinguishes succeeded, failed, and never-run records", () => {
  const now = new Date("2026-12-20T12:00:00.000Z");
  const unchanged = {
    status: "succeeded",
    attemptedAt: "2026-12-20T03:17:00.000Z",
    checkedAt: "2026-12-20T03:18:00.000Z",
    changed: false,
  };
  assert.deepEqual(dataUpdateCheck({ updateCheck: unchanged }, now), unchanged);
  assert.equal(
    dataUpdateCheckLabel(unchanged),
    "最終照合成功: 2026-12-20T03:18:00.000Z（差分なし）／最終更新試行: 2026-12-20T03:17:00.000Z",
  );
  const changed = { ...unchanged, changed: true };
  assert.match(dataUpdateCheckLabel(dataUpdateCheck({ updateCheck: changed }, now)), /差分あり/);
  const failed = {
    status: "failed",
    attemptedAt: "2026-12-20T03:17:00.000Z",
    lastSucceededAt: "2026-12-13T03:18:00.000Z",
  };
  assert.deepEqual(dataUpdateCheck({ updateCheck: failed }, now), failed);
  assert.match(dataUpdateCheckLabel(failed), /失敗.*最終照合成功: 2026-12-13/);
  const failedNoPrior = { ...failed, lastSucceededAt: null };
  assert.match(dataUpdateCheckLabel(dataUpdateCheck({ updateCheck: failedNoPrior }, now)), /記録なし/);
  assert.deepEqual(
    dataUpdateCheck({ updateCheck: { status: "never-run" } }, now),
    { status: "never-run" },
  );
});

test("dataUpdateCheck fails closed to unknown, legacy manifests included", () => {
  const now = new Date("2026-12-20T12:00:00.000Z");
  // Absent record (legacy bundle) is unknown, never "never-run" or fresh.
  for (const m of [null, undefined, {}, { updateCheck: null }, { updateCheck: "ok" }]) {
    assert.deepEqual(dataUpdateCheck(m, now), { status: "unknown" }, JSON.stringify(m));
  }
  assert.match(
    dataUpdateCheckLabel({ status: "unknown" }),
    /判定不能/,
  );
  const bad = [
    { status: "succeeded", attemptedAt: "2026-12-20T03:18:00.000Z", checkedAt: "2026-12-20T03:17:00.000Z", changed: false },
    { status: "succeeded", attemptedAt: "2026-12-20T03:17:00.000Z", checkedAt: "2027-01-01T00:00:00.000Z", changed: false },
    { status: "succeeded", attemptedAt: "2026-12-20", checkedAt: "2026-12-20T03:18:00.000Z", changed: false },
    { status: "succeeded", attemptedAt: "2026-12-20T03:17:00.000Z", checkedAt: "2026-12-20T03:18:00.000Z", changed: "no" },
    { status: "succeeded", attemptedAt: "2026-12-20T03:17:00.000Z", checkedAt: "2026-12-20T03:18:00.000Z", changed: false, extra: 1 },
    { status: "failed", attemptedAt: "2026-12-20T03:17:00.000Z", lastSucceededAt: "2026-12-20T04:00:00.000Z" },
    { status: "failed", attemptedAt: "2026-12-20T03:17:00.000Z" },
    { status: "never-run", attemptedAt: "2026-12-20T03:17:00.000Z" },
    { status: "ok", checkedAt: "2026-12-20T03:18:00.000Z" },
  ];
  for (const rec of bad) {
    assert.deepEqual(
      dataUpdateCheck({ updateCheck: rec }, now),
      { status: "unknown" },
      JSON.stringify(rec),
    );
  }
  // A legacy manifest without the field still loads exactly as before.
  const dir = dataDirWith({ "manifest.json": manifest });
  const res = loadManifest(dir);
  assert.equal(res.ok, true);
  assert.deepEqual(dataUpdateCheck(res.data, now), { status: "unknown" });
});

test("dataUpdateCheck requires canonical UTC calendar timestamps", () => {
  const now = new Date("2024-03-01T00:00:00.000Z");
  const record = {
    status: "succeeded",
    attemptedAt: "2024-02-29T23:59:59.999Z",
    checkedAt: "2024-03-01T00:00:00.000Z",
    changed: false,
  };
  assert.deepEqual(dataUpdateCheck({ updateCheck: record }, now), record);
  for (const invalid of [
    "2023-02-29T03:17:00.000Z",
    "2024-02-30T03:17:00.000Z",
    "2024-02-29T24:00:00.000Z",
    "2024-02-29T03:17:00.000",
    "2024-02-29T03:17:00.000+09:00",
    "2024-02-29T03:17:00Z",
    "2024-02-29T03:17:00.000Z\n",
    "2024-02-29T03:17:00.000Z\u0000",
  ]) {
    assert.deepEqual(
      dataUpdateCheck({ updateCheck: { ...record, attemptedAt: invalid } }, now),
      { status: "unknown" },
      JSON.stringify(invalid),
    );
  }
});

test("dataUpdateCheck binds a success to the bundle without narrowing legacy retrieval formats", () => {
  const now = new Date("2026-12-20T12:00:00.000Z");
  const changed = {
    status: "succeeded", attemptedAt: "2026-12-20T03:17:00.000Z",
    checkedAt: "2026-12-20T03:18:00.000Z", changed: true,
  };
  assert.deepEqual(dataUpdateCheck({
    retrievedAt: "2026-12-20T03:17:30.000Z", updateCheck: changed,
  }, now), changed);
  const unchanged = { ...changed, changed: false };
  for (const retrievedAt of ["2026-12-19T03:00:00Z", "2026-12-19T12:00:00+09:00"]) {
    assert.deepEqual(dataUpdateCheck({ retrievedAt, updateCheck: unchanged }, now), unchanged);
  }
  assert.deepEqual(dataUpdateCheck({
    retrievedAt: "2026-12-20T03:17:30Z", updateCheck: changed,
  }, now), { status: "unknown" });
  assert.deepEqual(dataUpdateCheck({
    retrievedAt: "invalid", updateCheck: changed,
  }, now), { status: "unknown" });
});

test("loadManifest omits malformed optional checks but preserves valid shelter data", (t) => {
  const record = {
    status: "succeeded",
    attemptedAt: "2026-12-01T03:17:00.000Z",
    checkedAt: "2026-12-01T03:18:00.000Z",
    changed: false,
  };
  const dir = dataDirWith({ "manifest.json": { ...manifest, updateCheck: record } });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const valid = loadManifest(dir);
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.data, { ...manifest, updateCheck: record });
  for (const bad of [
    { ...record, checkedAt: "2026-11-31T03:18:00.000Z" },
    { ...record, checkedAt: "2026-12-01T03:18:00.000" },
    { ...record, checkedAt: "2026-12-01T03:18:00.000Z\n" },
    { ...record, extra: 1 },
    // A successful comparison of an earlier generation cannot attest this one.
    { ...record, attemptedAt: "2026-11-30T03:17:00.000Z", checkedAt: "2026-11-30T03:18:00.000Z" },
    // This bundle already existed before the claimed changing attempt.
    { ...record, changed: true },
    null,
  ]) {
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...manifest, updateCheck: bad }));
    const result = loadManifest(dir);
    assert.equal(result.ok, true);
    assert.deepEqual(result.data, manifest);
    assert.equal(result.source.retrievedAt, manifest.retrievedAt);
    assert.deepEqual(dataUpdateCheck(result.data), { status: "unknown" });
  }
});

test("loadManifest reads back a separate update-check record bound to the bundle (Q-04 slice 8)", (t) => {
  // Success condition: a saved no-diff success (and a later failure
  // preserving it) is shown after re-read, while retrievedAt and the
  // stale judgement stay exactly as the bundled generation left them.
  const dir = dataDirWith({ "manifest.json": manifest });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const writeRecord = (record, bundledRetrievedAt = manifest.retrievedAt) =>
    writeFileSync(join(dir, "update-check.json"),
      JSON.stringify({ version: 1, bundledRetrievedAt, record }));
  const succeeded = {
    status: "succeeded",
    attemptedAt: "2026-12-08T03:17:00.000Z",
    checkedAt: "2026-12-08T03:19:00.000Z",
    changed: false,
  };
  writeRecord(succeeded);
  const okRes = loadManifest(dir);
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.data, { ...manifest, updateCheck: succeeded });
  assert.equal(okRes.source.retrievedAt, manifest.retrievedAt);
  // A recent check never makes old bundled data fresh.
  assert.equal(
    dataFreshness(okRes.data, new Date("2027-01-15T00:00:00.000Z")).stale,
    true);
  const failed = {
    status: "failed",
    attemptedAt: "2026-12-15T03:17:00.000Z",
    lastSucceededAt: succeeded.checkedAt,
  };
  writeRecord(failed);
  assert.deepEqual(loadManifest(dir).data,
    { ...manifest, updateCheck: failed });
  assert.match(dataUpdateCheckLabel(dataUpdateCheck(loadManifest(dir).data)),
    /最終照合成功: 2026-12-08T03:19:00\.000Z/);
});

test("separate update-check record never overrides with mismatched, malformed, or older state", (t) => {
  const bundled = {
    status: "succeeded",
    attemptedAt: "2026-12-08T03:17:00.000Z",
    checkedAt: "2026-12-08T03:19:00.000Z",
    changed: false,
  };
  const dir = dataDirWith({
    "manifest.json": { ...manifest, updateCheck: bundled },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "update-check.json");
  const newer = {
    status: "succeeded",
    attemptedAt: "2026-12-15T03:17:00.000Z",
    checkedAt: "2026-12-15T03:19:00.000Z",
    changed: false,
  };
  // Counterexample: a success bound to another generation must not
  // be displayed as this bundle's check.
  for (const content of [
    JSON.stringify({ version: 1, bundledRetrievedAt: "2026-11-24T00:00:00.000Z", record: newer }),
    JSON.stringify({ version: 2, bundledRetrievedAt: manifest.retrievedAt, record: newer }),
    JSON.stringify({ version: 1, bundledRetrievedAt: manifest.retrievedAt, record: newer, extra: 1 }),
    JSON.stringify({ version: 1, bundledRetrievedAt: manifest.retrievedAt,
      record: { status: "failed", attemptedAt: newer.attemptedAt,
        lastSucceededAt: "2026-11-30T03:19:00.000Z" } }),
    JSON.stringify({ version: 1, bundledRetrievedAt: manifest.retrievedAt,
      record: { status: "never-run" } }),
    // An older attempt replayed after a newer bundled record.
    JSON.stringify({ version: 1, bundledRetrievedAt: manifest.retrievedAt,
      record: { status: "failed", attemptedAt: "2026-12-02T03:17:00.000Z",
        lastSucceededAt: null } }),
    "{not json",
  ]) {
    writeFileSync(path, content);
    const res = loadManifest(dir);
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, { ...manifest, updateCheck: bundled }, content);
  }
  // Without a bundled record the same broken file stays unknown,
  // never a fabricated success or never-run.
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(path, "{not json");
  const res = loadManifest(dir);
  assert.equal(res.ok, true);
  assert.deepEqual(res.data, manifest);
  assert.deepEqual(dataUpdateCheck(res.data), { status: "unknown" });
});

test("a newer sidecar failure retains the newest same-generation success", (t) => {
  const bundled = {
    status: "succeeded",
    attemptedAt: "2026-12-08T03:17:00.000Z",
    checkedAt: "2026-12-08T03:19:00.000Z",
    changed: false,
  };
  const failed = {
    status: "failed",
    attemptedAt: "2026-12-15T03:17:00.000Z",
    lastSucceededAt: null,
  };
  const dir = dataDirWith({});
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const writeManifest = (record) =>
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...manifest, updateCheck: record }));
  const writeRecord = (record) =>
    writeFileSync(join(dir, "update-check.json"),
      JSON.stringify({ version: 1, bundledRetrievedAt: manifest.retrievedAt, record }));
  for (const current of [
    bundled,
    { ...failed, attemptedAt: "2026-12-09T03:17:00.000Z", lastSucceededAt: bundled.checkedAt },
  ]) {
    writeManifest(current);
    for (const [lastSucceededAt, expected] of [
      [null, bundled.checkedAt],
      ["2026-12-06T03:19:00.000Z", bundled.checkedAt],
      [bundled.checkedAt, bundled.checkedAt],
      ["2026-12-12T03:19:00.000Z", "2026-12-12T03:19:00.000Z"],
    ]) {
      writeRecord({ ...failed, lastSucceededAt });
      const result = loadManifest(dir);
      assert.equal(result.ok, true);
      assert.deepEqual(result.data, { ...manifest, updateCheck: { ...failed, lastSucceededAt: expected } });
      assert.deepEqual(dataUpdateCheck(result.data), { ...failed, lastSucceededAt: expected });
      assert.equal(result.source.retrievedAt, manifest.retrievedAt);
    }
  }
  // Legacy failed manifest records remain readable, but a success from before
  // the bound generation cannot attest this bundle and must never be copied.
  writeManifest({ ...failed, attemptedAt: "2026-12-09T03:17:00.000Z",
    lastSucceededAt: "2026-11-30T03:19:00.000Z" });
  writeRecord(failed);
  assert.deepEqual(loadManifest(dir).data.updateCheck, failed);
});

test("tied or overlapping sidecar attempts cannot replace the manifest result", (t) => {
  const bundled = {
    status: "succeeded",
    attemptedAt: "2026-12-08T03:17:00.000Z",
    checkedAt: "2026-12-08T03:19:00.000Z",
    changed: false,
  };
  const dir = dataDirWith({
    "manifest.json": { ...manifest, updateCheck: bundled },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const writeRecord = (record) =>
    writeFileSync(join(dir, "update-check.json"),
      JSON.stringify({ version: 1, bundledRetrievedAt: manifest.retrievedAt, record }));
  for (const record of [
    bundled,
    { ...bundled, checkedAt: "2026-12-08T03:20:00.000Z" },
    { status: "failed", attemptedAt: bundled.attemptedAt, lastSucceededAt: null },
    { status: "failed", attemptedAt: "2026-12-08T03:18:00.000Z", lastSucceededAt: null },
    { ...bundled, attemptedAt: "2026-12-08T03:18:00.000Z",
      checkedAt: "2026-12-08T03:20:00.000Z" },
  ]) {
    writeRecord(record);
    assert.deepEqual(loadManifest(dir).data, { ...manifest, updateCheck: bundled });
  }
  // Match the writer: a distinct attempt may begin exactly when the previous
  // success finished (equal completion is not a tied attempt).
  const next = { status: "failed", attemptedAt: bundled.checkedAt, lastSucceededAt: null };
  writeRecord(next);
  assert.deepEqual(loadManifest(dir).data.updateCheck, { ...next, lastSucceededAt: bundled.checkedAt });
});

test("a sidecar never-run requires an actual non-future generation", (t) => {
  const dir = dataDirWith({});
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const never = { status: "never-run" };
  for (const retrievedAt of ["2999-12-01T00:00:00.000Z", "2026-11-31T00:00:00.000Z"]) {
    const legacy = { ...manifest, retrievedAt };
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(legacy));
    writeFileSync(join(dir, "update-check.json"), JSON.stringify({
      version: 1, bundledRetrievedAt: retrievedAt, record: never,
    }));
    const result = loadManifest(dir);
    assert.equal(result.ok, true);
    assert.deepEqual(result.data, legacy);
    assert.deepEqual(dataUpdateCheck(result.data), { status: "unknown" });
    // Do not change the established reader for an embedded legacy record.
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...legacy, updateCheck: never }));
    assert.deepEqual(loadManifest(dir).data.updateCheck, never);
  }
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, "update-check.json"), JSON.stringify({
    version: 1, bundledRetrievedAt: manifest.retrievedAt, record: never,
  }));
  assert.deepEqual(loadManifest(dir).data.updateCheck, never);
});

test("calendar rollover cannot attest a bundle but does not stop reading it", (t) => {
  const check = {
    status: "succeeded", attemptedAt: "2026-12-01T03:17:00.000Z",
    checkedAt: "2026-12-01T03:18:00.000Z",
  };
  const dir = dataDirWith({});
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const changed of [true, false]) {
    const retrievedAt = changed ? "2026-11-31T03:17:30.000Z" : "2026-11-31T03:17:30Z";
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({
      ...manifest, retrievedAt, updateCheck: { ...check, changed },
    }));
    const result = loadManifest(dir);
    assert.equal(result.ok, true);
    assert.equal(result.data.retrievedAt, retrievedAt);
    assert.deepEqual(dataUpdateCheck(result.data), { status: "unknown" });
    assert.equal(Object.hasOwn(result.data, "updateCheck"), false);
  }
});

test("data loaders reject an invalid dataDir as invalid-input", () => {
  for (const dataDir of ["", 42, null, {}]) {
    for (const res of [
      loadManifest(dataDir),
      loadPrefectureRows("14", dataDir),
      loadPetStatus(dataDir),
    ]) {
      assert.equal(res.ok, false);
      assert.equal(res.error.kind, "invalid-input");
      assert.match(res.error.message, /dataDir must be a non-empty string/);
    }
  }
});

test("loadPrefectureRows rejects generation, identity and count mismatches", (t) => {
  const base = { prefecture: "神奈川県", code: "14", rows: [row] };
  const dir = dataDirWith({ "manifest.json": manifest, "14.json": base });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [content, detail] of [
    [{ ...base, rows: [] }, /empty/],
    [{ ...base, rows: [row, row] }, /row count/],
    [{ ...base, code: "13" }, /prefecture code/],
    [{ ...base, code: undefined }, /prefecture code/],
    [{ ...base, retrievedAt: "2000-01-01" }, /generation/],
    [{ ...base, retrievedAt: "invalid" }, /generation/],
    [{ ...base, retrievedAt: null }, /generation/],
  ]) {
    writeFileSync(join(dir, "14.json"), JSON.stringify(content));
    const result = loadPrefectureRows("14", dir);
    assert.equal(result.ok, false, JSON.stringify(content));
    assert.equal(result.error.kind, "parse");
    assert.match(result.error.message, detail);
  }
  writeFileSync(join(dir, "14.json"), JSON.stringify({
    ...base, retrievedAt: "2026-12-01T09:00:00+09:00",
  }));
  assert.equal(loadPrefectureRows("14", dir).ok, true);
  for (const prefectureCounts of [undefined, {}, { "神奈川県": 0 }, { "神奈川県": "1" }]) {
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...manifest, prefectureCounts }));
    const result = loadPrefectureRows("14", dir);
    assert.equal(result.ok, false);
    assert.match(result.error.message, /valid positive prefecture count/);
  }
});

// --- A1: designation conditions (row format v2 reader) ---

const emergencyV2 = [0, "室蘭市防災センター", "室蘭市1-1", 42.31, 140.97, 16, "室蘭市", "E9", "津波時は3階以上", null, null];
const shelterV2 = [1, "旭川市立北光小学校保健室", "旭川市2-2", 43.77, 142.36, 0, "旭川市", "S9", "", "要配慮者", "  "];

test("shelterConditionsFromRow distinguishes stated / blank / not-applicable / not-collected", () => {
  assert.equal(shelterRowFormatVersion(row), 1);
  assert.equal(shelterRowFormatVersion(emergencyV2), 2);
  // Legacy emergency row: remarks unknown, shelter-only fields absent by schema.
  assert.deepEqual(shelterConditionsFromRow(row), {
    remarks: { status: "not-collected" },
    acceptedPersons: { status: "not-applicable" },
    mayorNotes: { status: "not-applicable" },
  });
  // Legacy shelter row: all three unknown, never 記載なし.
  assert.deepEqual(shelterConditionsFromRow([1, "x", "y", 35, 139, 0, "m", "S1"]), {
    remarks: { status: "not-collected" },
    acceptedPersons: { status: "not-collected" },
    mayorNotes: { status: "not-collected" },
  });
  assert.deepEqual(shelterConditionsFromRow(emergencyV2), {
    remarks: { status: "stated", text: "津波時は3階以上" },
    acceptedPersons: { status: "not-applicable" },
    mayorNotes: { status: "not-applicable" },
  });
  assert.deepEqual(shelterConditionsFromRow(shelterV2), {
    remarks: { status: "not-stated" },
    acceptedPersons: { status: "stated", text: "要配慮者" },
    mayorNotes: { status: "not-stated" },
  });
});

test("loadPrefectureRows accepts v2 rows only under a v2 manifest generation", () => {
  const manifestV2 = { ...manifest, rowFormatVersion: 2, prefectureCounts: { "神奈川県": 2 } };
  const fileV2 = { prefecture: "神奈川県", code: "14", rowFormatVersion: 2, rows: [emergencyV2, shelterV2] };
  const okDir = dataDirWith({ "manifest.json": manifestV2, "14.json": fileV2 });
  const res = loadPrefectureRows("14", okDir);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.data.rows[0].slice(8), ["津波時は3階以上", null, null]);
  for (const [m, f, detail] of [
    // v2 rows under a legacy manifest: mixed generation.
    [{ ...manifest, prefectureCounts: { "神奈川県": 2 } }, fileV2, /does not match the manifest generation/],
    // v1 rows under a v2 manifest: mixed generation the other way.
    [{ ...manifest, rowFormatVersion: 2 }, { prefecture: "神奈川県", code: "14", rows: [row] }, /does not match the manifest generation/],
    // Declared file version disagrees with its rows.
    [manifestV2, { ...fileV2, rowFormatVersion: 1 }, /does not match the rows/],
    // Unknown declared version is never guessed.
    [manifestV2, { ...fileV2, rowFormatVersion: 3 }, /does not match the rows/],
    // Mixed lengths in one file.
    [manifestV2, { ...fileV2, rows: [emergencyV2, row] }, /mix row-format versions/],
    // Unknown row length.
    [manifest, { prefecture: "神奈川県", code: "14", rows: [[...row, "備考"]] }, /not a valid shelter row/],
    // Emergency row claiming a shelter-only field.
    [manifestV2, { ...fileV2, rows: [[...emergencyV2.slice(0, 9), "要配慮者", null], shelterV2] }, /invalid condition columns/],
    // Shelter row hiding acceptance limits behind null.
    [manifestV2, { ...fileV2, rows: [emergencyV2, [...shelterV2.slice(0, 9), null, ""]] }, /invalid condition columns/],
    // Non-string remarks.
    [manifestV2, { ...fileV2, rows: [[...emergencyV2.slice(0, 8), 3, null, null], shelterV2] }, /invalid condition columns/],
  ]) {
    const dir = dataDirWith({ "manifest.json": m, "14.json": f });
    const r = loadPrefectureRows("14", dir);
    assert.equal(r.ok, false, JSON.stringify(f));
    assert.equal(r.error.kind, "parse");
    assert.match(r.error.message, detail);
  }
  // Unknown manifest version fails at manifest load.
  const badManifest = dataDirWith({ "manifest.json": { ...manifest, rowFormatVersion: 3 } });
  assert.equal(loadManifest(badManifest).ok, false);
});

test("oversized bundled JSON files are refused before parsing (Q-09)", () => {
  const dir = mkdtempSync(join(tmpdir(), "skj-data-oversized-"));
  try {
    // Manifest cap is 1 MiB; the bundled manifest is ~3 KiB.
    writeFileSync(join(dir, "manifest.json"), " ".repeat(1024 * 1024 + 1));
    const badManifest = loadManifest(dir);
    assert.equal(badManifest.ok, false);
    assert.match(badManifest.error.message, /exceeds 1048576 bytes/);

    // Prefecture cap is 16 MiB; the largest bundled file is ~1.8 MiB.
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    writeFileSync(join(dir, "14.json"), " ".repeat(16 * 1024 * 1024 + 1));
    const badPrefecture = loadPrefectureRows("14", dir);
    assert.equal(badPrefecture.ok, false);
    assert.match(badPrefecture.error.message, /exceeds 16777216 bytes/);

    // Pet-status cap is 4 MiB; the bundled overlay is ~0.25 MiB.
    writeFileSync(join(dir, "pet-status.json"), " ".repeat(4 * 1024 * 1024 + 1));
    const badPet = loadPetStatus(dir);
    assert.equal(badPet.ok, false);
    assert.match(badPet.error.message, /exceeds 4194304 bytes/);

    // The same directory with normal-sized files still loads.
    writeFileSync(join(dir, "14.json"), JSON.stringify({
      prefecture: "神奈川県", code: "14", rows: [row],
    }));
    assert.equal(loadManifest(dir).ok, true);
    assert.equal(loadPrefectureRows("14", dir).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("duplicate JSON keys in bundled data fail closed, never last-wins", () => {
  const dir = dataDirWith({ "manifest.json": manifest, "14.json": { prefecture: "神奈川県", code: "14", rows: [row] } });
  // A second retrievedAt must not conceal a stale first one.
  // (Error kinds are each reader's existing kind, unchanged.)
  writeFileSync(join(dir, "manifest.json"),
    '{"source":{"name":"テスト出典","publicPageUrl":"https://example.invalid/source"},' +
    '"retrievedAt":"2020-01-01T00:00:00.000Z","retrievedAt":"2026-12-01T00:00:00.000Z"}');
  const dupManifest = loadManifest(dir);
  assert.equal(dupManifest.ok, false);
  assert.equal(dupManifest.error.kind, "io");
  // Caller after rejection: the normal manifest loads as before.
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  assert.equal(loadManifest(dir).ok, true);
  // A second prefecture must not conceal a wrong first one.
  writeFileSync(join(dir, "14.json"),
    `{"prefecture":"東京都","prefecture":"神奈川県","code":"14","rows":${JSON.stringify([row])}}`);
  const dupPref = loadPrefectureRows("14", dir);
  assert.equal(dupPref.ok, false);
  assert.equal(dupPref.error.kind, "io");
  writeFileSync(join(dir, "14.json"),
    JSON.stringify({ prefecture: "神奈川県", code: "14", rows: [row] }));
  assert.equal(loadPrefectureRows("14", dir).ok, true);
  // A second pet-overlay version must not conceal the first.
  writeFileSync(join(dir, "pet-status.json"), '{"version":2,"version":1,"records":[]}');
  const dupPet = loadPetStatus(dir);
  assert.equal(dupPet.ok, false);
  assert.equal(dupPet.error.kind, "parse");
  writeFileSync(join(dir, "pet-status.json"), '{"version":1,"records":[]}');
  assert.equal(loadPetStatus(dir).ok, true);
});
