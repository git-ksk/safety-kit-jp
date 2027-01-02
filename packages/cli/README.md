# @safety-kit-jp/cli

safety-kit-jp のコマンドラインインターフェースです。避難所検索
（オフライン）、気象庁の警報・注意報・津波警報等・台風解析・予報情報、最近の地震、座標・住所の
ハザード判定、
座標・住所の標高取得、座標・住所の地震ハザード確率取得、
同梱データの更新、警報・地震・津波警報等の新着を中継する
ウォッチャーをターミナルから実行できます。すべてのサブコマンドの
出力（成功・0件・エラー）には出典と取得・発表時刻（エラー時は取得を
試みた出典と取得試行時刻）、免責表示が含まれます。引数の使い方エラー
（終了コード2、データ未取得）だけは出典なしです。`warnings` / `watch`
の `--area` が気象庁の集約通報の予報区に一致しない場合（typo等）は
「警報なし」ではなくエラーになり、既知の予報区で警報・注意報がない
場合は対象地域名とともにその旨を表示します。

Command-line interface for safety-kit-jp: offline shelter search, JMA
warnings, tsunami warnings/advisories/forecasts, typhoon
analysis/track forecasts, recent earthquakes,
coordinate hazard lookup, and bundled-data
updates.

## インストール

npm には未公開です。モノレポの一部として利用してください
（[リポジトリの README](../../README.md) 参照）。

```bash
npm install
npm run build
node packages/cli/dist/cli.js shelters --lat 35.4657 --lon 139.6223
```

以下の例の `safety-kit-jp` は、npm公開後にインストールした環境でのbin名です。
cloneしただけの環境ではPATHに入らないため、`safety-kit-jp` を
`node packages/cli/dist/cli.js` に読み替えて、リポジトリのルートで
実行してください（Node.js 20以上が必要）。

## 使い方

