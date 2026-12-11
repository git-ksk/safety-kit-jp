import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const terms = readFileSync(join(root, "TERMS.md"), "utf8");
const sources = readFileSync(join(root, "docs", "sources.html"), "utf8");

// P2P地震情報 commercial use was verified against the provider's official
// pages on 2026-12-12 (JSON API v2 spec + "二次利用できます"). Keep the
// verified terms recorded and do not regress to "未確認" for this source.
test("TERMS.md records the verified P2P地震情報 commercial terms", () => {
  const start = terms.indexOf("## 地震（P2P地震情報）");
  assert.ok(start >= 0, "TERMS.md missing P2P section");
  const section = terms.slice(start, terms.indexOf("\n## ", start + 1));
  for (const s of [
    "商用可否: 可です",
    "商用・非商用問わず無償",
    "登録も不要",
    "二次利用",
    "2021年4月4日",
    "CC BY 4.0",
    "無保証",
    "1分10リクエスト",
    "https://www.p2pquake.net/secondary_use/",
    "https://www.p2pquake.net/develop/json_api_v2/",
  ]) {
    assert.ok(section.includes(s), `TERMS.md P2P section missing: ${s}`);
  }
  assert.ok(!section.includes("未確認"), "P2P section must not say 未確認");
});

test("docs/sources.html matches the verified P2P terms", () => {
  assert.ok(sources.includes("商用・非商用問わず無償・登録不要で二次利用できます"));
  assert.ok(sources.includes("https://www.p2pquake.net/secondary_use/"));
  assert.ok(!sources.includes("商用可否は未確認"));
});
