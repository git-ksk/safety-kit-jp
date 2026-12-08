# ROADMAP

このファイルは safety-kit-jp の開発台帳です。今後、定時起動の開発ジョブが
「次のタスク」を選ぶ際は、このファイルの未完了項目から優先度の高いものを
選んで着手してください。完了した項目はチェックを付け、必要に応じて
完了日とコミットハッシュを追記してください。

優先度: 高 = 次にやる / 中 = その次 / 低 = 余裕があれば

## 方針（2026-12-08 確定）

機能を増やすより先に「腐らない・検証できる・届く」を固める。

1. 信頼できる基盤にする: CI導入、データ自動更新、ハザード判定の完成
2. 見つけてもらう: npm公開（データ圧縮とorg作成が前提、要ユーザー判断）
3. 後回し: プッシュ中継、オフラインPWA、多言語化などの出口の拡張

運用: 定時開発でローカルコミットを積み、5コミット溜まったら自動でPRを作成し、
ユーザーの確認を得てからマージする（merge commit固定、マージ後にローカル同期）。

## v0.1（完了）

- [x] `@safety-kit-jp/core` — 共通型（fail-closedなResult型）、気象庁警報・注意報クライアント（防災情報XML PULL型）、P2P地震情報クライアント（優先度: 高）
- [x] `@safety-kit-jp/data` — 国土地理院の指定緊急避難場所・指定避難所データを都道府県別JSONで同梱、manifestと更新スクリプト（優先度: 高）
- [x] `@safety-kit-jp/shelters` — オフライン避難所検索（距離順・災害種別フィルタ・半径指定）（優先度: 高）
- [x] `@safety-kit-jp/cli` — shelters / warnings / quakes / update-data サブコマンド（優先度: 高）
- [x] テスト（オフライン実行可能）とREADME・免責表示（優先度: 高）

## バックログ

