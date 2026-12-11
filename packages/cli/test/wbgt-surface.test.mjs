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
