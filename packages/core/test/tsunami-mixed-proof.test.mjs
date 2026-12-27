import test from "node:test";
import assert from "node:assert/strict";
import { parseTsunamiBulletin } from "../dist/tsunami.js";
import { classifyMixedTsunami as classify } from "../dist/tsunami-mixed-proof.js";

// Synthetic XML passed through the real parser. No HTTP requests, watcher state, or sinks.
const names = { "00": "津波なし", "51": "津波警報", "52": "大津波警報", "62": "津波注意報" };
const coasts = { "201": "青森県太平洋沿岸", "210": "岩手県", "220": "宮城県",
  "230": "福島県", "300": "茨城県", "320": "千葉県内房", "330": "東京湾内湾" };
const oldRows = [["220","62","62"],["210","51","51"],["230","51","51"],["201","00","00"],["320","51","51"]];
const newRows = [["210","62","51"],["230","51","51"],["220","52","62"],["201","62","00"],["300","51","00"]];
const stamp = n => `2026-12-01T00:${n}:00Z`;
const now = Date.parse(stamp("20"));
function read(min, rows) {
  const url = `https://www.data.jma.go.jp/developer/xml/data/2026120100${min}01_0_VTSE41_010000.xml`;
  const kind = (k, code) => `<${k}><Name>${names[code]}</Name><Code>${code}</Code></${k}>`;
  const items = rows.map(([area, cur, last]) => `<Item><Area><Name>${coasts[area]}</Name><Code>${area}</Code></Area><Category>${kind("Kind",cur)}${kind("LastKind",last)}</Category></Item>`).join("");
  const b = parseTsunamiBulletin(`<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">
    <Control><Title>津波警報・注意報・予報a</Title><DateTime>${stamp(min)}</DateTime><Status>通常</Status>
    <EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>
    <Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/"><Title>津波警報・注意報・予報</Title>
    <ReportDateTime>${stamp(min)}</ReportDateTime><TargetDateTime>${stamp(min)}</TargetDateTime>
    <EventID>20261201000000</EventID><InfoType>発表</InfoType><Serial></Serial><InfoKind>津波警報・注意報・予報</InfoKind>
    <InfoKindVersion>1.0_1</InfoKindVersion><Headline><Text>通知に転記しない見出し</Text></Headline></Head>
    <Body xmlns="http://xml.kishou.go.jp/jmaxml1/body/seismology1/"><Tsunami><Forecast>${items}</Forecast></Tsunami></Body>
  </Report>`, url);
  assert.equal(b.ok, true);
  return { ok:true, data:{ state:"active", globalState:"active", bulletin:b.data, hasUnknownGrade:false,
    skippedNonOperational:0, feedCoverage:{entriesChecked:1} }, source:{...b.source, retrievedAt:stamp(min)} };
}
const before = read("01",oldRows), after = read("10",newRows);
function changed(f, input = after) { const r = structuredClone(input); f(r, r.data.bulletin); return r; }

test("mixed proof: only explicit new/raised areas; omitted, lowered, continuing and unconfirmed areas are held without a clearance", () => {
  const p = classify(before, after, now);
  assert.deepEqual(p.issued, [{areaCode:"201",grade:"advisory"},{areaCode:"220",grade:"major-warning"}]);
  assert.deepEqual(p.heldAreaCodes, ["210","230","300","320"]);
  assert.equal(new Set([...p.issued.map(x => x.areaCode), ...p.heldAreaCodes]).size, 6);
  assert.doesNotMatch(JSON.stringify(p), /見出し|宮城県|東京湾|警報解除/);
});

