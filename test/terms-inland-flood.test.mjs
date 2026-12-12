import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const terms = readFileSync(join(root, "TERMS.md"), "utf8");
const sources = readFileSync(join(root, "docs", "sources.html"), "utf8");

// The inland-flood (内水（雨水出水）) layer shipped in core/CLI/MCP/PWA
// as explicit-selection only, but TERMS.md had no record of it. The
// official open-data page (re-checked 2026-12-12) lists only 65
// municipalities, only those permitting open-data release, excludes
// river flooding / storm surge from the simulation, warns the assumed
// depth may differ from the actual depth, and does not draw 0-0.1m.
// "Not colored" must never be presented as "no inland-flood risk".
test("TERMS.md records inland-flood coverage and simulation premises", () => {
  const start = terms.indexOf("## ハザード判定（洪水・内水・津波・高潮）");
  assert.ok(start >= 0, "TERMS.md missing inland-flood in hazard section title");
  const section = terms.slice(start, terms.indexOf("\n## ", start + 1));
  for (const s of [
    "02_naisui_data",
    "掲載は65市町村",
    "オープンデータ化を許可する市町村のデータ",
    "明示選択時のみ判定",
    "河川の",
    "氾濫による浸水と高潮等による浸水は考慮されておらず",
    "0m〜0.1mの範囲は表示されません",
    "「内水氾濫の危険なし」と表示しないでください",
  ]) {
    assert.ok(section.includes(s), `TERMS.md hazard section missing: ${s}`);
  }
});

test("TERMS.md hazard request count covers all 7 layers", () => {
  assert.ok(
    terms.includes("（既定3・全レイヤー明示時最大7）"),
    "TERMS.md missing updated tile request count",
  );
  assert.ok(
    !terms.includes("土砂opt-in時最大6"),
    "stale max-6 tile count remains in TERMS.md",
  );
});

test("docs/sources.html still records inland-flood explicit-only coverage", () => {
  assert.ok(
    sources.includes("内水は明示時のみ、掲載65市町村のみ"),
    "docs/sources.html missing inland-flood coverage note",
  );
});
