# @safety-kit-jp/core

safety-kit-jp の共通型とデータ取得クライアントです。気象庁の警報・注意報、
P2P地震情報の最近の地震、座標に対するハザード判定（国土地理院
ハザードマップポータルの公式タイル）、住所ジオコーディング、
座標の標高取得（国土地理院・標高API）、地震ハザード確率取得
（防災科学技術研究所J-SHIS）、警報・注意報のやさしい日本語／英語への
辞書変換（`localizeWarning` / `formatWarnings`、オフライン・決定的で
外部翻訳APIは使いません）を提供します。すべての取得は
fail-closed な `Result<T>` 型で返り、成功時には出典（`source`：出典名・
URL・取得/発表時刻）が必ず含まれます。失敗時にデータをでっち上げることは
ありません。

Shared types and data clients for safety-kit-jp: JMA warnings, recent
earthquakes (P2P地震情報), and coordinate hazard lookup via official
GSI hazard-map tiles. Every fetch returns a fail-closed `Result<T>` with
source attribution and timestamps.

## インストール

npm には未公開です。モノレポの一部として利用してください
（[リポジトリの README](../../README.md) 参照）。

```bash
npm install
npm run build
```

## 使い方

```ts
import { getWarnings, getQuakes, getHazardAt, geocodeAddress, getElevation, getSeismicHazard, formatWarnings } from "@safety-kit-jp/core";

// 現在発表中の警報・注意報（地域名の部分一致またはコード前方一致で絞り込み）
const warnings = await getWarnings({ area: "神奈川" });
if (warnings.ok) {
  for (const w of warnings.data.warnings) console.log(w.areaName, w.kindName);
  console.log("出典:", warnings.source.name, warnings.source.retrievedAt);
} else {
  console.error(warnings.error.kind, warnings.error.message);
}

// 市町村単位（集約通報の市町村等ブロック）: municipalityWarnings に
// granularity: "municipality" の項目が入り、municipalities が
// 警報なし市町村を含むマスタ。同名市町村が複数都道府県にある場合や
// 広すぎる指定は ambiguous-municipality エラー（一致名とコード付き。
// area と併用すると都道府県で絞り込まれる）。未知の市町村や市町村ブロックがない
// 集約通報では、予報区単位の結果で代用せずエラーになる
const yokohama = await getWarnings({ municipality: "横浜市" });
if (yokohama.ok) {
  for (const w of yokohama.data.municipalityWarnings ?? []) {
    console.log(w.areaName, w.areaCode, w.kindName, w.granularity);
  }
}

// 警報・注意報のやさしい日本語（"easy"）/ 英語（"en"）変換。
// 対象は気象庁の標準的な警報体系（現象20種 × 特別警報/警報/注意報＋
// 土砂災害警戒情報・津波警報等）。辞書にない警報名は推測せず元の
// 日本語＋未翻訳マーカー（translated: false、guidance なし）で返る。
// 地域名は固有名詞のため未翻訳。guidance は一般的な注意であり公式の
// 避難指示ではない。formatWarnings は重大度順（特別警報が先、同順位は
// 入力順を保持）に並べ替える
if (warnings.ok) {
  for (const w of formatWarnings(warnings.data.warnings, "easy")) {
    console.log(w.headline, w.guidance ?? "");
  }
}

// 最近の地震（震度3以上。minScale: 10=震度1, 30=震度3, 45=震度5弱）
const quakes = await getQuakes({ minScale: 30, limit: 5 });

// 座標のハザード判定（洪水・津波・高潮・土砂災害の公表レイヤーに着色があるか）
const hazard = await getHazardAt({ lat: 35.4657, lon: 139.6223 });
if (hazard.ok) {
  for (const l of hazard.data.layers)
  console.log(l.labelJa, l.status, l.depthBand?.labelJa ?? l.zone?.labelJa ?? "");
}
// 住所ジオコーディング（候補リスト＋selection が返る。ambiguous の
// ときは勝手に選ばず、候補を提示して住所の詳細化を求めること）
const geo = await geocodeAddress("神奈川県横浜市西区高島2丁目");
if (geo.ok && geo.data.selection.kind !== "ambiguous") {
  const { lat, lon, title } = geo.data.selection.candidate;
  console.log(title, lat, lon);
}

// 標高取得（国土地理院・標高API、試験公開）。elevationMeters と
// hsrc（DEMのデータ源: 1m（レーザ）等）が返る。海上などデータが
// 無い地点は not-found エラー（標高不明であり、0mではない）
const elevation = await getElevation({ lat: 35.4657, lon: 139.6223 });
if (elevation.ok) {
  console.log(elevation.data.elevationMeters, elevation.data.hsrc);
  console.log("出典:", elevation.source.name, elevation.source.retrievedAt);
}

// 地震ハザード確率（防災科学技術研究所J-SHIS）。今後30年間に震度
// 5弱/5強/6弱/6強以上となる確率（fraction と percent）が250m
// メッシュ代表値で返る。データが無い地点は not-found エラー
// （確率不明であり、0%ではない）。確率が低い＝安全ではない
const seismic = await getSeismicHazard({ lat: 35.4657, lon: 139.6223 });
if (seismic.ok) {
  for (const p of seismic.data.probabilities) {
    console.log(p.labelJa, p.percent);
  }
  console.log(seismic.data.meshcode, seismic.data.version, seismic.data.case);
  console.log("出典:", seismic.source.name, seismic.source.retrievedAt);
}
```

