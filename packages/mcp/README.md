# @safety-kit-jp/mcp

MCP (Model Context Protocol) stdio adapter for safety-kit-jp. Exposes
offline shelter search, JMA warnings, recent earthquakes, and coordinate
hazard lookup as MCP tools
so AI agents can query them directly. Dependency-free: the small JSON-RPC
subset MCP needs (`initialize`, `ping`, `tools/list`, `tools/call`) is
implemented directly, keeping the offline-first property intact.

日本の防災データをAIエージェントから引けるようにするMCPアダプタです。

## ツール

| ツール | 内容 | ネットワーク |
| --- | --- | --- |
| `search_shelters` | 座標近くの指定緊急避難場所・指定避難所を距離順に検索（`disasterType` / `limit` / `radiusKm` / `prefectures`） | 不要（同梱データ） |
| `get_warnings` | 気象庁の現在発表中の警報・注意報（`area` / `limit`） | 必要 |
| `get_quakes` | 最近の地震（`minScale` / `limit`） | 必要 |
| `get_hazard` | 座標のハザード判定（`lat` / `lon` / `layers` / `zoom`）。`not-colored`・`no-tile` は安全を意味しない | 必要 |

すべての結果には出典（`source`：出典名・URL・取得/発表時刻）と免責表示が
含まれます。取得失敗時はデータをでっち上げず `isError: true` でエラー種別と
メッセージを返します（fail-closed）。引数は厳密に検証され、未知のキーは
拒否されます。

## 使い方

```bash
npm install
npm run build
node packages/mcp/dist/cli.js   # stdio で MCP を話す
```

MCPクライアント設定例:

```json
{
  "mcpServers": {
    "safety-kit-jp": {
      "command": "node",
      "args": ["/path/to/safety-kit-jp/packages/mcp/dist/cli.js"]
    }
  }
}
```

## ⚠️ 注意 / Disclaimer

本ツールは公式の緊急速報（緊急地震速報・Jアラート等）の代替ではありません。
緊急時は自治体・気象庁・報道機関の公式情報を確認してください。避難所データは
最新でない場合や未掲載の場合があります。最新の指定状況は各市町村に
ご確認ください。表示側では出典と取得・発表時刻を併記してください。

## ライセンス

MIT（同梱データの利用条件はリポジトリの README「データ源と出典」を参照）