test("mixed proof: identity contradictions, unknown kinds and missing evidence cannot create an issuance", () => {
  for (const edit of [
    (_,b) => { b.items[0].lastKindName = names["00"]; }, // code/name mismatch
    (_,b) => { b.items[2].lastKindName = names["00"]; b.items[2].lastKindCode = "00"; }, // previous read disagrees
    (_,b) => { delete b.items[2].lastKindCode; },
    (_,b) => { b.items[2].kindName += "：継続"; },
    (_,b) => { b.items[2].grade = "advisory"; },
    (_,b) => { b.items[2].kindCode = "99"; },
    (_,b) => { b.items[2].areaName = "別区域"; },
    (_,b) => { b.items.at(-1).areaName = coasts["320"]; }, // old name reused under another code
    (_,b) => { b.items.push({...b.items[0],areaName:"重複コード"}); },
  ]) assert.equal(classify(before, changed(edit), now), undefined);
  assert.equal(classify(undefined,after,now), undefined);
  assert.equal(classify(before,read("10",oldRows),now), undefined); // no change
  assert.equal(classify(read("01",[["220","62","62"]]),read("10",[["220","52","62"]]),now), undefined); // not mixed
});

test("mixed proof: source, nationwide coverage, time, expiry, operational and event identity must agree", () => {
  for (const edit of [
    (r) => { r.source.publishedAt = stamp("11"); },
    (r) => { r.source.url = "https://example.invalid/"; },
    (r) => { r.source.retrievedAt = stamp("09"); },
    (r) => { r.data.areaFilter = {query:"宮城県",matchedAreas:[]}; },
    (r) => { r.data.feedCoverage.entriesChecked = 0; },
    (r) => { r.data.hasUnknownGrade = true; },
    (r) => { r.data.stale = true; },
    (_,b) => { b.infoType = "取消"; },
    (_,b) => { b.status = "訓練"; },
    (_,b) => { b.eventIds = ["20261201001000"]; },
    (_,b) => { b.validDateTime = stamp("20"); },
    (r,b) => { b.reportDateTime=stamp("01"); r.source.publishedAt=stamp("01"); },
  ]) assert.equal(classify(before, changed(edit), now), undefined);
  assert.equal(classify(before,after,now+24*60*60*1000), undefined);
  assert.equal(classify(before,after,Date.parse(stamp("08"))), undefined);
});

test("mixed proof: incomplete success envelopes and damaged item collections hold without throwing", () => {
  for (const corrupt of [
    {ok:true}, {ok:true,data:after.data}, {...after,data:null},
    changed((_,b) => { b.items = {}; }), changed((_,b) => { b.items = [null]; }),
    changed((_,b) => { b.eventIds = null; }),
  ]) {
    assert.equal(classify(before,corrupt,now), undefined);
    assert.equal(classify(corrupt,after,now), undefined);
  }
  // The same unfilled ID slot on both sides is not proof of a shared event.
  const sparse = (_,b) => { b.eventIds.length++; };
  assert.equal(classify(changed(sparse,before),changed(sparse),now), undefined);
});

test("mixed proof: equal grades never substitute for the exact parsed bulletin; unused legacy previews stay inert", () => {
  const p = classify(before,after,now);
  assert.match(p.reportProof, /^[0-9a-f]{64}$/);
  for (const edit of [
    (r,b) => { b.reportDateTime=stamp("11"); r.source.publishedAt=stamp("11"); r.source.retrievedAt=stamp("12"); },
    (_,b) => { b.validDateTime=stamp("50"); },
    (_,b) => { b.items[0].lastKindName += "：発表"; },
    (_,b) => { b.items[0].cities=[{name:"架空の市",code:"9999999"}]; },
    (r) => { r.source.url = r.source.url.replace("_0_VTSE41_", "_1_VTSE41_"); },
  ]) {
    const other = classify(before,changed(edit),now);
    assert.deepEqual(other.issued,p.issued);
    assert.notEqual(other.reportProof,p.reportProof);
  }
  const legacy = {issuedPartEvent:{title:"解除"},issuedPartDelivered:true};
  assert.deepEqual(classify(before, {...after,...legacy},now),p);
  assert.equal(classify(before, legacy,now),undefined);
});
