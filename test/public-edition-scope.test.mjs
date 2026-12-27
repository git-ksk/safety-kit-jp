import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (name) => readFileSync(join(root, name), "utf8");

// Since 2026-12-27 the published PWA is shelter search plus the
// online basemap shown by default after a coordinate search
// (auto-display can be turned off in settings). Current-scope statements in
// README/TERMS/ROADMAP must not still describe it as shelter-only;
// dated historical records elsewhere in ROADMAP/CHANGELOG are exempt
// because the assertions below target only the current-scope phrases.
test("current public-edition scope includes the basemap", () => {
  const readme = read("README.md");
  const terms = read("TERMS.md");
  const roadmap = read("ROADMAP.md");
  assert.ok(!readme.includes("公開用の避難所検索限定版"));
  assert.ok(readme.includes("公開用の避難所検索と背景地図の限定版"));
  assert.ok(!terms.includes("配布候補の避難所検索のみ版"));
  assert.ok(
    terms.includes("公開用の避難所検索と背景地図の限定版は住所検索を含みません"),
  );
  assert.ok(!roadmap.includes("現時点の公開版は避難場所検索のみ"));
  assert.ok(!roadmap.includes("公開版は避難場所検索に限定したまま"));
  assert.ok(!roadmap.includes("明示操作で取得するオンライン背景地図のみ"));
  assert.ok(!roadmap.includes("公開版は避難場所検索と明示操作の背景地図に限定したまま"));
  assert.ok(
    roadmap.includes(
      "現時点の公開版は避難場所検索と、座標検索後に基本表示するオンライン背景地図（自動表示オフ設定あり）のみ",
    ),
  );
  assert.ok(
    roadmap.includes("公開版は避難場所検索と、座標検索後に基本表示する背景地図（自動表示オフ設定あり）に限定したまま"),
  );
});
