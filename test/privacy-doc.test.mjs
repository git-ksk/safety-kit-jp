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
    "津波警報等取得",
    "地震取得",
    "住所ジオコーディング",
    "ハザード判定",
    "標高取得",
    "地震ハザード確率",
    "watcher のポーリング",
    "watcher の通知（ntfy / Discord / Slack）",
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


test("PRIVACY.md disclosures are scoped and accurate", () => {
  // Hazard default zoom is 17 (a few hundred metres), not 14.
  assert.match(privacy, /ズーム17/);
  assert.ok(!privacy.includes("ズーム14"));
  // PWA prefecture filename reaches the hosting server logs.
  assert.match(privacy, /data\/<都道府県コード>\.json/);
  assert.match(privacy, /アクセスログ/);
  // Watcher state: pending titles/place names and single
  // area/municipality config persist in plaintext; sensitive file.
  assert.match(privacy, /未達通知キュー/);
  assert.match(privacy, /平文/);
  assert.match(privacy, /0600/);
  assert.ok(!privacy.includes("名前・座標そのものは保存\n  しません"));
  // User-Agent claim is scoped: fixed string only on Node surfaces.
  assert.match(privacy, /PWA は\nブラウザが付ける通常の User-Agent/);
  // Automatic traffic is disclosed, not only explicit actions.
  assert.match(privacy, /定期ポーリング/);
  assert.match(privacy, /バックグラウンド再検証/);
  // --address pre-send noted; no absolute "saves nothing" claim.
  assert.match(privacy, /--address` の場合は先にジオコーディング/);
  assert.ok(!privacy.includes("自分では何も保存しません"));
});
