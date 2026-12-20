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
  assert.deepEqual(parseVolcanoBulletin(source
    .replace("<Status>通常", "<Status>訓練")
    .replace("<PublishingOffice>気象庁</PublishingOffice>", "")), {status: "exercise"});
  assert.equal(parseVolcanoBulletin(source.replace("<InfoType>発表", "<InfoType>訂正")).status, "corrected");
});

test("mistyped event ID, invalid timestamp, unsupported schema and malformed XML fail closed", () => {
  for (const invalid of [
    source.replace("<EditorialOffice>気象庁本庁</EditorialOffice>", ""),
    // Q-01 slice 20: PublishingOffice (row 45) likewise required.
    source.replace("<PublishingOffice>気象庁</PublishingOffice>", ""),
    source.replace("<PublishingOffice>気象庁</PublishingOffice>",
      "<PublishingOffice> </PublishingOffice>"),
    source.replace("<PublishingOffice>気象庁</PublishingOffice>",
      "<PublishingOffice>気象庁</PublishingOffice><PublishingOffice>気象庁</PublishingOffice>"),
    source.replace("2020-05-22T13:03:00+09:00", "2020-02-31T13:03:00+09:00"),
    source.replace("<EventID>306", "<EventID>315"),
    source.replace("2020-05-22T04:03:25Z", "2020-02-31T04:03:25Z"),
    source.replace("<InfoKindVersion>1.0_0", "<InfoKindVersion>9.9_9"),
    source.replace("</Report>", ""),
  ]) assert.throws(() => parseVolcanoBulletin(invalid), /VFVO50/);
});

// Real operational bulletin retrieved 2026-12-17 from the 気象庁防災情報XMLデータベース
// (agora.ex.nii.ac.jp, CC BY 4.0 with database-name attribution), id
// 20261104010017_0_VFVO50_016000: 雌阿寒岳 level 2 -> 1 (警報解除 wording in
// the municipality kind, while InfoType stays 発表).
test("real 2026-11-04 Meakandake VFVO50 downgrade parses with lastKind", () => {
  const r = parseVolcanoBulletin(fixture("volcano-vfvo50-20261104-meakandake"));
  assert.equal(r.status, "issued");
  assert.equal(r.eventId, "105");
  assert.equal(r.editorialOffice, "札幌管区気象台");
  assert.equal(r.reportDateTime, "2026-11-04T10:00:00+09:00");
  assert.equal(r.volcano.area.name, "雌阿寒岳");
  assert.equal(r.volcano.kind.name, "レベル１（活火山であることに留意）");
  assert.equal(r.volcano.lastKind.name, "レベル２（火口周辺規制）");
  assert.deepEqual(r.municipalities.map((m) => m.area.name), ["北海道釧路市", "北海道足寄町"]);
  assert.equal(r.municipalities[0].kind.name, "噴火予報：警報解除");
  assert.equal(r.municipalities[0].lastKind.name, "火口周辺警報");
});

// Fixtures may encode bulletin text as numeric character references;
// decoding must not double-decode or fabricate characters.
test("numeric character references decode once and invalid ones fail closed", () => {
  const encoded = source.replaceAll("噴火警報・予報", "&#x5674;&#x706B;&#x8B66;&#x5831;&#x30FB;&#x4E88;&#x5831;");
  assert.equal(parseVolcanoBulletin(encoded).volcano.area.name, "浅間山");
  assert.throws(() => parseVolcanoBulletin(source.replace("浅間山", "&#0;")), /invalid numeric character reference/);
  assert.throws(() => parseVolcanoBulletin(source.replace("浅間山", "&#xD800;")), /invalid numeric character reference/);
});

