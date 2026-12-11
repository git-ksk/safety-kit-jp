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
