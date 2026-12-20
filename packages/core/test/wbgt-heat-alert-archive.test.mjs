import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHeatAlertArchive as parse, fetchHeatAlertArchive } from "../dist/wbgt-heat-alert-archive.js";
const keys = ["Title","Encoding","TimeZone","CreateDate","CreateTime","PublishingOffice","ReportDate","ReportTime","TargetDate1","TargetTime1","DurationTime1","TargetDate2","TargetTime2","DurationTime2","BriefComment1","BriefComment2","KeyMessage1","KeyMessage2","KeyMessage3","FlagExplanation","Status","InternalFlag"];
const values = ["熱中症特別警戒情報・熱中症警戒情報","UTF-8","+09:00","2026/07/31","04:30:00","環境省","2026/07/31","05:00:00","2026/07/31","05:00:00","19:00:00","2026/08/01","00:00:00","24:00:00","","","",'"テスト,だけ"',"","","通常",""];
const header = "府県予報区,都府県・振興局表示番号,都府県・振興局表示番号サブ,府県予報区等コード,都道府県名,都道府県コード,TargetDate1フラグ,TargetDate2フラグ,日最高WBGT（10:00）,日最高WBGT（17:00）,日最高WBGT（5:00）";
const fixture = [
  ...keys.map((k,i)=>[k,values[i],...Array(9).fill("")].join(",")),header,
  ...Array.from({length:58},(_,i)=>`架空区域${i},11,0,${String(420000+i)},架空県,${String(i%47+1).padStart(2,"0")},${i===1?2:i===2?3:1},9,,,`),
].join("\r\n") + "\r\n";
const args = ["2026/07/31", "05", new Date("2026-08-02T00:00:00+09:00")];
test("historical only, date rollover, independent flag semantics", () => {
  const result = parse("\ufeff"+fixture,...args);
  assert.equal(result.kind,"historical-snapshot");
  assert.equal(result.rows.length,58);
  assert.deepEqual(result.targetDates,["2026-07-31","2026-08-01"]);
  assert.deepEqual(result.rows.slice(0,3).map(r=>[r.dayOne,r.dayTwo]),[
    ["heat-alert-announced","outside-announcement-hours"],
    ["special-alert-assessment","outside-announcement-hours"],
    ["special-alert-announced","outside-announcement-hours"],
  ]);
  assert.match(result.sourceUrl,/20260731_05\.csv$/);
});
test("reject non-normal, mismatched time, impossible date, open target date", () => {
  assert.throws(()=>parse(fixture.replace("Status,通常","Status,訓練"),...args));
  assert.throws(()=>parse(fixture,args[0],"10",args[2]));
  assert.throws(()=>parse(fixture,"2026/02/31",args[1],args[2]));
  assert.throws(()=>parse(fixture,args[0],args[1],new Date("2026-07-31T15:00:00Z")));
});
test("reject incomplete, duplicates, unknown flags, HTML and invalid quoting", () => {
  assert.throws(()=>parse(fixture.split("\r\n").slice(0,-2).join("\r\n"),...args));
  assert.throws(()=>parse(fixture.replace("420001","420000"),...args));
  assert.throws(()=>parse(fixture.replace(",01,1,9",",01,4,9"),...args));
  assert.throws(()=>parse("<html>404</html>",...args));
  assert.throws(()=>parse(fixture.replace("架空区域0",'"架空区域0'),...args));
  // DEL and C1 controls in area text fail closed (Q-09 slice 64);
  // the normal fixture above still parses.
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\u007f"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\u0085"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\u200e"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\u061c"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\u2060"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\u206a"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\ufff9"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\u{E0041}"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\u00ad"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\u180e"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\u0600"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\u2065"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\ufdd0"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\u2028"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\ufffd"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\ud800"),...args),/Invalid archive text/);
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\udc00"),...args),/Invalid archive text/);
  // A valid astral character still parses.
  assert.doesNotThrow(()=>parse(fixture.replace("架空区域0","架空区域0\u{20BB7}"),...args));
  // Interior FEFF rejects; the leading-BOM case above still parses.
  assert.throws(()=>parse(fixture.replace("架空区域0","架空区域0\ufeff"),...args),/Invalid archive text/);
});

