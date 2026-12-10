import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { parseVolcanoBulletin } from "../dist/volcano.js";

function fixture(name) {
  return readFileSync(new URL(`./fixtures/${name}.xml`, import.meta.url), "utf8");
}
const source = fixture("45_01_01_200522_VFVO50");

test("official VFVO50 worked examples keep scope and published wording", () => {
  const asama = parseVolcanoBulletin(source);
  assert.equal(asama.editorialOffice, "気象庁本庁");
  assert.equal(asama.reportDateTime, "2020-05-22T13:03:00+09:00");
  assert.equal(asama.issuedAt, "2020-05-22T04:03:25Z");
  assert.equal(asama.volcano.area.name, "浅間山");
  assert.equal(asama.volcano.kind.code, "13");
  assert.equal(asama.municipalities.length, 4);
  assert.equal(asama.municipalities[0].kind.code, "02");
  const hakone = parseVolcanoBulletin(fixture("45_02_01_200522_VFVO50"));
  assert.equal(hakone.volcano.kind.name, "レベル５（避難）");
  const kusatsu = parseVolcanoBulletin(fixture("45_03_01_200731_VFVO50"));
  assert.equal(kusatsu.status, "issued");
  assert.equal(kusatsu.volcano.kind.name, "レベル１（活火山であることに留意）");
  assert.equal(kusatsu.municipalities[0].kind.name, "噴火予報：警報解除");
});

test("unsupported cancellation fails closed; exercises and corrections are distinct", () => {
  assert.throws(() => parseVolcanoBulletin(source.replace("<InfoType>発表", "<InfoType>取消")), /VFVO50 info type/);
  assert.deepEqual(parseVolcanoBulletin(source.replace("<Status>通常", "<Status>訓練")), {status: "exercise"});
  assert.equal(parseVolcanoBulletin(source.replace("<InfoType>発表", "<InfoType>訂正")).status, "corrected");
});

test("mistyped event ID, invalid timestamp, unsupported schema and malformed XML fail closed", () => {
  for (const invalid of [
    source.replace("<EditorialOffice>気象庁本庁</EditorialOffice>", ""),
    source.replace("2020-05-22T13:03:00+09:00", "2020-02-31T13:03:00+09:00"),
    source.replace("<EventID>306", "<EventID>315"),
    source.replace("2020-05-22T04:03:25Z", "2020-02-31T04:03:25Z"),
    source.replace("<InfoKindVersion>1.0_0", "<InfoKindVersion>9.9_9"),
    source.replace("</Report>", ""),
  ]) assert.throws(() => parseVolcanoBulletin(invalid), /VFVO50/);
});
