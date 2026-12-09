# @safety-kit-jp/watcher

警報・地震の新着をポーリングで検出し、ntfy / Discord / macOS通知へ
中継するプッシュ中継ウォッチャーです。CLI / MCP は「聞かれたら答える」
プル型ですが、ウォッチャーは「気づかせる」ための出口です。

Push-relay watcher for safety-kit-jp: polls JMA warnings and P2P
quakes, diffs against persisted state, and relays new/cleared events
to stdout, ntfy, Discord, or macOS notifications.

core（取得クライアント、副作用なし）とは別パッケージにしています。
ウォッチャーは状態ファイル・タイマー・通知先という副作用と認証情報を
持つため、`@safety-kit-jp/mcp` と同じく core の上のアダプタとして
分離し、クライアントだけ欲しい利用者に中継機構を背負わせません。

## 使い方（CLI）

```bash
npm install
npm run build

# 1回だけ確認（cron / launchd 向け）。初回はベースラインとして
# 状態を保存するだけで通知しません
node packages/cli/dist/cli.js watch --once --area 神奈川

# 送信せず、通知されるはずの内容だけ表示（状態も進めません）
node packages/cli/dist/cli.js watch --once --dry-run --notify-initial

# 常駐ポーリング（既定5分間隔、最小60秒）+ ntfy へ中継
SAFETY_KIT_JP_NTFY_URL=https://ntfy.sh/<your-topic> \
  node packages/cli/dist/cli.js watch --area 神奈川

# Discord webhook + macOS通知
SAFETY_KIT_JP_DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/... \
  node packages/cli/dist/cli.js watch --macos --min-scale 3
```

オプション:

| オプション | 内容 |
| --- | --- |
| `--once` | 1サイクルだけ実行して終了（cron / launchd 用） |
| `--interval <秒>` | ポーリング間隔。既定300秒、最小60秒（P2P地震情報のレート制限 10req/分と気象庁フィードへの配慮） |
| `--area <地域>` | 警報・注意報を地域名（部分一致）/地域コード（前方一致）で絞り込み |
| `--municipality <市町村>` | 市町村単位の警報・注意報だけを監視（市町村名の部分一致/市町村コード前方一致）。同名市町村が複数都道府県にある場合や広すぎる指定は、一致名とコードを示してエラー。`--area` / `--place` とは併用不可。未知の市町村・市町村ブロックなしは初回は設定エラー、ベースライン後は一部取得失敗（partial）として地震通知・再送を継続 |
| `--place <名前,緯度,経度,予報区[,半径km[,市町村]]>` | 登録地点（複数回指定可）。地点に関係する警報・地震だけを地点名付きで通知（下記）。6番目の市町村を指定した地点は市町村単位で判定。`--area` / `--municipality` とは併用不可 |
| `--min-scale <震度>` | 地震の最小震度（`3` または P2P scale値 `30`） |
| `--state <パス>` | 状態ファイル。既定 `~/.safety-kit-jp/watch-state.json` |
| `--notify-initial` | 初回（ベースライン）でも現在発表中の警報・最近の地震を通知 |
| `--dry-run` | 通知を送らず内容だけ表示。状態ファイルも更新しない |
| `--stdout` | 標準出力へ通知（通知先未指定時の既定） |
| `--ntfy <URL>` | ntfy トピックURLへ送信（環境変数 `SAFETY_KIT_JP_NTFY_URL` でも可） |
| `--discord <URL>` | Discord webhook URLへ送信（環境変数 `SAFETY_KIT_JP_DISCORD_WEBHOOK_URL` でも可） |
| `--macos` | macOS通知（osascript）。明示指定時のみ |
| `--lang <ja\|easy\|en>` | 警報・注意報通知の言語（既定 `ja`、`easy`=やさしい日本語）。辞書変換で、辞書にない警報名は元の日本語＋未翻訳マーカー。地震通知は現状日本語のまま（多言語化は今後の課題）。地域名・出典名は固有名詞のため未翻訳 |

通知先URLは事実上の認証情報です。リポジトリや状態ファイルには保存されず、
CLI引数か環境変数からだけ受け取り、エラーメッセージやログにも出しません。
環境変数の方がシェル履歴に残りにくいため推奨します。

終了コード（`--once` 時）: `0`=正常、`1`=取得失敗（一部取得失敗を
含む。成功した側の状態は保存されます）・通知先への
送信失敗・未達通知の残存・地震情報の取りこぼしの可能性（後述）、
`2`=使い方の誤り。常駐モードでは取得失敗のサイクルを
スキップして継続します。

## 仕組みと fail-closed な振る舞い

