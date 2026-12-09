# コントリビューションガイド / Contributing

safety-kit-jp への貢献を歓迎します。日本の防災データを開発者が組み込める
形にする、オフライン優先の基盤です。

Contributions are welcome. This guide is primarily in Japanese; issues and
pull requests in English are fine too.

## セットアップ

Node.js 20 以上が必要です。

```bash
git clone https://github.com/git-ksk/safety-kit-jp.git
cd safety-kit-jp
npm install
npm run build
npm test
```

テストはフィクスチャを使ってオフラインで実行できます。ネットワークに
依存するテストは追加しないでください。

README（ルート・各パッケージ）と `docs/*.html` の TypeScript 例
（Markdown の ` ```ts ` フェンス、`docs` の
`<code class="language-ts">` ブロック）は `npm test` でビルド済み
パッケージ型に対して型チェックされます。例は単体でコンパイルできる
完全な形にしてください。意図的に部分的な疑似コードは
` ```ts no-typecheck <理由> `（docs では
`data-no-typecheck="<理由>"`）と明記し、理由を必須とします
（理由なしのスキップはテストが失敗します）。

## モノレポ構成

npm workspaces のモノレポです。

| パッケージ | 内容 |
| --- | --- |
| `@safety-kit-jp/core` | 共通型、気象庁警報クライアント、P2P地震情報クライアント、座標ハザード判定 |
| `@safety-kit-jp/data` | 同梱避難所データ（都道府県別JSON）＋更新スクリプト |
| `@safety-kit-jp/shelters` | オフライン避難所検索（距離順・災害種別フィルタ） |
| `@safety-kit-jp/cli` | コマンドラインインターフェース |
| `@safety-kit-jp/mcp` | MCPアダプタ（避難所検索・警報・地震をMCPツールとして公開） |

データ更新とコード更新のリリースサイクルを分離するため、データは
`@safety-kit-jp/data` に分離しています。出口（CLI / MCP / Web）が
増えても core は不変で済む設計を維持してください。

## 設計原則（重要）

防災情報を扱うため、以下の原則は交渉の余地がありません。

- **fail-closed**：取得に失敗したら推測でデータを補わず、エラーを返す。
  すべての取得は判別可能な `Result<T>` 型で返し、成功時には出典
  （出典名・URL・取得/発表時刻）を必ず含める
- **データをでっち上げない**：サンプル値・推測値・「それらしい」数値を
  実データのように見せない。空状態は空状態として正直に表示する
- **オフライン優先**：避難所検索は通信なしで動くこと。オンライン必須の
  機能は、その旨と鮮度の表示を明記する
- **出典と免責**：データ源の利用規約に従い、出典と編集・加工した旨を
  明記する。「公式の緊急速報の代替ではない」旨の免責を消さない
- **公式データ源のみ**：データURLは公式ページから発見すること。
  URLを推測したり、スクレイピングが禁止されているサイトから取得したり
  しない。相手サーバーへの負荷に配慮し、ポーリング間隔や
  User-Agent を適切に設定する

## 変更の提案方法

1. まず Issue で相談してください（バグ報告・機能提案どちらも歓迎）。
   ロードマップは [ROADMAP.md](ROADMAP.md) を参照
2. フォークしてブランチを切り、変更を実装してください
3. `npm run build` と `npm test` が通ることを確認してください。
   新機能にはテストを追加してください
4. Pull Request を作成してください。`main` ブランチは保護されており、
   マージは PR 経由です（強制push・削除は禁止）

コミットメッセージは Conventional Commits 形式です
（例：`feat(core): add getHazardAt ...`、`fix: ...`、`docs: ...`）。

版数は全パッケージ同一（lockstep）で、[VERSIONING.md](VERSIONING.md)
の方針に従います。公開 API・CLI フラグ・MCP ツール・データスキーマ・
watcher 状態ファイル形式に触れる変更は、破壊的かどうかを PR 説明に
書き、[CHANGELOG.md](CHANGELOG.md) の「未リリース」へ追記してください
（破壊的変更には移行方法を添えること）。

## データ更新

同梱避難所データは国土地理院の公式CSVから生成しています。

```bash
npm run update-data
```

都道府県別JSONと `packages/data/data/manifest.json`（出典・取得日・
件数）が再生成されます。CSVのスキーマが変わっていた場合はエラーで
止まる設計です。データだけの更新PRも歓迎しますが、manifest の
取得日と件数の差分をPR説明に書いてください。

## セキュリティ

脆弱性の報告は公開Issueではなく、[SECURITY.md](SECURITY.md) の手順で
非公開に報告してください。

## ライセンス

貢献されたコードは MIT ライセンスで公開されます。同梱データの利用条件は
README「データ源と出典」を参照してください。
