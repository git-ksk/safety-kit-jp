# @safety-kit-jp/data

国土地理院の指定緊急避難場所・指定避難所データを都道府県別JSONとして
同梱したデータパッケージです（指定緊急避難場所 115,990件・指定避難所
83,428件、2026-12-08取得）。通信なしで避難所検索ができるよう、
データ本体と更新スクリプトをコードから分離しています。データ更新と
コード更新のリリースサイクルを分けるためのパッケージです。

Bundled designated evacuation site / shelter dataset for Japan
(offline-first), split per prefecture, with an update script that
regenerates it from the official GSI CSVs.

## インストール

npm には未公開です。モノレポの一部として利用してください
（[リポジトリの README](../../README.md) 参照）。

```bash
npm install
npm run build
```

## 使い方

通常は [`@safety-kit-jp/shelters`](../shelters/README.md) の
`searchShelters` 経由で使います。生データに直接アクセスする場合：

```ts
import { loadManifest, loadPrefectureRows, PREFECTURES } from "@safety-kit-jp/data";

// 同梱データの出典・取得日・件数
const manifest = loadManifest();
if (manifest.ok) {
  console.log(manifest.data.retrievedAt, manifest.data.counts);
}

// 都道府県コード（JIS、"01"〜"47"）ごとの行データ
const kanagawa = loadPrefectureRows("14");
if (kanagawa.ok) console.log(kanagawa.data.prefecture, kanagawa.data.rows.length);
```

行フォーマットは
`[kind(0=指定緊急避難場所, 1=指定避難所), 名称, 住所, 緯度, 経度, 災害種別マスク, 市区町村, 全国共通ID]`
です。詳細は `data/manifest.json` の `rowFormat` / `disasterMaskOrder`
を参照してください。

## ペット同行可否オーバーレイ（`data/pet-status.json`）

ペット同行避難の可否は自治体ごとに決められ公表されており、確認した
範囲（2026-12-09）では公式の全国統一データセットは存在しません。
国土地理院の避難所CSVにペット可否の項目はなく、環境省
「人とペットの災害対策ガイドライン」は指針であってデータではなく、
デジタル庁GIFのデータモデルには「ペットの同行避難可否」項目が
定義されているものの、値が入った全国データは確認できませんでした。

そのため可否は、公式出典のあるレコードだけを
`data/pet-status.json` に1件ずつ収録するオーバーレイ方式にしています。

- レコードは `allowed`（同行可）/ `not-allowed`（同行不可）のみ。
  **不明（unknown）は収録せず**、マッチしない避難所はすべて
  「不明」として返ります。不明は可でも不可でもありません。
- 各レコードに公式出典（`source.name` / `source.url` /
  `source.retrievedAt`＝確認日、可能なら `source.updatedAt`＝
  出典の更新日）が必須です。出典のないレコードは読み込み時に
  エラーになります（fail-closed）。
- 照合キーは全国共通避難所・避難場所ID（`commonId`）を優先し、
  なければ施設名の完全一致＋座標0.5km以内で照合します。
  レコード同士が矛盾する場合は推測せず「不明」になります。
- `note` には出典が述べる適用範囲・条件（例：風水害時のみ、
  ケージ必須、同室不可、開設は状況判断）をそのまま書いてください。
  条件を落として「可」とだけ広げないことが重要です。

現在の収録は **532件**（2026-12-09確認。松戸市・船橋市・川口市・
横浜市・世田谷区・熊本市・北九州市・姫路市・神戸市・浜松市の
公式ページ・公式一覧で施設名と可否を確認し、同梱データと
照合できた施設の行のみ）です。網羅性はなく、収録がない施設は
すべて「不明」です。自治体全体の方針（全避難所で原則可等）だけでは
施設レコードを作っていません。

### レコード追加のしかた（コントリビューション）

1. 自治体の公式ページ・公式文書で、施設名と同行可否を確認する
   （民間まとめサイトや推測は不可）。
2. 同梱データ（`data/<都道府県コード>.json`）で同じ施設を探し、
   住所が一致することを確認して `commonId`・座標を転記する。
3. `data/pet-status.json` の `records` に、出典URL・確認日・
   適用範囲（`note`）付きで追加し、`npm test` を通す。

## データ更新

```bash
npm run update-data   # リポジトリルートから
```

国土地理院の公式CSV（全国統合）を取得し、都道府県別JSONと
`manifest.json` を再生成します。スキーマが変わっていた場合は
静かに壊れずエラーで止まります。

## データ源と出典

出典：国土地理院 指定緊急避難場所・指定避難所データ
（https://hinanmap.gsi.go.jp/hinanjocp/hinanbasho/koukaidate.html）
をもとに safety-kit-jp が加工して作成。国土地理院コンテンツ利用規約に
基づき、出典と編集・加工した旨を明記して利用しています。

避難所データは市町村が登録し公開に同意した分のみで、最新でない場合や
未掲載の場合があります。最新の指定状況は必ず各市町村にご確認ください。

## ライセンス

MIT（同梱データの利用条件は上記の出典・利用規約に従います）
