import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
