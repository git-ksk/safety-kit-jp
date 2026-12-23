# @safety-kit-jp/mcp

MCP (Model Context Protocol) stdio adapter for safety-kit-jp. It offers
offline shelter search and read-only access to Japanese weather, disaster,
and historical heat data. The JSON-RPC subset needed by MCP
(`initialize`, `ping`, `tools/list`, `tools/call`) is implemented
directly without a separate MCP SDK.

日本の防災データをAIエージェントから引けるようにするMCPアダプタです。

## インストール

npm には未公開です。モノレポの一部として利用してください
（[リポジトリの README](../../README.md) 参照）。

## ツール

| ツール | 内容 | ネットワーク |
| --- | --- | --- |
| `search_shelters` | 座標近くの指定緊急避難場所・指定避難所を距離順に検索（`disasterType` / `limit` / `radiusKm` / `prefectures` / `petAccompanied`）。各結果に `pet`（ペット同行可否 `allowed`/`not-allowed`/`unknown`、出典・取得日（source.retrievedAt）付き）。`petAccompanied=true` は公式出典で同行可と確認できた分のみ（収録300行（可292行・不可8行）、不明・未表示は不可を意味しない）。`dataFreshness`（取得日からの鮮度）と`dataUpdateCheck`（同梱版の更新照合記録。記録なし・不正は`unknown`で成功・最新ではない）も付く | 不要（同梱データ） |
| `get_warnings` | 気象庁の現在発表中の警報・注意報（`area` / `municipality` / `limit` / `lang`）。`municipality` 指定時は市町村単位の `municipalityWarnings`（各項目に `granularity`、市町村マスタは応答サイズのため返さない）を絞り込み、未知の市町村はエラー。`lang`（`ja` / `easy`=やさしい日本語 / `en`）指定時は辞書変換した `localizedWarnings` / `localizedMunicipalityWarnings`（重大度順、辞書にない警報名は元の日本語＋未翻訳マーカー、地域名は未翻訳）も返す。`limit`（既定200）で切り詰める場合は特別警報＞警報＞区分不明＞注意報の順に残し、`truncatedCount` / `omittedLevelCounts`（市町村は `municipality*`）で省略分を示す。両指定で市町村の県コード一致を確認できなければ `unknown`（警報なしではない）。一致しても `areaConstraint: prefecture-prefix-only` は予報区への所属証明ではない。全国は絞り込みなしの集約通報であり、完全収録の保証ではない。各配列・件数・省略数の範囲は `scope`（`warnings` / `municipalityWarnings` / `areas` ごと。`localizedWarnings` は `scope.warnings`、`localizedMunicipalityWarnings` は `scope.municipalityWarnings`）で明示し、`nationwide`＝全国、`filtered`＝指定地域への絞り込み（一致した予報区／市町村付き）、`unavailable`＝その粒度のデータがなく不明（0件ではない）、`unknown`＝絞り込みの証明がなく断定不可。`area` のみでは市町村単位は全国、`municipality` のみでは予報区単位は全国のまま | 必要 |
| `get_quakes` | 最近の地震（`minScale` / `limit`）。`tsunami` は報告時点の国内津波区分で、無い場合は不明（津波なしではない）。`Warning` は津波予報あり（種類不明）。foreignTsunami は報告時点の海外での区分（国内とは独立）。現在の国内状況は get_tsunami で確認 | 必要 |
| `get_tsunami` | 津波警報・注意報・予報（VTSE41/VTSE42）（`area` 予報区名の完全一致・前方一致／コード完全一致、`limit` 既定100・最大1000、深刻度順切り詰め＋省略区分併記）。`state`/`globalState` は電文全体、`filteredState` は絞り込み後。電文なし・取消・区分不明・期限切れ・鮮度注意は「警報なし」ではない | 必要 |
| `get_tornado_bulletins` | 竜巻注意・目撃電文の照会（引数なし）。期限や未取得を表示し、安全とは判定しない | 必要 |
| `get_short_heavy_rain_bulletins` | 記録的短時間大雨の新旧電文を別表示（引数なし）。新旧間の重複を推定しない | 必要 |
| `get_volcano_observations` | 噴火警報・予報の配信履歴を最大4件取得（引数なし）。現在の警報・安全は判定しない | 必要 |
| `get_typhoons` | 台風解析・予報情報（VPTW60〜65）（`limit` 最大100、省略時全件。消滅等フラグなしを先に返し、切り詰め時は省略件数を併記）。`state` は bulletins-in-feed / cancelled / no-bulletin-in-feed で、電文なし・取消・消滅等（`ended`）・鮮度注意（`stale`、発表から6時間超）は「台風なし／接近なし」ではない。予報円は中心が入る確率70%の円で台風の大きさではない | 必要 |
| `get_river_flood_forecasts` | 指定河川洪水予報（レベル２〜５、VXKO50〜89）（`river` 河川名・予報区域名の部分一致、`areaCode` 12桁予報区域コード完全一致。市町村・現在地との対応は推測しない）。`state` は bulletins-in-feed / no-bulletin-in-feed / no-matching-bulletin-in-feed / no-operational-bulletin-inspected / cancellation-only で、電文なし・一致なし・取消・鮮度注意（`stale`、発表から24時間超）・取得上限による未確認（`incomplete`）は「氾濫警報なし／安全」ではない。予報区域ごとの最新電文（`currentStates`）は現在状態の候補のみ。対象は指定河川のみで水位周知河川の水位到達情報は対象外。`coverage` / `interpretation` を併記 | 必要 |
| `get_wbgt_observations` | 暑さ指数の観測履歴。5桁の `stationCode` と日本時間で終了した `yearMonth`（YYYYMM）が必須。`limit` は既定24、最大168。欠測・未掲載を区別 | 必要 |
| `get_heat_alert_archive` | 過去の熱中症アラート配信版。対象2日が終了済みの `date`（YYYY/MM/DD）と `hour`（05 / 10 / 14 / 17）が必須。未取得は非発表を意味しない | 必要 |
| `get_hazard` | 座標のハザード判定（`lat` / `lon` / `layers` / `zoom` / `includeLandslide`）。土砂3種は既定で無効のopt-in（未判定は不明）。内水（`inland-flood`）は掲載65市町村のみのため `layers` で明示した場合のみ判定し、結果の `inlandFloodIncluded` / `inlandFloodNotice` を併記する。`not-colored`・`no-tile` は安全を意味しない | 必要 |
| `geocode_address` | 住所→座標候補（`address`）。候補リストと `selection` を返し、`ambiguous` では勝手に選ばない。決まった座標を `search_shelters` / `get_hazard` / `get_elevation` / `get_seismic_hazard` に渡す | 必要 |
| `get_elevation` | 座標の標高（`lat` / `lon`）。`elevationMeters` と `hsrc`（DEMのデータ源）を返す。海上などデータが無い地点は `not-found` エラーで、標高不明（0mではない） | 必要 |
| `get_seismic_hazard` | 座標の地震ハザード確率（`lat` / `lon` / `case`）。今後30年間の震度5弱/5強/6弱/6強以上の超過確率を250mメッシュ代表値で返す。確率が低いことは安全を意味せず、データが無い地点は `not-found` エラーで確率不明（0%ではない） | 必要 |