`getHazardAt` の `status` は `colored`（着色あり）/ `not-colored`
（着色なし）/ `no-tile`（タイルなし＝掲載範囲外など）/ `error` の
いずれかです。掲載範囲は都道府県・市町村により異なるため、
「着色なし・タイルなし」は安全を意味しません。タイルは
256x256px 前提で画素を読むため、寸法が異なるタイル（例: 将来
512px 化された場合）は座標を読み替えたり縮尺換算したりせず、
そのレイヤーを `error` として fail-closed に扱います。

ハザードタイルはメモリ内にキャッシュされます（既定: プロセス共通の
LRUキャッシュ、最大256タイル・TTL 24時間）。同じタイル内の再判定では
国土地理院へ再取得しません。キャッシュ対象は正常に読めたタイルと
404（`no-tile`）のみで、ネットワークエラー・HTTPエラー・解析失敗・
寸法が想定外のタイルはキャッシュせず次回再試行します（キャッシュ済み
タイルも読み出しのたびに寸法を再検証し、不正なら破棄します）。**キャッシュされたタイルは古い可能性
があります**（自治体の再公表でタイルが更新されてもTTLまでは旧タイルを
返します）。各レイヤー結果の `tileFetchedAt`（タイル取得時刻）と
`tileFromCache` で鮮度を確認でき、`source.retrievedAt` は使用した
タイルの中で最も古い取得時刻になります。常に最新を取得したい場合は
`tileCache: false`、上限・TTL・時計を変えたい場合は
`tileCache: new HazardTileCache({ maxEntries, ttlMs })`（`ttlMs: null`
で無期限）を渡してください。既定キャッシュは
`clearDefaultHazardTileCache()` で破棄できます。

## データ源と出典

- 警報・注意報：気象庁防災情報XML（PULL型フィード）
- 地震：P2P地震情報 API（https://api.p2pquake.net/）
- ハザード判定：ハザードマップポータルサイト（国土地理院）
  オープンデータ配信タイル
- 住所ジオコーディング：国土地理院 住所検索（地理院地図）
  https://msearch.gsi.go.jp/address-search/AddressSearch
- 標高：国土地理院 標高API（試験公開、PDL1.0、出典：国土地理院）
  https://cyberjapandata.gsi.go.jp/development/elevation_s.html
- 地震ハザード確率：防災科学技術研究所 J-SHIS 地震ハザード情報提供API
  https://www.j-shis.bosai.go.jp/api-pshm-meshinfo

住所ジオコーディングは国土地理院の住所検索（地理院地図）を使います。
**この検索は公式に公開されたAPIではなく**、地理院地図向けのもので
予告なく変更・停止する場合があります（実験的な外部依存）。失敗時は
座標をでっち上げずエラーになります。検索はあいまいで無関係な候補も
混ざるため、候補が複数あり一意に決まらない場合は勝手に選ばず候補を
提示します。国土地理院は地理院地図の住所検索に東京大学CSISの
シンプルジオコーディング実験を利用していると説明しており、その
参加規約は利用者から見える位置への「CSISシンプルジオコーディング
実験を利用」の明記を求めています（出典表示に含めています）。
住所文字列は国土地理院のエンドポイントへ送信されます。1住所
1リクエストとし、大量取得・結果の同梱再配布はしないでください。

標高APIは試験公開のため予告なく変更・停止する場合があります。
海上など標高データが無い地点では API が `-----` を返し、
`getElevation` は標高不明（`not-found`）を返します（0mでは
ありません）。過度な負荷を避けるため1地点1リクエストとし、大量の
座標を連続取得しないでください。

地震ハザード確率は2024年版（Y2024）・全ての地震（TTL_MTTL）・
平均ケース（AVR、最大ケースMAXも指定可）の30年震度超過確率です。
値は250mメッシュの代表値で、確率が低いことは安全を意味しません。
海上などデータが無い地点では `getSeismicHazard` は確率不明
（`not-found`）を返します（0%ではありません）。J-SHISのデータ自体は
同梱・再配布せず、呼び出し時に利用者の環境から取得して出典付きで
表示するだけです。1地点1リクエストとし、大量の座標を連続取得
しないでください。

詳細と利用条件はリポジトリの README「データ源と出典」を参照してください。

## ⚠️ 注意 / Disclaimer

本ツールは公式の緊急速報（緊急地震速報・Jアラート等）の代替では
ありません。緊急時は自治体・気象庁・報道機関の公式情報を確認して
ください。表示側では出典と取得・発表時刻を併記してください。

## ライセンス

MIT
