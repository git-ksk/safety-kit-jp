import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readTornadoBulletin, getTornadoBulletins } from "../dist/tornado.js";
const issued="2026-12-08T05:26:00+09:00";
const expiry="2026-12-08T06:40:00+09:00";
const now=Date.parse("2026-12-08T06:00:00+09:00");
const host="https://www.data.jma.go.jp/developer/xml";
const feedUrl=host+"/feed/extra_l.xml";
const url=(code="51", seq="0")=>host+"/data/20261207202700_"+seq+"_VPHW"+code+"_130000.xml";
const source=(link=url())=>({name:"気象庁防災情報XML（加工）",url:link,retrievedAt:new Date(now).toISOString()});
function sample({title="東京都気象防災速報（竜巻注意）", control="通常", kind="発表", exp=expiry, version="1.1_0", infoKind="竜巻注意情報"}={}){
 return `<Report xmlns="http://xml.kishou.go.jp/jmaxml1/"><Control><Title>${version==="1.0_0"?"竜巻注意情報":"竜巻注意情報（目撃情報付き）"}</Title><DateTime>2026-12-07T20:26:00Z</DateTime><Status>${control}</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>
 <Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/"><Title>${title}</Title><InfoKind>${infoKind}</InfoKind><InfoKindVersion>${version}</InfoKindVersion><ReportDateTime>${issued}</ReportDateTime>
 <TargetDateTime>${issued}</TargetDateTime><ValidDateTime>${exp}</ValidDateTime><InfoType>${kind}</InfoType><Serial>4</Serial>
 <Headline><Information type="竜巻注意情報（発表細分）"><Item><Kind><Name>竜巻注意情報</Name><Code>1</Code><Condition>発表</Condition></Kind>
 <Areas codeType="気象情報／府県予報区・細分区域等"><Area><Name>伊豆諸島北部</Name><Code>130020</Code></Area></Areas></Item></Information>
 <Information type="竜巻注意情報（目撃情報あり）"><Item><Areas><Area><Name>別地点</Name><Code>130030</Code></Area></Areas></Item></Information></Headline></Head></Report>`;
}
function feed(links){
 return "<feed>"+links.map(h=>`<entry><title>竜巻注意情報（目撃情報付き）</title><updated>${issued}</updated><link href="${h}"/></entry>`).join("")+"</feed>";
}
test("label follows Head Title, not VPHW51 Control title or code", ()=>{
 const read=readTornadoBulletin(sample(),source(),now);
 assert.equal(read.data.variant,"advisory");
 assert.equal(read.data.disposition,"unexpired");
 assert.equal(read.source.publishedAt,issued);
 assert.deepEqual(read.data.issuanceAreas,[{name:"伊豆諸島北部",code:"130020"}]);
 assert.equal(readTornadoBulletin(sample().replace("130020","bad"),source(),now).ok,false);
 const sighting=readTornadoBulletin(sample({title:"東京都気象防災速報（竜巻目撃）",kind:"訂正"}),source(),now);
 assert.equal(sighting.data.variant,"sighting");
 assert.equal(sighting.data.kind,"correction");
 assert.equal(readTornadoBulletin(sample({version:"1.0_0"}),source(url("50")),now).data.code,"VPHW50");
});
test("expiry boundary is stale; missing, old label, typo, unsupported cancellation fail closed", ()=>{
 assert.equal(readTornadoBulletin(sample(),source(),Date.parse(expiry)).data.disposition,"expired");
 for (const change of [{exp:""},{kind:"取消"},{title:"東京都竜巻注意情報"},{title:"東京都気象防災速報（記録的短時間大雨）"}, {control:"不明"}, {version:"99"}]){
  assert.equal(readTornadoBulletin(sample(change),source(),now).ok,false);
 }
 assert.equal(readTornadoBulletin(sample({control:"訓練"}),source(),now).data,null);
 assert.equal(readTornadoBulletin(sample({control:"試験"}),source(),now).data,null);
 assert.equal(readTornadoBulletin(sample(),source(),Date.parse(issued)-1).ok,false);
});
test("bounded feed distinguishes no entry and partial coverage; no claims about active hazards",async ()=>{
 const list=Array.from({length:9},(_,i)=>url("51",i));
 let calls=[];
 const r=await getTornadoBulletins({nowMs:now,fetchFn:async(resource)=>{
  calls.push(resource);
  return new Response(resource===feedUrl?feed(list):sample());
 }});
 assert.equal(r.data.fetched,8);
 assert.equal(r.data.uncheckedEntries,1);
 assert.equal(calls.length,9);
 const empty=await getTornadoBulletins({nowMs:now,fetchFn:async()=>new Response(feed([host+"/data/other.xml"]))});
 assert.equal(empty.data.state,"no-bulletin-in-feed");
 assert.match(empty.data.interpretation,/危険がないことを意味しません/);
 const nonoperation=await getTornadoBulletins({nowMs:now,fetchFn:async(resource)=>new Response(resource===feedUrl?feed([url()]):sample({control:"訓練"}))});
 assert.equal(nonoperation.data.state,"no-operational-bulletin-inspected");
});
test("unexpected upstream host and malformed XML are not absence", async()=>{
 let calls=0;
 const malicious=await getTornadoBulletins({nowMs:now,fetchFn:async()=>{calls++;return new Response(feed([url().replace("www.data.jma.go.jp","example.org")]))}});
 assert.equal(malicious.ok,false);
 assert.equal(calls,1);
 const malformed=await getTornadoBulletins({nowMs:now,fetchFn:async()=>new Response("<feed><entry>")});
 assert.equal(malformed.ok,false);
});