住所ジオコーディングはCSISシンプルジオコーディング実験を利用
（https://geocode.csis.u-tokyo.ac.jp/ 、東京大学空間情報科学研究センター）
します。実験のため予告なく制限・停止する場合があり、失敗時は座標を
でっち上げずエラーになります。同名候補で曖昧な場合（iConf=4）や下位の
住所が一致していない可能性がある場合（iConf=3）は勝手に選ばず候補と
注意を提示します。住所文字列は東京大学CSISへ送信されます。1住所
1リクエストとし、大量取得・結果の同梱再配布・プロキシ集約はしないで
ください。
標高取得は国土地理院・標高API（試験公開、PDL1.0、出典：国土地理院）を
使います。試験公開のため予告なく変更・停止する場合があり、失敗時は
標高をでっち上げずエラーになります。標高は地盤面の値で浸水時の安全を
保証しません。過度な負荷を避けるため1地点1リクエストです。

地震ハザード確率取得は防災科学技術研究所J-SHIS（地震ハザード
ステーション、出典：防災科学技術研究所 J-SHIS）を使います。2024年版・
全ての地震（TTL_MTTL）・平均ケース（`case: "MAX"` で最大ケース）の
30年震度超過確率で、値は250mメッシュの代表値です。確率が低いことは
安全を意味せず、データが無い地点は確率不明（0%ではない）として
エラーになります。J-SHISのデータ自体は同梱・再配布せず、呼び出し時に
取得して出典付きで返すだけです。過度な負荷を避けるため1地点
1リクエストです。