- [x] CI修正（優先度: 高）— PR #2でCIがNode 20/22とも失敗。timeout.test.mjsのモックfetchがソケットを持たず、AbortSignal.timeoutのタイマーがイベントループを保持しないため、発火前にテストがキャンセルされる（MacのNode 26では通過）。モックに保持用タイマーを足す等でテストを直し、CIを通すこと（完了: 2026-12-08、hangingFetchに実fetchのソケット保持を模したkeep-aliveタイマーを追加しabort時に解除。PR #2のCI再実行で確認）
- [x] CI（GitHub Actions）（優先度: 高）— PRとmainへのpushでbuild+testを自動実行する。Actions権限は読み取り専用のまま、サードパーティActionはSHAピン留めする（完了: 2026-12-08、Node 20/22マトリクス、permissions: contents: read、checkout/setup-nodeをSHAピン留め、READMEにCIバッジ追加。実CIの初回実行は次回push/PR時）
- [x] データ自動更新CI（優先度: 高）— 国土地理院データの更新を定期チェックし、差分があればPRを自動作成する。データ鮮度の維持を仕組み化する（完了: 2026-12-08、`.github/workflows/data-update.yml` が毎週月曜03:00 JSTに実行+手動実行可。update-dataを冪等化し実データ差分がある時だけbuild+test後にPR作成、件数の大幅減少時はfail-closedで中止。GITHUB_TOKENで作ったPRはCIが自動起動しないためマージ前に目視確認が必要。scheduleはmain到達後に有効、初回実実行は次回push/PR後）
- [x] ハザード判定（優先度: 高）— 住所・座標から浸水想定・土砂災害・津波のリスクを判定する。国土地理院ハザードマップデータを利用し、平時（引っ越し・物件探し）に使える出口を作る（完了: 2026-12-09、洪水・津波・高潮の浸水深区分と土砂3種の区域区分の凡例解釈、住所ジオコーディングまで実装。住所検索は国土地理院の非公式エンドポイントのため実験的外部依存として明記し、候補が曖昧な場合は勝手に選ばない fail-closed 設計）
- [x] fetchタイムアウト（優先度: 高）— hazard/warnings/quakesのfetchにAbortSignal.timeoutを設定し、応答しないサーバーで無限待ちしないようにする（完了: 2026-12-08、既定10秒・`timeoutMs`オプションで変更可、不正値はinvalid-inputでfail-closed、タイムアウトはnetworkエラーとして明示）
- [x] プッシュ中継ウォッチャー（優先度: 中）— 警報・地震の新着をポーリングで検出し、ntfy / Discord / macOS通知へ中継する。MCPのプル型では届かない「気づかせる」を補う（完了: 2026-12-09、新パッケージ `@safety-kit-jp/watcher`＋CLI `watch`。既定5分・最小60秒ポーリング、状態ファイル差分で新規発表・解除・新しい地震だけ通知、初回はベースラインで通知なし（`--notify-initial` で通知）、`--once`（cron/launchd用）・`--dry-run`（送信・状態更新なし）対応。通知先は stdout（既定）/ ntfy / Discord webhook / macOS（osascript、明示指定時のみ）で、URLはCLI引数・環境変数のみから受け取り保存・ログ出力しない。取得失敗サイクルは状態を変えずスキップ、状態ファイル破損は洪水防止のためエラー終了、通知失敗はログ＋`--once` 終了コード1で知らせ他通知先は止めない fail-closed 設計。coreは取得専任のまま、副作用と認証情報を持つ中継機構を mcp と同じくアダプタとして分離。launchd/cron例は packages/watcher/README.md）
- [x] ペット同行避難所データ（優先度: 中）— 自治体ごとに散らばるペット同行可否の情報を整備し、避難所検索のフィルタに追加する（完了: 2026-12-09、調査の結果、公式の全国統一データセットは確認できず＝国土地理院CSVにペット項目なし、環境省ガイドラインは指針、デジタル庁GIFは項目定義のみで値入り全国データなし。そのため出典付きオーバーレイ方式を実装：`packages/data/data/pet-status.json`（allowed/not-allowedのみ収録、不明は収録せずマッチなし＝unknown、出典名・URL・確認日必須で欠けると読み込みエラー、commonId優先照合・名前完全一致＋座標0.5km以内フォールバック、矛盾レコードはunknown）。shelters `petAccompanied: true` は出典のある可のみ返し不明・不可を除外（不明は不可ではないと明記）、全ヒットに `pet`（status・出典・確認日・条件メモ）と `petCoverage` を付与。CLI `shelters --pet`、MCP `search_shelters` の `petAccompanied` も追加。シードは公式確認できた松戸市2件のみ（小金原体育館・和名ケ谷スポーツセンター、風水害時のペット同行避難所、2026-06-26更新ページを2026-12-09確認、住所一致でcommonId照合）。網羅性はなく、追加は公式出典＋住所一致確認のコントリビューション手順を data README に明記）
- [x] やさしい日本語・多言語の警報変換（優先度: 中）— 警報文をやさしい日本語と英語に変換して配信できる形にする。外国人住民・高齢者向け（完了: 2026-12-09、core `i18n.ts` の辞書変換（外部翻訳APIなし・オフライン・決定的）。対象は気象庁の標準警報体系＝現象20種（大雨・洪水・暴風・暴風雪・大雪・波浪・高潮・強風・風雪・雷・乾燥・なだれ・低温・霜・着氷・着雪・融雪・濃霧・津波・土砂災害）× 特別警報/警報/注意報＋土砂災害警戒情報・大津波警報/津波警報/津波注意報の完全一致。`localizeWarning` / `formatWarnings`（重大度順・同順位は入力順保持）、CLI `warnings --lang ja|easy|en`（既定jaは従来表示のまま）・`watch --lang`、MCP `get_warnings` の `lang`（`localizedWarnings` 追加、元の `warnings` は不変）。辞書にない警報名は推測せず元の日本語＋未翻訳マーカーで返し guidance も付けない fail-closed。地域名・出典名は固有名詞のため未翻訳、guidance は一般的な注意と明記し公式の避難指示ではない。限界: 自由文（ヘッドライン文等）は変換対象外、現象×レベルの全組み合わせが実際に発表されるわけではない（合成的に変換）、watch の地震通知は日本語のままで多言語化は今後の課題）
- [x] オフラインPWA（優先度: 中）— 同梱避難所データを端末に持ち、通信が落ちても検索できるWebアプリ。オフライン優先の看板を一般ユーザー向けに届ける（完了: 2026-12-09、新パッケージ `@safety-kit-jp/pwa`。依存ゼロのバニラHTML/CSS/JS・日本語UI。現在地取得＋緯度経度手入力、災害種別フィルタ（sheltersと同じく指定時は指定緊急避難場所のみ）、haversine距離順、出典・データ取得日・免責を常時表示。アプリシェルはService Workerでプリキャッシュし、都道府県データ約24MBはプリキャッシュせず読み込んだ県だけをランタイムキャッシュ（stale-while-revalidate）＋アプリ側でも明示保存してオフライン検索可能に。座標は端末外へ送信せず保存もしない（記憶するのは県と災害種別のみ）、解析・広告・ジオコーディングなし。検索は選択した1都道府県のみで県境の限界をUI/READMEに明記。`npm run build:pwa` がデータ検証（出典・取得日・マスク順・47県・件数一致）付きで `dist/` を組み立て、任意の静的サーバーで配信可能。純粋ロジックを `public/logic.js` に分離してnode:testで検証、manifest/SW/ビルド結果のテストも追加。ペット同行表示は未対応）
- [x] 保守: CLI引数検証の厳格化（2026-12-09、PR #3レビュー指摘対応。未知フラグ・他サブコマンド用フラグ・値欠落・余分な位置引数・booleanフラグへの値指定を終了コード2で拒否し、`--flag=value` 形式と `--help` に対応。数値フラグは空・非数値・NaN/Infinity・非整数・範囲外を通信前に拒否（lat/lon範囲、limit正整数、radius正数、zoom 2-17整数、min-scale/interval正数）し、従来NaNや0が下流へ流れていた経路をfail-closed化。CLI初のテスト `packages/cli/test/cli.test.mjs` 9件を追加し合計148件通過）
- [ ] npm公開準備（優先度: 中）— npm org `@safety-kit-jp` の作成、provenance付き公開、バージョニング方針の決定
- [x] User-Agent URL修正（優先度: 中）— hazard.tsのUAが https://github.com/ で途切れている。リポジトリURL https://github.com/git-ksk/safety-kit-jp を明記する（完了: 2026-12-09、core `types.ts` に共通定数 `USER_AGENT` を定義し、`fetchText` 経由の warnings/quakes/geocode と hazard タイル取得の両方で使用。data の update-data スクリプトも同じリポジトリURL付きUAに統一。UAが途切れないことを回帰テストで固定）
- [x] ハザードタイルキャッシュ（優先度: 中）— 同じタイルの再取得を避けるキャッシュ層。相手サーバー負荷の軽減とオフライン優先の整合（完了: 2026-12-09、core `HazardTileCache`＝レイヤー+zoom+x/yキーのメモリ内LRU。既定はプロセス共通キャッシュ最大256タイル・TTL24時間でMCPサーバー等の長寿命プロセスが再利用し、`getHazardAt` の `tileCache` オプションで注入・`false`で無効化可。キャッシュ対象は正常に読めたタイルと404（no-tile）のみ、エラー・解析失敗はキャッシュせず再試行。古いタイルを返す可能性をREADMEに明記し、各レイヤーの `tileFetchedAt`/`tileFromCache` と `source.retrievedAt`＝最古タイル取得時刻で鮮度を保持）
- [x] ドキュメントサイト（優先度: 低）— APIリファレンスと利用例、データ出典・免責の明記を含むサイトを公開する（完了: 2026-12-09、`docs/` に依存ゼロの静的サイト（概要・API・CLI・MCP・ウォッチャー/PWA・データ出典・免責の7ページ、外部CDN・フォント・解析なし、`.nojekyll` 付きで GitHub Pages 配信可能）。記載した関数・フラグ・ツールはコードと照合済み。内部リンク・出典・免責文字列のテストを `npm test` に追加。GitHub Pages の有効化自体はリポジトリ所有者の操作のため未実施で、手順を README に明記）

  - 進捗 2026-12-08: core に `getHazardAt` を実装（公式オープンデータ配信タイルの座標ピクセル判定。洪水L2・津波・高潮L2・土砂3種。着色なし/タイルなしは「安全」と断定しない fail-closed 設計、凡例色は生RGBAのまま返す）。残り: 凡例色→浸水深等の解釈、住所ジオコーディング
  - 進捗 2026-12-08（その2）: CLI `hazard` サブコマンド（`--lat/--lon/--layers/--zoom`）と MCP `get_hazard` ツールで公開。どちらも出典・取得時刻と「着色なし・タイルなしは安全を意味しない」免責を保持し、未知レイヤー等の不正入力は fail-closed に拒否。凡例色の解釈と住所ジオコーディングは未了のため本項目は未チェックのまま
  - 進捗 2026-12-08（その3）: 洪水レイヤーの凡例色→想定浸水深区分の解釈を実装（`inundationDepthBandForPixel` / 結果の `depthBand`、CLI表示・MCP説明も追随）。公式凡例（shinsui_legend3.png）と国交省マニュアルの標準/詳細配色で確認し、実タイルの色が完全一致する場合のみ解釈。標準/詳細で意味が割れる2色は両凡例で真になる広い区分で報告し、未知色・半透明・他レイヤーは解釈しない fail-closed。津波・高潮・土砂の凡例解釈と住所ジオコーディングは未了のため本項目は未チェックのまま
  - 進捗 2026-12-09（その5）: 高潮レイヤーの凡例色→想定浸水深区分と、土砂災害3種（土石流・急傾斜地の崩壊・地すべり）の凡例色→区域種別（警戒区域／特別警戒区域・指定済／指定予定、`landslideZoneForPixel` / 結果の `zone`）の解釈を実装。公式凡例画像（shinsui_legend3.png、keikai_dosekiryu/kyukeisya/jisuberi.png）で確認し、実タイル（高潮35枚は不透明な凡例色のみ、土砂は指定済色が支配的な不透明色）でも検証。高潮は都道府県で凡例が割れる（詳細8段階／標準／5段階）ため洪水と同じ広い区分で報告し、土砂の指定予定の点線（青）やアンチエイリアス色・他レイヤーの色は解釈しない fail-closed。CLI表示・MCP説明も追随。住所ジオコーディングは未了のため本項目は未チェックのまま
  - 進捗 2026-12-08（その4）: 津波レイヤーの凡例色→想定浸水深区分（8段階）の解釈を実装。公式凡例PDF（hazardmap/faq/legend.pdf、洪水6段階・津波8段階）で確認し、実タイル35枚（横浜・仙台・高知・大阪湾等、z14）の色分布は不透明な凡例8色のみだった。洪水では標準/詳細で意味が割れた2色も津波では0.3〜0.5m／1.0〜3.0mの狭い区分で確定し、MCP説明も追随。未知色・半透明・高潮・土砂は解釈しない fail-closed。高潮・土砂の凡例解釈と住所ジオコーディングは未了のため本項目は未チェックのまま
  - 進捗 2026-12-09（その6）: 住所ジオコーディングを実装し本項目を完了。core `geocodeAddress`（国土地理院 住所検索 https://msearch.gsi.go.jp/address-search/AddressSearch 、候補リスト＋`selection`、出典・取得時刻、既定10秒タイムアウト、空結果は not-found）。この検索は公式に公開されたAPIではなく地理院地図向けで予告なく変更・停止しうるため、コード・READMEに実験的外部依存として明記し失敗時は fail-closed。あいまい検索で無関係候補が混ざるため、一意な完全一致／正規化一致（全角・漢数字の丁目等を正規化）／候補1件のときだけ座標を採用し、複数候補で曖昧な場合は勝手に選ばない。CLI `hazard` / `shelters` に `--address`（曖昧時は候補一覧を表示し終了コード2、採用時は候補タイトルと出典を表示、`--lat/--lon` と併用不可）、MCP は独立ツール `geocode_address` として公開（座標系ツールのスキーマは変えず、曖昧さをエージェントに見せてから `search_shelters` / `get_hazard` に座標を渡す設計）。
