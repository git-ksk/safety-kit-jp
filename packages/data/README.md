# @safety-kit-jp/data

国土地理院の指定緊急避難場所・指定避難所データを都道府県別JSONとして
同梱したデータパッケージです（件数・取得日・行形式版は
`data/manifest.json` が正本で、更新のたびに変わります）。通信なしで避難所検索ができるよう、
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

行フォーマットは版付きです。先頭8列
`[kind(0=指定緊急避難場所, 1=指定避難所), 名称, 住所, 緯度, 経度, 災害種別マスク, 市区町村, 全国共通ID]`
の意味は全版で共通で、v2（11列）では末尾に指定ごとの条件
`[備考, 受入対象者, その他市町村長が必要と認める事項]` が出典CSVの
原文のまま付きます（空文字＝原票空欄で「記載なし」、`null`＝その
指定種別に項目自体がない制度上の対象外。受入対象者とその他事項は
指定避難所のみ）。同梱データの行形式版は manifest の宣言が正本で、更新
スクリプト（`scripts/update-data.mjs`）は種類別の公式ヘッダーを
検証したうえで v2 を生成します。版は `data/manifest.json` の
`rowFormatVersion` / `rowFormat` と各県ファイルの
`rowFormatVersion` で宣言され、manifest と県ファイルの世代が
食い違うデータは読み込み時に拒否されます。条件の原文は利用可否や
開設中を意味しません。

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
  `source.retrievedAt`＝取得日（出典を確認して取得した日）、可能なら `source.updatedAt`＝
  出典の更新日）が必須です。出典のないレコードは読み込み時に
  エラーになります（fail-closed）。出典が月までしか述べていない
  場合は `updatedAt` を `YYYY-MM` で書き、月初日など日付を
  捏造しません。
- 適用範囲は構造化フィールドで持ちます。`disasterTypes` は
  その災害種別のときだけ適用、`notAllowedDisasterTypes` は
  出典が「不可」と明記した災害種別（例：地震時○・風水害時×）、
  `appliesTo` は `shelter`（指定避難所のみ）/ `emergency`
  （指定緊急避難場所のみ）/ `both` です。検索の災害種別・行の
  種別と突き合わせ、範囲外では「可」と返さず不明（不可明記の
  種別では不可）になります。フィールドが無い場合は「出典が
  制限を述べていない」意味で、既存の注入オーバーレイとも
  互換です。風水害は洪水・崖崩れ等・高潮・内水氾濫として
  展開しています。
- 照合キーは全国共通避難所・避難場所ID（`commonId`）を優先し、
  なければ施設名の完全一致＋座標0.5km以内で照合します。
  レコード同士が矛盾する場合は推測せず「不明」になります。
- `note` には出典が述べる適用範囲・条件だけを書いてください
  （出典に無い条件文は足しません）。条件を落として「可」とだけ
  広げないことが重要です。

現在の収録は **300行（可292行・不可8行）**です。件数は施設数では
なく同梱データの行数で、施設数は258です（2026-12-09確認。松戸市・
船橋市・川口市・横浜市・世田谷区・熊本市・北九州市・姫路市・
神戸市・浜松市の公式ページ・公式一覧で確認し、同梱データと
照合できた行のみ）。網羅性はなく、収録がない施設はすべて
「不明」です。

収録の作り方は自治体ごとに異なります。施設ごとの可否一覧が
ある自治体（船橋市・姫路市・北九州市・浜松市・神戸市等）は
その一覧から行を作っています。川口市は施設ごとの可否一覧では
なく、公式ページの「小・中・高等学校の避難所ではペット同行
避難が可能」というカテゴリ方針と、同ページの指定避難所一覧
（公式施設一覧）を組み合わせて、指定避難所である学校の行だけを
生成しています（指定緊急避難場所の行には付けていません）。
指定避難所一覧にある県立川口高等学校と（旧）市立川口高等学校は
同梱データの指定避難所行と照合できなかったため未収録で、
「不明」のままです。神戸市はオープンデータの
「緊急避難場所・避難所CSV（opendata_1304.csv）」が実データ
ですが、2026-12-09の再確認ではCSV配信ホストに接続できなかった
ため、`source.url` はカタログのデータセットページを指し、
ファイル名を `source.name` に明記しています。

### レコード追加のしかた（コントリビューション）

1. 自治体の公式ページ・公式文書で、施設名と同行可否を確認する
   （民間まとめサイトや推測は不可）。
2. 同梱データ（`data/<都道府県コード>.json`）で同じ施設を探し、
   住所が一致することを確認して `commonId`・座標を転記する。
3. `data/pet-status.json` の `records` に、出典URL・取得日（source.retrievedAt）・
   適用範囲（`disasterTypes` / `notAllowedDisasterTypes` /
   `appliesTo` と `note`）付きで追加し、`npm test` を通す。
   出典の範囲（災害種別・指定避難所／指定緊急避難場所の別）が
   特定できない行は追加せず、不明のままにしてください。

## データ更新

```bash
npm run update-data   # リポジトリルートから
```

国土地理院の公式CSV（全国統合）を取得し、都道府県別JSONと
`manifest.json` を再生成します。スキーマが変わっていた場合は
静かに壊れずエラーで止まります。

生成した v2 世代を採用する前に、同じ取得の公式CSV2件と独立に
全件照合できます（変換スクリプトとコードを共有しない第二実装で、
47県・種別・行の重複・条件3欄の原文と非空件数・manifest と県
ファイルの世代一致を検査し、CSV の SHA-256 を証跡に残します。
v1 世代や不一致は失敗として終了し、同梱データは変更しません）。

```bash
npm run verify-data -- --emergency <mergeFromCity_2.csv> \
  --shelter <mergeFromCity_1.csv> [--data-dir <生成先>] \
  [--json-out <照合レポート.json>]
```

同じ取得のCSVを残すには、更新時に保存先を指定します（ダウンロード
した生バイトのまま `mergeFromCity_2.csv` / `mergeFromCity_1.csv` を
保存し、保存に失敗したら同梱データを置き換える前に止まります）。
週次データ更新ワークフローはこの形で生成し、差分判定・ビルド・
PR作成の前に必ず独立照合を通します（不一致ならジョブ失敗。
データ無変更でも照合し、CSVのSHA-256と条件欄の非空件数を
ステップサマリとPR本文に証跡として残します）。

```bash
npm run update-data -- --csv-out-dir <保存先>
npm run verify-data -- --emergency <保存先>/mergeFromCity_2.csv \
  --shelter <保存先>/mergeFromCity_1.csv
```

## データ源と出典

出典：国土地理院 指定緊急避難場所・指定避難所データ
（https://hinanmap.gsi.go.jp/hinanjocp/hinanbasho/koukaidate.html）
をもとに safety-kit-jp が加工して作成。国土地理院コンテンツ利用規約に
基づき、出典と編集・加工した旨を明記して利用しています。

避難所データは市町村が登録し公開に同意した分のみで、最新でない場合や
未掲載の場合があります。最新の指定状況は必ず各市町村にご確認ください。

## ライセンス

MIT（同梱データの利用条件は上記の出典・利用規約に従います）
