import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { main } from "../packages/cli/dist/index.js";
import { handleMessage, defaultDeps } from "../packages/mcp/dist/index.js";

const base = "https://www.data.jma.go.jp/developer/xml";
const modern = base + "/data/20230713042926_0_VPBS50_013000.xml";
const legacy = base + "/data/20190713042926_0_VPOA50_013000.xml";
const feed = "<feed>" + [modern, legacy].map(url => '<entry><title>気象情報</title><updated>2023-07-13T04:29:26Z</updated><link href="' + url + '"/></entry>').join("") + "</feed>";
const read = name => readFileSync(new URL("../packages/core/test/fixtures/" + name, import.meta.url), "utf8");

test("rain CLI and MCP keep modern and legacy bulletins distinct end to end", async t => {
  const seen = [], output = [];
  const spy = t.mock.method(console, "log", (...a) => output.push(a.join(" ")));
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = String(input); seen.push(url);
    assert.equal(options.redirect, "error");
    if (url === base + "/feed/extra_l.xml") return new Response(feed);
    if (url === modern) return new Response(read("jma-vpbs50-record-rain-header.xml"));
    if (url === legacy) return new Response(read("jma-vpoa50-record-rain.xml"));
    throw new Error("unexpected request");
  });
  try {
    assert.equal(await main(["short-heavy-rain", "--json"]), 0);
    const cli = JSON.parse(output.at(-1));
    assert.equal(cli.data.bulletins[0].kind, "published");
    assert.equal(cli.data.legacyBulletins.length, 1);
    assert.ok(cli.data.bulletins[0].observations.some(x => x.kind === "measured"));
    assert.ok(cli.data.bulletins[0].observations.some(x => x.kind === "analyzed"));
    const mcp = await handleMessage({jsonrpc:"2.0", id:1, method:"tools/call",params:{name:"get_short_heavy_rain_bulletins",arguments:{}}},defaultDeps);
    assert.equal(mcp.result.structuredContent.data.bulletins.length, 1);
    assert.equal(mcp.result.structuredContent.data.legacyBulletins.length, 1);
    assert.equal(seen.length, 6);
  } finally { spy.mock.restore(); }
});