- 1サイクルで気象庁フィード+集約通報と P2P地震情報を取得し、前回
  スナップショット（状態ファイル）と差分を取ります。新規発表・解除・
  新しい地震だけを通知します。警報の「発表→継続」や、同じ地震の
  改訂報告は、震度または津波区分が引き上げられた場合にだけ「続報」として再通知し、据え置き・引き下げ（マグニチュード修正のみ等）では再通知しません。
- 初回はベースラインとして状態を保存するだけで通知しません
  （`--notify-initial` で通知もできます）。
- 警報と地震の取得は分離しています。片方の取得に失敗しても、もう
  片方の差分・通知・状態更新と未達通知の再送は進みます（`--once`
  では一部取得失敗として表示し終了コード1）。失敗した側の
  スナップショットはそのまま保持し、欠けたデータと差分を取らない
  ため「解除」をでっち上げることはありません。両方失敗したときだけ
  サイクル全体をスキップして状態を変えません。初回や設定変更の
  タイミングで失敗した側は状態ファイルに未ベースラインとして記録
  され、復旧した最初の取得で静かにベースラインを取り直すため、
  復旧時に新規通知が洪水になることもありません。
- 状態ファイルが壊れている場合は、ベースライン扱いで通知を
  洪水させず、エラーで終了します。
- 状態ファイルには、そのスナップショットを取ったときの `--area` /
  `--min-scale` 設定を記録します。設定を変えて再実行した場合、
  影響を受ける側（警報 or 地震）だけをそのサイクルで再ベースライン
  し、設定をまたいだ差分は取りません。地域を狭めたときの誤「解除」
  通知や、地域を広げた／最小震度を下げたときの新規通知の洪水を
  防ぐためです。もう一方の差分と未達通知の再送は通常どおり続き、
  再ベースラインしたことはログと `--once` の出力に残ります。
  設定記録のない旧形式の状態ファイルは、設定不明として両方を
  1回だけ再ベースラインします。新設定で現在発表中の警報・最近の
  地震も知りたい場合は `--notify-initial` を付けてください。
- 地震は1リクエストで取得できる上限の直近100件を取得します
  （P2P地震情報のレート制限 10req/分はリクエスト単位なので、
  追加のリクエストは発生しません）。`--min-scale` の絞り込みは
  取得後に適用し、既見として記録するのは絞り込み前の全件です。
  それでも余震多発や長時間の停止で、満杯の100件に前回確認した
  地震が1件も含まれない場合は、その間に通知漏れがあった可能性を
  「地震情報の取りこぼしの可能性」として通知先へ知らせます
  （`--once` では終了コード1）。通知が完全であるとは断定しません。
- 通知先の送信失敗はログと終了コードで知らせますが、他の通知先への
  送信は止めません。スナップショットは進めるため、壊れた通知先の
  せいで正常な通知先へ毎サイクル再送されることはありません。失敗した
  通知だけが状態ファイルの未達キュー（outbox）に残り、次サイクル以降に
  古い順でその通知先へだけ再送されます。再送は最大12回試行（既定
  5分間隔で約1時間。Discordのレート制限等を吸収）までで、7日以上
  古くなった未達通知や、キュー上限100件を超えた最古の通知は、ログに
  残して破棄します。通知先が例外を投げても常駐ループは落ちず、送信
  失敗として扱います。未達キューには通知先の名前だけを保存し、
  webhook URL等の認証情報は保存しません。
- すべての通知に出典・発表/発生時刻・取得時刻と、公式緊急速報の
  代替ではない旨の短い免責が含まれます。

## 登録地点ベース通知（--place）

自宅・実家・職場など複数地点を登録し、地点ごとに関係する警報・地震
だけを通知します。現在地だけでなく、離れた家族の地点も見守れます。

```bash
node packages/cli/dist/cli.js watch --once \
  --place 自宅,35.4657,139.6223,神奈川,50 \
  --place 実家,43.0618,141.3545,上川地方
```

- 形式は `<名前,緯度,経度,予報区[,半径km[,市町村]]>`（半径の既定100km、
  最大2000km）。名前は重複不可。ライブラリでは
  `pollOnce` / `watchLoop` / `diffState` の `places` オプション
  （`RegisteredPlace[]`）、CLI文字列のパースは
  `parseRegisteredPlace` です。
- 警報・注意報は地点の予報区（`--area` と同じ部分一致/コード
  前方一致）で判定します。予報区は座標から推測（逆ジオコーディング）
  しないため明示が必須です。集約通報に存在しない予報区（typo等）は
  「警報なし」ではなく設定エラーでサイクルを止めます。
