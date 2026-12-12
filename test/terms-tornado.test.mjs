import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const terms = readFileSync(join(root, "TERMS.md"), "utf8");
const sources = readFileSync(join(root, "docs", "sources.html"), "utf8");

// Tornado feed/area premises verified against official JMA pages on
// 2026-12-12 (WX-N): high-frequency feed retains at least 10 minutes,
// long-term feed is hourly with an unspecified "several days" window,
// validity is about 1 hour, areas are primary subdivisions with
// 6-digit codes, and the official code table's bundling terms are
// unconfirmed, so it must stay unbundled (fail-closed). Periodic
// fetching and notification remain disabled.
test("TERMS.md records tornado feed residence and area premises", () => {
  const start = terms.indexOf("## 気象防災速報（竜巻注意／竜巻目撃）");
  assert.ok(start >= 0, "TERMS.md missing tornado section");
  const section = terms.slice(start, terms.indexOf("\n## ", start + 1));
  for (const s of [
    "VPHW50/VPHW51",
    "毎分更新",
    "直近少なくとも10分入電",
    "毎時更新",
    "数日間の全入電",
    "公式ページに明記がありません",
    "有効期間は発表から",
    "約1時間",
    "10分より短い間隔での取得が必要",
    "通知候補の判定には間に合わない",
    "一次細分区域",
    "気象情報／府県予報区・細分区域等",
    "130020 伊豆諸島北部",
    "コード表を同梱",
    "しない前提",
    "区域コードを明示的に指定する方式",
    "推測による対応付けはしません",
    "定期取得・通知・未達再送は行いません",
    "https://xml.kishou.go.jp/xmlpull.html",
    "https://xml.kishou.go.jp/xmllist.pdf",
    "https://www.jma.go.jp/jma/kishou/know/bosai/tatsumaki.html",
    "https://xml.kishou.go.jp/tec_material.html",
  ]) {
    assert.ok(section.includes(s), `TERMS.md tornado section missing: ${s}`);
  }
});

test("docs/sources.html carries the tornado source row with the same caveats", () => {
  assert.ok(sources.includes("気象防災速報（竜巻注意／竜巻目撃）"));
  assert.ok(sources.includes("直近少なくとも10分入電を掲載"));
  assert.ok(sources.includes("正確な日数は公式に明記なし"));
  assert.ok(sources.includes("同梱・再配布の可否は公式に確認できていないため本プロジェクトでは同梱しません"));
  assert.ok(sources.includes("定期取得・通知・未達再送は行いません"));
});