- [x] MCPアダプタ `@safety-kit-jp/mcp`（優先度: 高）— 避難所検索・警報・地震をMCPツールとして公開し、AIエージェントから引けるようにする。出典・時刻の明記とfail-closedを維持する（完了: 2026-12-08、stdio・依存追加なし、search_shelters / get_warnings / get_quakes）
- [x] J-SHIS地震ハザード確率（優先度: 中）— 防災科研J-SHISの公開APIで、座標の30年震度超過確率を取得する。ハザード判定と組み合わせて平時（引っ越し・物件探し）の出口にする。公式ページでAPI仕様と利用条件を確認してから実装（完了: 2026-12-09、公式ページ https://www.j-shis.bosai.go.jp/api-pshm-meshinfo とデータ規約集で仕様確認。eqcode TTL_MTTL＝全ての地震、Y2024・AVR既定（MAX指定可）、APIキー不要。attrは単一指定のみのため省略して全属性を1リクエストで取得し4区分を抽出。core `getSeismicHazard({lat, lon}, options?)`（fraction＋percent、meshcode、version/case/eqcode、出典：防災科研J-SHIS・取得時刻、既定10秒タイムアウト、position指定可能範囲 lon 122-154/lat 20-47 で検証）、CLI `seismic`（`--lat/--lon`／`--address`／`--case`）、MCP `get_seismic_hazard` を実装。404 NOT_FOUND・空featuresは確率不明の `not-found` として fail-closed に扱い、0%とは表示しない。J-SHISデータ自体は同梱・再配布せず利用者環境からのAPI取得＋出典付き表示のみ（テストフィクスチャの確率値も合成値）。実APIで横浜駅付近（mesh 5339145944、AVR）震度5弱以上99.9824%・5強以上97.0052%・6弱以上64.9088%・6強以上17.6602%と、海上（30, 145）のNOT_FOUNDを確認）
- [x] 国土地理院・標高API（優先度: 中）— 座標の標高を取得する。津波・洪水の文脈で海抜を表示できるようにする。公式ページで利用条件を確認してから実装（完了: 2026-12-09、公式ページ https://cyberjapandata.gsi.go.jp/development/elevation_s.html で仕様・利用条件を確認。試験公開・APIキー不要・PDL1.0で出典：国土地理院・過度な負荷回避。core `getElevation({lat, lon})`（`elevationMeters`＋`hsrc`、出典・取得時刻、既定10秒タイムアウト、座標検証）、CLI `elevation`（`--lat/--lon`／`--address`）、MCP `get_elevation` を実装。海上等の `-----` 応答は標高不明の `not-found` として fail-closed に扱い、0mとは表示しない。実APIで横浜駅付近3.6m（1m（レーザ））と東京湾海上の `-----` を確認）