すべての結果には免責表示（`disclaimer`）が含まれ、データ源に関わる
結果（成功・0件・取得失敗）には出典（`source`：出典名・URL・取得/発表
時刻。エラー時の `retrievedAt` は取得試行時刻）も含まれます。取得失敗時は
データをでっち上げず `isError: true` でエラー種別とメッセージを返します
（fail-closed）。`get_warnings` の `area` が集約通報の予報区に一致しない
場合（typo等）も「警報なし」ではなくエラーです。引数は厳密に検証され、
未知のキーは拒否されます（引数検証エラーはデータ未取得のため出典なし）。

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

### 竜巻電文の照会（通知なし）

CLIは `safety-kit-jp tornado [--json] [--quiet]`、MCPは `get_tornado_bulletins`（引数なし）。
[気象庁の随時長期フィード](https://xml.kishou.go.jp/xmlpull.html)から最大8電文を読み取り、通常電文・訂正、発表時刻・期限・取得時刻、確認件数と未取得件数を返します。発表区域は電文の発表細分で、一次細分区域や発生地点と同一とは限りません。未掲載・未取得・期限切れは安全を示しません。通知や常駐状態の変更は行いません。

### 記録的短時間大雨の照会（通知なし）

CLIは `safety-kit-jp short-heavy-rain [--json] [--quiet]`、MCPは `get_short_heavy_rain_bulletins`（引数なし）。
気象庁のVPBS50とVPOA50は別々に表示します。未取得や重複の可能性は現在の安全を示さず、新旧を同一事象として自動で除外しません。

### 噴火警報・予報の照会（通知なし）

CLIは `safety-kit-jp volcano [--json] [--quiet]`、MCPは `get_volcano_observations`（引数なし）。
[気象庁の噴火警報・噴火予報（VFVO50）](https://www.data.jma.go.jp/suishin/cgi-bin/catalogue/make_product_page.cgi?id=FunkaKei)の配信履歴を最大4件照会します。対象市町村等は警戒範囲そのものではなく、電文がない場合も現在の警報や安全は判定しません。

### 暑さ指数（WBGT）の観測履歴

`safety-kit-jp wbgt --station 43056 --month 202604` または MCP `get_wbgt_observations`（地点番号と日本時間で終了した過去の年月が必須）。[環境省熱中症予防情報サイト](https://www.wbgt.env.go.jp/data_service.php)の地点別CSVを明示した1回だけ取得し、整形して表示します。欠測と未掲載を分け、古い値を現在値と混同しません。実測か推定かはCSVだけでは判別不可。警戒アラート・予測・通知・データ同梱は対象外です。

### 熱中症アラートの過去配信

`safety-kit-jp heat-alert-archive --date 2026/08/29 --hour 05` または MCP `get_heat_alert_archive`。
[環境省の配信ファイル](https://www.wbgt.env.go.jp/man15NH/R08_wbgt_data_service_manual.pdf)を、日本時間で対象2日が終了した過去版に限って単発取得します。訂正で差し替わることがあり、取得できないことは非発表を示さず、現在情報は判定しません。配信の同梱・再配布は行いません。
