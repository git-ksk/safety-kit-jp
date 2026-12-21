import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../packages/cli/dist/index.js";
import { defaultDeps, handleMessage } from "../packages/mcp/dist/index.js";
import { archiveRetrievedAt, assertHistoricalHeatAlertSnapshot, heatAlertArchiveCases, syntheticHeatAlertArchive } from "../packages/core/test/fixtures/heat-alert-archive-synthetic.mjs";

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
  const archive = syntheticHeatAlertArchive({
    date: "2026/08/29", nextDate: "2026/08/30", hour: "05", groups: [[58, 0, 9]],
  });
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

for (const sample of heatAlertArchiveCases) {
  test("CLI keeps historical flags and times in human and JSON for " + sample.hour + " JST (Q-05 slice 27)", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(archiveRetrievedAt) });
    const log = t.mock.method(console, "log", () => {});
    const archive = syntheticHeatAlertArchive(sample);
    const requests = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      requests.push([String(url), init.method, init.redirect]);
      return new Response(archive);
    });
    const args = ["heat-alert-archive", "--date", sample.date, "--hour", sample.hour];
    assert.equal(await main(args), 0);
    const lines = log.mock.calls.map(call => String(call.arguments[0]));
    assert.equal(lines[0], "熱中症アラートの過去配信: " + sample.reportAt + " / 対象日 " + sample.targetDates.join("・"));
    assert.deepEqual(lines.slice(1, 3), sample.summaryLines);
    assert.match(lines.join("\n"), /現在の発表状況や安全を示しません/);
    assert.ok(lines.includes("出典: 環境省熱中症予防情報サイト（加工） " + sample.url));
    assert.ok(lines.includes("取得時刻: " + archiveRetrievedAt));

    log.mock.resetCalls();
    assert.equal(await main([...args, "--json"]), 0);
    assert.equal(log.mock.callCount(), 1);
    assertHistoricalHeatAlertSnapshot(JSON.parse(log.mock.calls[0].arguments[0]), sample);
    assert.deepEqual(requests, [[sample.url, "GET", "error"], [sample.url, "GET", "error"]]);
  });
}