- 6番目に市町村を指定した地点（ライブラリでは
  `RegisteredPlace.municipality`）は、その市町村単位の警報・注意報
  だけに一致します。予報区単位の同じ現象では通知されず（二重通知
  なし）。市町村の照合は地点の予報区の都道府県（コード先頭2桁）で
  絞り込むため、他都道府県の同名市町村（府中市など）には一致せず、
  予報区と市町村の都道府県が食い違う指定はエラーです。すべての地点で
  予報区の存在も検証します。集約通報に存在しない市町村や市町村
  ブロックがない場合は予報区単位へ黙って落とさず、初回は設定エラーで
  サイクルを止め、ベースライン確立後は一部取得失敗（partial）として
  地震通知・未達再送を継続し、警報スナップショットは保持します。
  通知・ログ・CLI表示では市町村名にコードを併記して同名市町村を
  区別します。
  政令市の区など細分された区域名で載っている場合があります。
- 地震は震源が地点から半径内にあるものだけ通知します
  （`--min-scale` と併用可、AND条件）。ただし震源位置が不明な地震と、
  津波警報・注意報・津波注意報が発表中、または津波の有無が確認中の
  地震（対象沿岸が分からない）は、距離で消さず全地点宛てに理由付きで
  通知します。この例外は半径だけを迂回し、`--min-scale` 未満の地震は
  通知されません。取りこぼしの可能性の通知も全地点宛てです。
- 通知タイトルに `[自宅]` のように地点名が前置され、本文にも
  「登録地点: 自宅・実家」行が入ります。複数地点に該当する場合は
  1件にまとめて全地点名を表示し、重複通知しません。どの地点にも
  該当しないイベントは通知されませんが、状態（スナップショット）は
  全国分・全件分進むため、後から再通知されることはありません。
- `--area` とは併用できません（地点ごとの予報区が優先され、警報は
  全国分を取得して地点ごとに判定します）。
- 地点の座標は通知にも状態ファイルにも入りません。通知には地点名
  のみ、状態ファイルには地点設定のハッシュのみを記録します
  （ハッシュは座標を約1km＝小数2桁に丸めてから取るため、正確な
  住所への総当たり復元はできません。丸め未満の移動では再ベースライン
  されない場合があります）。状態ファイル自体は、未達通知のタイトル・
  本文（地点名含む）や単一地域・市町村設定が平文で残るため機密として
  扱ってください（権限0600で書き込みます）。丸め導入前の状態ファイル
  からはハッシュが変わるため、1回だけ静かに再ベースラインします。
  地点設定を変えると、洪水や誤「解除」を防ぐため警報・地震とも
  再ベースラインされます（発動中のものを知りたい場合は
  `--notify-initial`）。地点設定のない旧形式の状態ファイルから
  地点指定に切り替えた場合も同様です。
- 限界: 市町村を指定しない地点の警報判定は予報区（都道府県レベル）
  単位です。市町村指定地点・`--municipality` は集約通報の市町村等
  ブロックの粒度（細分区域を含む）までで、それより細かい地区単位
  ではありません。地震の半径は震源からの直線距離であり、揺れの
  強さや津波の到達範囲を表すものではありません。

## 通知の緊急度（urgency）

各通知には緊急度 `quiet`（静かな通知）/ `normal`（通常）/
`critical`（重大）が付きます。重大な警報が日常通知に埋もれない
ための段階分けで、通知先ごとに鳴り方が変わります。

| 緊急度 | 割り当て（既定） | ntfy | macOS通知 | タイトル |
| --- | --- | --- | --- | --- |
| `critical` | 特別警報の新規発表、震度5弱以上の地震、地震情報で津波警報・注意報発表中（震度が小さくても） | priority 5（max）、タグ `rotating_light` | 音あり（Sosumi） | `【重大】` 前置（easy: `【とても大事】`、en: `[CRITICAL]`） |
| `normal` | 警報の新規発表、震度4の地震、津波注意報・津波確認中・津波不明の地震、レベル不明の警報、特別警報の解除、地震情報の取りこぼしの可能性 | priority 4（high）、タグ `warning` | 音あり（Glass） | そのまま |
| `quiet` | 注意報の新規発表、警報・注意報の解除、震度3以下で津波の心配がない地震、テスト通知 | priority 2（low、音・振動なし）、タグ `information_source` | 音なし | そのまま |

- 警報レベルは名前の接尾辞（特別警報／警報／注意報）から読みます。
  翻訳辞書にない現象（例: 火山噴火警報）でもレベルは判定できますが、
  レベルの根拠がないものは `normal` にし、静かにしたり重大にしたり
  しません。震度が既知のP2P scale値でない地震も `normal` です。
- 既定値（警報=`normal`、震度5弱以上=`critical` など）は調整可能な
  設計値です。
- 緊急度のない旧形式の未達通知は、従来どおりの鳴り方（ntfy priority
  ヘッダなし・macOS音なし・前置なし）で再送されます。
