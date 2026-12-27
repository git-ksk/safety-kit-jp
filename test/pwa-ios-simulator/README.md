# PWA iOSシミュレータ受け入れ（任意実行）

この受け入れはMacの専用Simulatorで任意実行する。通常のGitHub ActionsやPages公開条件は変更しない。現行公開v94の端末受入は、本人承認により [A/Cの受入手順](../../packages/pwa/qa/real-device-acceptance.md) に定める公開資産照合・既存回帰・別試験の証跡と組み合わせた同等Simulator確認を正式採用した。このハーネス単独で全条件を受け入れたり、物理端末の実測を証明したりするものではない。

## 確認範囲

- Safariからホーム画面に追加し、Safariタブではない同一のWeb Clipで起動する。
- 旧版で北海道のデータを保存し、同じHTTPS originで新版へ差し替えても維持する。
  Clip側のWebKit保存領域から新版シェルと保存データが残ることを確認し、明示更新前に
  都道府県JSONをネットから取り直していないことも確認する。
- HTTPSリスナーを停止して接続不能にし、Web Clipをいったん終了してから同じアイコンで
  再起動する。GPSなしの検索で室蘭市防災センターの津波条件を表示し、
  未保存の青森県は同じ検索でエラーになる。
- 同じoriginを復旧し、北海道を再取得して端末に保存できる。

旧版は公開済みの `15a0cb8fb1c8bda423bceb923f02fbfe5e7d331b`（シェル v81）、
新版は実行対象コミットを通常の shelters-only ビルドで再作成する。Pagesの配信や
保存済み成果物とのバイト一致を試験するものではない。シェル名の異なる組み合わせが必要。
WebKit保存領域の形式が変わった場合は確認不能として失敗する。実端末の機内モード、
GPS許可→拒否、田村市の2施設や空欄の実機確認はこのテストの合格範囲外。

## Macで実行する

Node.js 22、Xcode 26.6、iOS 26.5 Simulator があるMacで、専用作業ディレクトリを
使用する。旧版コミットが shallow clone にない場合は先に取得する。

```sh
git fetch --no-tags --depth=1 https://github.com/git-ksk/safety-kit-jp.git 15a0cb8fb1c8bda423bceb923f02fbfe5e7d331b
bash test/pwa-ios-simulator/build_and_run.sh
```

共有Macでは、このコマンドを運用側のリソース管理に通して実行する。任意の実行環境で
プロジェクトの必須依存にする必要はない。準備済みの同じ形式の配信ツリーを使う場合は
`python3 -B test/pwa-ios-simulator/accept.py --before OLD --after NEW`。
旧版のままにする負の対照は `build_and_run.sh --hold-old-shell`。失敗判定の証拠は
`Web Clip shell transition not observed` であり、ビルドや端末起動の失敗は対照に数えない。

`packages/pwa/qa/run_simulator.py` が専用Simulatorを起動し、終了時にその端末だけを
停止・削除する。1回限りのTLS証明書は専用Simulatorだけで信頼し、各ビルド、一時鍵、
XCTestの生ログ・画面は一時領域から片付ける。既存ランナーがローカルに保存する
試験レシートと最終画面はローカルの証跡として扱う。
