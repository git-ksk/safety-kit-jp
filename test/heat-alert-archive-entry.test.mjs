import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../packages/cli/dist/index.js";
import { defaultDeps, handleMessage } from "../packages/mcp/dist/index.js";

test("CLI/MCP distinguish archive not found from an unannounced alert", async t => {
  const log=t.mock.method(console,"log",()=>{});
  const req = t.mock.method(globalThis,"fetch",async (url,init)=>{
    assert.equal(String(url),"https://www.wbgt.env.go.jp/alert/dl/2026/alert_20260829_05.csv");
    assert.equal(init.redirect,"error");
    return new Response(null,{status:404});
  });
  const args=["--date","2026/08/29","--hour","05"];
  assert.equal(await main(["heat-alert-archive", ...args, "--json"]),1);
  assert.equal(JSON.parse(log.mock.calls[0].arguments[0]).error.kind,"not-found");
  const ask = args => handleMessage({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"get_heat_alert_archive",arguments:args}},defaultDeps);
  const invalid=await ask({date:"2026/08/29",hour:"05",current:true});
  assert.equal(invalid.result.isError,true);
  assert.equal(req.mock.callCount(),1);
  const fetched=await ask({date:"2026/08/29",hour:"05"});
  assert.equal(fetched.result.isError,true);
  assert.equal(fetched.result.structuredContent.error.kind,"not-found");
  assert.match(fetched.result.structuredContent.error.message,/アラートがなかったことを示すものではありません/);
  assert.equal(req.mock.callCount(),2);
});

