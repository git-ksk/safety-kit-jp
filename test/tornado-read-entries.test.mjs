import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../packages/cli/dist/index.js";
import { handleMessage } from "../packages/mcp/dist/index.js";

const root = "https://www.data.jma.go.jp/developer/xml";
const feed = root + "/feed/extra_l.xml";
const stamp = "2026-12-08T05:26:00+09:00";
const links = Array.from({length: 9}, (_, i) => root + "/data/2026120720260" + i + "_0_VPHW51_130000.xml");
const unrelated = root + "/data/20261207202700_0_VFVO53_130000.xml";
const atom = (...entries) => '<feed xmlns="http://www.w3.org/2005/Atom">' + entries.map((link) =>
  `<entry><title>気象情報</title><updated>${stamp}</updated><link href="${link}"/></entry>`).join("") + "</feed>";
const xml = `<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">
  <Control><Title>竜巻注意情報（目撃情報付き）</Title><DateTime>2026-12-07T20:26:00Z</DateTime><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>
  <Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/"><Title>東京都気象防災速報（竜巻目撃）</Title><InfoKind>竜巻注意情報</InfoKind>
  <InfoKindVersion>1.1_0</InfoKindVersion><ReportDateTime>${stamp}</ReportDateTime>
  <TargetDateTime>${stamp}</TargetDateTime>
  <ValidDateTime>2026-12-08T06:40:00+09:00</ValidDateTime><InfoType>発表</InfoType><EventID /><Serial>1</Serial>
  <Headline><Information type="竜巻注意情報（発表細分）"><Item><Kind><Name>竜巻注意情報</Name><Code>1</Code><Condition>発表</Condition></Kind><Areas codeType="気象情報／府県予報区・細分区域等"><Area><Name>伊豆諸島北部</Name><Code>130020</Code></Area></Areas></Item></Information>
  <Information type="竜巻目撃情報"><Item><Areas><Area><Name>発表区域ではない</Name><Code>999999</Code></Area></Areas></Item></Information></Headline></Head></Report>`;

async function runBoth(t, routes) {
  const log = [], requests = [];
  const logger = t.mock.method(console, "log", (...v) => log.push(v.join(" ")));
  const fetch = t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = String(input);
    requests.push(url);
    assert.equal(init?.redirect, "error");
    assert.equal(init?.method ?? "GET", "GET");
    assert.ok(routes.has(url), "unexpected outbound request: " + url);
    return new Response(routes.get(url));
  });
  try {
    const code = await main(["tornado", "--json"]);
    const cli = JSON.parse(log.join("\n"));
    const cliRequests = requests.splice(0);
    const mcp = await handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "get_tornado_bulletins", arguments: {} },
    });
    assert.deepEqual(requests, cliRequests);
    return {code, cli, mcp: mcp.result.structuredContent, isError: mcp.result.isError, requests};
  } finally {
    logger.mock.restore();
    fetch.mock.restore();
  }
}

test("tornado CLI and MCP preserve bounded coverage and issuance vs sighting", async t => {
  const r = await runBoth(t, new Map([[feed, atom(unrelated, ...links)], ...links.map(l => [l, xml])]));
  assert.equal(r.code, 0);
  assert.deepEqual(r.requests, [feed, ...links.slice(0, 8)]);
  for (const result of [r.cli, r.mcp]) {
    assert.equal(result.ok, true);
    assert.equal(result.source.url, feed);
    assert.ok(result.source.retrievedAt && result.disclaimer);
    assert.equal(result.data.state, "bulletins-in-feed");
    assert.equal(result.data.matchingEntries, 9);
    assert.equal(result.data.fetched, 8);
    assert.equal(result.data.uncheckedEntries, 1);
    assert.match(result.data.interpretation, /危険がないことを意味しません/);
    const [first] = result.data.bulletins;
    assert.equal(first.variant, "sighting");
    assert.equal(first.disposition, "expired");
    assert.equal(first.issuedAt, stamp);
    assert.equal(first.source.url, links[0]);
    assert.deepEqual(first.issuanceAreas, [{name: "伊豆諸島北部", code: "130020"}]);
  }
});

test("tornado CLI and MCP reject malformed body and distinguish valid empty-in-sample", async t => {
  const bad = await runBoth(t, new Map([[feed, atom(links[0], links[1])], [links[0], xml], [links[1], "<Report><Head></Report>"]]));
  assert.equal(bad.code, 1);
  assert.equal(bad.isError, true);
  assert.deepEqual(bad.requests, [feed, links[0], links[1]]);
  for (const result of [bad.cli, bad.mcp]) {
    assert.equal(result.ok, false);
    assert.equal(result.source.url, links[1]);
    assert.equal(result.error.kind, "parse");
    assert.equal(result.data, undefined);
  }
  const empty = await runBoth(t, new Map([[feed, atom(unrelated)]]));
  assert.equal(empty.code, 0);
  assert.deepEqual(empty.requests, [feed]);
  for (const result of [empty.cli, empty.mcp]) {
    assert.equal(result.ok, true);
    assert.equal(result.data.state, "no-bulletin-in-feed");
    assert.equal(result.data.uncheckedEntries, 0);
    assert.match(result.data.interpretation, /危険がないことを意味しません/);
  }
});
