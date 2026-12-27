import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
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
    "背景地図（PWA、",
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

test("release-smoke registry disclosure is scoped to the opt-in developer route", () => {
  const disclosure = privacy.split("## 開発者が明示実行する配布前受入（本体の実行時通信とは別）")[1]?.split("## 端末内に保存されるもの")[0];
  assert.ok(disclosure);
  assert.match(disclosure, /node scripts\/release-smoke\.mjs/);
  assert.match(disclosure, /registry\.npmjs\.org/);
  assert.match(disclosure, /パッケージ名・版数/);
  assert.match(disclosure, /User-Agent・通信元 IP アドレス/);
  assert.match(disclosure, /CLI\/MCP\/PWA の通常利用にこの通信経路はありません/);
  assert.match(disclosure, /OS レベルの通信隔離ではありません/);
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

test("direct process.env references in package TS entry directories match the three disclosed notification vars (Q-09)", () => {
  // Inventory direct literal process.env references in the enumerated
  // source files; this is not an analysis of indirect or dynamic access.
  const found = [];
  let envMentions = 0;
  for (const pkg of readdirSync(join(root, "packages"))) {
    const srcDir = join(root, "packages", pkg, "src");
    let names;
    try {
      names = readdirSync(srcDir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".ts")) continue;
      const src = readFileSync(join(srcDir, name), "utf8");
      envMentions += src.split("process.env").length - 1;
      for (const m of src.matchAll(/process\.env\.([A-Z0-9_]+)/g)) {
        found.push(`${pkg}/${name}:${m[1]}`);
      }
    }
  }
  assert.deepEqual(found.sort(), [
    "cli/index.ts:SAFETY_KIT_JP_DISCORD_WEBHOOK_URL",
    "cli/index.ts:SAFETY_KIT_JP_NTFY_URL",
    "cli/index.ts:SAFETY_KIT_JP_SLACK_WEBHOOK_URL",
  ]);
  assert.equal(envMentions, 3);
  const cliDoc = readFileSync(join(root, "docs", "cli.html"), "utf8");
  for (const name of [
    "SAFETY_KIT_JP_NTFY_URL",
    "SAFETY_KIT_JP_DISCORD_WEBHOOK_URL",
    "SAFETY_KIT_JP_SLACK_WEBHOOK_URL",
  ]) {
    assert.ok(cliDoc.includes(name), `docs/cli.html missing ${name}`);
  }
});

test("public basemap standard display and explicit browsing controls and sole external route are disclosed", () => {
  const route = privacy.split("\n").find((line) => line.startsWith("| 背景地図（PWA、"));
  assert.ok(route);
  assert.match(route, /表示・移動・拡大縮小・入力座標へ戻る・失敗タイルの再取得/);
  assert.match(route, /ズーム12〜18/);
  assert.match(route, /操作した表示範囲付近のおおよその位置/);
  assert.match(route, /通信元IPアドレス/);
  assert.match(route, /正確な緯度・経度、住所、検索結果/);
  assert.match(route, /公開用の避難所検索と背景地図の限定版でも検索後の標準表示・明示操作時にこの通信経路を使います/);
  assert.match(route, /初期表示・現在地取得のみ・座標なし一覧ではタイルを取得しません/);
  assert.match(route, /検索前に送信先と自動表示停止設定を明示/);
  assert.match(readme, /背景地図（検索後の標準表示、明示表示・移動・拡大縮小・入力座標へ戻る・失敗時の明示再取得、ズーム12〜18）/);
});
