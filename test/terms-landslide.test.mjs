import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const terms = readFileSync(join(root, "TERMS.md"), "utf8");
const sources = readFileSync(join(root, "docs", "sources.html"), "utf8");

// The A33 (landslide warning zones) FY2025 permission Excel was read on
// 2026-12-12: Kyoto forbids commercial secondary use, while the other
// five conditional prefectures only restrict use as application
// evidence, note the map is approximate, or require attribution.
// The nationwide tile includes Kyoto, so it must never be described
// as cleared for commercial use.
test("TERMS.md records Kyoto A33 non-commercial condition from the Excel", () => {
  const start = terms.indexOf("## ハザード判定（土砂災害3レイヤー）");
  assert.ok(start >= 0, "TERMS.md missing landslide section");
  const section = terms.slice(start, terms.indexOf("\n## ", start + 1));
  for (const s of [
    "京都府は「データの二次利用における",
    "制限（商用利用不可）」",
    "全国タイルを商用可と謳わないで",
    "https://nlftp.mlit.go.jp/ksj/gml/codelist/A33_permision_R7.xlsx",
  ]) {
    assert.ok(section.includes(s), `TERMS.md landslide section missing: ${s}`);
  }
  assert.ok(!section.includes("本文は未確認"), "stale unconfirmed note remains");
});

test("docs/sources.html records Kyoto A33 non-commercial condition", () => {
  assert.ok(
    sources.includes("京都府が二次利用における商用利用不可"),
    "docs/sources.html missing Kyoto condition",
  );
  assert.ok(
    !sources.includes("条件本文は未確認"),
    "stale unconfirmed note remains in docs/sources.html",
  );
});
