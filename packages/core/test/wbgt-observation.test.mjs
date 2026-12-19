import assert from "node:assert/strict";
import {test} from "node:test";
import {parseWbgtObservationCsv as parse, fetchWbgtObservationMonth as fetchMonth} from "../dist/wbgt-observation.js";
const csv = (...rows) => ["Date,Time,43056", ...rows].join("\n") + "\n";
const opts = (time = "2026-07-01T00:50:00+09:00") =>
  ({stationCode:"43056", yearMonth:"202606", receivedAtMs:Date.parse(time)});

test("station monthly report preserves negative decimals and June 24:00 JST midnight",()=>{
  const r = parse(csv("2026/6/30,23:00,-0.2","2026/6/30,24:00,25.7"),opts());
  assert.equal(r.ok,true);
  assert.equal(r.source.name,"環境省熱中症予防情報サイト");
  assert.equal(r.data.rows[0].wbgt,-0.2);
  assert.deepEqual(r.data.latestExpectedHour,{status:"reported",observationTime:"2026-06-30T15:00:00.000Z",wbgt:25.7});
  assert.equal(r.data.latestReading.freshness,"fresh");
});

test("present blanks, omitted hours, pre-publication blanks and old readings stay distinct",()=>{
  const r = parse(csv("2026/6/29,23:00,0.0","2026/6/30,24:00,"),opts());
  assert.equal(r.data.latestExpectedHour.status,"empty");
  assert.equal(r.data.latestReading.freshness,"stale");
  assert.equal(r.data.latestReading.wbgt,0);
  const no = parse(csv("2026/6/30,23:00,22.4"),opts());
  assert.equal(no.data.latestExpectedHour.status,"absent-row");
  const future = parse(csv("2026/6/1,1:00,"),opts("2026-06-01T00:00:00+09:00"));
  assert.equal(future.data.latestExpectedHour.status,"no-due-slot");
  assert.equal(future.data.latestReading,null);
});

test("valid reported readings before the expected publication cutoff are not dropped",()=>{
  const r = parse(csv("2026/6/30,23:00,22.4","2026/6/30,24:00,21.3"),opts("2026-07-01T00:30:00+09:00"));
  assert.equal(r.data.latestExpectedHour.wbgt,22.4);
  assert.equal(r.data.latestReading.wbgt,21.3);
});

test("wrong site/file, invalid dates, duplicate timestamps and forecast-like values fail closed",()=>{
  for(const bad of [
    "Date,Time,43059\n2026/6/30,23:00,20.0",
    "Date,Time,43056,43059\n2026/6/30,23:00,20.0,19.0",
    csv("2026/6/31,1:00,20.0"),csv("2026/6/30,0:00,20.0"),
    csv("2026/6/30,23:30,20.0"),csv("2026/6/30,23:00,20.01"),
    csv("2026/6/30,23:00,NaN"),csv("2026/7/1,1:00,20.0"),
    csv("2026/6/30,23:00,20.0","2026/6/30,23:00,20.0"),
    "<html>not a CSV</html>",
  ]) assert.equal(parse(bad,opts()).error.kind,"parse",bad);
  assert.equal(parse(csv("2026/6/30,24:00,22.0"),opts("2026-06-30T23:59:00+09:00")).error.kind,"parse");
  assert.equal(parse(csv(),{...opts(),receivedAtMs:NaN}).error.kind,"invalid-input");
});

const monthly = {stationCode:"43056", yearMonth:"202604"};
const endpoint = "https://www.wbgt.env.go.jp/est15WG/dl/wbgt_43056_202604.csv";

test("official reader makes one GET, disables redirect and credentials, and attributes the CSV", async () => {
  let calls = 0;
  const r = await fetchMonth({...monthly, fetchFn: async (url, init) => {
    calls++;
    assert.equal(url, endpoint);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.ok(init.signal instanceof AbortSignal);
    return new Response(csv("2026/4/30,23:00,0.0", "2026/4/30,24:00,"));
  }});
  assert.equal(calls, 1);
  assert.equal(r.ok, true);
  assert.equal(r.source.url, endpoint);
  assert.ok(Number.isFinite(Date.parse(r.source.retrievedAt)));
  assert.equal(r.data.latestExpectedHour.status, "empty");
  assert.equal(r.data.latestReading.wbgt, 0);
  assert.equal(r.data.latestReading.freshness, "stale");
  assert.match(r.data.caveat, /加工|整形/);
});

