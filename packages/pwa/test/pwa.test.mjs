import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  PREFECTURES,
  formatDistance,
  haversineKm,
  parseCoordinateInput,
  parsePrefectureData,
  parseRow,
  searchRecords,
} from "../public/logic.js";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = join(packageDir, "public");
const readPublic = (name) => readFileSync(join(publicDir, name), "utf8");

// Rows: [kind, name, address, lat, lon, mask, municipality, commonId]
// mask: tsunami=16, earthquake=8, flood=1
const rows = [
  [0, "近い津波避難場所", "横浜市西区1-1", 35.466, 139.623, 16 | 8, "横浜市", "E1"],
  [0, "遠い洪水避難場所", "横浜市港北区2-2", 35.53, 139.63, 1, "横浜市", "E2"],
  [1, "中間の指定避難所", "横浜市中区3-3", 35.44, 139.64, 0, "横浜市", "S1"],
];
const records = rows.map((r) => parseRow(r, "神奈川県"));

test("haversineKm matches @safety-kit-jp/shelters semantics", () => {
  const d = haversineKm(35.4657, 139.6223, 35.6812, 139.7671); // Yokohama -> Tokyo
  assert.ok(d > 25 && d < 30, `got ${d}`);
  assert.equal(haversineKm(35.4657, 139.6223, 35.4657, 139.6223), 0);
});

test("parseRow decodes kind and disaster mask", () => {
  assert.equal(records[0].kind, "emergency");
  assert.equal(records[0].kindLabel, "指定緊急避難場所");
  assert.deepEqual(
    records[0].disasterTypes.map((t) => t.id),
    ["earthquake", "tsunami"],
  );
  assert.equal(records[2].kind, "shelter");
  assert.deepEqual(records[2].disasterTypes, []);
});

test("parseRow rejects malformed rows instead of guessing", () => {
  assert.equal(parseRow([2, "x", "y", 35, 139, 0, "m", "id"], "神奈川県"), null);
  assert.equal(parseRow([0, "", "y", 35, 139, 0, "m", "id"], "神奈川県"), null);
  assert.equal(parseRow([0, "x", "y", 999, 139, 0, "m", "id"], "神奈川県"), null);
  assert.equal(parseRow([0, "x", "y", 35, 139, 256, "m", "id"], "神奈川県"), null);
  assert.equal(parseRow([0, "x", "y", 35, 139, 1.5, "m", "id"], "神奈川県"), null);
  assert.equal(parseRow("nope", "神奈川県"), null);
});

test("parsePrefectureData fails closed on structure, counts skipped rows", () => {
  assert.throws(() => parsePrefectureData(null));
  assert.throws(() => parsePrefectureData({ rows: [] }));
  assert.throws(() => parsePrefectureData({ prefecture: "神奈川県", rows: {} }));
  const parsed = parsePrefectureData({
    prefecture: "神奈川県",
    code: "14",
    rows: [...rows, [9, "壊れた行", "", 0, 0, 0, "", ""]],
  });
  assert.equal(parsed.records.length, 3);
  assert.equal(parsed.skipped, 1);
});

test("searchRecords sorts nearest first and respects limit/radius", () => {
  const hits = searchRecords(records, { lat: 35.4657, lon: 139.6223 });
  assert.equal(hits[0].name, "近い津波避難場所");
  const distances = hits.map((h) => h.distanceKm);
  assert.deepEqual(distances, [...distances].sort((a, b) => a - b));
  assert.equal(
    searchRecords(records, { lat: 35.4657, lon: 139.6223, limit: 1 }).length,
    1,
  );
  assert.equal(
    searchRecords(records, { lat: 35.4657, lon: 139.6223, radiusKm: 1 }).length,
    1,
  );
});

test("disaster-type filter returns only designated emergency sites", () => {
  const hits = searchRecords(records, {
    lat: 35.4657, lon: 139.6223, disasterType: "tsunami",
  });
  assert.deepEqual(hits.map((h) => h.name), ["近い津波避難場所"]);
  // The 指定避難所 is closer than the flood site but must never match a
  // type filter: it is not designated per disaster type.
  const flood = searchRecords(records, {
    lat: 35.4657, lon: 139.6223, disasterType: "flood",
  });
  assert.deepEqual(flood.map((h) => h.name), ["遠い洪水避難場所"]);
});

test("searchRecords fails closed on invalid input", () => {
  assert.throws(() => searchRecords(records, { lat: 999, lon: 0 }));
  assert.throws(() => searchRecords(records, { lat: 35, lon: 139, disasterType: "meteor" }));
  assert.throws(() => searchRecords(records, { lat: 35, lon: 139, radiusKm: -1 }));
});

