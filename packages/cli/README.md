# @safety-kit-jp/cli

safety-kit-jp のコマンドラインインターフェースです。避難所検索
（オフライン）、気象庁の警報・注意報、最近の地震、座標のハザード判定、
同梱データの更新を
ターミナルから実行できます。出力には出典と取得・発表時刻、免責表示が
含まれます。

Command-line interface for safety-kit-jp: offline shelter search, JMA
warnings, recent earthquakes, coordinate hazard lookup, and bundled-data
updates.

## インストール

npm には未公開です。モノレポの一部として利用してください
（[リポジトリの README](../../README.md) 参照）。

```bash
npm install
npm run build
node packages/cli/dist/index.js shelters --lat 35.4657 --lon 139.6223
```

ビルド後は `safety-kit-jp` コマンド（bin）としても実行できます。

## 使い方

```bash
# 横浜駅近くの避難場所・避難所（オフラインで動作）
safety-kit-jp shelters --lat 35.4657 --lon 139.6223

# 津波対応の指定緊急避難場所だけ、半径3km以内、最大5件
safety-kit-jp shelters --lat 35.4657 --lon 139.6223 --type tsunami --radius 3 --limit 5

# 現在発表中の警報・注意報（神奈川県で絞り込み）
safety-kit-jp warnings --area 神奈川

# 最近の地震（震度3以上）
safety-kit-jp quakes --min-scale 30 --limit 5

# 座標のハザード判定（公表レイヤーの着色。着色なし・タイルなしは安全を意味しない）
safety-kit-jp hazard --lat 35.4657 --lon 139.6223
safety-kit-jp hazard --lat 35.4657 --lon 139.6223 --layers flood-l2,tsunami

# 国土地理院から最新データを取得して同梱データを更新
safety-kit-jp update-data
```

災害種別（`--type`）は `flood` / `landslide` / `storm-surge` /
`earthquake` / `tsunami` / `fire` / `inland-flood` / `volcano` です。
ハザードレイヤー（`--layers`、カンマ区切り、省略時は全6種）は `flood-l2` /
`tsunami` / `storm-surge-l2` / `landslide-debris-flow` /
`landslide-steep-slope` / `landslide-landslide` です。`hazard` の
「着色なし」「タイルなし」は安全を意味しません。最新の詳細は各市町村の
ハザードマップをご確認ください。
取得に失敗した場合は推測で補わず、エラー種別とメッセージを表示して
終了します（fail-closed）。

## ⚠️ 注意 / Disclaimer

本ツールは公式の緊急速報（緊急地震速報・Jアラート等）の代替では
ありません。緊急時は自治体・気象庁・報道機関の公式情報を確認して
ください。避難所データは最新でない場合や未掲載の場合があります。

## ライセンス

MIT（同梱データの利用条件はリポジトリの README「データ源と出典」を参照）