test('VFVO50 keeps literal reference text distinct from operational values', () => {
  const mixed = source.replace('気象庁本庁</EditorialOffice>',
    'A&#38;lt;<![CDATA[&#0;&amp;&]]>lt;&#x42;&apos;&quot;&amp;&lt;&gt;</EditorialOffice>');
  assert.equal(parseVolcanoBulletin(mixed).editorialOffice, "A&lt;&#0;&amp;&lt;B'\"&<>");
  assert.throws(() => parseVolcanoBulletin(source.replace('>通常<','><![CDATA[&#x901A;&#x5E38;]]><')), /status/);
  for (const text of ['&#x110000;', '&unknown;']) {
    assert.throws(() => parseVolcanoBulletin(source.replace('気象庁本庁</EditorialOffice>',text + '</EditorialOffice>')));
  }
});

// Q-01 slice 10: official operation table (2026-12-09, 通番45) sets
// EventID to the volcano number and leaves Serial unused. A valued or
// duplicated Serial is outside the official operation: refuse it
// instead of silently ignoring an identity the table does not define.
test("VFVO50 identity: valued Serial fails closed, exercise stays skipped", () => {
  assert.equal(parseVolcanoBulletin(source).eventId, "306");
  for (const bad of [
    source.replace("<Serial />", "<Serial>1</Serial>"),
    source.replace("<Serial />", "<Serial /><Serial>1</Serial>"),
    source.replace("<Serial />", "<Serial><N>1</N></Serial>"),
  ]) assert.throws(() => parseVolcanoBulletin(bad), /Serial/);
  const exercise = source.replace(">通常<", ">訓練<")
    .replace("<Serial />", "<Serial>1</Serial>");
  assert.deepEqual(parseVolcanoBulletin(exercise), { status: "exercise" });
});

// The target and report must agree; the transmission is an independent clock.
test("VFVO50 report and target can be later than transmission", () => {
  const sent = "<DateTime>2020-05-22T04:03:25Z</DateTime>";
  assert.ok(source.includes(sent));
  const result = parseVolcanoBulletin(source.replace(sent, "<DateTime>2020-05-22T04:02:59Z</DateTime>"));
  assert.equal(result.status, "issued");
  assert.equal(result.issuedAt, "2020-05-22T04:02:59Z");
  assert.equal(result.reportDateTime, "2020-05-22T13:03:00+09:00");
});

test("VFVO50 target clock agrees with report time", () => {
  // Same instant in UTC notation still parses as before.
  const utcTarget = source.replace(
    "<TargetDateTime>2020-05-22T13:03:00+09:00</TargetDateTime>",
    "<TargetDateTime>2020-05-22T04:03:00Z</TargetDateTime>");
  assert.equal(parseVolcanoBulletin(utcTarget).reportDateTime, "2020-05-22T13:03:00+09:00");
  for (const bad of [
    source.replace("<TargetDateTime>2020-05-22T13:03:00+09:00</TargetDateTime>", ""),
    source.replace("<TargetDateTime>2020-05-22T13:03:00+09:00</TargetDateTime>",
      "<TargetDateTime>2020-05-22T14:03:00+09:00</TargetDateTime>"),
    source.replace("</TargetDateTime>",
      "</TargetDateTime><TargetDateTime>2020-05-22T13:03:00+09:00</TargetDateTime>"),
    source.replace("<TargetDateTime>2020-05-22T13:03:00+09:00</TargetDateTime>",
      "<TargetDateTime><N>2020-05-22T13:03:00+09:00</N></TargetDateTime>"),
    source.replace("<TargetDateTime>2020-05-22T13:03:00+09:00</TargetDateTime>",
      '<TargetDateTime xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:nil="true" />'),
  ]) assert.throws(() => parseVolcanoBulletin(bad), /VFVO50/);
  const exercise = source.replace(">通常<", ">訓練<")
    .replace("<TargetDateTime>2020-05-22T13:03:00+09:00</TargetDateTime>", "");
  assert.deepEqual(parseVolcanoBulletin(exercise), { status: "exercise" });
});