test("same URL with conflicting updated times cannot select a bulletin", async () => {
 const link = url();
 const atom = feed([link, link]).replace(`</entry><entry><title>竜巻注意情報（目撃情報付き）</title><updated>${issued}`, "</entry><entry><title>竜巻注意情報（目撃情報付き）</title><updated>2026-12-08T05:27:00+09:00");
 let calls = 0;
 const result = await getTornadoBulletins({nowMs:now,fetchFn:async()=>{calls++;return new Response(atom);}});
 assert.equal(result.ok, false);
 assert.match(result.error.message, /conflicting/);
 assert.equal(calls, 1);
});

test("real VPHW51 bulletin (Tokyo, 2026-12-08) parses as advisory", () => {
  // Trimmed real bulletin (Control+Head) from the JMA long-term
  // feed, replayed for parser regression; watcher delivery is disabled.
  // 出典: 気象庁防災情報XML（加工）
  const xml = readFileSync(
    new URL("./fixtures/tornado-vphw51-20261208-tokyo.xml", import.meta.url),
    "utf8",
  );
  const read = readTornadoBulletin(xml, source(), now);
  assert.equal(read.ok, true);
  assert.equal(read.data.code, "VPHW51");
  assert.equal(read.data.title, "東京都気象防災速報（竜巻注意）");
  assert.equal(read.data.variant, "advisory");
  assert.equal(read.data.kind, "published");
  assert.equal(read.data.disposition, "unexpired");
  assert.equal(read.data.issuedAt, issued);
  assert.equal(read.data.validUntil, expiry);
  assert.deepEqual(read.data.issuanceAreas, [
    { name: "伊豆諸島北部", code: "130020" },
    { name: "伊豆諸島南部", code: "130030" },
  ]);
});
test("high-frequency feed option fetches extra.xml; unknown feed fails closed", async () => {
  const calls = [];
  const r = await getTornadoBulletins({
    nowMs: now,
    feed: "high-frequency",
    fetchFn: async (resource) => {
      calls.push(resource);
      return new Response(feed([host+"/data/other.xml"]));
    },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(calls, [host + "/feed/extra.xml"]);
  assert.match(r.data.interpretation, /随時高頻度フィード/);
  const bad = await getTornadoBulletins({ nowMs: now, feed: "weekly" });
  assert.equal(bad.ok, false);
});

// Q-01 slice 10: official operation table (2026-12-09, 通番19) leaves
// EventID unused and sets Serial to n(1..). A valued EventID or a
// missing/duplicated/non-positive Serial is outside the official
// operation and must fail closed, never drop the serial silently.
test("tornado identity: unused EventID and positive Serial only", () => {
  assert.equal(readTornadoBulletin(sample(), source(), now).data.serial, "4");
  assert.equal(readTornadoBulletin(
    sample().replace("<Serial>4</Serial>", "<EventID /><Serial>4</Serial>"), source(), now).ok, true);
  for (const bad of [
    sample().replace("<Serial>4</Serial>", "<EventID>TC2610</EventID><Serial>4</Serial>"),
    sample().replace("<Serial>4</Serial>", "<EventID /><EventID>1</EventID><Serial>4</Serial>"),
    sample().replace("<Serial>4</Serial>", ""),
    sample().replace("<Serial>4</Serial>", "<Serial />"),
    sample().replace("<Serial>4</Serial>", "<Serial>0</Serial>"),
    sample().replace("<Serial>4</Serial>", "<Serial>01</Serial>"),
    sample().replace("<Serial>4</Serial>", "<Serial>4</Serial><Serial>5</Serial>"),
    sample().replace("<Serial>4</Serial>", "<Serial><N>4</N></Serial>"),
  ]) assert.equal(readTornadoBulletin(bad, source(), now).ok, false);
  // Training bulletins keep synthetic identities and stay skipped.
  const training = sample({ control: "訓練" })
    .replace("<Serial>4</Serial>", "<EventID>TEST</EventID><Serial>0</Serial>");
  assert.equal(readTornadoBulletin(training, source(), now).data, null);
});

// JMA row 19: the target equals the report time, but the transmission
// system clock need not match the report clock, which can differ by
// minutes. A slight discrepancy must not erase an otherwise valid report.
test("tornado report and target can be later than the transmission clock", () => {
  const xml = sample().replace("2026-12-07T20:26:00Z", "2026-12-07T20:25:00Z");
  const result = readTornadoBulletin(xml, source(), now);
  assert.equal(result.ok, true);
  assert.equal(result.data.issuedAt, issued);
  assert.equal(result.data.disposition, "unexpired");
});

test("tornado clocks: transmission and office must be valid; target must match report", () => {
  assert.equal(readTornadoBulletin(sample(), source(), now).ok, true);
  for (const bad of [
    sample().replace("<DateTime>2026-12-07T20:26:00Z</DateTime>", ""),
    sample().replace("</DateTime>", "</DateTime><DateTime>2026-12-07T20:26:00Z</DateTime>"),
    sample().replace("<DateTime>2026-12-07T20:26:00Z</DateTime>",
      "<DateTime><N>2026-12-07T20:26:00Z</N></DateTime>"),
    sample().replace("2026-12-07T20:26:00Z", "2026-12-08T05:26:00+09:00"),
    sample().replace("2026-12-07T20:26:00Z", "2026-12-07T21:26:00Z"),
    sample().replace("<EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice>", ""),
    sample().replace("<EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice>",
      "<EditorialOffice> </EditorialOffice><PublishingOffice>気象庁</PublishingOffice>"),
    // Q-01 slice 20: PublishingOffice (row 19) likewise required.
    sample().replace("<PublishingOffice>気象庁</PublishingOffice>", ""),
    sample().replace("<PublishingOffice>気象庁</PublishingOffice>",
      "<PublishingOffice> </PublishingOffice>"),
    sample().replace("<PublishingOffice>気象庁</PublishingOffice>",
      "<PublishingOffice>気象庁</PublishingOffice><PublishingOffice>気象庁</PublishingOffice>"),
    sample().replace(`<TargetDateTime>${issued}</TargetDateTime>`, ""),
    sample().replace(`<TargetDateTime>${issued}</TargetDateTime>`,
      "<TargetDateTime>2026-12-08T05:27:00+09:00</TargetDateTime>"),
    sample().replace(`<TargetDateTime>${issued}</TargetDateTime>`,
      `<TargetDateTime><N>${issued}</N></TargetDateTime>`),
  ]) assert.equal(readTornadoBulletin(bad, source(), now).ok, false);
  // Training bulletins keep synthetic clocks and stay skipped.
  const training = sample({ control: "訓練" })
    .replace("<DateTime>2026-12-07T20:26:00Z</DateTime>", "")
    .replace(`<TargetDateTime>${issued}</TargetDateTime>`, "");
  assert.equal(readTornadoBulletin(training, source(), now).data, null);
});

// Q-01 slice 18: TargetDTDubious/TargetDuration are unused for
// tornado bulletins (row 19); ValidDateTime expiry stays required.
test("valued TargetDuration/TargetDTDubious fails closed; empty and training unchanged",()=>{
 const insert=(v,opts)=>sample(opts).replace("<TargetDateTime>",v+"<TargetDateTime>");
 assert.equal(readTornadoBulletin(insert("<TargetDTDubious/><TargetDuration/>"),source(),now).ok,true);
 for(const v of ["<TargetDuration>PT1H</TargetDuration>","<TargetDTDubious>頃</TargetDTDubious>",
   "<TargetDuration/><TargetDuration/>",'<TargetDTDubious schema:nil="true"/>'])
  assert.equal(readTornadoBulletin(insert(v),source(),now).ok,false,v);
 assert.equal(readTornadoBulletin(
   insert("<TargetDuration>PT1H</TargetDuration>",{control:"訓練"}),source(),now).data,null);
});

// Q-01 slice 21: EditorialOffice (row 19) gets the same qualified
// single-text check as PublishingOffice; a correctly qualified
// alias still passes and training stays skipped.
test("wrong-namespace/duplicated EditorialOffice fails closed; alias and training unchanged", () => {
  const office = "<EditorialOffice>気象庁本庁</EditorialOffice>";
  const swap = (v, opts) => sample(opts).replace(office, v);
  const alias = '<alternate:EditorialOffice xmlns:alternate="http://xml.kishou.go.jp/jmaxml1/">' +
    "気象庁本庁</alternate:EditorialOffice>";
  assert.equal(readTornadoBulletin(swap(alias), source(), now).ok, true);
  for (const v of [
    "",
    office + office,
    office + alias,
    '<alternate:EditorialOffice xmlns:alternate="urn:foreign">気象庁本庁</alternate:EditorialOffice>',
    '<EditorialOffice type="override">気象庁本庁</EditorialOffice>',
    "<EditorialOffice>気象庁本庁<Child/></EditorialOffice>",
  ]) assert.equal(readTornadoBulletin(swap(v), source(), now).ok, false, v);
  assert.equal(readTornadoBulletin(
    swap("", { control: "訓練" }), source(), now).data, null);
});

// Q-01 slice 22: Control/Head identity slots must sit in their
// official namespaces; a foreign ValidDateTime/InfoType lookalike
// fails closed, a correctly qualified alias passes, training
// stays skipped.
test("foreign-namespace header slots fail closed; alias and training unchanged", () => {
  const alias = sample().replace("<InfoType>発表</InfoType>",
    '<ib:InfoType xmlns:ib="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">発表</ib:InfoType>');
  assert.equal(readTornadoBulletin(alias, source(), now).ok, true);
  for (const doc of [
    sample().replace("<InfoType>発表</InfoType>",
      '<x:InfoType xmlns:x="urn:foreign">発表</x:InfoType>'),
    sample().replace(
      '<Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">', "<Head>"),
  ]) assert.equal(readTornadoBulletin(doc, source(), now).ok, false);
  const training = sample({ control: "訓練" }).replace("<InfoType>発表</InfoType>",
    '<x:InfoType xmlns:x="urn:foreign">発表</x:InfoType>');
  assert.equal(readTornadoBulletin(training, source(), now).data, null);
});

// Q-01 slice 23: the headline-only form without a Body keeps
// passing; an added foreign or duplicated Body fails closed and
// an official body namespace passes. Training stays skipped.
test("foreign or duplicated Body fails closed; no-Body and official Body pass", () => {
  assert.equal(readTornadoBulletin(sample(), source(), now).ok, true);
  const official = sample().replace("</Report>",
    '<Body xmlns="http://xml.kishou.go.jp/jmaxml1/body/meteorology1/"/></Report>');
  assert.equal(readTornadoBulletin(official, source(), now).ok, true);
  for (const doc of [
    sample().replace("</Report>", '<Body xmlns="urn:foreign"/></Report>'),
    sample().replace("</Report>", "<Body/><Body/></Report>"),
  ]) assert.equal(readTornadoBulletin(doc, source(), now).ok, false);
  const training = sample({ control: "訓練" }).replace(
    "</Report>", '<Body xmlns="urn:foreign"/></Report>');
  assert.equal(readTornadoBulletin(training, source(), now).data, null);
});

// Q-01 slice 25: a foreign-namespace Headline Information
// lookalike fails closed; training stays skipped.
test("foreign Headline child fails closed; training unchanged", () => {
  const foreign = sample().replace("<Headline>", "<Headline>" +
    '<x:Information xmlns:x="urn:foreign" type="竜巻注意情報（発表細分）"/>');
  assert.equal(readTornadoBulletin(foreign, source(), now).ok, false);
  const training = sample({ control: "訓練" }).replace("<Headline>",
    '<Headline><x:Information xmlns:x="urn:foreign"/>');
  assert.equal(readTornadoBulletin(training, source(), now).data, null);
});

// Q-01 slice 26: a foreign-namespace Area nested under a genuine
// Headline Information/Item fails closed; training stays skipped.
test("foreign nested Headline Area fails closed; training unchanged", () => {
  const foreign = sample().replace("<Area><Name>伊豆諸島北部</Name>",
    '<x:Area xmlns:x="urn:foreign"><Name>伊豆諸島北部</Name>')
    .replace("<Code>130020</Code></Area>", "<Code>130020</Code></x:Area>");
  assert.notEqual(foreign, sample());
  assert.equal(readTornadoBulletin(foreign, source(), now).ok, false);
  const training = sample({ control: "訓練" })
    .replace("<Area><Name>伊豆諸島北部</Name>",
      '<x:Area xmlns:x="urn:foreign"><Name>伊豆諸島北部</Name>')
    .replace("<Code>130020</Code></Area>", "<Code>130020</Code></x:Area>");
  assert.equal(readTornadoBulletin(training, source(), now).data, null);
});

// Q-01 slice 27: a foreign-namespace element nested under a
// genuine Body payload fails closed; training stays skipped.
test("foreign nested Body element fails closed; training unchanged", () => {
  const body = '<Body><Warning><x:Item xmlns:x="urn:foreign"/></Warning></Body>';
  assert.equal(readTornadoBulletin(
    sample().replace("</Report>", body + "</Report>"), source(), now).ok, false);
  assert.equal(readTornadoBulletin(
    sample({ control: "訓練" }).replace("</Report>", body + "</Report>"),
    source(), now).data, null);
});

test("a status in another namespace cannot be treated as a drill", () => {
  const original = sample();
  const doc = original.replace(/<Control(\s|>)/, '<Control xmlns:other="urn:example:other"$1')
    .replace("<Status>通常</Status>", "<other:Status>訓練</other:Status>");
  assert.notEqual(doc, original);
  const res = readTornadoBulletin(doc, source(), now);
  assert.equal(res.ok, false);
});

// Q-01 slice 74: entry-point validation. Invalid options are
// invalid-input before any fetch, never a TypeError, a network
// error, or (on an empty feed) a silent "no bulletin" ok.
test("invalid options are rejected before fetching; valid feeds unchanged", async () => {
  let calls = 0;
  const fetchFn = async () => { calls++; return new Response(feed([host+"/data/other.xml"])); };
  for (const bad of [
    null, "options", 42,
    { fetchFn: "x" }, { fetchFn: null },
    { nowMs: NaN, fetchFn }, { nowMs: Infinity, fetchFn },
    { nowMs: null, fetchFn }, { nowMs: "now", fetchFn },
    { nowMs: { toString: null }, fetchFn }, { nowMs: Symbol("invalid"), fetchFn },
    { feed: { toString: null }, fetchFn },
    { feed: "toString", fetchFn }, { feed: "constructor", fetchFn },
    { feed: "__proto__", fetchFn }, { feed: null, fetchFn },
  ]) {
    const r = await getTornadoBulletins(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(r.error.kind, "invalid-input", JSON.stringify(bad));
  }
  assert.equal(calls, 0);
  // Both real feed kinds and an omitted feed/nowMs still work.
  for (const good of [
    { nowMs: now, fetchFn },
    { nowMs: now, feed: "long-term", fetchFn },
    { nowMs: now, feed: "high-frequency", fetchFn },
    { fetchFn },
  ]) {
    const r = await getTornadoBulletins(good);
    assert.equal(r.ok, true);
    assert.equal(r.data.state, "no-bulletin-in-feed");
  }
  assert.equal(calls, 4);
});


test("Q-09 slice 41: invalid character references fail closed, valid ones decode", () => {
  const encoded = readTornadoBulletin(
    sample().replace("伊豆諸島北部", "&#x4f0a;&#x8c46;&#x8af8;&#x5cf6;&#x5317;&#x90e8;"),
    source(), now,
  );
  assert.equal(encoded.ok, true);
  assert.equal(encoded.data.issuanceAreas[0].name, "伊豆諸島北部");
  for (const bad of ["&#0;", "&#xD800;", "&foo;"]) {
    assert.equal(
      readTornadoBulletin(sample().replace("伊豆諸島北部", bad), source(), now).ok,
      false, bad,
    );
  }
});

test("title/issuance-area names carrying controls fail closed", ()=>{
 for (const xml of [
  sample({title:"東京都\n気象防災速報（竜巻注意）"}),
  sample({title:"東京都\t気象防災速報（竜巻目撃）"}),
  sample().replace("伊豆諸島北部","伊豆諸島\n北部"),
  sample().replace("伊豆諸島北部","伊豆諸島&#x9;北部"),
 ]){
  const res=readTornadoBulletin(xml,source(),now);
  assert.equal(res.ok,false);
  assert.equal(res.error.kind,"parse");
 }
 assert.equal(readTornadoBulletin(sample(),source(),now).ok,true);
});

// Q-09 slice 91: the editorial scalar is single-line, while the
// PublishingOffice XML list still permits whitespace between issuers.
test("editorial office display controls fail closed while XML list separators stay valid", () => {
  const doc = sample();
  const editorial = "<EditorialOffice>気象庁本庁</EditorialOffice>";
  const publishing = "<PublishingOffice>気象庁</PublishingOffice>";
  for (const value of ["気象庁\n本庁", "気象庁&#x9;本庁", "&#xA;気象庁本庁", "気象庁本庁&#x9;"]) {
    const res = readTornadoBulletin(doc.replace(editorial,
      "<EditorialOffice>" + value + "</EditorialOffice>"), source(), now);
    assert.equal(res.ok, false, JSON.stringify(value));
    assert.equal(res.error.kind, "parse");
  }
  for (const xml of [
    doc,
    doc.replace(editorial, "<EditorialOffice>気象庁\n<![CDATA[本庁]]></EditorialOffice>"),
    doc.replace(publishing, "<PublishingOffice>気象庁\n東京管区気象台&#9;大阪管区気象台</PublishingOffice>"),
  ]) assert.equal(readTornadoBulletin(xml, source(), now).ok, true);
  const invalid = doc.replace(publishing, "<PublishingOffice>気象庁&#x7f;</PublishingOffice>");
  assert.equal(readTornadoBulletin(invalid, source(), now).ok, false);
});
