# 郵便番号で町名の入力を補助する開発用試作

通常版・避難所限定版・公開プレビューに含めない。常に住所欄が主で、候補は町名まで。既存住所は上書きしない。候補の選択では検索・送信・保存を行わない。住所検索そのもののオンライン要件は変更しない。

```sh
out="$(mktemp -d)/preview"
node packages/pwa/experiments/postal-assist-integrated/build.mjs --out "$out"
python3 -m http.server 48319 --bind 127.0.0.1 --directory "$out"
```

http://127.0.0.1:48319/ のみ。町名補助は初回の読み込み完了後にオフラインで動く。データは[日本郵便の公式UTF-8版](https://www.post.japanpost.jp/service/search/zipcode/download/utf-zip.html) 2026-11-30版から少量のみ抽出。060-0041 は1候補、068-0546 は2候補。全国版ではない。