- 通知先ごとの最小緊急度フィルタ: CLIでは
  `--min-urgency discord=normal,macos=critical` のように通知先ごとに
  指定します（例: Discordには警報以上だけ、macOSは重大だけ鳴らす）。
  ライブラリでは `withMinUrgency(sink, "normal")` で任意のsinkを
  包めます。それ未満の通知はその通知先へ送られず、失敗でも未達
  キュー行きでもありません（ログには skipped と残ります）。不明な
  通知先・有効化されていない通知先・重複・不明な緊急度はエラーです。
- テスト通知は `quiet` のため、最小緊急度が `normal` 以上の通知先
  では送信されません。その場合は「送信されませんでした」と表示され
  終了コード1になります（その通知先の設定確認にはなりません）。
- 緊急度のない旧形式の未達通知はフィルタでも落とさず送ります
  （緊急度不明を静かにしないため）。逆に、キュー済みの通知が
  フィルタ引き上げで対象外になった場合は、配信済みとは言わず
  skipped とログに残してキューから外します。
- 地震通知の本文には津波区分（P2P地震情報 `domesticTsunami`）を常に
  併記します（不明・確認中も「津波なしではありません」と明記）。
  **限界**: 津波警報・注意報そのもの（対象沿岸・到達予想時刻・
  大津波警報との区別）は取得しておらず、警報フィード側でも津波
  プロダクトは取得していません。津波区分 `Warning` は大津波警報か
  津波警報かを区別できないため、どちらでも `critical` に倒します。
  津波の公式情報は気象庁・自治体で確認してください。
- 最小緊急度フィルタで落ちた通知は `PollOutcome.skippedNotifications`
  / `skippedCount` とCLIサマリにも残ります。`--dry-run` は送信せず、
  通知先ごとに送信見込み／送信されない見込み（would-skip）を分けて
  表示します。
- Discordへのメンション（@everyone等）は付けません。全員への
  一斉メンションは重大通知の埋没対策として過剰で、ロール指定には
  追加設定が要るためです。重大はタイトルの【重大】前置で示します。

## cron / launchd 例

cron（5分ごと、`--once`）:

```cron
*/5 * * * * SAFETY_KIT_JP_NTFY_URL=https://ntfy.sh/<your-topic> /usr/local/bin/node /path/to/safety-kit-jp/packages/cli/dist/cli.js watch --once --area 神奈川 >> ~/safety-kit-jp-watch.log 2>&1
```

launchd（`~/Library/LaunchAgents/jp.safety-kit.watch.plist`、常駐）:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>jp.safety-kit.watch</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/path/to/safety-kit-jp/packages/cli/dist/cli.js</string>
    <string>watch</string>
    <string>--area</string><string>神奈川</string>
    <string>--macos</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>SAFETY_KIT_JP_NTFY_URL</key>
    <string>https://ntfy.sh/&lt;your-topic&gt;</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/safety-kit-jp-watch.log</string>
  <key>StandardErrorPath</key><string>/tmp/safety-kit-jp-watch.log</string>
</dict>
</plist>
```

```bash
launchctl load ~/Library/LaunchAgents/jp.safety-kit.watch.plist
```

## ライブラリとして

```ts
import {
  createNtfySink,
  createStdoutSink,
  watchLoop,
} from "@safety-kit-jp/watcher";

const ntfy = createNtfySink(process.env.SAFETY_KIT_JP_NTFY_URL!);
if (!ntfy.ok) throw new Error(ntfy.error.message);

const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
await watchLoop({
  statePath: "~/.safety-kit-jp/watch-state.json", // 実際のパスに展開すること
  intervalSec: 300,
  // area: "神奈川", // --area 相当（places とは併用不可）
  places: [
    { name: "自宅", lat: 35.4657, lon: 139.6223, area: "神奈川", radiusKm: 50 },
    { name: "実家", lat: 43.0618, lon: 141.3545, area: "上川地方" },
  ],
  sinks: [createStdoutSink(), ntfy.data],
  signal: controller.signal,
});
```

`pollOnce`（1サイクル）、`diffState`（差分）、`loadStateFile` /
`saveStateFile`（状態の永続化）も公開しています。取得関数と通知先の
fetch は注入できるため、テストはネットワークなしで実行できます。

## ⚠️ 注意 / Disclaimer

本ツールは公式の緊急速報（緊急地震速報・Jアラート等）の代替では
ありません。ポーリング間隔の分だけ遅れますし、取得に失敗した
サイクルでは何も届きません。緊急時は自治体・気象庁・報道機関の
公式情報を確認してください。データ源: 気象庁 防災情報XML、
P2P地震情報 API（レート制限 1分10リクエスト）。

## ライセンス

MIT