// Q-01 slice 17: ValidDateTime is unused for VFVO50 (row 45).
// Absent/empty stays accepted; valued, duplicated, or nil throws.
// Exercises still read as exercises.
test("valued ValidDateTime fails closed; empty and exercise are unchanged", () => {
  const insert = (v) => source.replace("<TargetDateTime>", v + "<TargetDateTime>");
  assert.equal(parseVolcanoBulletin(insert("<ValidDateTime/>")).status, "issued");
  for (const v of [
    "<ValidDateTime>2020-05-22T14:03:00+09:00</ValidDateTime>",
    "<ValidDateTime/><ValidDateTime/>",
    '<ValidDateTime schema:nil="true"/>',
  ]) assert.throws(() => parseVolcanoBulletin(insert(v)), /ValidDateTime unused/, v);
  const exercise = insert("<ValidDateTime>2020-05-22T14:03:00+09:00</ValidDateTime>")
    .replace(">通常<", ">訓練<");
  assert.deepEqual(parseVolcanoBulletin(exercise), { status: "exercise" });
});

// Q-01 slice 18: TargetDTDubious/TargetDuration are unused for
// VFVO50 (row 45), like Serial/ValidDateTime.
test("valued TargetDuration/TargetDTDubious fails closed; empty and exercise unchanged", () => {
  const insert = (v) => source.replace("<TargetDateTime>", v + "<TargetDateTime>");
  assert.equal(parseVolcanoBulletin(
    insert("<TargetDTDubious/><TargetDuration/>")).status, "issued");
  for (const v of [
    "<TargetDuration>PT3H</TargetDuration>",
    "<TargetDTDubious>頃</TargetDTDubious>",
    "<TargetDuration/><TargetDuration/>",
  ]) assert.throws(() => parseVolcanoBulletin(insert(v)), /unused/, v);
  const exercise = insert("<TargetDuration>PT3H</TargetDuration>")
    .replace(">通常<", ">訓練<");
  assert.deepEqual(parseVolcanoBulletin(exercise), { status: "exercise" });
});

// Q-01 slice 21: EditorialOffice (row 45) gets the same qualified
// single-text check as PublishingOffice; a correctly qualified
// alias and local-office names still pass, exercises unchanged.
test("wrong-namespace/duplicated EditorialOffice fails closed; alias and exercise unchanged", () => {
  const office = "<EditorialOffice>気象庁本庁</EditorialOffice>";
  const alias = '<alternate:EditorialOffice xmlns:alternate="http://xml.kishou.go.jp/jmaxml1/">' +
    "気象庁本庁</alternate:EditorialOffice>";
  assert.equal(parseVolcanoBulletin(source.replace(office, alias)).editorialOffice, "気象庁本庁");
  for (const v of [
    "",
    "<EditorialOffice> </EditorialOffice>",
    office + office,
    office + alias,
    '<alternate:EditorialOffice xmlns:alternate="urn:foreign">気象庁本庁</alternate:EditorialOffice>',
    '<EditorialOffice type="override">気象庁本庁</EditorialOffice>',
    "<EditorialOffice>気象庁本庁<Child/></EditorialOffice>",
  ]) assert.throws(() => parseVolcanoBulletin(source.replace(office, v)), /editorial office/, v);
  assert.deepEqual(parseVolcanoBulletin(source
    .replace("<Status>通常", "<Status>訓練")
    .replace(office, "")), { status: "exercise" });
});

// Q-01 slice 22: Control/Head identity slots must sit in their
// official namespaces; a foreign InfoType lookalike fails closed,
// a correctly qualified alias passes, exercises unchanged.
test("foreign-namespace header slots fail closed; alias and exercise unchanged", () => {
  const alias = source.replace(/<InfoType>([^<]+)<\/InfoType>/,
    '<ib:InfoType xmlns:ib="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">$1</ib:InfoType>');
  assert.equal(parseVolcanoBulletin(alias).status, "issued");
  const foreign = source.replace(/<InfoType>([^<]+)<\/InfoType>/,
    '<x:InfoType xmlns:x="urn:foreign">$1</x:InfoType>');
  assert.throws(() => parseVolcanoBulletin(foreign), /header namespaces/);
  const exercise = foreign.replace("<Status>通常", "<Status>訓練");
  assert.deepEqual(parseVolcanoBulletin(exercise), { status: "exercise" });
});

