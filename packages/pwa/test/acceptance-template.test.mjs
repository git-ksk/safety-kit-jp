import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("real-device acceptance template records evidence without location", () => {
  const doc = readFileSync(
    new URL("../qa/real-device-acceptance.md", import.meta.url),
    "utf8",
  );
  for (const field of ["公開SHA", "端末 / iOSバージョン", "シェルキャッシュ版", "データ取得日", "保存した都道府県", "結果"]) {
    assert.ok(doc.includes(field), field);
  }
  for (const step of ["deployment-revision.txt", "safety-kit-shelters-", "未確認", "津波災害は３階以上", "ときわ荘", "花音", "ホーム画面アイコン", "機内モード", "GPSなし", "位置情報を拒否", "室蘭市防災センター"]) {
    assert.ok(doc.includes(step), step);
  }
  assert.ok(doc.includes("座標・住所など個人の位置情報は記録しない"));
  assert.ok(!/^\s*-\s*(座標|緯度|経度|住所):/m.test(doc));
});
