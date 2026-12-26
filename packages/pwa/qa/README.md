# Mac専用 PWA Simulator QA

PWAの手動・ブラウザー試験でSimulatorを使う場合の後処理用。製品、公開版、GitHub Actions、通常の `npm test` には依存しない。Node回帰、Pages確認、実iPhoneでのホーム画面追加・オフライン受入は従来どおり別に行う。

## 手順

1. 空き容量・CPU負荷・メモリを確認。端末タイプとランタイムの選択は `xcrun simctl list runtimes` と `xcrun simctl list devicetypes` の利用可能な識別子から明示する。旧端末の名前で再利用しない。
2. Macの運用ルール（`~/.local/share/resource-policy/PARALLELISM.md` を開始時に読み直す）どおり、`resource-submit simulator` で投入する（全体排他）。永続キューのため一意の `--request-id` を付け、返ったジョブIDを `pueue wait` で完了まで待つ。延期（exit 75）時は手動で再投入せず自動再開を待つ。空き不足時に直接実行へ切り替えない。旧 `resource-guard` + `pueue add` は使わない。
3. 試験コマンドはランナーが渡す `SAFETY_KIT_QA_UDID` を明示して操作する。他の端末や、既存Safariデータには触れない。長時間処理をデタッチせず、試験ログ・スクリーンショット・再現データは `SAFETY_KIT_QA_EVIDENCE` または承認済みの証跡置き場へ出してから終了する。秘密をキュー履歴・ログに渡さない。

```bash
df -h .
uptime
vm_stat | head -5
"$HOME/.local/bin/resource-submit" simulator --label safety-kit-pwa-qa \
    --request-id "skj-pwa-qa-$(date +%s)" -- /usr/bin/python3 \
    packages/pwa/qa/run_simulator.py \
    --device-type com.apple.CoreSimulator.SimDeviceType.iPhone-17e \
    --runtime com.apple.CoreSimulator.SimRuntime.iOS-26-5 -- \
    /bin/sh -c 'xcrun simctl openurl "$SAFETY_KIT_QA_UDID" http://127.0.0.1:8080/'
```

上のURLは起動済みのローカルPWAサーバーの例。動作確認のログや追加のスクリーンショットが必要なら、Safariを開くだけで終了せず、実際の試験コマンドの中で保存する。結果は `pueue wait <job-id>` と `pueue log <job-id>` の実ジョブ結果で確認する（`resource-status` は読み取り専用の状態確認用で、実行許可ではない）。終了時は空き容量と対象UUIDの状態、残留プロセスを再確認する。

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
実iPhone受入の代替にもしない。

```bash
node packages/pwa/scripts/build.mjs --shelters-only
node packages/pwa/qa/isolated-browser.mjs
```

Chromeの場所が異なる場合は `--chrome <path>`、ビルド成果物が異なる場合は
`--dist <dir>` を明示する。プロファイルは `packages/pwa/qa/` 配下に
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
開閉後の表示領域・画像URLの解放、閉じた後の遅延リトライ破棄も確認する。
loopback外への通信0を確認する。地理院タイルへは接続しない。
通常の `npm test` には含めず、依存も追加しない。iOS Simulator・iPhone実機・
公開承認の代替にはしない。

```bash
node packages/pwa/scripts/build.mjs
node packages/pwa/qa/basemap-browser.mjs
```
