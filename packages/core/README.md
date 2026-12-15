# @safety-kit-jp/core

safety-kit-jp の共通型とデータ取得クライアントです。気象庁の警報・注意報・
津波警報等・台風解析／進路予報、P2P地震情報の最近の地震、座標に対するハザード判定（国土地理院
ハザードマップポータルの公式タイル）、住所ジオコーディング、
座標の標高取得（国土地理院・標高API）、地震ハザード確率取得
（防災科学技術研究所J-SHIS）、指定河川洪水予報（VXKO）の照会、警報・注意報のやさしい日本語／英語への
辞書変換（`localizeWarning` / `formatWarnings`、オフライン・決定的で
外部翻訳APIは使いません）を提供します。すべての取得は
fail-closed な `Result<T>` 型で返り、成功時には出典（`source`：出典名・
URL・取得/発表時刻）が必ず含まれます。失敗時にデータをでっち上げることは
ありません。

Shared types and data clients for safety-kit-jp: JMA warnings, tsunami
warnings/advisories/forecasts, recent earthquakes (P2P地震情報), and
coordinate hazard lookup via official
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
import { getWarnings, getTsunami, getTyphoons, getRiverFloodForecasts, getQuakes, getHazardAt, geocodeAddress, getElevation, getSeismicHazard, formatWarnings } from "@safety-kit-jp/core";

// 津波警報・注意報・予報（VTSE41/VTSE42、地震火山長期フィード eqvol_l.xml）。
// state/globalState は電文全体、filteredState は area 絞り込み後
// （予報区名の完全一致・前方一致／コード完全一致、複数一致はエラー）。
// no-bulletin-in-feed / cancelled / unknown（hasUnknownGrade）/ expired /
// stale（発表から24時間超の鮮度注意）は「警報なし」ではない。巨大・高いは
// 数値化せず公式表現を保持する。maxHeight.valueMeters は電文の数値で点予測ではない。
// 同じ 10 でも「１０ｍ」と「１０ｍ超」の両方があるため、表示は必ず
// maxHeight.description を使い、記載がなければ高さ区分は不明とする。
const tsunami = await getTsunami({ area: "宮城県" });
if (tsunami.ok) {
  console.log(tsunami.data.state, tsunami.data.filteredState, tsunami.data.gradeCounts);
  console.log("出典:", tsunami.source.name, tsunami.source.retrievedAt);
}

// 台風解析・予報情報（VPTW60〜65、随時長期フィード extra_l.xml）。
// no-bulletin-in-feed / cancelled / ended（消滅）/ stale（発表から
// 6時間超）は「台風なし／接近なし」ではない。予報円は中心が70%の
// 確率で入る円であり台風の大きさではない
const typhoons = await getTyphoons();
if (typhoons.ok) {
  console.log(typhoons.data.state, typhoons.data.activeCount);
  console.log("出典:", typhoons.source.name, typhoons.source.retrievedAt);
}

// 指定河川洪水予報（VXKO、随時長期フィード extra_l.xml）。対象は指定河川の
// 予報区域のみで、水位周知河川の水位到達情報は対象外。river（河川名・
// 予報区域名の部分一致）/ areaCode（12桁予報区域コード完全一致）で絞り込み。
// no-bulletin-in-feed / no-matching-bulletin-in-feed / staleOnly /
// incomplete（取得上限で未確認あり）は「氾濫警報なし／安全」ではない。
// 発表時刻と別に発信時刻を返し、同じ区域の電文は発信時刻で比較。
// 最新が「取消」の区域は cancelledAreas に分け、警報の解除・安全とはみなさない。
// レベル２解除はその予報区域の当該レベル解除のみを意味する
const riverFlood = await getRiverFloodForecasts({ river: "筑後川" });
if (riverFlood.ok) {
  for (const s of riverFlood.data.currentStates) {
    console.log(s.forecastArea.name, s.latest.level, s.latest.issuedAt, s.stale);
  }
  console.log("出典:", riverFlood.source.name, riverFlood.source.retrievedAt);
}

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
// 広すぎる指定・同名で曖昧な指定は ambiguous-municipality エラー
// （一致名とコード付き。コードなし同名が混ざる場合も曖昧。
// area と併用すると都道府県で絞り込まれる）。
// area と municipality の両指定で予報区の地域コードから県を判別できない場合は
// 全国へ広げず area-code-missing エラー（不明。警報なしではない）。未知の市町村や市町村ブロックがない
// 集約通報では、予報区単位の結果で代用せずエラーになる。
// 県所属を確認できない市町村が名前に一致した場合も不明（municipality-code-missing）。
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

// 座標のハザード判定（洪水・津波・高潮。土砂3種は includeLandslide: true のopt-in、
// 内水（雨水出水）は layers: ["inland-flood"] と明示した場合のみ判定）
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
「着色なし・タイルなし」は安全を意味しません。内水（雨水出水）
浸水想定レイヤー（`inland-flood`）は掲載が65市町村のみ（2026-12-12
確認）でカバレッジが狭く、浸水深0〜0.1mは表示されず河川の氾濫・
高潮等は考慮外のため、既定では判定せず `layers` で明示した場合のみ
判定します。判定したかどうかは結果の `inlandFloodIncluded` /
`inlandFloodNotice`（免責文にも含まれます）で必ず確認してください。
内水の浸水深区分は専用凡例（低水深側は0.1m以上0.3m未満／0.1m以上
0.5m未満など）で、洪水の区分とは異なります。タイルは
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

- 警報・注意報・指定河川洪水予報（VXKO）：気象庁防災情報XML（PULL型フィード）
- 地震：P2P地震情報 API（https://api.p2pquake.net/）
- ハザード判定：ハザードマップポータルサイト（国土地理院）
  オープンデータ配信タイル
- 住所ジオコーディング：CSISシンプルジオコーディング実験を利用
  https://geocode.csis.u-tokyo.ac.jp/
- 標高：国土地理院 標高API（試験公開、PDL1.0、出典：国土地理院）
  https://cyberjapandata.gsi.go.jp/development/elevation_s.html
- 地震ハザード確率：防災科学技術研究所 J-SHIS 地震ハザード情報提供API
  https://www.j-shis.bosai.go.jp/api-pshm-meshinfo

住所ジオコーディングはCSISシンプルジオコーディング実験を利用
（https://geocode.csis.u-tokyo.ac.jp/ 、東京大学空間情報科学研究センター）
します。実験のため予告なく制限・停止する場合があり、失敗時は座標を
でっち上げずエラーになります。同名候補で曖昧な場合（iConf=4）や下位の
住所が一致していない可能性がある場合（iConf=3）は勝手に選ばず候補と
注意を提示します。住所文字列は東京大学CSISへ送信されます。1住所
1リクエストとし、大量取得・結果の同梱再配布・プロキシ集約はしないで
ください。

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