```bash
# 横浜駅近くの避難場所・避難所（オフラインで動作）
safety-kit-jp shelters --lat 35.4657 --lon 139.6223

# 津波対応の指定緊急避難場所だけ、半径3km以内、最大5件
safety-kit-jp shelters --lat 35.4657 --lon 139.6223 --type tsunami --radius 3 --limit 5

# 公式出典でペット同行可と確認できた避難所だけ（収録300行（可292行・不可8行）のみ。
# 不明・未表示は同行不可を意味しない。各結果に可否・出典・取得日（source.retrievedAt）を表示）
safety-kit-jp shelters --lat 35.798 --lon 139.932 --pet --radius 5

# 現在発表中の警報・注意報（神奈川県で絞り込み）
# 発表から取得までの経過時間（電文の古さ）を表示。市町村等ブロックが
# ない／使えない電文では市町村単位は不明と明記し、予報区で代用しない。
# --json では既存キーを維持したまま bulletinFreshness（取得時点の
# 古さ・鮮度不明の理由・expiryDetermined: false）を追加する
safety-kit-jp warnings --area 神奈川

# 市町村単位（集約通報の市町村等ブロック）。--area と併用すると
# 予報区単位と市町村単位を分けて表示。未知の市町村はエラー
safety-kit-jp warnings --municipality 横浜市

# やさしい日本語 / 英語（--lang ja|easy|en、既定 ja は従来表示のまま。
# easy/en は重大度順（特別警報が先）で、辞書にない警報名は元の日本語＋
# 未翻訳マーカー。watch でも --lang が使えますが地震通知は日本語のまま）
safety-kit-jp warnings --area 神奈川 --lang easy
safety-kit-jp warnings --area 神奈川 --lang en

# 最近の地震（震度3以上）
safety-kit-jp quakes --min-scale 30 --limit 5

# 津波警報・注意報・予報（VTSE41/VTSE42。--area は予報区名の完全一致・
# 前方一致／コード完全一致。電文なし・取消・区分不明・期限切れ・鮮度注意は
# 「警報なし」と表示しません）
safety-kit-jp tsunami
safety-kit-jp tsunami --area 宮城県

# 台風解析・予報情報（VPTW60〜65。実況・推定1時間後・予報円／暴風警戒域。
# 電文なし・取消・消滅等・鮮度注意は「台風なし／接近なし」と表示しません。
# 予報円は中心が入る確率70%の円で台風の大きさではありません）
safety-kit-jp typhoon
safety-kit-jp typhoon --limit 1

# 座標のハザード判定（公表レイヤーの着色。着色なし・タイルなしは安全を意味しない）
safety-kit-jp hazard --lat 35.4657 --lon 139.6223
safety-kit-jp hazard --lat 35.4657 --lon 139.6223 --layers flood-l2,tsunami

# 座標の標高（海抜。国土地理院・標高API、試験公開）
# 海上などデータが無い地点は「不明」と表示し、0mとは表示しない
safety-kit-jp elevation --lat 35.4657 --lon 139.6223

# 座標の地震ハザード確率（今後30年間の震度超過確率。防災科研J-SHIS、
# 250mメッシュ代表値。確率が低いことは安全を意味しない）
safety-kit-jp seismic --lat 35.4657 --lon 139.6223
safety-kit-jp seismic --lat 35.4657 --lon 139.6223 --case MAX

# 住所から（shelters / hazard / elevation / seismic 共通。--lat/--lon とは併用不可）
safety-kit-jp shelters --address 神奈川県横浜市西区高島2丁目
safety-kit-jp hazard --address 神奈川県横浜市西区高島2丁目
safety-kit-jp elevation --address 神奈川県横浜市西区高島2丁目
safety-kit-jp seismic --address 神奈川県横浜市西区高島2丁目

# JSON出力（照会系14サブコマンド共通。Result型 ok/data|error/source/
# disclaimer をそのまま標準出力へ。エラー時もJSONで、成否は終了コード
# 1/2 で判定。--address 時は geocode フィールドに住所検索Resultを併記。
# warnings/tsunami/typhoon の --limit と warnings の --lang easy|en は表示専用の
# ため --json と併用不可（黙って無視せずエラー）。watch / update-data
# には --json なし）
safety-kit-jp shelters --lat 35.4657 --lon 139.6223 --limit 5 --json
# GeoJSON（RFC 7946、[経度, 緯度]。ペット属性・距離・検索起点は含まない。--pet/--json/--quiet と併用不可）
safety-kit-jp shelters --lat 35.4657 --lon 139.6223 --limit 5 --geojson
# --address は入力をCSISに直接送ります。GeoJSONの成功／失敗出力には
# 出典・精度の注意を残し、入力住所・候補・検索起点は出しません（通常の --json は従来どおり）。
safety-kit-jp warnings --area 神奈川 --json

# 免責文の短縮表示（照会系14サブコマンド共通。一般免責文だけを短縮し、
# 「公式の緊急速報の代替ではない」旨と出典・取得／発表時刻は残る。
# ハザード・地震ハザード確率の分野別免責は全文のまま。--json とは
# 併用不可、watch / update-data にはなし）
safety-kit-jp shelters --lat 35.4657 --lon 139.6223 --limit 5 --quiet

# 警報・地震の新着をポーリング検出して中継（詳細は watcher のREADME）
# 初回はベースライン保存のみ。--once は cron / launchd 用
# 要約と通知に電文の古さ（発表→取得）を表示。市町村等ブロックが
# ない／使えない電文では市町村単位は不明と明記し、警報なしと読ませない。
# 常駐サイクルの要約行には電文の出典・発表／取得時刻と、個々の
# 警報・注意報の有効期限は判定しない旨も表示する
safety-kit-jp watch --once --area 神奈川
# 市町村単位だけを監視（--area / --place とは併用不可）
safety-kit-jp watch --once --municipality 横浜市
# 登録地点（複数可）: 地点の予報区の警報と半径内の地震だけを地点名付きで通知
# 6番目に市町村を付けた地点はその市町村単位の警報だけに一致
safety-kit-jp watch --once --place 自宅,35.4657,139.6223,神奈川,50,横浜市 --place 実家,43.0618,141.3545,上川地方
safety-kit-jp watch --once --dry-run --notify-initial  # 送信せず内容だけ表示
SAFETY_KIT_JP_NTFY_URL=https://ntfy.sh/<your-topic> safety-kit-jp watch --area 神奈川 --macos

# 国土地理院から最新データを取得して同梱データを更新
safety-kit-jp update-data
```

災害種別（`--type`）は `flood` / `landslide` / `storm-surge` /
`earthquake` / `tsunami` / `fire` / `inland-flood` / `volcano` です。
日本語（洪水・土砂災害・高潮・地震・津波・火災・内水氾濫・火山、
正式ラベルの崖崩れ・土石流・地滑り／大規模な火事／火山現象も可）
でも指定できます。不明な値は推測せず使い方エラーになります。
ハザードレイヤー（`--layers`、カンマ区切り）は `flood-l2` /
`inland-flood` / `tsunami` / `storm-surge-l2` /
`landslide-debris-flow` / `landslide-steep-slope` /
`landslide-landslide` です。省略時は洪水・津波・高潮の3種で、
内水（`inland-flood`）は掲載が65市町村のみでカバレッジが狭く、
浸水深0〜0.1mは表示されず河川の氾濫・高潮等は考慮外のため、
`--layers inland-flood` と明示した場合のみ判定します（未判定・
着色なし・タイルなしは安全を意味しません）。土砂3種は利用条件を
確認したうえで `--include-landslide` を
付けた場合のみ判定します（`--layers` で土砂を指定する場合も必須。
土砂災害3レイヤーは既定で無効（opt-in）です。国土数値情報の規約と各都道府県の条件への同意が必要で、神奈川・京都・和歌山・広島・長崎・鳥取の6府県は条件付公開（条件本文は未確認、令和7年度版では41都道府県が商用・再配信可）のため、全国タイルを商用可とは謳えません。県別タイル方式は、急傾斜・埼玉のURL誤記疑いと県境での座標→都道府県判定が未検証のため採用しませんでした。未判定は不明であり、安全を意味しません。）`hazard` の
「着色なし」「タイルなし」は安全を意味しません。最新の詳細は各市町村の
ハザードマップをご確認ください。
取得に失敗した場合は推測で補わず、エラー種別とメッセージを表示して
終了します（fail-closed）。

