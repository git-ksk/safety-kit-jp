# Mac専用 PWA Simulator QA

PWAの手動・ブラウザー試験でSimulatorを使う場合の後処理用。Simulatorと以下の
Mac用リソース管理ツールはいずれも追加の手動QAに限り、製品、公開版、GitHub Actions、
通常の `npm test` の必須依存ではない。一般の開発・回帰確認はリポジトリルートの
`npm ci` → `npm test` で行える。Pages確認と端末受入は別に行う。現行公開PWA v94では、本人承認による同等iOS Simulator確認を [A/Cの受入手順](real-device-acceptance.md) に従い正式採用する。通常回帰やSimulatorの起動だけで受入としない。

## 手順

1. 空き容量・CPU負荷・メモリを確認。端末タイプとランタイムの選択は `xcrun simctl list runtimes` と `xcrun simctl list devicetypes` の利用可能な識別子から明示する。旧端末の名前で再利用しない。
2. 以下は [pueue-admissionの運用手順](https://github.com/git-ksk/pueue-admission/blob/c1d363ab29a143609400706a002d077c2457d012/docs/operator.md#L49-L79) に従う管理対象Macでの任意の例。新規ジョブごとに秘密を含まないUUIDを作り、投入前にID・作業ディレクトリ・コマンドと引数を端末内に記録する。Resource Guardを投入前と、キュー内の実ジョブ開始直前の両方で通し、`resource-submit simulator --request-id …`（全体排他）で管理する。Guardや基盤が使えないとき、またはGuardが拒否したときは、直接実行やPueueへの直接投入で迂回しない。
3. 試験コマンドはランナーが渡す `SAFETY_KIT_QA_UDID` を明示して操作する。他の端末や、既存Safariデータには触れない。長時間処理をデタッチせず、試験ログ・スクリーンショット・再現データは `SAFETY_KIT_QA_EVIDENCE` または承認済みの証跡置き場へ出してから終了する。秘密をキュー履歴・ログに渡さない。

以下のコードは**新規の試験を1件始めるときだけ**、リポジトリルートで実行する。

```bash
(
  set -euo pipefail
  umask 077
  df -h .
  uptime
  vm_stat | sed -n '1,5p'

  bin="$HOME/.local/bin"
  workdir="$(pwd -P)"
  request_id="$(uuidgen | tr '[:upper:]' '[:lower:]')"
  state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/safety-kit-pwa-qa/requests"
  mkdir -p "$state_dir"
  request_dir="$state_dir/$request_id"
  mkdir "$request_dir"
  receipt="$request_dir/submission.txt"
  submit=(
    "$bin/resource-submit" simulator --label safety-kit-pwa-qa
    --request-id "$request_id" --
    /bin/bash -c '"$1" check || exit "$?"; shift; exec "$@"'
    safety-kit-pwa-qa "$bin/resource-guard"
    /usr/bin/python3 packages/pwa/qa/run_simulator.py
    --device-type com.apple.CoreSimulator.SimDeviceType.iPhone-17e
    --runtime com.apple.CoreSimulator.SimRuntime.iOS-26-5 --
    /bin/sh -c 'xcrun simctl openurl "$SAFETY_KIT_QA_UDID" http://127.0.0.1:8080/'
  )
  {
    printf 'request_id=%q\nworkdir=%q\ncommand=' "$request_id" "$workdir"
    printf '%q ' "${submit[@]}"
    printf '\n'
  } > "$receipt"
  printf '投入前の記録: %s\n' "$receipt"

  "$bin/resource-guard" check
  "${submit[@]}"
)
```

上のURLは起動済みのローカルPWAサーバーの例。動作確認のログや追加のスクリーンショットが必要なら、Safariを開くだけで終了せず、実際の試験コマンドの中で保存する。

### 受付・延期・終了の確認

- **受付済み・延期中**: 受付時に返ったジョブIDを記録する。登録済みの延期（parked）は自動再判定・再開を待つ。手動の再投入、別ID、IDなしへの切替、Pueueでの直接再起動は行わない。
- **受付応答の消失・タイムアウト／投入側の終了コード75**: 終了コード75だけでは登録されたか分からない。記録済みのリクエストIDをもとに登録台帳（`python3 -B "$HOME/.local/bin/resource_park.py" status`）、実状態（`"$HOME/.local/bin/resource-status" --json`）と、必要に応じてPueue・ワーカーの実行証跡を突き合わせる。状態を照会し、受付応答消失時に再送が必要と判断できた場合に限り、投入前のGuardを再確認して同じID・作業ディレクトリ・コマンドと引数を使う。登録済みの延期や証跡に矛盾がある状態では再送しない。受付前の容量拒否ではタスクは作られない。
- **起動後の子処理の終了コード75**: 終端失敗として扱い、自動再実行しない。
- **実状態・完了**: Pueueの `Running` 表示で実行中と決めず、`resource-status --json` で照合する。`pueue wait` は待機だけに使い、終了判定では `pueue status --json` による当該実ジョブの `Done` と終了結果、`pueue log <job-id>` とワーカーの記録、試験の `receipt.json` を確認する。待機の終了コードやログだけを成功証跡にしない。終了時は空き容量、対象端末UUIDの状態、残留プロセスを再確認する。

## 保持と復旧

- プロジェクト内の競合は利用者単位のロックで拒否。毎回新規端末を生成して固有名と返却UUIDを記録し、同一端末だけを操作する。既存端末の再利用・全端末対象操作・同名検索での削除はしない。
- ランナーは端末外の利用者専用フォルダー（`~/Library/Application Support/SafetyKitPWAQA/` 配下）にログで案内した実行ごとの `receipt.json` と取得できた最終画面を保持する。試験本体の終了コードと停止・削除結果は別々に記録し、空き容量の差は参考値として扱う。試験本体の詳細ログは試験コマンド側で保存する。
- 正常・失敗・INT/TERM/HUP時は、実行した試験コマンドの終了を待ち、証跡を取得してから対象を停止。UUID・名前・ランタイムと停止状態を再確認してから対象のみ削除する。意図的に残す場合は `--keep` または実行の証跡フォルダーに `PIN` を作る。指定があっても停止は行う。証跡を取得できない場合は端末を停止して保全する。
- 強制終了・端末障害・証跡保存や停止の失敗は自動回収しない。記録にUUIDがない、名前・ランタイムが合わない、所有者・非稼働・保存要否を立証できない場合は触らない。後片付けの前に記録と証跡を確認し、他ジョブがないことを確認する。旧 `Safety Kit PWA QA` は作成記録がないため別扱い。削除が必要なら所有者の確認後にその端末だけを対象にする。
- 証跡の削除・保持期限は本ランナーで自動化しない。必要な試験証跡の保存とPINを優先し、不要分だけを運用者が整理する。リソース運用基盤はMac側に置き、プロジェクト本体・CIの必須依存にしない。

オフラインのライフサイクル回帰: `python3 packages/pwa/qa/test_simulator.py -v`。実Simulatorでの検証では成功・終了コード非ゼロ・シグナル中断・競合を確認し、各回の端末状態と空き容量を記録する。

## 隔離ブラウザー代表経路（Q-03）

Simulatorとは別に、実Chromeの使い捨てプロファイルで、シェル／県データの
消失、書込み失敗時の旧データ保持、別シェル世代の通常更新後、配信元を遮断した
状態で新しい文書をオフライン再表示できることを確認する。
同一世代の自動復旧を試験する手順ではない。
通常の `npm test` には含めず、依存も追加しない。書込み失敗は
`Cache.prototype.put` への故障注入で、実容量不足そのものではない。
このChrome単独では端末受入の代替にもしない。

```bash
node packages/pwa/scripts/build.mjs --shelters-only
node packages/pwa/qa/isolated-browser.mjs
```

非rootユーザーで実行する。root実行時にChromeのsandboxを自動解除しないため、
root環境では起動に失敗する。`--no-sandbox` を手作業で足した結果は
この受入の合格証跡にしない。

Chromeの場所が異なる場合は `--chrome <path>`、同じチェックアウトの
ビルド成果物が既定と異なる場所にある場合は `--dist <dir>` を明示する。
QAは現行ソースから公開用シェルを独立に一時ビルドし、指定成果物の
Worker・シェル資産が一致することを確認する。旧版の自己整合したキャッシュや
同数だが異なるキャッシュキーを合格扱いしない。初期、更新後、オフライン再表示で
正確なシェルURL集合を確認する。ページとService WorkerのCDPでHTTP(S)要求を
監視し、Chromeのローカル以外のホスト解決も無効化する。管理対象Macでは
ループバック以外の通信を拒否する隔離環境で実行する。地理院タイルを取得する
試験でも、実際のGPS・避難場所検索の試験でもない。保存済み県はキャッシュキーと
表示状態を確認する。プロファイルは `packages/pwa/qa/` 配下に
一時作成し、終了時に削除する。

## 開発版背景地図の隔離ブラウザー代表経路

実Chromeの使い捨てプロファイルで開発版（full）ビルドを開き、タイル取得を
ページ内のローカルPNGモックへ差し替えて、明示ボタン前の取得0、Leafletによる
タイル＋ピンの実描画、同時取得上限、失敗タイルの欠測表示、閉じた後の
後片付け、キーボード（Tab／Enter）だけでの開閉と一覧の代替、全タイル
取得失敗時に成功表示にならず一覧・模式図への切戻しが示されること、
リトライ後の画像配置失敗・描画例外でも取得済み画像で模式的なグリッドに切り替えること、
両描画が失敗したときの欠測・ピン抑止、描画領域のサイズ変化に伴う無通信の再配置、
取得・配置中の都道府県／災害種別変更で古い検索結果番号が消えること、
開閉後の表示領域・画像URLの解放、閉じた後の遅延リトライ破棄、合成GPS許可後の実検索で旧結果・地図・現在地マーカーを表示してから拒否し、旧座標・旧結果・旧地図・現在地マーカーが消え案内と市区町村一覧への代替が残り追加タイル取得0であることも確認する。
loopback外への通信0を確認する。地理院タイルへは接続しない。

表示幅だけを確認する場合は同コマンドに `--layout-only` を指定する。公開版・開発版で実manifestの出典全文（URLを含む）が表示された後、幅320・375・402・1024 CSS pxでページと出典欄の横幅超過がないこと、タイル取得0を確認する。
通常の `npm test` には含めず、依存も追加しない。このChrome単独はiOS Simulator・物理iPhoneの端末受入や公開承認の代替にはしない。

```bash
node packages/pwa/scripts/build.mjs
node packages/pwa/qa/basemap-browser.mjs
```

## オフライン地図ブラウザ観測runner（#441、#440の前提）

非配布の観測runner。ページと合成fixture資源を別々のループバック
HTTPS originで提供し、実Chromeの使い捨てプロファイルで
cross-originのplatform fetchを実際に発生させる。各応答は、後続
fetch開始・保存の前に、ページ外のCDP Network extra-infoで観測した
実送信Refererとraw `Access-Control-Allow-Origin` の検証を通過しな
ければならない。取得・資源検証・native IndexedDB保存・別adapter
独立readbackは既存のdevice-font非配布経路を通し、transportだけを
provider URLからループバックfixture originへ書き換えるため、提供元
へは接続しない。公開PWA・配布物には含めず、通常の `npm test` にも
含めず、依存も追加しない。実提供元の取得・永続保存受入は #440 で
別途行う。

```bash
node packages/pwa/qa/offline-map-browser-runner.mjs
```

Chromeの場所が異なる場合は `--chrome <path>` を明示する。
openssl（使い捨てループバック証明書）とChromeが必要。Chromeは
証明書検証を無効化せず、fixture証明書のSPKIフィンガープリントだけ
を信頼する。非loopback通信はhost解決規則とCDP Fetch遮断の両方で
拒否する。正常系に加え、読めるがraw ACAOが `*` でない負例、
バイト上限超過、取得途中の中断、判定timeoutの各負例で
後続fetch開始0・新規保存0・旧保存不変を確認し、中断・timeout後の
同seq別runが旧timer・旧判定に汚染されず正常保存できること、
非loopback IP／ホストへの要求が遮断されることも確認する。
各fetch開始前にも外部観測の失敗有無を確認し、保存前には全期待
資源・観測数・状態の完全性を確定して観測を終了する（時間待機を
完全性の根拠にしない）。終了前の異常は保存前に拒否し、終了後は
追加の資源通信自体を遮断して確定済み証跡だけを保存に束縛する
ため、成功判定送信中の遅延イベントで証跡は変わらない。終了境界
の前後に異常を注入するケースでもこれを確認する。判定待ちは
runId+seq+種別に束縛し、成功・失敗・中断時に
timer/listenerを解除する。rawヘッダ不可視・不一致、Referer不一致、
欠測・重複・未知request・redirectは失敗側に倒れ、後続観測で
修復できない。

このrunnerはCIにも常設する（#443）。`.github/workflows/ci.yml` の
`offline-map-browser` ジョブが、PRとmainへのpushでLinux・Node 22・
headless Chrome（runner同梱のGoogle Chromeを明示検出し、版数と対象
コミットを記録）で上記全ケースを実行する。Chrome不在・runner失敗・
300秒のstep timeoutはいずれもジョブ失敗とし、skipや
continue-on-errorで成功扱いしない。Chrome不在で非ゼロ終了する負の
対照ステップ、実行時間・結果・失敗理由のjob summary記録、終了後の
一時profile・プロセス残存確認（残存があれば失敗）も含む。既存の
Node 20/22 build+testジョブと読み取り専用権限は不変で、このジョブの
必須check化は別途承認を要する。提供元への実通信はCIでも行わない。

## オフライン地図の実ブラウザ受入runner（#440）

非配布の実受入runner。操作者が明示フラグで起動した1回だけ、ループバック
HTTPS originのページから固定提供元 `tiles.openfreemap.org` へplatform
fetchし、各fetchの開始・応答をページ外のCDP観測（実送信Referer originのみ、
raw `Access-Control-Allow-Origin: *`）で判定してから次へ進む。判定失敗・
欠測・不一致では後続fetchを開始せず、保存もしない。全応答の観測確定
（confirm）後にだけ既存の端末フォント経路がnative IndexedDBへ保存し、
別adapterの独立readbackと、文書再open後の読み戻しで照合する。自動再試行・
分割・先読みはしない。証跡は集計値のみで、生URL・入力位置・生データは
含めない。実受入そのものは通常の `npm test`・CIには含めず、公開PWA・
配布物にも含めない。CIに常設するのは下記の `--local-fixture` 局所検証
だけである。実描画・物理iPhone受入・公開は別承認。

起動には `--real-acceptance`、計画（緯度・経度・半径・ズーム・概算バイト）、
24時間以内の `--reviewed-at`、利用規約・個別ライセンス・CORS・Web Referer
の確認フラグ4件がすべて必須で、欠ければChrome起動・提供元通信の前に拒否
する。実行前に提供元の現行利用規約・個別ライセンス・同一資源世代を確認し、
条件が変わっていれば実行しない。

汎用の取得・受入APIはcaller入力から実通信・実保存権限を作れない
（#440 F2）。公開witness session factoryはなく、常時okのcallback・
手製session・`realAcceptance: true` はいずれも要求開始・保存前に拒否
する。実取得と確定保存はこのrunner内部に閉じる：未確定候補の取得準備と、
runner所有の外部CDP ledger `confirmComplete()` 成功後の既存保存・
別adapter readbackの2段階で、未確定候補は保存しない。

提供元通信なしの局所検証は
`node packages/pwa/qa/offline-map-real-acceptance.mjs --local-fixture --chrome <path>`。
第2のループバックHTTPS originの合成fixtureで、一般callerの常時ok拒否
（到達0・新規保存0・旧保存不変）、信頼runner正常例のみ保存、raw ACAO
欠測・不一致、Referer不一致、confirm保留（未確定）での停止、F1開始
permitの到達数、F3のnative IndexedDB再open照合を同じ経路で確認する。

この局所検証はCIにも常設する（#455）。上記 `offline-map-browser`
ジョブが、従来runnerの後に固定argv
`--local-fixture --chrome "$CHROME_BIN"` だけを同じゲート
（`--local-fixture-evidence`）経由で実行し、終了コード0と最終JSON
証跡（19シナリオの完全一致、再open照合、strict baseline不変、別
loopback originへの隔離probeが送信前遮断され到達0であること）を
確認する。ゲートは実行ファイルを自らと同じNode、runnerをゲートと
同じ場所の正規runnerに実体（realpath/inode）で束縛し、同名の
shim・別パス、実受入フラグ・両モード指定・不明引数・固定argv以外を
起動前に拒否するため、CIから実取得は開始できない。最終JSONは
重複キーのない厳格な形式で判定する。Chrome不在・失敗・180秒
timeoutはいずれもジョブ失敗とし、実行時間・結果・local fixtureで
ある旨（実受入・実描画の合格ではない）のjob summary記録も含む。
終了時は所有Chromeプロセスグループ全体を期限付きで終了・確認して
から一時作業領域を削除し、cleanup stepがプロセス・一時領域の
残存0を読み戻す（残存があれば失敗）。必須check化は別途承認を要する。

## アクセシビリティ実ブラウザ代表経路（Q-07、#447）

公開プロファイル（shelters-only）をloopbackで配信し、実Chromeの使い捨て
プロファイルで確認する。試験開始前に隔離を確立する: ページは
ナビゲーション前、各Service Workerは再開前にFetch遮断・観測の設定成功を
確認し、無害な別loopback originへのページ／Worker経由の合成対照が
開始前に拒否され到達0であることをassertする（設定失敗時は試験を開始
しない。`SKJ_QA_FORCE_ISOLATION_FAIL=1` でその負対照を再現できる）。
現在地は対象originの権限設定で明示的に拒否し、拒否時だけの文言・
座標欄が空・代替導線を確認する（成功文言では合格しない）。強制更新は
ローカル模擬の成功と明示失敗を分けて判定し、遅延させた更新で
フォーカス復帰（開始時focus時のみ復帰、移動先・開始時非focusでは
奪わない）の各対照を確認する。

主要経路は直接focus／値設定で代替せず、実Tab／Shift+Tab／Enter／
Space／矢印キーで往復・操作する（都道府県選択、保存済み都道府県、
データ読み込み、市区町村閲覧と続き表示の正確なfocus、座標手入力
検索を含む）。320 CSS pxと文字200%拡大相当（ルートフォント倍化）の
両方で `scrollWidth <= clientWidth` と主要操作を確認し、はみ出し
負対照も入れる。コントラストは実ブラウザのcomputed-style実測
（light／dark模擬）であり、静的トークンテストや実表示測定とは区別する。
ブラウザのアクセシビリティツリー（操作可能要素の名前・status領域）と
loopback外通信0も確認する。通常の `npm test` には含めず、依存も
追加しない。

```bash
node packages/pwa/scripts/build.mjs --shelters-only
node packages/pwa/qa/accessibility-browser.mjs
```

Chromeの場所が異なる場合は `--chrome <path>`（または `CHROME_BIN`）、
成果物が既定と異なる場合は `--dist <dir>` を明示する。古い成果物は
`#basemap-auto` のラベル形式とapp.jsのフォーカス復帰ヘルパーで検出して
失敗する。実スクリーンリーダー（VoiceOver等）の読み上げ順・live region
通知、iOS Simulator・物理iPhone、forced-colors実描画、ブラウザ200%
ズーム／OS文字拡大、実表示コントラスト、住所検索・ハザードの実ブラウザ
経路、背景地図パネルのキーボード操作、IME合成入力は未実施であり、
合格ではなくrunner出力の `HOLD (not verified)` として具体的に記録する。
