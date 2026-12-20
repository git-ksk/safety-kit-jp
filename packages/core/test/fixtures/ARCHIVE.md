# 過去電文の出典と利用条件

## 国立情報学研究所のデータベースから取得した12件

発表：気象庁。河川3件は秋田河川国道事務所・秋田地方気象台の共同発表（[防災情報XML FAQ](https://xml.kishou.go.jp/qanda.html)）。
取得元：[気象庁防災情報XMLデータベース](https://agora.ex.nii.ac.jp/cps/weather/report/index.html.ja)
（Asanobu KITAMOTO / 国立情報学研究所）。取得日：2026-12-17（記録雨・噴火の3件）、2026-12-18（津波・台風・河川の9件）。
| 試験用ファイル | データベースの電文ID |
| --- | --- |
| record-rain-vpbs50-20260813-chiba.xml | [20260813092815_0_VPBS50_120000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20260813092815_0_VPBS50_120000) |
| record-rain-vpoa50-20260813-chiba.xml | [20260813092815_0_VPOA50_120000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20260813092815_0_VPOA50_120000) |
| volcano-vfvo50-20261104-meakandake.xml | [20261104010017_0_VFVO50_016000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20261104010017_0_VFVO50_016000) |
| tsunami-vtse41-20250730-warning.xml | [20250730004010_0_VTSE41_270000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20250730004010_0_VTSE41_270000) |
| tsunami-vtse41-20250731-partial-clear.xml | [20250731014520_0_VTSE41_270000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20250731014520_0_VTSE41_270000) |
| tsunami-vtse41-20250731-cleared.xml | [20250731073017_0_VTSE41_270000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20250731073017_0_VTSE41_270000) |
| typhoon-vptw60-20261022-active.xml | [20261022034054_0_VPTW60_010000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20261022034054_0_VPTW60_010000) |
| typhoon-vptw60-20261024-active.xml | [20261023154013_0_VPTW60_010000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20261023154013_0_VPTW60_010000) |
| typhoon-vptw60-20261025-dissipated.xml | [20261025124055_0_VPTW60_010000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20261025124055_0_VPTW60_010000) |
| river-vxko55-20261021-level4.xml | [20261021091533_0_VXKO55_050000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20261021091533_0_VXKO55_050000) |
| river-vxko55-20261021-level5.xml | [20261021111514_0_VXKO55_050000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20261021111514_0_VXKO55_050000) |
| river-vxko55-20261022-cleared.xml | [20261021212015_0_VXKO55_050000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20261021212015_0_VXKO55_050000) |

これらはリポジトリのMITとは別に [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) に従う。
試験用ファイルは数値文字参照を含み、整形・XML宣言等が取得元の表示とは異なる。
取得元HTMLのpreから抽出してHTMLエスケープを一度解除したXMLとはバイト一致しないが、
前後の空白を除く正規化（C14N、strip_text=True）後は一致（2026-12-17・18取得分で確認）。
テストの気象庁URLは入力形式を再現したもので、実際の取得元は上記データベース。

## 気象庁から直接取得した津波予報1件

- ファイル: tsunami-vtse41-20261218-forecast.xml
- 出典・発表: 気象庁「[津波予報（若干の海面変動）](https://www.data.jma.go.jp/developer/xml/data/20261218130055_0_VTSE41_010000.xml)」
- 取得日: 2026-12-20。[地震火山情報（長期フィード）](https://www.data.jma.go.jp/developer/xml/feed/eqvol_l.xml) 経由で、電文本文を直接取得。
- 加工: ファイル名のみ変更。試験用XMLと配信元の本文はバイト一致を確認済み。
- 利用条件: [気象庁防災情報XMLのFAQ（二次利用）](https://xml.kishou.go.jp/qanda.html) および [気象庁ホームページ利用規約（公共データ利用規約 第1.0版）](https://www.jma.go.jp/jma/kishou/info/coment.html) を参照。この電文はリポジトリのMITライセンスとは別扱い。
