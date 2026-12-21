import assert from "node:assert/strict";
import {test} from "node:test";
import {main} from "../dist/index.js";

test("wbgt command requires explicit valid station and month before any fetch", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected fetch"); });
  for (const opts of [[], ["--station", "43056"], ["--station", "../1", "--month", "202604"], ["--station", "43056", "--month", "202613"]]) {
    assert.equal(await main(["wbgt", ...opts]), 2);
  }
  assert.equal(fetch.mock.callCount(), 0);
});
test("wbgt requests only the specified official file and reports unavailable without an alert verdict", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://www.wbgt.env.go.jp/est15WG/dl/wbgt_43056_202604.csv");
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    return new Response(null, {status: 404});
  });
  assert.equal(await main(["wbgt", "--station", "43056", "--month", "202604", "--json"]), 1);
  assert.equal(fetch.mock.callCount(), 1);
  const payload = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.equal(payload.error.kind, "not-found");
  assert.match(payload.error.message, /暑さがないことを示すものではありません/);
});

test("wbgt quiet output shows the actual JST rollover and past-value caveat", async t => {
  const log=t.mock.method(console,"log",()=>{});
  t.mock.method(globalThis,"fetch",async ()=>new Response("Date,Time,43056\n2026/4/30,24:00,10.6\n"));
  const code=await main(["wbgt","--station","43056","--month","202604","--quiet"]);
  assert.equal(code,0);
  const output=log.mock.calls.map(x=>x.arguments.join(" ")).join("\n");
  assert.match(output,/2026-05-01T00:00:00\+09:00/);
  assert.match(output,/過去の値/);
  assert.match(output,/環境省熱中症予防情報サイト/);
  assert.match(output,/熱中症リスクがないことを示しません/);
});

test("wbgt CLI keeps empty due hour and stale latest reading together (Q-05 slice 17)", async (t) => {
  // Counterexample to "the latest value is current": at 03:00 JST on
  // 2026-07-01 the due hour at the end of the requested June file
  // (June 30 24:00 / July 1 00:00 JST) is empty. That file's newest value
  // is from June 29 23:00 JST, past the 2-hour freshness policy. Neither
  // representation may present the old value as current or the empty
  // slot as no heat risk.
  const csv = "Date,Time,43056\n2026/6/29,23:00,0.0\n2026/6/30,24:00,\n";
  const requests = [];
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push(String(url));
    assert.equal(options.redirect, "error");
    return new Response(csv);
  });
  const now = t.mock.method(Date, "now", () => Date.parse("2026-07-01T03:00:00+09:00"));
  const logs = [], errors = [];
  const log = t.mock.method(console, "log", (...v) => logs.push(v.join(" ")));
  const error = t.mock.method(console, "error", (...v) => errors.push(v.join(" ")));
  try {
    const args = ["wbgt", "--station", "43056", "--month", "202606"];
    assert.equal(await main([...args, "--quiet"]), 0, errors.join("\n"));
    const human = logs.join("\n");
    assert.match(human, /2026-07-01T00:00:00\+09:00: 欠測（値なし）/);
    assert.match(human, /直近の値: 2026-06-29T23:00:00\+09:00 WBGT 0（過去の値）/);
    assert.match(human, /数値や欠測は他地点の状況やアラート発表を示しません/);
    assert.match(human, /低い数値は熱中症リスクがないことを示しません/);
    logs.length = 0;
    assert.equal(await main([...args, "--json"]), 0, errors.join("\n"));
    const parsed = JSON.parse(logs.join("\n"));
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.data.latestExpectedHour,
      { status: "empty", observationTime: "2026-06-30T15:00:00.000Z" });
    assert.deepEqual(parsed.data.latestReading,
      { observationTime: "2026-06-29T14:00:00.000Z", wbgt: 0, freshness: "stale" });
    assert.match(parsed.data.caveat, /数値や欠測は他地点の状況やアラート発表を示しません/);
    assert.match(parsed.data.caveat, /低い数値は熱中症リスクがないことを示しません/);
    assert.ok(parsed.source && parsed.disclaimer);
    assert.deepEqual(requests, [
      "https://www.wbgt.env.go.jp/est15WG/dl/wbgt_43056_202606.csv",
      "https://www.wbgt.env.go.jp/est15WG/dl/wbgt_43056_202606.csv",
    ]);
  } finally {
    now.mock.restore();
    fetch.mock.restore();
    log.mock.restore();
    error.mock.restore();
  }
});
