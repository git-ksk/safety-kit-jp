# 過去電文3件の出典と利用条件

発表：気象庁（[防災情報XML FAQ](https://xml.kishou.go.jp/qanda.html)）。
取得元：[気象庁防災情報XMLデータベース](https://agora.ex.nii.ac.jp/cps/weather/report/index.html.ja)
（Asanobu KITAMOTO / 国立情報学研究所）。取得日：2026-12-17。

| 試験用ファイル | データベースの電文ID |
| --- | --- |
| record-rain-vpbs50-20260813-chiba.xml | [20260813092815_0_VPBS50_120000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20260813092815_0_VPBS50_120000) |
| record-rain-vpoa50-20260813-chiba.xml | [20260813092815_0_VPOA50_120000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20260813092815_0_VPOA50_120000) |
| volcano-vfvo50-20261104-meakandake.xml | [20261104010017_0_VFVO50_016000](https://agora.ex.nii.ac.jp/cgi-bin/cps/report_xml.pl?id=20261104010017_0_VFVO50_016000) |

この3件はリポジトリのMITとは別に [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) に従う。
試験用ファイルは数値文字参照を含み、整形・XML宣言等が取得元の表示とは異なる。
取得元HTMLのpreから抽出してHTMLエスケープを一度解除したXMLとはバイト一致しないが、
前後の空白を除く正規化（C14N、strip_text=True）後は3件とも一致。
テストの気象庁URLは入力形式を再現したもので、実際の取得元は上記データベース。
