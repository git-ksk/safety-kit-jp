# safety-kit-jp

[![CI](https://github.com/git-ksk/safety-kit-jp/actions/workflows/ci.yml/badge.svg)](https://github.com/git-ksk/safety-kit-jp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js >=20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6.svg)](https://www.typescriptlang.org/)

Offline-first developer toolkit for Japanese disaster-prevention data:
designated evacuation sites / shelters (bundled, works offline), JMA
weather warnings, and recent earthquakes. Fail-closed by design: every
fetch returns a discriminated result with source attribution and
timestamps, and never fabricates data on failure.

日本の防災データを開発者が組み込める形にした、オフライン優先の基盤です。
指定緊急避難場所・指定避難所データは同梱されているため通信なしで検索でき、
気象庁の警報・注意報・津波警報等・台風解析／進路予報と最近の地震情報も取得できます。

## 設計原則

防災情報は、間違った安心が最も危険です。この基盤は次の原則で作られています。

- **不明を安全と言わない（fail-closed）**: 取得・解析に失敗したら推測で
  データを補わずエラーを返します。「データが無い」「着色が無い」ことは
  「安全」「0m」「0%」「同行不可」のいずれも意味しません。不明は不明と
  表示します。
- **出典・取得時刻は必須**: データ源に関わる結果（成功・0件・取得失敗）
  には出典（出典名・URL・取得／発表時刻、エラー時は取得試行時刻）が
  付き、免責も併記されます（引数の使い方エラーなど、データを一切
  取得していない場合は出典なしです）。表示側でも併記してください。
  `source.name` 単体では編集・加工した旨の明記（加工明記）が落ちる
  場合があるため、`disclaimer` や各データ源の出典表記例にある
  加工明記も併せて表示してください。
  古いデータは経過日数とともに警告します。
- **オフライン優先**: 避難所検索は同梱データで通信なしに動作します。
  通信が落ちる災害時こそ使えることを優先します。
- **位置情報の送信は経路ごとに開示**: 避難所検索は同梱データで完結し、
  座標を送信しません。PWAでは現在地・手入力座標そのものは送信せず、
  開発版の外部送信は住所検索・ハザード確認（明示ボタン）と背景地図
  （検索後の標準表示・明示操作）で、住所文字列やタイル座標から位置を推定できます。公開版は背景地図
  だけです。一方、ライブラリ／CLI／MCPでは
  ボタンではなく関数・コマンド・ツール呼び出しが明示操作であり、
  標高取得（国土地理院）と地震ハザード確率（J-SHIS）は正確な緯度・経度を、
  ハザード判定はタイル座標を、住所ジオコーディングは住所文字列を
  それぞれ送信します。watcherは通知内容を設定した通知先へ送信します。
  何がどこへ送られるかは [PRIVACY.md](PRIVACY.md) に経路ごとに明記し、
  解析・広告はありません。
- **重要な情報を有料限定にしない**: 本体は MIT ライセンスの OSS で、
  同梱データと判定ロジックは誰でも組み込めます。公式データの出典と
  限界も隠さず公開します。
- **公式情報への配慮**: 取得は原則1回の操作で必要最小限のリクエスト
  （タイムアウト付き）とし、相手サーバーに過度な負荷をかけません。
  例外としてハザード判定はレイヤーごとに最大7タイルを取得します
  （タイルキャッシュで再取得を避けます）。公式の緊急速報の代替では
  なく、緊急時は自治体・気象庁・報道機関の公式情報を確認してください。

## ⚠️ 注意 / Disclaimer

- 本ツールは公式の緊急速報（緊急地震速報・Jアラート等）の代替ではありません。
  緊急時は自治体・気象庁・報道機関の公式情報を確認してください。
- 避難所データは市町村が登録し公開に同意した分のみで、最新でない場合や
  未掲載の場合があります。最新の指定状況は必ず各市町村にご確認ください。
- 取得に失敗した場合、本ツールは推測でデータを補わずエラーを返します
  （fail-closed）。表示側では出典（加工明記を含む）と取得・発表時刻を
  併記してください。

## パッケージ構成

| パッケージ | 内容 |
| --- | --- |
| `@safety-kit-jp/core` | 共通型、気象庁警報・津波警報等・台風情報クライアント、P2P地震情報クライアント、座標ハザード判定、住所ジオコーディング、標高取得、地震ハザード確率取得 |
| `@safety-kit-jp/data` | 同梱避難所データ（都道府県別JSON）＋更新スクリプト |
| `@safety-kit-jp/shelters` | オフライン避難所検索（距離順・災害種別フィルタ・ペット同行可否フィルタ） |
| `@safety-kit-jp/cli` | コマンドラインインターフェース |
| `@safety-kit-jp/mcp` | MCPアダプタ（避難所検索・警報・地震・津波警報等・ハザード判定・住所ジオコーディング・標高取得・地震ハザード確率をMCPツールとして公開） |
| `@safety-kit-jp/watcher` | プッシュ中継ウォッチャー（警報・地震・津波警報等の新着をポーリング検出し ntfy / Discord / Slack / macOS通知へ中継） |
| `@safety-kit-jp/pwa` | オフラインPWA（同梱避難所データを端末に保存し、通信が落ちても近くの避難場所を検索できるWebアプリ） |

データ更新とコード更新のリリースサイクルを分離するため、データは
`@safety-kit-jp/data` に分離しています。

![safety-kit-jp アーキテクチャ](docs/architecture.svg)

## ドキュメントサイト

依存ゼロの静的サイトを [`docs/`](docs/index.html) に用意しています
（概要・[API](docs/api.html)・[CLI](docs/cli.html)・[MCP](docs/mcp.html)・
[ウォッチャー / PWA](docs/guides.html)・[データ出典](docs/sources.html)・
[免責事項](docs/disclaimer.html)。外部CDN・フォント・解析なし）。
ローカルでは次のように確認できます。

```bash
python3 -m http.server 8080 --directory docs
# ブラウザで http://localhost:8080/ を開く
```

GitHub Pages で公開済みです:
https://git-ksk.github.io/safety-kit-jp/
避難所検索と背景地図の限定版PWAも公開しています（住所検索・ハザード確認・
ペット同行表示は含みません）:
https://git-ksk.github.io/safety-kit-jp/app/
公開元は GitHub Actions で、`main` への対象変更（docs・PWA・同梱
データ・ワークフロー）で、ビルド・全テスト・隔離条件の確認後に
自動配置されます。

## 使い方（CLI）

> npm への公開はまだ行っていません（org 作成と公開はリポジトリ
> 所有者の判断待ち）。公開後は次の形で使えるよう準備しています。
>
> ```bash
> npx @safety-kit-jp/cli shelters --lat 35.4657 --lon 139.6223
> npm install @safety-kit-jp/shelters   # ライブラリとして組み込む場合
> ```

現在はリポジトリを clone して使います。まず試す最短手順は次のとおりです
（Node.js 20以上が必要です）。

```bash
node --version   # v20 以上であること
git clone https://github.com/git-ksk/safety-kit-jp.git
cd safety-kit-jp
npm install
npm run build

# 横浜駅近くの避難場所・避難所（オフラインで動作）
node packages/cli/dist/cli.js shelters --lat 35.4657 --lon 139.6223
```

成功すると、避難場所・避難所の一覧に加えて出典・データ取得日・免責が
表示されます。同梱データの鮮度は表示側で警告されるため、初回確認に
データ更新は不要です。`npm run update-data`（国土地理院から最新データを
取得して同梱データを書き換える通信操作）と `npm test`（貢献者向けの
全テスト）は、必要になったときに行う任意の手順です。

詰まったら:

- `Cannot find module .../dist/cli.js` と出る場合は、`npm run build` を
  実行したか、リポジトリのルートにいるかを確認してください。
- Node.js が20未満の場合は、20以上へ更新してください。
- `npx @safety-kit-jp/cli` が使えないのは、npm未公開のためです。
  上記の clone 手順を使ってください。

ほかのCLIの使い方は次のとおりです。

```bash
# 津波対応の指定緊急避難場所だけ
node packages/cli/dist/cli.js shelters --lat 35.4657 --lon 139.6223 --type tsunami

# 公式出典でペット同行可と確認できた避難所だけ（--pet。全国統一データが
# なく収録は出典のある分のみ＝収録300行（可292行・不可8行）。不明・未表示は同行不可ではない）
node packages/cli/dist/cli.js shelters --lat 35.798 --lon 139.932 --pet --radius 5

# 現在発表中の警報・注意報（神奈川県で絞り込み）
node packages/cli/dist/cli.js warnings --area 神奈川

# 市町村単位（集約通報の市町村等ブロック。--area と併用可、未知の市町村はエラー）
node packages/cli/dist/cli.js warnings --municipality 横浜市

# やさしい日本語 / 英語で表示（辞書変換・オフライン。辞書にない警報名は
# 推測せず元の日本語に未翻訳マーカーを付けて表示。地域名は固有名詞のため
# 未翻訳。行動の目安は一般的な注意で、公式の避難指示ではありません）
node packages/cli/dist/cli.js warnings --area 神奈川 --lang easy
node packages/cli/dist/cli.js warnings --area 神奈川 --lang en

# 最近の地震（震度3以上）
node packages/cli/dist/cli.js quakes --min-scale 3

# 津波警報・注意報・予報（VTSE41/VTSE42。電文なし・取消・期限切れ・
# 区分不明・鮮度注意は「警報なし」とは表示しません。--area は予報区名の
# 完全一致・前方一致または予報区コードの完全一致）
node packages/cli/dist/cli.js tsunami
node packages/cli/dist/cli.js tsunami --area 宮城県

# 台風解析・予報情報（VPTW60〜65。実況・予報円／暴風警戒域。電文なし・
# 取消・消滅等・鮮度注意は「台風なし／接近なし」とは表示しません。
# 予報円は中心が入る確率70%の円で台風の大きさではありません）
node packages/cli/dist/cli.js typhoon

# 座標のハザード判定（洪水・津波・高潮。土砂災害3種は利用条件確認のうえ --include-landslide で有効化）
# 着色なし・タイルなしは安全を意味しません
node packages/cli/dist/cli.js hazard --lat 35.4657 --lon 139.6223

# 住所から避難所検索・ハザード判定（候補が曖昧な場合は候補を表示して終了）
node packages/cli/dist/cli.js shelters --address 神奈川県横浜市西区高島2丁目
node packages/cli/dist/cli.js hazard --address 神奈川県横浜市西区高島2丁目

# 座標・住所の標高（海抜。国土地理院・標高API、試験公開）
# 海上などデータが無い地点は「不明」と表示し、0mとは表示しません
node packages/cli/dist/cli.js elevation --lat 35.4657 --lon 139.6223
node packages/cli/dist/cli.js elevation --address 神奈川県横浜市西区高島2丁目

# 座標・住所の地震ハザード確率（今後30年間に震度5弱/5強/6弱/6強以上と
# なる確率。防災科学技術研究所J-SHIS、250mメッシュの代表値）
# 確率が低いことは安全を意味しません。データが無い地点は「不明」と
# 表示し、0%とは表示しません。--case MAX で最大ケース（既定は平均）
node packages/cli/dist/cli.js seismic --lat 35.4657 --lon 139.6223
node packages/cli/dist/cli.js seismic --address 神奈川県横浜市西区高島2丁目

# 警報・地震の新着をポーリング検出して中継（プッシュ中継ウォッチャー）
# 初回はベースライン保存のみ。--once は cron / launchd 用、
# --dry-run は送信・状態更新なしで内容だけ表示
node packages/cli/dist/cli.js watch --once --area 神奈川
SAFETY_KIT_JP_NTFY_URL=https://ntfy.sh/<your-topic> \
  node packages/cli/dist/cli.js watch --area 神奈川 --macos
```

災害種別: `flood`（洪水）`landslide`（崖崩れ・土石流・地滑り）
`storm-surge`（高潮）`earthquake`（地震）`tsunami`（津波）
`fire`（大規模な火事）`inland-flood`（内水氾濫）`volcano`（火山現象）。
`--type` は日本語（洪水・土砂災害・高潮・地震・津波・火災・
内水氾濫・火山）でも指定できます。

> `--type` 指定時は、その災害種別に指定された指定緊急避難場所のみを返します。
> 指定避難所は災害種別ごとに指定されていないため除外されます
> （津波時に通常の避難所へ向かうのは危険なため）。

すべてのサブコマンドの出力（成功・0件・エラー）には出典と取得・発表
時刻（エラー時は取得を試みた出典と取得試行時刻）、免責表示が含まれます。
引数の使い方エラー（終了コード2、データ未取得）だけは出典なしです。
`warnings` / `watch` の `--area` が気象庁の集約通報に載っている予報区に
一致しない場合（typo等）は「警報なし」ではなくエラーになります。既知の
予報区で警報・注意報がない場合は対象地域名とともにその旨を表示します。
`--municipality` は同じ集約通報の市町村等ブロックによる市町村単位の
指定で、未知の市町村や市町村ブロックがない場合は予報区単位の結果で
代用せずエラーになります（`watch` では `--area` / `--place` と併用不可、
`--place` の6番目に市町村を付けた地点は市町村単位で判定します）。

## 使い方（ライブラリ）

```ts
import { getWarnings, getQuakes, getTsunami, getTyphoons, getHazardAt, geocodeAddress, getElevation, getSeismicHazard } from "@safety-kit-jp/core";
import { searchShelters } from "@safety-kit-jp/shelters";

const shelters = searchShelters({ lat: 35.4657, lon: 139.6223, disasterType: "tsunami" });
if (shelters.ok) {
  for (const h of shelters.data.hits) {
    console.log(h.distanceKm, h.name, h.address);
  }
  console.log(shelters.source); // 出典とデータ取得日
}

// 座標のハザード判定（洪水・津波・高潮。土砂3種は includeLandslide: true のopt-in）
const hazard = await getHazardAt({ lat: 35.4657, lon: 139.6223 });
if (hazard.ok) {
  for (const l of hazard.data.layers) console.log(l.labelJa, l.status);
  // status: colored / not-colored / no-tile / error。
  // 着色なし・タイルなしは「安全」ではない（掲載範囲が都道府県・市町村で異なる）。
  // 出典は source.name 単体では加工明記が落ちるため、disclaimer
  // （「配信タイルをもとに safety-kit-jp が加工して作成」を含む）も表示する。
  console.log(hazard.source, hazard.data.disclaimer);
}

// 住所ジオコーディング: 候補リスト＋selection。ambiguous のときは
// 勝手に選ばず候補を提示すること（下記「データ源と出典」の注意参照）
const geo = await geocodeAddress("神奈川県横浜市西区高島2丁目");
if (geo.ok && geo.data.selection.kind !== "ambiguous") {
  console.log(geo.data.selection.candidate); // { title, lat, lon }
  // 「CSISシンプルジオコーディング実験を利用」の明記（source）と
  // disclaimer も候補と併せて表示する。
  console.log(geo.source, geo.disclaimer);
}

// 標高取得（国土地理院・標高API、試験公開）。海上などデータが無い
// 地点は not-found エラー（標高不明であり、0mではない）
const elevation = await getElevation({ lat: 35.4657, lon: 139.6223 });
if (elevation.ok) {
  console.log(elevation.data.elevationMeters, elevation.data.hsrc); // 例: 3.6 "1m（レーザ）"
  console.log(elevation.source); // 出典：国土地理院と取得時刻
}

// 地震ハザード確率（防災科学技術研究所J-SHIS）。今後30年間の震度
// 超過確率が250mメッシュ代表値で返る。データが無い地点は not-found
// エラー（確率不明であり、0%ではない）。確率が低い＝安全ではない
const seismic = await getSeismicHazard({ lat: 35.4657, lon: 139.6223 });
if (seismic.ok) {
  for (const p of seismic.data.probabilities) {
    console.log(p.labelJa, p.percent); // 例: "震度6強以上" 17.6602
  }
  console.log(seismic.data.meshcode, seismic.data.version, seismic.data.case);
  console.log(seismic.source); // 出典：防災科研J-SHISと取得時刻
}

// 津波警報・注意報・予報（VTSE41/VTSE42）。state/globalState は電文全体、
// filteredState は --area 相当の絞り込み後。電文なし（no-bulletin-in-feed）・
// 取消（cancelled）・区分不明（unknown / hasUnknownGrade）・期限切れ
// （expired）・鮮度注意（stale）は「警報なし」ではない
const tsunami = await getTsunami({ area: "宮城県" });
if (tsunami.ok) {
  console.log(tsunami.data.state, tsunami.data.filteredState, tsunami.data.gradeCounts);
  console.log(tsunami.source); // 出典：気象庁と取得・発表時刻
}

// 台風解析・予報情報（VPTW60〜65、随時長期フィード extra_l.xml）。
// 複数台風は typhoons 配列で返る。電文なし（no-bulletin-in-feed）・
// 取消（cancelled）・消滅（ended）・鮮度注意（stale、発表から6時間超）は
// 「台風なし／接近なし」ではない。古い電文は staleBulletins に番号・最終発表時刻等のみを返し、
// 現在の件数に含めません。予報円は中心が70%の確率で入る円
const typhoons = await getTyphoons();
if (typhoons.ok) {
  console.log(typhoons.data.state, typhoons.data.activeCount);
  console.log(typhoons.source); // 出典：気象庁と取得・発表時刻
}

const warnings = await getWarnings({ area: "神奈川" });
if (!warnings.ok) {
  // fail-closed: データをでっち上げず、エラーとして扱う
  console.error(warnings.error);
}
```

すべての取得APIは次の判別共用体を返します。

```ts
type SourceInfo = { name: string; url: string; retrievedAt: string; publishedAt?: string };
type Result<T> =
  | { ok: true; data: T; source: SourceInfo; disclaimer: string }
  | { ok: false; error: { kind: "network" | "http" | "parse" | "not-found" | "invalid-input" | "io"; message: string };
      source?: SourceInfo; disclaimer: string };
```

## 使い方（MCP）

AIエージェントから避難所検索・警報・地震・津波警報等・ハザード判定・住所ジオコーディング・標高取得・地震ハザード確率を引けるMCPサーバー（stdio、
依存追加なし）です。詳細は `packages/mcp/README.md` を参照してください。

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

ツール: `search_shelters`（オフライン）/ `get_warnings` / `get_quakes` /
`get_tsunami`（津波警報・注意報・予報。電文なし・取消・期限切れは
「警報なし」とは表示せず、巨大・高いは数値化しません）/
`get_typhoons`（台風解析・予報情報。電文なし・取消・消滅等・鮮度注意は
「台風なし／接近なし」とは表示せず、予報円は中心が入る確率70%の円）/
`get_river_flood_forecasts`（指定河川洪水予報。電文なし・一致なし・
取消・鮮度注意・未確認ありは「氾濫警報なし／安全」とは表示せず、
対象は指定河川のみで水位周知河川は対象外）/
`get_hazard`（着色なし・タイルなしは安全を意味しません）/
`geocode_address`（住所→座標候補。`ambiguous` のときは勝手に選ばない）/
`get_elevation`（座標の標高。データが無い地点は不明であり0mではない）/
`get_seismic_hazard`（30年震度超過確率。250mメッシュ代表値で、確率が
低いことは安全を意味せず、データが無い地点は不明であり0%ではない）。
すべての結果に免責表示が含まれ、データ源に関わる結果（成功・0件・
取得失敗）には出典・時刻も含まれます（エラー時の時刻は取得試行時刻）。
取得失敗時はデータをでっち上げずエラーとして返します（fail-closed）。
`get_warnings` の `area` が集約通報の予報区に一致しない場合も
「警報なし」ではなくエラーです。`municipality` を指定すると市町村単位の
`municipalityWarnings` を絞り込め、未知の市町村もエラーです。

## 使い方（ウォッチャー）

CLI / MCP のプル型では「気づかせる」ことができないため、警報・地震の
新着（新規発表・解除・新しい地震）をポーリングで検出し、ntfy /
Discord / Slack / macOS通知へ中継する `@safety-kit-jp/watcher` を用意しています
（CLI の `watch` サブコマンド）。既定5分間隔・最小60秒（P2P地震情報の
レート制限と気象庁フィードへの配慮）、状態ファイルで差分を取り、
初回はベースラインとして通知しません。取得に失敗したサイクルは
状態を変えずにスキップします（fail-closed）。通知先URLはCLI引数か
環境変数からだけ受け取り、保存・ログ出力しません。HTTP通知先
（ntfy / Discord / Slack）はリダイレクトを追従せず、3xxを返すURLは
送信失敗になるため、リダイレクトしない最終URLを指定してください。各通知には緊急度
（`quiet` 静かな通知／`normal` 通常／`critical` 重大）が付き、ntfy の
priority・macOS通知の音・タイトルの【重大】前置で鳴り分けます。
通知先ごとの最小緊急度も `--min-urgency discord=normal,macos=critical`
のように指定でき、それ未満はその通知先へ送られず、skipped として
ログとサマリに残ります（`--dry-run` でも送信見込み／送信されない
見込みを分けて表示します）。地震通知には津波区分（P2P地震情報の
`domesticTsunami`）を併記し、津波警報・注意報発表中は震度が小さくても
`critical`、津波注意報・確認中・不明は少なくとも `normal` に引き上げます。
同じ地震の続報で震度・津波区分が引き上げられた場合も再通知します。
watcherの既存通知・状態の照合は変更していません。同じ地震でも速報と
続報が別々に届く場合があります。
登録地点ベース通知（`--place 自宅,35.4657,139.6223,神奈川,50` のように
複数指定。6番目に市町村を付けるとその地点は市町村単位で判定）では、
自宅・実家・職場など地点ごとに関係する警報（地点の予報区または市町村）・
地震（震源が半径内、既定100km）だけを地点名付きで通知し、
離れた家族の地点も見守れます。地点の座標は通知・状態ファイルに入りません。
watcher は津波警報・注意報・予報（VTSE41/VTSE42）もポーリングし、
新規発表・引き上げ・津波予報への切替・解除・取消を対象沿岸・予想高さ
（公式表現）・第一波到達予想（予報区内最速）付きで通知します。
津波は `--area` / `--place` では絞り込まず全国一律に通知します
（気象の予報区と津波予報区の対応を推測して消さないため）。地震情報の
津波区分による緊急度引き上げと併用され、どちらかで他方を消しません。
津波の公式情報は気象庁・自治体で確認してください。
記録的短時間大雨（VPBS50／旧形式VPOA50）と噴火警報・予報（VFVO50）は
個別コマンドで照会できます。通常の監視では追加取得・通知・再送を行いません。
cron / launchd の
設定例を含む詳細は `packages/watcher/README.md` を参照してください。
ポーリングの分だけ遅れるため、公式の緊急速報の代替ではありません。

## 使い方（オフラインPWA）

同梱避難所データを端末に持ち、通信が落ちても近くの指定緊急避難場所・
指定避難所を検索できる一般ユーザー向けWebアプリ
`@safety-kit-jp/pwa` を用意しています。公開用の避難所検索と背景地図の限定版は、
固定版Leaflet 1.9.4を同梱し、避難場所検索に加え、検索後の標準表示（検索前に送信先を開示、設定で停止可）・明示操作の背景地図を含みます。
住所検索・ハザード確認・ペット同行表示は含みません。Leafletは取得・PNG検証済み
タイルとピンの配置だけに使い（標準タイル層は使わず操作も無効で、
Leafletの読込・描画に失敗した場合は、取得済みタイルで格子表示へ切り戻します。取得できなかった区画は欠測として表示します）。現在地や手入力座標そのものは
端末の外に送信されません（解析・広告なし。
ただし選択した都道府県は、データファイル名 `data/v2/<都道府県コード>.json`（v2世代が配信されていない場合は `data/<都道府県コード>.json`）
として配信サーバーのログに残ります。詳細は PRIVACY.md）。
開発版（full）の外部送信は、オンラインの住所検索・ハザード確認（明示ボタン）と背景地図（検索後の標準表示・明示操作）です。
住所検索は入力した住所文字列を東京大学CSISへ、ハザード着色確認と
背景地図（検索後の標準表示、明示表示・移動・拡大縮小・入力座標へ戻る・失敗時の明示再取得、ズーム12〜18）は操作した表示範囲付近のおおよその位置が分かる
タイル座標をそれぞれの国土地理院の提供先へ送信します。住所・結果・
背景地図タイルは永続保存しません。公開用の避難所検索と背景地図の限定版に含まれる
外部送信機能は背景地図だけで、住所検索とハザード確認は含まれません。
検索結果の相対位置は、外部の地図タイルを
取得せず端末の中で描く模式図（中心が検索地点、上が北、円は直線距離、
番号は一覧と対応。道路・地形・避難経路は表示されません）でも
確認でき、オフラインでも表示できます。

```bash
npm install
npm run build:pwa   # packages/pwa/dist/ にアプリ＋全都道府県データを組み立てる
python3 -m http.server 8080 --directory packages/pwa/dist
# ブラウザで http://localhost:8080/ を開く（任意の静的ホスティングでも可）
```

アプリシェルはService Workerがプリキャッシュし、都道府県データ
（全47ファイル約24MB）はプリキャッシュせず、読み込んだ都道府県だけが
端末に保存されてオフライン検索に使えます。検索対象は選択した
1都道府県のみで、県境の近くでは隣県の避難場所は表示されません。
災害種別を指定した場合はその種別に指定された指定緊急避難場所のみを
表示します（`@safety-kit-jp/shelters` と同じ意味論）。出典・データ
取得日・免責は画面に常時表示されます。詳細は
`packages/pwa/README.md` を参照してください。

## データ源と出典

- **避難所**: 国土地理院「指定緊急避難場所・指定避難所データ」
  （https://hinanmap.gsi.go.jp/hinanjocp/hinanbasho/koukaidate.html）。
  出典：国土地理院 指定緊急避難場所・指定避難所データをもとに
  safety-kit-jp が加工して作成。国土地理院コンテンツ利用規約に基づき、
  出典および編集・加工した旨を明記して利用しています。
  同梱データの取得日・件数は `packages/data/data/manifest.json` を参照。
- **ペット同行可否**: 各自治体の公式情報（レコードごとに出典名・URL・
  取得日 `source.retrievedAt` を保持）。全国統一の公式データはなく、公式出典で確認できた分
  だけを収録しています（収録300行（可292行・不可8行））。不明・未表示は
  同行不可を意味しません。開設の有無や受入条件は状況により変わるため、
  最新の可否・条件は各市町村にご確認ください。
- **警報・注意報**: 気象庁 防災情報XML（PULL型）
  https://www.data.jma.go.jp/developer/xml/feed/regular.xml
- **台風解析・予報情報**: 気象庁 防災情報XML（PULL型、随時長期フィード
  extra_l.xml の電文 VPTW60〜65）
  https://www.data.jma.go.jp/developer/xml/feed/extra_l.xml
  出典：気象庁。電文なし・取消・消滅・鮮度注意は「台風なし／接近なし」を
  意味しません。予報円は中心が70%の確率で入る円で、台風の大きさでは
  ありません
- **津波警報・注意報・予報**: 気象庁 防災情報XML（PULL型、地震火山
  長期フィード eqvol_l.xml の電文 VTSE41/VTSE42）
  https://www.data.jma.go.jp/developer/xml/feed/eqvol_l.xml
  出典：気象庁。長期フィードの最新通常電文から現在状態を再構成します。
  フィード内に電文がないこと・取消・区分不明・期限切れ・鮮度注意は
  「警報なし」を意味しません。予想高さの定性表現（巨大・高い）は
  数値化せず公式表現を保持し、到達予想は予報区内で最も早い第一波の
  時刻です。watcher が通知先へ送る場合は再配信にあたるため、
  TERMS.md の注意を確認してください。
- **ハザード判定**: ハザードマップポータルサイト（国土地理院）オープンデータ配信タイル
  https://disaportal.gsi.go.jp/hazardmap/copyright/opendata.html
  出典：ハザードマップポータルサイト（国土地理院）のオープンデータ配信
  タイルをもとに safety-kit-jp が加工して作成（座標に対応する画素の
  着色判定と凡例区分への変換）。掲載範囲は都道府県・市町村により異なり、
  着色なし・タイルなしは安全を意味しません。最新の詳細は各市町村のハザードマップを確認してください。
  土砂災害3レイヤーは既定で無効（opt-in）です。国土数値情報の規約と各都道府県の条件への同意が必要で、神奈川・京都・和歌山・広島・長崎・鳥取の6府県は条件付公開（条件本文は未確認、令和7年度版では41都道府県が商用・再配信可）のため、全国タイルを商用可とは謳えません。県別タイル方式は、急傾斜・埼玉のURL誤記疑いと県境での座標→都道府県判定が未検証のため採用しませんでした。未判定は不明であり、安全を意味しません。
- **住所ジオコーディング**: CSISシンプルジオコーディング実験を利用
  （https://geocode.csis.u-tokyo.ac.jp/ 、東京大学空間情報科学研究センター）。
  実験のため予告なく制限・停止する場合があり、失敗時は座標を
  でっち上げずエラーになります。同名候補で曖昧な場合（iConf=4）や下位の
  住所が一致していない可能性がある場合（iConf=3）は勝手に選ばず候補と
  注意を提示します。住所文字列は東京大学CSISへ送信されます。1住所
  1リクエストとし、大量取得・結果の同梱再配布・プロキシ集約はしないで
  ください。
- **標高**: 国土地理院 標高API（試験公開）
  https://cyberjapandata.gsi.go.jp/development/elevation_s.html
  出典：国土地理院（PDL1.0）。試験公開のため予告なく変更・停止する
  場合があります。海上など標高データが無い地点では API が `-----` を
  返し、本ツールは標高不明（`not-found`）として扱います（0mでは
  ありません）。過度な負荷を避けるため1地点1リクエストとし、大量の
  座標を連続取得しないでください。標高は地盤面の値で、浸水時の安全を
  保証するものではありません。
- **地震ハザード確率**: 防災科学技術研究所 J-SHIS（地震ハザード
  ステーション）地震ハザード情報提供API
  https://www.j-shis.bosai.go.jp/api-pshm-meshinfo
  出典：防災科学技術研究所 J-SHIS。今後30年間に震度5弱/5強/6弱/6強
  以上となる確率を、2024年版（Y2024）・全ての地震（TTL_MTTL）・
  平均ケース（AVR、最大ケースMAXも指定可）で取得します。値は250m
  メッシュの代表値で地点そのものの値ではなく、確率が低いことは
  安全を意味しません。海上などデータが無い地点では確率不明
  （`not-found`）として扱います（0%ではありません）。**J-SHISの
  データ自体は同梱・再配布せず**、利用者の環境からAPIを呼んで出典
  付きで表示するだけです。過度な負荷を避けるため1地点1リクエスト
  とし、大量の座標を連続取得しないでください。
- **地震**: P2P地震情報 API https://api.p2pquake.net/v2/jma/quake
  （レート制限: 1分10リクエスト。本ツールは1回の呼び出しで1リクエストのみ）

## 開発

```bash
npm install
npm run build
npm test          # オフラインで実行可能（フィクスチャ使用）
npm run update-data
```

今後の計画は [ROADMAP.md](./ROADMAP.md)、版数付けとリリース手順は
[VERSIONING.md](./VERSIONING.md)（全パッケージ同一版数、SemVer。
現在の `0.1.0` は未公開）、変更履歴は [CHANGELOG.md](./CHANGELOG.md)
を参照してください。

## ライセンス

MIT（同梱データ・外部サービスの利用条件は上記「データ源と出典」と
[TERMS.md](./TERMS.md) を参照）

### 竜巻電文の照会（通知なし）

CLIは `safety-kit-jp tornado [--json] [--quiet]`、MCPは `get_tornado_bulletins`（引数なし）。
[気象庁の随時長期フィード](https://xml.kishou.go.jp/xmlpull.html)から最大8電文を読み取り、通常電文・訂正、発表時刻・期限・取得時刻、確認件数と未取得件数を返します。発表区域は電文の発表細分で、一次細分区域や発生地点と同一とは限りません。未掲載・未取得・期限切れは安全を示しません。通知や常駐状態の変更は行いません。

### 記録的短時間大雨の照会（通知なし）

CLIは `safety-kit-jp short-heavy-rain [--json] [--quiet]`、MCPは `get_short_heavy_rain_bulletins`（引数なし）。
気象庁のVPBS50とVPOA50は別々に表示します。未取得や重複の可能性は現在の安全を示さず、新旧を同一事象として自動で除外しません。

### 噴火警報・予報の照会（通知なし）

CLIは `safety-kit-jp volcano [--json] [--quiet]`、MCPは `get_volcano_observations`（引数なし）。
[気象庁の噴火警報・噴火予報（VFVO50）](https://www.data.jma.go.jp/suishin/cgi-bin/catalogue/make_product_page.cgi?id=FunkaKei)の配信履歴を最大4件照会します。対象市町村等は警戒範囲そのものではなく、電文がない場合も現在の警報や安全は判定しません。

### 指定河川洪水予報の照会（通知なし）

CLIは `safety-kit-jp river-flood [--river <河川名または予報区域名>] [--area-code <12桁予報区域コード>] [--json] [--quiet]`。
気象庁の随時長期フィードから指定河川洪水予報（レベル２〜５氾濫警報等、VXKO）を読み取り、予報区域ごとの最新通常電文を現在状態の候補として、レベル・発表時刻・対象河川・出典・確認範囲とともに表示します。市町村や現在地との対応は推測しません。電文なし・一致なし・古い電文のみ・未確認ありは「氾濫警報なし」「安全」を意味せず、レベル２解除はその予報区域の当該レベル解除のみです。水位周知河川の水位到達情報は対象外です。通知は行いません。

### 暑さ指数（WBGT）の観測履歴

`safety-kit-jp wbgt --station 43056 --month 202604` または MCP `get_wbgt_observations`（地点番号と日本時間で終了した過去の年月が必須）。[環境省熱中症予防情報サイト](https://www.wbgt.env.go.jp/data_service.php)の地点別CSVを明示した1回だけ取得し、整形して表示します。欠測と未掲載を分け、古い値を現在値と混同しません。実測か推定かはCSVだけでは判別不可。警戒アラート・予測・通知・データ同梱は対象外です。

### 熱中症アラートの過去配信

`safety-kit-jp heat-alert-archive --date 2026/08/29 --hour 05` または MCP `get_heat_alert_archive`。
[環境省の配信ファイル](https://www.wbgt.env.go.jp/man15NH/R08_wbgt_data_service_manual.pdf)を、日本時間で対象2日が終了した過去版に限って単発取得します。訂正で差し替わることがあり、取得できないことは非発表を示さず、現在情報は判定しません。配信の同梱・再配布は行いません。