test("invalid station, month or timeout never calls fetch", async () => {
  const fetchFn = async () => assert.fail("must not make request");
  for (const extra of [{stationCode:"../x!"}, {yearMonth:"202613"}, {yearMonth:"202604?"},
    {timeoutMs:0}, {timeoutMs:10001}, {timeoutMs:0.5}, {timeoutMs:null}, {fetchFn:null}]) {
    const r = await fetchMonth({...monthly, fetchFn, ...extra});
    assert.equal(r.error.kind, "invalid-input");
    assert.equal(r.source, undefined);
  }
});

test("distinguishes file not found, empty transport, empty data and server errors", async () => {
  for (const [response, kind, code] of [
    [new Response("no file", {status:404}), "not-found", "station-month-not-found"],
    [new Response(""), "parse", "empty-response"],
    [new Response("partial", {status:206}), "http"],
    [new Response("redirect", {status:302}), "http"],
    [new Response("server", {status:503}), "http"],
    [new Response(csv("2026/4/30,24:00,2.0").replace("43056","12345")), "parse"],
    [new Response("\ufeff" + csv()), "parse"],
  ]) {
    const r = await fetchMonth({...monthly, fetchFn: async () => response});
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, kind);
    assert.equal(r.error.code, code);
    assert.equal(r.source.url, endpoint);
  }
  const r = await fetchMonth({...monthly, fetchFn: async () => new Response(csv())});
  assert.equal(r.ok, true);
  assert.equal(r.data.latestReading, null);
  assert.equal(r.data.latestExpectedHour.status, "absent-row");
});

test("reader cancels oversized streams and propagates abort during body download", async () => {
  for (const headers of [{}, {"content-length":"40001"}]) {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {controller.enqueue(new Uint8Array(40001));},
      cancel() {cancelled = true;},
    });
    const r = await fetchMonth({...monthly, fetchFn: async () => new Response(body, {headers})});
    assert.equal(r.error.kind, "network");
    assert.equal(cancelled, true);
  }
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const r = await fetchMonth({...monthly, timeoutMs:5, fetchFn: async (_url, {signal}) =>
      new Response(new ReadableStream({start(controller) {
        signal.addEventListener("abort", () => controller.error(signal.reason), {once:true});
      }}))
    });
    assert.equal(r.error.kind, "network");
    assert.match(r.error.message, /時間切れ/);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("active month cannot enter the historical endpoint, even at the JST month boundary", async (t) => {
  t.mock.timers.enable({apis:["Date"], now:new Date("2026-04-30T15:00:00Z")});
  let calls=0;
  const fetchFn=async ()=>{ calls++; return new Response(csv()); };
  for(const yearMonth of ["202605","202606"]) {
    const r=await fetchMonth({...monthly, yearMonth, fetchFn});
    assert.equal(r.ok,false);
    assert.equal(r.error.kind,"invalid-input");
  }
  assert.equal(calls,0);
  assert.equal((await fetchMonth({...monthly,yearMonth:"202604",fetchFn})).ok,true);
  assert.equal(calls,1);
});

test("a body whose cancel throws or returns no promise does not mask 404/http refusal", async () => {
  // Normal refusal still reads as before with a real Response body.
  const normal = await fetchMonth({...monthly, fetchFn: async () => new Response("no", {status: 404})});
  assert.equal(normal.error.kind, "not-found");
  for (const [status, kind, cancel] of [
    [404, "not-found", () => { throw new Error("boom"); }],
    [500, "http", () => undefined],
    [404, "not-found", async () => { throw new Error("boom"); }],
  ]) {
    const r = await fetchMonth({...monthly, fetchFn: async () => ({ok: status >= 200 && status < 300, status, redirected: false, body: {cancel}})});
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, kind);
  }
  const redirected = await fetchMonth({...monthly, fetchFn: async () => ({
    ok: true, status: 200, redirected: true, body: {cancel: () => { throw new Error("boom"); }},
  })});
  assert.equal(redirected.error.kind, "http");
});

test("contradictory WBGT response metadata is neither not-found nor usable (Q-09)", async () => {
  // A consistent 404 still reads as not-found, as before.
  const normal = await fetchMonth({...monthly, fetchFn: async () => new Response("no", {status: 404})});
  assert.equal(normal.error.kind, "not-found");
  for (const response of [
    {ok: true, status: 404, redirected: false, body: {cancel: async () => {}}},
    {ok: false, status: 200, redirected: false, body: {cancel: async () => {}}},
    null,
  ]) {
    const r = await fetchMonth({...monthly, fetchFn: async () => response});
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, "network");
  }
});
