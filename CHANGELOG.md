# 変更履歴 / Changelog

safety-kit-jp の変更履歴です。版数付けのルールは
[VERSIONING.md](./VERSIONING.md) を参照してください。

npm 公開はまだ行っていません。現在の `0.1.0` は未公開の開発版数であり、
下記の「未リリース」は公開時に `0.1.0` の節へ移します。

## 未リリース

### 追加

- オフライン避難所検索（`@safety-kit-jp/shelters` + 同梱データ
  `@safety-kit-jp/data`、都道府県別JSON、出典・取得日付き、鮮度表示）
- 気象庁警報・注意報、P2P地震情報の取得（`@safety-kit-jp/core`、
  fail-closed な `Result<T>`、出典・取得時刻必須）。警報は予報区単位に
  加え集約通報の市町村等ブロックによる市町村単位も取得でき
  （`municipality` オプション / CLI `--municipality` / MCP
  `get_warnings` の `municipality` / watcher の市町村監視と
  `--place` の市町村指定）、粒度は各項目の `granularity` で区別。
  未知の市町村・市町村ブロックなしは予報区単位で代用せずエラー
- ハザード判定（洪水・津波・高潮・土砂3種）、住所ジオコーディング、
  標高取得、地震ハザード確率（J-SHIS）
- CLI（`shelters` / `warnings` / `quakes` / `hazard` / `elevation` /
  `seismic` / `watch` / `update-data`）
- MCP アダプタ（避難所検索・警報・地震・ハザード・住所・標高・
  地震ハザード確率）
- プッシュ中継ウォッチャー（`@safety-kit-jp/watcher`。ntfy / Discord /
  macOS / stdout、未達キュー再送、通知の緊急度と通知先ごとの
  最小緊急度フィルタ `--min-urgency`、地震の津波区分による緊急度
  引き上げと続報・引き上げ時の再通知、skipped の結果・サマリ表示、
  登録地点ベース通知 `--place`）
- オフライン PWA（避難所検索、ペット同行表示・フィルタ、住所検索、
  ハザード着色確認。外部送信は明示ボタンの2つだけ）
- ペット同行可否オーバーレイ（公式出典のある分のみ、不明は不明と表示）
- 警報表示の多言語化（やさしい日本語 / 英語、辞書外は未翻訳マーカー）
- CI（Node 20/22）と週次データ自動更新ワークフロー
  （実績確認は初回スケジュール実行待ち）

### 破壊的変更

- （なし。未公開のため、公開前の変更はここに積みません）
