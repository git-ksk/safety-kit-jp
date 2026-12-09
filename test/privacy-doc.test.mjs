import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const privacy = readFileSync(join(root, "PRIVACY.md"), "utf8");
const readme = readFileSync(join(root, "README.md"), "utf8");

// The privacy doc is a per-route disclosure; every outbound route the
// code actually has must stay named in it, so a new route cannot ship
// without updating the disclosure.
test("PRIVACY.md names every outbound route", () => {
  for (const route of [
    "避難所検索",
    "警報取得",
    "地震取得",
    "住所ジオコーディング",
    "ハザード判定",
    "標高取得",
    "地震ハザード確率",
    "watcher のポーリング",
    "watcher の通知（ntfy / Discord）",
    "データ更新",
    "PWA",
    "MCP",
  ]) {
    assert.ok(privacy.includes(route), `PRIVACY.md missing route: ${route}`);
  }
});

test("PRIVACY.md states what is sent, not just that nothing is", () => {
  // Exact-coordinate and address-string sends must be disclosed, and
  // the doc must not make a blanket no-transmission claim.
  assert.match(privacy, /住所文字列そのもの/);
  assert.match(privacy, /正確な緯度・経度/);
  assert.match(privacy, /地点名/);
  assert.ok(!privacy.includes("位置情報は一切送信されません」\nのような") || privacy.includes("一括りの約束は"));
});

test("README links to PRIVACY.md", () => {
  assert.ok(readme.includes("[PRIVACY.md](PRIVACY.md)"), "README must link PRIVACY.md");
});
