import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DISASTER_TYPES, PREFECTURES } from "../packages/pwa/public/logic.js";

test("PWA build agrees with the updater on which dates belong to one generation", () => {
  const root = mkdtempSync(join(tmpdir(), "skj-generation-test-"));
  try {
    const pwa = join(root, "pwa");
    const dataDir = join(root, "data", "data");
    const out = join(root, "output");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(pwa);
    writeFileSync(join(root, "package.json"), '{"type":"module"}');
    for (const dir of ["public", "scripts"]) {
      cpSync(fileURLToPath(new URL(`../packages/pwa/${dir}/`, import.meta.url)), join(pwa, dir), { recursive: true });
    }
    const retrievedAt = "2026-12-08T00:00:00.000Z";
    const save = (name, value) => writeFileSync(join(dataDir, name), JSON.stringify(value));
    const prefecture = { prefecture: PREFECTURES[0].name, code: PREFECTURES[0].code, rows: [[0, "架空施設", "架空住所", 35, 139, 1, "", ""]] };
    const manifest = {
      source: { attribution: "テスト" },
      retrievedAt,
      counts: { emergency: 47, shelter: 0 },
      prefectureCounts: Object.fromEntries(PREFECTURES.map(p => [p.name, 1])),
      disasterMaskOrder: DISASTER_TYPES.map(t => t.id),
    };
    save("manifest.json", manifest);
    for (const pref of PREFECTURES) {
      save(`${pref.code}.json`, { ...prefecture, prefecture: pref.name, code: pref.code, retrievedAt });
    }
    save("01.json", { ...prefecture, retrievedAt: "2026-12-08T09:00:00+09:00" });
    const args = [join(pwa, "scripts", "build.mjs"), "--shelters-only", "--out", out];
    execFileSync(process.execPath, args, { stdio: "pipe" });
    const old = readFileSync(join(out, "data", "01.json"), "utf8");
    assert.equal(JSON.parse(old).retrievedAt, retrievedAt);
    for (const badDate of ["2026-12-09T00:00:00Z", null, "invalid"]) {
      save("01.json", { ...prefecture, retrievedAt: badDate });
      const bad = spawnSync(process.execPath, args, { encoding: "utf8" });
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /mixed-generation data/);
      assert.equal(readFileSync(join(out, "data", "01.json"), "utf8"), old);
    }
    // Counts can still match globally with unreadable or mislabeled data.
    for (const [badPrefecture, expected] of [
      [{ ...prefecture, code: "02" }, /prefecture name or code mismatch/],
      [{ ...prefecture, rows: [[0, "架空施設", "", 98, 139, 1, "", ""]] }, /malformed shelter row/],
      [{ ...prefecture, rows: [] }, /row count mismatch/],
    ]) {
      save("01.json", { ...badPrefecture, retrievedAt });
      const bad = spawnSync(process.execPath, args, { encoding: "utf8" });
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, expected);
      assert.equal(readFileSync(join(out, "data", "01.json"), "utf8"), old);
    }
    save("01.json", { ...prefecture, retrievedAt });
    save("manifest.json", { ...manifest, prefectureCounts: { ...manifest.prefectureCounts, [prefecture.prefecture]: 2 } });
    const wrongCount = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(wrongCount.status, 1);
    assert.match(wrongCount.stderr, /row count mismatch/);
    assert.equal(readFileSync(join(out, "data", "01.json"), "utf8"), old);
    save("manifest.json", manifest);

    // Row-format generation: v1 rows under a v2 manifest, an unknown
    // manifest version, and v2 rows under a legacy manifest all fail
    // even with matching dates and counts, keeping the prior build.
    save("manifest.json", { ...manifest, rowFormatVersion: 2 });
    const v2Manifest = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(v2Manifest.status, 1);
    assert.match(v2Manifest.stderr, /row format does not match manifest generation/);
    assert.equal(readFileSync(join(out, "data", "01.json"), "utf8"), old);
    save("manifest.json", { ...manifest, rowFormatVersion: 3 });
    const unknownVersion = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(unknownVersion.status, 1);
    assert.match(unknownVersion.stderr, /rowFormatVersion 3 is unknown/);
    assert.equal(readFileSync(join(out, "data", "01.json"), "utf8"), old);
    save("manifest.json", manifest);
    save("01.json", {
      ...prefecture, retrievedAt,
      rows: [[0, "架空施設", "架空住所", 35, 139, 1, "", "", "備考", null, null]],
    });
    const v2Rows = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(v2Rows.status, 1);
    assert.match(v2Rows.stderr, /row format does not match manifest generation/);
    assert.equal(readFileSync(join(out, "data", "01.json"), "utf8"), old);
    save("01.json", { ...prefecture, retrievedAt });

    // A late shell validation error must not discard the prior build.
    save("01.json", { ...prefecture, retrievedAt });
    const shelterIndex = readFileSync(join(out, "index.html"), "utf8");
    const shellPath = join(pwa, "public", "index.html");
    const shell = readFileSync(shellPath, "utf8");
    writeFileSync(shellPath, shell.replace("<!-- full-pwa:start -->", "<!-- broken marker -->"));
    const malformedShell = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(malformedShell.status, 1);
    assert.match(malformedShell.stderr, /Unexpected number of optional feature UI sections/);
    assert.equal(readFileSync(join(out, "index.html"), "utf8"), shelterIndex);
    assert.equal(readFileSync(join(out, "data", "01.json"), "utf8"), old);
    writeFileSync(shellPath, shell.replace("<title>", "<title>再ビルド "));
    execFileSync(process.execPath, args, { stdio: "pipe" });
    assert.match(readFileSync(join(out, "index.html"), "utf8"), /<title>再ビルド /);
    writeFileSync(join(out, "notes.txt"), "keep this");
    const mixed = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(mixed.status, 1);
    assert.match(mixed.stderr, /outside the expected PWA build layout/);
    assert.equal(readFileSync(join(out, "notes.txt"), "utf8"), "keep this");

    const shellDir = join(pwa, "public");
    const blocked = spawnSync(process.execPath, [args[0], "--out", shellDir], { encoding: "utf8" });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /separate subdirectory/);
    assert.match(readFileSync(join(shellDir, "index.html"), "utf8"), /<title>再ビルド /);

    const nestedOutput = join(pwa, "dist", "nested");
    const nested = spawnSync(process.execPath, [args[0], "--out", nestedOutput], { encoding: "utf8" });
    assert.equal(nested.status, 1);
    assert.match(nested.stderr, /separate subdirectory/);

    const unrelated = join(root, "separate");
    mkdirSync(unrelated);
    writeFileSync(join(unrelated, "notes.txt"), "unrelated");
    const existing = spawnSync(process.execPath, [args[0], "--out", unrelated], { encoding: "utf8" });
    assert.equal(existing.status, 1);
    assert.match(existing.stderr, /outside the expected PWA build layout/);
    assert.equal(readFileSync(join(unrelated, "notes.txt"), "utf8"), "unrelated");

    // A matching v2 generation builds generation-separated (A2):
    // full 11-column rows under data/v2/, while the legacy data/
    // path old shells fetch carries only the v1 projection of the
    // same generation (condition columns dropped, never rewritten
    // as 記載なし), with matching counts and retrievedAt.
    for (const pref of PREFECTURES) {
      save(`${pref.code}.json`, {
        prefecture: pref.name, code: pref.code, retrievedAt, rowFormatVersion: 2,
        rows: [[0, "架空施設", "架空住所", 35, 139, 1, "", "", "備考", null, null]],
      });
    }
    save("manifest.json", { ...manifest, rowFormatVersion: 2 });
    const outV2 = join(root, "output-v2");
    execFileSync(process.execPath, [args[0], "--shelters-only", "--out", outV2], { stdio: "pipe" });
    const builtV2 = JSON.parse(readFileSync(join(outV2, "data", "v2", "01.json"), "utf8"));
    assert.equal(builtV2.rowFormatVersion, 2);
    assert.equal(builtV2.rows[0].length, 11);
    assert.equal(builtV2.rows[0][8], "備考");
    const builtLegacy = JSON.parse(readFileSync(join(outV2, "data", "01.json"), "utf8"));
    assert.equal(builtLegacy.rowFormatVersion, 1);
    assert.deepEqual(builtLegacy.rows, [[0, "架空施設", "架空住所", 35, 139, 1, "", ""]]);
    assert.equal(builtLegacy.retrievedAt, retrievedAt);
    const legacyManifest = JSON.parse(readFileSync(join(outV2, "data", "manifest.json"), "utf8"));
    assert.equal(legacyManifest.rowFormatVersion, 1);
    assert.equal(legacyManifest.retrievedAt, retrievedAt);
    assert.deepEqual(legacyManifest.counts, manifest.counts);
    const v2ManifestBuilt = JSON.parse(readFileSync(join(outV2, "data", "v2", "manifest.json"), "utf8"));
    assert.equal(v2ManifestBuilt.rowFormatVersion, 2);
    // Rebuilding over a v2 output is a known layout; a stray file
    // inside data/v2/ is not, and must not be silently discarded.
    execFileSync(process.execPath, [args[0], "--shelters-only", "--out", outV2], { stdio: "pipe" });
    writeFileSync(join(outV2, "data", "v2", "notes.txt"), "keep this");
    const strayV2 = spawnSync(process.execPath, [args[0], "--shelters-only", "--out", outV2], { encoding: "utf8" });
    assert.equal(strayV2.status, 1);
    assert.match(strayV2.stderr, /outside the expected PWA build layout/);
    assert.equal(readFileSync(join(outV2, "data", "v2", "notes.txt"), "utf8"), "keep this");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PWA build folds a bound update-check record file into the distributed manifest", () => {
  // Q-04 slice 9 representative path: weekly check writes
  // update-check.json next to the bundled manifest; the build carries
  // it into the distributed manifest the app already displays, with
  // retrievedAt unchanged. A record bound to another generation is
  // not adopted and does not block the build.
  const root = mkdtempSync(join(tmpdir(), "skj-update-check-build-"));
  try {
    const pwa = join(root, "pwa");
    const dataDir = join(root, "data", "data");
    const out = join(root, "output");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(pwa);
    writeFileSync(join(root, "package.json"), '{"type":"module"}');
    for (const dir of ["public", "scripts"]) {
      cpSync(fileURLToPath(new URL(`../packages/pwa/${dir}/`, import.meta.url)), join(pwa, dir), { recursive: true });
    }
    const retrievedAt = "2026-12-08T00:00:00.000Z";
    const save = (name, value) => writeFileSync(join(dataDir, name), JSON.stringify(value));
    const prefecture = { prefecture: PREFECTURES[0].name, code: PREFECTURES[0].code, rows: [[0, "架空施設", "架空住所", 35, 139, 1, "", ""]] };
    save("manifest.json", {
      source: { attribution: "テスト" },
      retrievedAt,
      counts: { emergency: 47, shelter: 0 },
      prefectureCounts: Object.fromEntries(PREFECTURES.map(p => [p.name, 1])),
      disasterMaskOrder: DISASTER_TYPES.map(t => t.id),
    });
    for (const pref of PREFECTURES) {
      save(`${pref.code}.json`, { ...prefecture, prefecture: pref.name, code: pref.code, retrievedAt });
    }
    const record = {
      status: "succeeded",
      attemptedAt: "2026-12-15T18:17:00.000Z",
      checkedAt: "2026-12-15T18:20:00.000Z",
      changed: false,
    };
    const args = [join(pwa, "scripts", "build.mjs"), "--shelters-only", "--out", out];
    save("update-check.json", { version: 1, bundledRetrievedAt: retrievedAt, record });
    execFileSync(process.execPath, args, { stdio: "pipe" });
    const built = JSON.parse(readFileSync(join(out, "data", "manifest.json"), "utf8"));
    assert.deepEqual(built.updateCheck, record);
    assert.equal(built.retrievedAt, retrievedAt);
    // Counterexample: the same success bound to another generation
    // must not be shown as this bundle's check.
    save("update-check.json", { version: 1, bundledRetrievedAt: "2026-12-01T00:00:00.000Z", record });
    execFileSync(process.execPath, args, { stdio: "pipe" });
    const rebuilt = JSON.parse(readFileSync(join(out, "data", "manifest.json"), "utf8"));
    assert.equal(Object.hasOwn(rebuilt, "updateCheck"), false);
    assert.equal(rebuilt.retrievedAt, retrievedAt);
    // A malformed sidecar neither blocks the build nor invents one.
    writeFileSync(join(dataDir, "update-check.json"), "{not json");
    execFileSync(process.execPath, args, { stdio: "pipe" });
    const afterBroken = JSON.parse(readFileSync(join(out, "data", "manifest.json"), "utf8"));
    assert.equal(Object.hasOwn(afterBroken, "updateCheck"), false);

    // Exactly 64 KiB is accepted, but the same valid JSON plus one byte
    // must be ignored without stopping the build.
    const sidecarPath = join(dataDir, "update-check.json");
    const payload = JSON.stringify({ version: 1, bundledRetrievedAt: retrievedAt, record });
    const padded = payload.padEnd(64 * 1024, " ");
    const rebuild = () => execFileSync(process.execPath, args, { stdio: "pipe", timeout: 10000 });
    const readManifest = (relative = "data/manifest.json") =>
      JSON.parse(readFileSync(join(out, relative), "utf8"));
    writeFileSync(sidecarPath, padded);
    rebuild();
    assert.deepEqual(readManifest().updateCheck, record);
    writeFileSync(sidecarPath, padded + " ");
    rebuild();
    assert.equal(Object.hasOwn(readManifest(), "updateCheck"), false);

    // Non-regular and externally linked sidecars cannot stall the
    // optional read or inject a result.
    rmSync(sidecarPath);
    mkdirSync(sidecarPath);
    rebuild();
    assert.equal(Object.hasOwn(readManifest(), "updateCheck"), false);
    rmSync(sidecarPath, { recursive: true });
    if (process.platform !== "win32") {
      const outside = join(root, "separate-valid-record.json");
      writeFileSync(outside, payload);
      symlinkSync(outside, sidecarPath);
      rebuild();
      assert.equal(Object.hasOwn(readManifest(), "updateCheck"), false);
      rmSync(sidecarPath);
      execFileSync("mkfifo", [sidecarPath]);
      rebuild();
      assert.equal(Object.hasOwn(readManifest(), "updateCheck"), false);
      rmSync(sidecarPath);
    }

    // Repeat on the actual v2 distribution path: only the manifest
    // check record changes; all 47 full rows/hashes, legacy projected
    // rows, source manifest, retrieval date and counts are unaffected.
    for (const pref of PREFECTURES) {
      save(`${pref.code}.json`, {
        ...prefecture, prefecture: pref.name, code: pref.code, retrievedAt,
        rowFormatVersion: 2, rows: [[...prefecture.rows[0], "備考", null, null]],
      });
    }
    const sourcePath = join(dataDir, "manifest.json");
    save("manifest.json", { ...JSON.parse(readFileSync(sourcePath, "utf8")),
      rowFormatVersion: 2, updateCheck: record });
    const sourceBytes = readFileSync(sourcePath, "utf8");
    rebuild();
    const legacyBefore = readManifest();
    const v2Before = readManifest("data/v2/manifest.json");
    const filesBefore = PREFECTURES.map(({ code }) => ({
      code,
      full: readFileSync(join(out, "data", "v2", `${code}.json`), "utf8"),
      legacy: readFileSync(join(out, "data", `${code}.json`), "utf8"),
    }));
    const nextSuccess = { ...record, attemptedAt: "2026-12-20T18:17:00.000Z",
      checkedAt: "2026-12-20T18:20:00.000Z" };
    save("update-check.json", { version: 1, bundledRetrievedAt: retrievedAt, record: nextSuccess });
    rebuild();
    assert.deepEqual(readManifest(), { ...legacyBefore, updateCheck: nextSuccess });
    assert.deepEqual(readManifest("data/v2/manifest.json"), { ...v2Before, updateCheck: nextSuccess });
    const later = { status: "failed", attemptedAt: "2026-12-22T18:17:00.000Z",
      lastSucceededAt: nextSuccess.checkedAt };
    save("update-check.json", { version: 1, bundledRetrievedAt: retrievedAt, record: later });
    rebuild();
    const expected = later;
    assert.deepEqual(readManifest(), { ...legacyBefore, updateCheck: expected });
    assert.deepEqual(readManifest("data/v2/manifest.json"), { ...v2Before, updateCheck: expected });
    assert.equal(v2Before.retrievedAt, retrievedAt);
    assert.equal(legacyBefore.retrievedAt, retrievedAt);
    assert.equal(readFileSync(sourcePath, "utf8"), sourceBytes);
    for (const { code, full, legacy } of filesBefore) {
      assert.equal(readFileSync(join(out, "data", "v2", `${code}.json`), "utf8"), full);
      assert.equal(readFileSync(join(out, "data", `${code}.json`), "utf8"), legacy);
      assert.equal(v2Before.prefectureSha256[code], createHash("sha256").update(full).digest("hex"));
      assert.deepEqual(JSON.parse(legacy).rows, JSON.parse(full).rows.map(row => row.slice(0, 8)));
      assert.equal(JSON.parse(full).retrievedAt, retrievedAt);
      assert.equal(JSON.parse(legacy).retrievedAt, retrievedAt);
    }
    writeFileSync(sidecarPath, "{not json");
    rebuild();
    assert.deepEqual(readManifest(), legacyBefore);
    assert.deepEqual(readManifest("data/v2/manifest.json"), v2Before);
    assert.equal(readFileSync(sourcePath, "utf8"), sourceBytes);

  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