`--address` は住所を座標に変換してから検索・判定します。変換先の
候補タイトルと座標、出典・取得時刻を必ず表示します。住所ジオコーディングはCSISシンプルジオコーディング実験を利用
（https://geocode.csis.u-tokyo.ac.jp/ 、東京大学空間情報科学研究センター）
します。実験のため予告なく制限・停止する場合があり、失敗時は座標を
でっち上げずエラーになります。同名候補で曖昧な場合（iConf=4）や下位の
住所が一致していない可能性がある場合（iConf=3）は勝手に選ばず候補と
注意を提示します。住所文字列は東京大学CSISへ送信されます。1住所
1リクエストとし、大量取得・結果の同梱再配布・プロキシ集約はしないで
ください。
候補が一意に決まる場合（iConf=5かつ完全一致・正規化一致・候補1件のみ）
だけ座標を使い、曖昧な場合は候補一覧と注意を表示して終了コード2で終了します
（都道府県から詳しく指定してください）。`--lat/--lon` 指定時は住所検索の
通信は行いません。

`elevation` は国土地理院・標高API（試験公開、PDL1.0、出典：国土地理院）
から標高とデータ源（`hsrc`: 1m（レーザ）等）を表示します。試験公開の
ため予告なく変更・停止する場合があります。海上など標高データが無い
地点では標高不明と表示して終了コード1で終了し、0mとは表示しません。
標高は地盤面の値で浸水時の安全を保証するものではありません。

`seismic` は防災科学技術研究所J-SHIS（地震ハザードステーション）から、
今後30年間に震度5弱/5強/6弱/6強以上となる確率（2024年版・全ての
地震、既定は平均ケース、`--case MAX` で最大ケース）を250mメッシュ
代表値で表示します。確率が低いことは安全を意味しません。海上など
データが無い地点では確率不明と表示して終了コード1で終了し、0%とは
表示しません。J-SHISのデータ自体は同梱・再配布せず、実行時に取得
して出典付きで表示するだけです。

## ⚠️ 注意 / Disclaimer

本ツールは公式の緊急速報（緊急地震速報・Jアラート等）の代替では
ありません。緊急時は自治体・気象庁・報道機関の公式情報を確認して
ください。避難所データは最新でない場合や未掲載の場合があります。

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

### 指定河川洪水予報の照会（通知なし）

CLIは `safety-kit-jp river-flood [--river <河川名または予報区域名>] [--area-code <12桁予報区域コード>] [--json] [--quiet]`。
気象庁の随時長期フィードから指定河川洪水予報（レベル２〜５氾濫警報等、VXKO）を読み取り、予報区域ごとの最新通常電文を現在状態の候補として、レベル・発表時刻・対象河川・出典・確認範囲とともに表示します。市町村や現在地との対応は推測しません。電文なし・一致なし・古い電文のみ・未確認ありは「氾濫警報なし」「安全」を意味せず、レベル２解除はその予報区域の当該レベル解除のみです。水位周知河川の水位到達情報は対象外です。通知は行いません。

### 暑さ指数（WBGT）の観測履歴

`safety-kit-jp wbgt --station 43056 --month 202604` または MCP `get_wbgt_observations`（地点番号と日本時間で終了した過去の年月が必須）。[環境省熱中症予防情報サイト](https://www.wbgt.env.go.jp/data_service.php)の地点別CSVを明示した1回だけ取得し、整形して表示します。欠測と未掲載を分け、古い値を現在値と混同しません。実測か推定かはCSVだけでは判別不可。警戒アラート・予測・通知・データ同梱は対象外です。

### 熱中症アラートの過去配信

`safety-kit-jp heat-alert-archive --date 2026/08/29 --hour 05` または MCP `get_heat_alert_archive`。
[環境省の配信ファイル](https://www.wbgt.env.go.jp/man15NH/R08_wbgt_data_service_manual.pdf)を、日本時間で対象2日が終了した過去版に限って単発取得します。訂正で差し替わることがあり、取得できないことは非発表を示さず、現在情報は判定しません。配信の同梱・再配布は行いません。