test("VFVO50 does not count an unqualified status as a drill", () => {
  const doc = source.replace(/<Control(\s|>)/, '<Control xmlns:other="urn:example:other"$1')
    .replace("<Status>通常</Status>", "<other:Status>訓練</other:Status>");
  assert.notEqual(doc, source);
  assert.throws(() => parseVolcanoBulletin(doc), /Control\/Status/);
});

// Q-01 slice 23: a foreign-namespace Body fails closed; an
// exercise with the same Body stays an exercise.
test("foreign Body fails closed; exercise unchanged", () => {
  const foreign = source.replace(
    "http://xml.kishou.go.jp/jmaxml1/body/volcanology1/", "urn:foreign");
  assert.notEqual(foreign, source);
  assert.throws(() => parseVolcanoBulletin(foreign), /VFVO50/);
  assert.deepEqual(
    parseVolcanoBulletin(foreign.replace("<Status>通常", "<Status>訓練")),
    { status: "exercise" });
});

// Q-01 slice 24: a foreign-namespace Body child fails closed;
// an exercise with the same child stays an exercise.
test("foreign Body child fails closed; exercise unchanged", () => {
  const foreign = source.replace(/<Body[^>]*>/,
    (tag) => tag + '<x:VolcanoInfo xmlns:x="urn:foreign"/>');
  assert.notEqual(foreign, source);
  assert.throws(() => parseVolcanoBulletin(foreign), /VFVO50/);
  assert.deepEqual(
    parseVolcanoBulletin(foreign.replace("<Status>通常", "<Status>訓練")),
    { status: "exercise" });
});

// Q-09 slice 85: adopted VFVO50 texts are single-line; a title, kind
// name or area name carrying a tab/newline (still legal XML) fails
// closed instead of reaching display lines and identity keys. The
// official double-space title wording still parses as before.
test("VFVO50 title/kind/area names carrying controls fail closed", () => {
  assert.equal(parseVolcanoBulletin(source).title, "火山名  浅間山  噴火警報（火口周辺）");
  for (const invalid of [
    source.replace("<Title>火山名  浅間山", "<Title>火山名\n浅間山"),
    source.replaceAll("<Name>レベル３（入山規制）</Name>", "<Name>レベル３\t（入山規制）</Name>"),
    source.replaceAll("<Name>浅間山</Name>", "<Name>浅間\r山</Name>"),
    source.replaceAll("<Name>群馬県嬬恋村</Name>", "<Name>群馬県&#9;嬬恋村</Name>"),
  ]) {
    assert.notEqual(invalid, source);
    assert.throws(() => parseVolcanoBulletin(invalid), /VFVO50/);
  }
});

// Q-09 slice 89: editorial/publishing office names are single-line;
// controls make the office unreadable and the bulletin fails closed.
// A joint office separated by a plain space still parses.
test("VFVO50 office names carrying controls fail closed", () => {
  assert.equal(parseVolcanoBulletin(source.replace(
    "<PublishingOffice>気象庁</PublishingOffice>",
    "<PublishingOffice>気象庁 本庁</PublishingOffice>")).status, "issued");
  for (const invalid of [
    source.replace("<EditorialOffice>気象庁本庁</EditorialOffice>",
      "<EditorialOffice>気象庁\n本庁</EditorialOffice>"),
    source.replace("<PublishingOffice>気象庁</PublishingOffice>",
      "<PublishingOffice>気象\t庁</PublishingOffice>"),
  ]) {
    assert.notEqual(invalid, source);
    assert.throws(() => parseVolcanoBulletin(invalid), /VFVO50/);
  }
});
