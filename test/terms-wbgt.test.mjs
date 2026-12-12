import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const terms = readFileSync(join(root, "TERMS.md"), "utf8");
const sources = readFileSync(join(root, "docs", "sources.html"), "utf8");

// WBGT terms verified against the MOE site's official pages on 2026-12-12:
// the electronic data service is explicitly excluded from PDL1.0, so
// commercial use / redistribution must stay unconfirmed (fail-closed).
test("TERMS.md records WBGT electronic-service terms as PDL1.0-excluded", () => {
  const start = terms.indexOf("## 暑さ指数（WBGT）・熱中症アラート");
  assert.ok(start >= 0, "TERMS.md missing WBGT section");
  const section = terms.slice(start, terms.indexOf("\n## ", start + 1));
  for (const s of [
    "商用可否: 未確認です",
    "本利用ルールが適用されないコンテンツ",
    "暑さ指数（WBGT）電子情報提供サービス",
    "PDL1.0 で商用・再配布可とはみなさないでください",
    "参考情報",
    "正式発表",
    "同梱・再配布、プロキシ集約、定期取得（ポーリング）",
    "getForecastData",
    "getSurveyData",
    "最大25,000件",
    "アラート発表情報はこの WebAPI の対象外",
    "https://www.wbgt.env.go.jp/data_service.php",
    "https://www.wbgt.env.go.jp/tos.php",
    "値ごとの定義表は仕様書のどこにもありません",
    "10倍整数",
    "wbgt_data_api_service_manual.pdf",
    "1日4ファイル",
    "アラートCSVの",
    "データ形式節はなく",
    "発表無し:0",
    "発表時間外:9",
    "ファイル欠落とは別です",
    "「非発表」では",
    "なく不明（fail-closed）",
    "alert_20240412_05.csv",
    "アラートがなかったことを示すものではありません",
  ]) {
    assert.ok(section.includes(s), `TERMS.md WBGT section missing: ${s}`);
  }
});

test("docs/sources.html carries the WBGT source row with the same caveats", () => {
  assert.ok(sources.includes("暑さ指数（WBGT）・熱中症アラート過去配信"));
  assert.ok(sources.includes("電子情報提供サービスは利用規約でPDL1.0適用外"));
  assert.ok(sources.includes("商用・再配布の可否は未確認です"));
  assert.ok(sources.includes("https://www.wbgt.env.go.jp/data_service.php"));
});
