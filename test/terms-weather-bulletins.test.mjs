import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const terms = readFileSync(join(root, "TERMS.md"), "utf8");
const sources = readFileSync(join(root, "docs", "sources.html"), "utf8");

// Record-rain (VPBS50/VPOA50) and volcano (VFVO50) read-only queries
// existed in core/CLI/MCP without any terms record. Premises verified
// against official JMA pages on 2026-12-12: record rain is an
// observation report (no inferred expiry, cancellation is not an
// all-clear), VPBS50 is discriminated by title and parallel legacy
// bulletins are not suppressed without confirmed identity, measured
// vs analyzed rain keeps its official qualifiers, and the volcano
// query is a bounded issuance-history sample, never a reconstruction
// of current warning state. WX-O is observation only: no delivery or
// retry before acceptance. The watcher polls both
// every cycle under the 60-second interval floor.
function section(heading) {
  const start = terms.indexOf(heading);
  assert.ok(start >= 0, `TERMS.md missing section: ${heading}`);
  return terms.slice(start, terms.indexOf("\n## ", start + 1));
}

test("TERMS.md records record-rain premises", () => {
  const s = section("## 気象防災速報（記録的短時間大雨）");
  for (const t of [
    "VPBS50",
    "VPOA50",
    "extra_l.xml",
    "数年に一度程度しか",
    "観測速報です",
    "有効期限を推測せず",
    "取消電文を安全・降雨",
    "表題",
    "同一事象で",
    "抑制せず",
    "解析雨量を",
    "地点の実測値として表示しません",
    "「約」「以上」の修飾",
    "発表区域は観測地点ではなく",
    "「雨なし／安全」とは",
    "読み取り専用の明示照会のみ",
    "追加取得・通知・未達再送は行いません",
    "https://xml.kishou.go.jp/xmlpull.html",
    "id=Kiroku",
  ]) assert.ok(s.includes(t), `record-rain section missing: ${t}`);
});

test("TERMS.md records volcano premises", () => {
  const s = section("## 噴火警報・予報");
  for (const t of [
    "VFVO50",
    "eqvol_l.xml",
    "配信履歴の標本であり",
    "現在の警戒状態を",
    "再構成するものではありません",
    "「警報なし／",
    "レベル1（活火山であることに",
    "市町村全域が警戒範囲であることを",
    "推測しません",
    "正確な日数は公式に明記がありません",
    "読み取り専用の明示照会のみ",
    "追加取得・通知・未達再送は行いません",
    "https://www.data.jma.go.jp/multi/volcano/index.html?lang=jp",
  ]) assert.ok(s.includes(t), `volcano section missing: ${t}`);
});

test("TERMS.md records designated-river flood premises", () => {
  const s = section("## 指定河川洪水予報");
  for (const t of [
    "VXKO50〜89",
    "extra_l.xml",
    "水位周知河川の水位到達情報",
    "別情報であり対象外です",
    "読み取り専用の明示照会のみで",
    "定期取得・通知・未達再送は行いません",
    "現在状態の候補に過ぎず",
    "「氾濫警報なし」「安全」を",
    "他河川・流域全体の安全を意味しません",
    "市町村や",
    "対応は推測しません",
    "InfoType は発表/訂正/取消",
    "EventID は",
    "実際の取消電文は確認できていないため",
    "区域名・レベルは不明として扱います",
    "電文の取消は予報の解除や",
    "https://xml.kishou.go.jp/jmaxml_guide_20261209_head_control_list.pdf",
  ]) assert.ok(s.includes(t), `river-flood section missing: ${t}`);
});

test("docs/sources.html carries record-rain and volcano rows", () => {
  for (const t of [
    "気象防災速報（記録的短時間大雨）</td>",
    "新形式電文 VPBS50／旧形式電文 VPOA50",
    "経過時間から有効期限を推測せず",
    "観測値と解析雨量を区別し",
    "「雨なし／安全」を意味しません",
    "噴火警報・予報</td>",
    "地震火山長期フィード eqvol_l.xml、電文 VFVO50",
    "現在の警戒状態を再構成するものではありません",
    "「警報なし／安全／終了」を意味せず",
    "指定河川洪水予報</td>",
    "電文 VXKO50〜89",
    "水位周知河川の水位到達情報（レベル２〜５氾濫情報）は別情報であり対象外です",
    "見出しのみの取消では区域名・レベルは不明",
  ]) assert.ok(sources.includes(t), `sources.html missing: ${t}`);
});
