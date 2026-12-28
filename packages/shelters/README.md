# @safety-kit-jp/shelters

同梱データ（[`@safety-kit-jp/data`](../data/README.md)）を使った
オフライン避難所検索です。ネットワークアクセスは一切なく、座標から
近い順に指定緊急避難場所・指定避難所を返します。結果には出典と
データ取得日が含まれます（fail-closed）。

Offline shelter search over the bundled GSI dataset: nearest designated
evacuation sites / shelters for a coordinate, with disaster-type
filtering. No network access.

## インストール

npm には未公開です。モノレポの一部として利用してください
（[リポジトリの README](../../README.md) 参照）。

```bash
npm install
npm run build
```

## 使い方

```ts
import { searchShelters } from "@safety-kit-jp/shelters";

// 横浜駅近くの避難場所・避難所（距離順、オフラインで動作）
const res = searchShelters({ lat: 35.4657, lon: 139.6223, limit: 5 });
if (res.ok) {
  for (const h of res.data.hits) {
    console.log(`${h.distanceKm.toFixed(2)}km`, h.name, h.address);
  }
  console.log("出典:", res.source.name, res.source.retrievedAt);
}

// 津波対応の指定緊急避難場所だけ、半径3km以内
const tsunami = searchShelters({
  lat: 35.4657,
  lon: 139.6223,
  disasterType: "tsunami",
  radiusKm: 3,
});
```

災害種別（`disasterType`）は `flood`（洪水）/ `landslide`
（崖崩れ・土石流・地滑り）/ `storm-surge`（高潮）/ `earthquake`（地震）/
`tsunami`（津波）/ `fire`（大規模な火事）/ `inland-flood`（内水氾濫）/
`volcano`（火山現象）です。

災害種別で絞り込むと、その種別に指定された指定緊急避難場所だけが
返ります。指定避難所は災害種別ごとに指定されていないため除外されます
（通常の避難所が津波等に対して安全とは限らないためです）。

## GeoJSON出力（`searchSheltersGeoJson`）

```ts
import { searchSheltersGeoJson } from "@safety-kit-jp/shelters";

const result = searchSheltersGeoJson({ lat: 35.4657, lon: 139.6223, limit: 5 });
```

出典を確認済みの同梱データだけを検索して、RFC 7946 GeoJSON FeatureCollection
へ変換します（`[経度, 緯度]`、指定ごとに1 Feature）。変換済み・注入済みの
検索Result、データディレクトリや出典の上書き、ペット同行での絞り込みは
受け付けません。各Featureに施設名・住所・指定／災害種別・条件原文、
出典と加工明記、取得日・鮮度・更新照合、自治体への確認案内を保持します。
ペット同行属性・距離・検索起点は含みません。非対応の出典や不正座標・
不正条件は推測せずエラーにします。

国土地理院は[同じ避難場所等のデータをCSVとGeoJSONで公開](https://www.gsi.go.jp/bousaichiri/hinanbasho.html)
しています。地理院地図は[世界測地系（JGD2011）](https://maps-cf.gsi.go.jp/help/howtouse.html)で、
[国土地理院の技術説明](https://renkei2.gsi.go.jp/renkei/130326mapsh_gijutu/mapsheet_qa.html)を踏まえ、
この同梱データの経緯度だけを変更せず一般のWGS84地図表示向けに出力します。
CSVには測地系の個別記載がなく、測量精度の変換や一致は保証しません。利用・共有時は
[地理院のデータ別の注意事項](https://cyberjapandata.gsi.go.jp/development/ichiran.html)
と[利用規約](https://www.gsi.go.jp/kikakuchousei/kikakuchousei40182.html)に従い、
指定緊急避難場所と指定避難所、対象災害を区別し、最新の指定等は各市町村へご確認ください。

## ペット同行可否（`petAccompanied`）

各結果には `pet`（`status`: `allowed` / `not-allowed` / `unknown`、
出典・取得日（source.retrievedAt）・条件メモ付き）が付きます。可否は
[`@safety-kit-jp/data`](../data/README.md) のオーバーレイ
（公式出典のある行のみ、収録300行（可292行・不可8行。行数であり施設数は258））から引きます。

```ts
import { searchShelters } from "@safety-kit-jp/shelters";

// 公式出典でペット同行可と確認できた避難所だけ
const pet = searchShelters({ lat: 35.798, lon: 139.932, petAccompanied: true });
```

`petAccompanied: true` は出典のある「可」だけを返し、不明（大半）と
「不可」は除外します。`disasterType` と併用した場合は、その災害
種別に適用される「可」だけを返します（地震時のみ可・風水害時不可の
施設は洪水検索では返りません）。各結果の `pet` には適用範囲
（`disasterTypes` / `notAllowedDisasterTypes` / `appliesTo`）も
入るので、条件付きの可否を無条件と読まないでください。**不明・未表示は同行不可を意味しません**
（全国統一データがなく、収録はごく一部です）。表示側では不明を
「不明」と明示し、最新の可否は各市町村への確認を促してください。
結果の `petCoverage` に現在の収録件数が入ります。

## 自前データの注入（`records` / `recordsSource`）

同梱データの代わりに自前の避難所レコードを `records` で注入できます。
その場合、実際の出典を `recordsSource`（`name` / http(s) `url` /
`retrievedAt`）で指定すると結果の `source` にそのまま入ります。
指定しない場合の出典は「注入された避難所レコード（同梱データ未使用）」
となり、同梱GSIデータの出典・取得日は借りません。
`petStatusRecords` 注入時も同様に `petStatusSource` を指定でき、
結果の `petSource` に入ります（未指定は `null`）。
出典だけを単独で指定すること（同梱データへの誤帰属）は
`invalid-input` エラーになります。

## データ源と出典

出典：国土地理院 指定緊急避難場所・指定避難所データをもとに
safety-kit-jp が加工して作成。詳細は
[`@safety-kit-jp/data`](../data/README.md) を参照してください。

## ⚠️ 注意 / Disclaimer

本ツールは公式の緊急速報の代替ではありません。避難所データは最新で
ない場合や未掲載の場合があります。最新の指定状況は各市町村に
ご確認ください。表示側では出典とデータ取得日を併記してください。

## ライセンス

MIT（同梱データの利用条件はデータパッケージの README を参照）