test("parseCoordinateInput rejects empty/non-numeric text", () => {
  assert.deepEqual(parseCoordinateInput("35.4657", "139.6223"), {
    lat: 35.4657, lon: 139.6223,
  });
  assert.equal(parseCoordinateInput("", "139.6223"), null);
  assert.equal(parseCoordinateInput("35.4657", "  "), null);
  assert.equal(parseCoordinateInput("abc", "139.6223"), null);
  assert.equal(parseCoordinateInput("91", "139.6223"), null);
});

test("formatDistance uses metres under 1km", () => {
  assert.equal(formatDistance(0.42), "約420m");
  assert.equal(formatDistance(1.24), "約1.2km");
  assert.equal(formatDistance(Number.NaN), "距離不明");
});

test("manifest.webmanifest is valid and its icons exist", () => {
  const manifest = JSON.parse(readPublic("manifest.webmanifest"));
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.lang, "ja");
  assert.ok(manifest.name && manifest.short_name && manifest.start_url);
  const sizes = manifest.icons.map((i) => i.sizes);
  assert.ok(sizes.includes("192x192") && sizes.includes("512x512"));
  for (const icon of manifest.icons) {
    assert.ok(existsSync(join(publicDir, icon.src)), `missing icon ${icon.src}`);
  }
});

test("service worker precaches only the shell, never prefecture data", () => {
  const sw = readPublic("service-worker.js");
  const shellBlock = sw.match(/SHELL_FILES = \[([\s\S]*?)\]/)[1];
  for (const file of ["index.html", "app.js", "logic.js", "style.css", "manifest.webmanifest"]) {
    assert.ok(shellBlock.includes(`"${file}"`), `shell precache misses ${file}`);
    assert.ok(existsSync(join(publicDir, file)), `missing shell file ${file}`);
  }
  assert.ok(!shellBlock.includes("data/"), "prefecture data must not be precached");
  assert.ok(sw.includes("staleWhileRevalidate"), "data uses runtime cache");
  // app.js and the service worker must agree on the data cache name.
  const cacheName = sw.match(/DATA_CACHE = "([^"]+)"/)[1];
  assert.ok(readPublic("app.js").includes(`DATA_CACHE = "${cacheName}"`));
});

test("UI shows attribution/disclaimer and makes no external calls", () => {
  const html = readPublic("index.html");
  assert.ok(html.includes("出典：国土地理院"));
  assert.ok(html.includes("公式の緊急速報"));
  assert.ok(html.includes("県境"), "prefecture-border limitation is disclosed");
  assert.ok(html.includes('id="data-date"'), "data date is shown");
  const app = readPublic("app.js");
  assert.ok(!/fetch\(\s*["'`]https?:/.test(app), "no external fetch");
  assert.ok(!app.includes("localStorage.setItem(PREF_KEY, els.lat"), "coords not persisted");
  assert.equal(PREFECTURES.length, 47);
  assert.equal(PREFECTURES[13].name, "神奈川県");
});

test("build script assembles a complete dist/ with validated data", () => {
  const out = mkdtempSync(join(tmpdir(), "skj-pwa-test-"));
  try {
    execFileSync(
      process.execPath,
      [join(packageDir, "scripts", "build.mjs"), "--out", out],
      { stdio: "pipe" },
    );
    for (const file of [
      "index.html", "app.js", "logic.js", "style.css",
      "manifest.webmanifest", "service-worker.js",
      "icons/icon.svg", "icons/icon-192.png", "icons/icon-512.png",
      "data/manifest.json",
    ]) {
      assert.ok(existsSync(join(out, file)), `dist misses ${file}`);
    }
    for (const pref of PREFECTURES) {
      assert.ok(
        existsSync(join(out, "data", `${pref.code}.json`)),
        `dist misses data/${pref.code}.json`,
      );
    }
    const manifest = JSON.parse(readFileSync(join(out, "data", "manifest.json"), "utf8"));
    assert.ok(manifest.source.attribution.includes("国土地理院"));
    assert.ok(manifest.retrievedAt);
    // Every file the service worker precaches exists in dist/.
    const sw = readFileSync(join(out, "service-worker.js"), "utf8");
    const shellBlock = sw.match(/SHELL_FILES = \[([\s\S]*?)\]/)[1];
    for (const [, file] of shellBlock.matchAll(/"([^"]+)"/g)) {
      if (file === "./") continue;
      assert.ok(existsSync(join(out, file)), `precached file missing in dist: ${file}`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
