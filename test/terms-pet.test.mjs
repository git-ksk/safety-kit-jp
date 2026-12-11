import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const terms = readFileSync(join(root, "TERMS.md"), "utf8");
const sources = readFileSync(join(root, "docs", "sources.html"), "utf8");

// Funabashi/Kawaguchi publish open data under CC BY, but that license only
// covers datasets listed in their open-data catalog/list pages. The pet
// sources (a disaster-page PDF and a general shelter page) are not
// confirmed catalog datasets, so commercial use stays unconfirmed
// (verified 2026-12-12). Do not regress to claiming CC BY for them.
test("TERMS.md keeps Funabashi/Kawaguchi pet rows unconfirmed for commercial use", () => {
  const start = terms.indexOf("## ペット同行可否");
  assert.ok(start >= 0, "TERMS.md missing pet section");
  const section = terms.slice(start, terms.indexOf("\n## ", start + 1));
  for (const s of [
    "船橋市（143行）",
    "川口市（83行）",
    "オープンデータカタログ／一覧ページに掲載された",
    "CC BY適用とはみなさず、商用可否は未確認のままです",
    "https://www.city.funabashi.lg.jp/shisei/toukei/002/opendata.html",
    "https://www.city.kawaguchi.lg.jp/soshiki/01020/020/5/4512.html",
  ]) {
    assert.ok(section.includes(s), `TERMS.md pet section missing: ${s}`);
  }
});

// Kobe's pet rows come from the catalog dataset itself under CC BY
// (attribution required, commercial use allowed), while Hamamatsu's
// manual PDF is not confirmed to be data published as open data under
// the city's CC BY 2.1 JP terms, so it stays unconfirmed
// (verified 2026-12-12).
test("TERMS.md records Kobe pet rows as CC BY and Hamamatsu as unconfirmed", () => {
  const start = terms.indexOf("## ペット同行可否");
  const section = terms.slice(start, terms.indexOf("\n## ", start + 1));
  for (const s of [
    "収録300行中269行",
    "神戸市（10行）",
    "浜松市（33行）",
    "商用を含め利用できます",
    "このPDFがその対象データ（カタログ掲載データセット）とは",
    "https://catalog.city.kobe.lg.jp/dataset/evacuation",
    "https://data.city.kobe.lg.jp/policy/",
    "https://www.city.hamamatsu.shizuoka.jp/koho2/opendata/kiyaku.html",
  ]) {
    assert.ok(section.includes(s), `TERMS.md pet section missing: ${s}`);
  }
});

test("docs/sources.html matches the pet terms scope", () => {
  assert.ok(sources.includes("船橋市・川口市（計226行）のCC BYはオープンデータカタログ／一覧掲載分のみが対象"));
  assert.ok(sources.includes("未確認のままです（2026-12-12確認）"));
  assert.ok(sources.includes("神戸市（10行）はカタログ掲載データセット自体が出典でCC BY（表示条件付き、商用可）"));
  assert.ok(sources.includes("浜松市（33行）は出典マニュアルPDFが市のオープンデータ利用規約の対象データとは確認できないため未確認のままです"));
});