test("archive fetch is exact historical one-shot with provenance and no redirects", async t => {
  t.mock.timers.enable({apis:["Date"],now:new Date("2026-08-02T00:00:00+09:00")});
  const uri="https://www.wbgt.env.go.jp/alert/dl/2026/alert_20260731_05.csv";
  let calls=0;
  const fetchFn=async (url,init)=>{
    calls++;
    assert.equal(url,uri);
    assert.equal(init.redirect,"error");
    assert.equal(init.credentials,"omit");
    return new Response(fixture);
  };
  const r=await fetchHeatAlertArchive({date:"2026/07/31",hour:"05",fetchFn});
  assert.equal(r.ok,true);
  assert.equal(r.source.url,uri);
  assert.equal(r.source.publishedAt,"2026-07-31T05:00:00+09:00");
  assert.equal(r.data.rows.length,58);
  assert.equal(calls,1);
  const future=await fetchHeatAlertArchive({date:"2026/08/01",hour:"05",fetchFn});
  assert.equal(future.error.kind,"invalid-input");
  assert.equal(calls,1);
  const read = (prefix) => fetchHeatAlertArchive({
    date:"2026/07/31", hour:"05",
    fetchFn: async () => new Response(new TextEncoder().encode(prefix + fixture)),
  });
  const oneBom = await read("\ufeff");
  assert.equal(oneBom.ok, true);
  assert.deepEqual(oneBom.data, r.data);
  const twoBoms = await read("\ufeff\ufeff");
  assert.equal(twoBoms.ok, false);
  assert.equal(twoBoms.error.kind, "parse");
  for (const [status, code] of [["訓練", "training-archive"], ["試験", "test-archive"]]) {
    const r = await fetchHeatAlertArchive({
      date: "2026/07/31", hour: "05",
      fetchFn: async () => new Response(fixture.replace("Status,通常", `Status,${status}`)),
    });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, code);
    assert.match(r.error.message, new RegExp(status));
  }
  for(const [response,kind] of [[new Response(null,{status:404}),"not-found"],[new Response("not csv"),"parse"],[new Response(null,{status:302}),"http"]]){
    const result=await fetchHeatAlertArchive({date:"2026/07/31",hour:"05",fetchFn:async()=>response});
    assert.equal(result.error.kind,kind);
  }
});

test("a body whose cancel throws or returns no promise does not mask 404/http refusal", async () => {
  const normal = await fetchHeatAlertArchive({
    date: "2026/07/31", hour: "05",
    fetchFn: async () => new Response("no", {status: 404}),
  });
  assert.equal(normal.error.kind, "not-found");
  for (const [status, kind, cancel] of [
    [404, "not-found", () => { throw new Error("boom"); }],
    [500, "http", () => undefined],
    [404, "not-found", async () => { throw new Error("boom"); }],
  ]) {
    const r = await fetchHeatAlertArchive({
      date: "2026/07/31", hour: "05",
      fetchFn: async () => ({ok: status >= 200 && status < 300, status, redirected: false, body: {cancel}}),
    });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, kind);
  }
  const redirected = await fetchHeatAlertArchive({
    date: "2026/07/31", hour: "05",
    fetchFn: async () => ({ok: true, status: 200, redirected: true, body: {cancel: () => { throw new Error("boom"); }}}),
  });
  assert.equal(redirected.error.kind, "http");
});

test("contradictory archive response metadata is neither not-found nor usable (Q-09)", async () => {
  const normal = await fetchHeatAlertArchive({
    date: "2026/07/31", hour: "05",
    fetchFn: async () => new Response("no", {status: 404}),
  });
  assert.equal(normal.error.kind, "not-found");
  for (const response of [
    {ok: true, status: 404, redirected: false, body: {cancel: async () => {}}},
    {ok: false, status: 200, redirected: false, body: {cancel: async () => {}}},
    null,
  ]) {
    const r = await fetchHeatAlertArchive({date: "2026/07/31", hour: "05", fetchFn: async () => response});
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, "network");
  }
});
