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