test("CLI rejects nonhistorical periods as usage errors without network access", async t => {
  const log = t.mock.method(console, "log", () => {});
  const stderr = t.mock.method(console, "error", () => {});
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request");
  });
  const cases = [
    ["wbgt", "--station", "43056", "--month", "999912"],
    ["heat-alert-archive", "--date", "2026/02/31", "--hour", "05"],
    ["heat-alert-archive", "--date", "2099/08/29", "--hour", "05"],
  ];
  for (const [i, args] of cases.entries()) {
    assert.equal(await main([...args, "--json"]), 2, args.join(" "));
    const result = JSON.parse(log.mock.calls[i].arguments[0]);
    assert.equal(result.ok, false);
    assert.equal(result.error.kind, "invalid-input");
    assert.ok(result.disclaimer);
    assert.equal(stderr.mock.callCount(), i);
    assert.equal(await main(args), 2, args.join(" "));
    assert.equal(stderr.mock.callCount(), i + 1);
    assert.equal(log.mock.callCount(), i + 1);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("CLI distinguishes past nonannouncements from hours not evaluated", async t => {
  const log = t.mock.method(console, "log", () => {});
  const header = "府県予報区,都府県・振興局表示番号,都府県・振興局表示番号サブ,府県予報区等コード,都道府県名,都道府県コード,TargetDate1フラグ,TargetDate2フラグ,日最高WBGT（10:00）,日最高WBGT（17:00）,日最高WBGT（5:00）";
  const meta = {
    Title: "熱中症特別警戒情報・熱中症警戒情報", Encoding: "UTF-8", TimeZone: "+09:00",
    CreateDate: "2026/08/29", CreateTime: "04:30:00", PublishingOffice: "環境省",
    ReportDate: "2026/08/29", ReportTime: "05:00:00", TargetDate1: "2026/08/29",
    TargetTime1: "05:00:00", DurationTime1: "19:00:00", TargetDate2: "2026/08/30",
    TargetTime2: "00:00:00", DurationTime2: "24:00:00", BriefComment1: "", BriefComment2: "",
    KeyMessage1: "", KeyMessage2: "", KeyMessage3: "", FlagExplanation: "", Status: "通常",
    InternalFlag: "",
  };
  const archive = [
    ...Object.entries(meta).map(([key, value]) => [key, value, ...Array(9).fill("")].join(",")),
    header,
    ...Array.from({ length: 58 }, (_, i) =>
      `架空区域${i},11,0,${420000 + i},架空県,${String(i % 47 + 1).padStart(2, "0")},0,9,,,`),
  ].join("\n");
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(archive));
  const args = ["heat-alert-archive", "--date", "2026/08/29", "--hour", "05"];
  for (const extra of [[], ["--quiet"]]) {
    log.mock.resetCalls();
    assert.equal(await main([...args, ...extra]), 0);
    const output = log.mock.calls.map(call => String(call.arguments[0])).join("\n");
    assert.match(output, /2026-08-29:.*非発表 58行、発表時間外 0行/);
    assert.match(output, /2026-08-30:.*非発表 0行、発表時間外 58行/);
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test("heat-alert archive CLI keeps mixed past flags together in human and JSON (Q-05 slice 27)", async t => {
  // Success: a historical snapshot never reads as current, and every
  // flag category present on each target day survives both surfaces.
  // Counterexample: dropping one category (e.g. outside-hours) or the
  // not-current disclaimer breaks the counts / matches below.
  const log = t.mock.method(console, "log", () => {});
  const header = "府県予報区,都府県・振興局表示番号,都府県・振興局表示番号サブ,府県予報区等コード,都道府県名,都道府県コード,TargetDate1フラグ,TargetDate2フラグ,日最高WBGT（10:00）,日最高WBGT（17:00）,日最高WBGT（5:00）";
  const meta = {
    Title: "熱中症特別警戒情報・熱中症警戒情報", Encoding: "UTF-8", TimeZone: "+09:00",
    CreateDate: "2026/08/29", CreateTime: "04:30:00", PublishingOffice: "環境省",
    ReportDate: "2026/08/29", ReportTime: "05:00:00", TargetDate1: "2026/08/29",
    TargetTime1: "05:00:00", DurationTime1: "19:00:00", TargetDate2: "2026/08/30",
    TargetTime2: "00:00:00", DurationTime2: "24:00:00", BriefComment1: "",
    BriefComment2: "", KeyMessage1: "", KeyMessage2: "", KeyMessage3: "",
    FlagExplanation: "", Status: "通常", InternalFlag: "",
  };
  const dayOne = ["1", "3", "2", "0", "9"];
  const dayTwo = ["9", "0", "2", "3", "1"];
  const archive = [
    ...Object.entries(meta).map(([key, value]) => [key, value, ...Array(9).fill("")].join(",")),
    header,
    ...Array.from({ length: 58 }, (_, i) =>
      `架空区域${i},11,0,${420000 + i},架空県,${String(i % 47 + 1).padStart(2, "0")},${dayOne[i % 5]},${dayTwo[i % 5]},,,`),
  ].join("\n");
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(archive));
  const args = ["heat-alert-archive", "--date", "2026/08/29", "--hour", "05"];
  assert.equal(await main(args), 0);
  const human = log.mock.calls.map(call => String(call.arguments[0])).join("\n");
  assert.match(human, /熱中症アラートの過去配信: 2026-08-29T05:00:00\+09:00 \/ 対象日 2026-08-29・2026-08-30/);
  assert.match(human, /2026-08-29: 発表 12行、特別警戒の発表 12行、特別警戒の評価中 12行、非発表 11行、発表時間外 11行（配信ファイル 58行）/);
  assert.match(human, /2026-08-30: 発表 11行、特別警戒の発表 11行、特別警戒の評価中 12行、非発表 12行、発表時間外 12行（配信ファイル 58行）/);
  assert.match(human, /現在の発表状況や安全を示しません/);
  log.mock.resetCalls();
  assert.equal(await main([...args, "--json"]), 0);
  const report = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.equal(report.ok, true);
  assert.equal(report.data.kind, "historical-snapshot");
  assert.equal(report.data.reportAt, "2026-08-29T05:00:00+09:00");
  assert.deepEqual(report.data.targetDates, ["2026-08-29", "2026-08-30"]);
  assert.equal(report.data.rows.length, 58);
  const count = (key, value) => report.data.rows.filter(row => row[key] === value).length;
  for (const [key, expected] of [
    ["dayOne", [12, 12, 12, 11, 11]],
    ["dayTwo", [11, 11, 12, 12, 12]],
  ]) {
    assert.deepEqual(
      ["heat-alert-announced", "special-alert-announced", "special-alert-assessment",
       "no-announcement-in-snapshot", "outside-announcement-hours"].map(v => count(key, v)),
      expected, key);
  }
  assert.match(report.data.disclaimer, /現在の発表状況や安全を示しません/);
  assert.match(report.data.sourceUrl, /alert_20260829_05\.csv$/);
  assert.equal(report.source.publishedAt, report.data.reportAt);
  assert.notEqual(report.source.retrievedAt, report.data.reportAt);
  assert.equal(fetch.mock.callCount(), 2);
});
