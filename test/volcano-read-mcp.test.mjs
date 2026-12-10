import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { handleMessage, defaultDeps } from "../packages/mcp/dist/index.js";

const base = "https://www.data.jma.go.jp/developer/xml";
const url = base + "/data/20200522040325_0_VFVO50_010000.xml";
const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>噴火警報・予報</title><updated>2020-05-22T04:03:25Z</updated><link href="' + url + '"/></entry></feed>';
const fixture = readFileSync(new URL("../packages/core/test/fixtures/45_01_01_200522_VFVO50.xml", import.meta.url), "utf8");
const query = arguments_ => handleMessage({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"get_volcano_observations",arguments: arguments_}},defaultDeps);

test("volcano MCP uses real parser, preserves provenance, and rejects invalid data", async t => {
  const seen = [];
  let response = fixture;
  t.mock.method(globalThis, "fetch", async (input, options) => {
    seen.push(String(input));
    assert.equal(options.redirect, "error");
    if (String(input) === base + "/feed/eqvol_l.xml") return new Response(atom);
    if (String(input) === url) return new Response(response);
    throw new Error("unexpected request");
  });
  const invalid = await query({limit:1}); assert.equal(invalid.result.isError, true); assert.equal(seen.length, 0);
  const good = (await query({})).result.structuredContent;
  assert.equal(good.data.bulletins[0].bulletin.eventId, "306");
  assert.equal(good.data.bulletins[0].source.url,url);
  assert.equal(good.data.bulletins[0].source.publishedAt,"2020-05-22T13:03:00+09:00");
  assert.match(good.data.interpretation,/現在の警報の有無や安全を示しません/);
  response = fixture.replace("<InfoType>発表</InfoType>", "<InfoType>取消</InfoType>");
  const rejected = await query({});
  assert.equal(rejected.result.isError,true);
  assert.equal(rejected.result.structuredContent.ok,false);
  assert.equal(seen.length,4);
});
