import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../dist/index.js";

// Synthetic VXKO bulletin modeled on real bulletins inspected in the
// JMA long-term feed on 2026-12-13 (see core river-flood tests).
// River/area names and codes are invented; the 2026-12-06 issue time
// is in the past, so the stale caveat must be shown, never hidden.
const FEED = "https://www.data.jma.go.jp/developer/xml/feed/extra_l.xml";
const BULLETIN =
  "https://www.data.jma.go.jp/developer/xml/data/20261206080000_0_VXKO54_400000.xml";
const kind =
  "<Kind><Name>レベル３氾濫警報</Name><Code>30</Code>" +
  "<Condition>レベル３氾濫警報（発表）</Condition></Kind>";
const sample = `<Report xmlns="http://xml.kishou.go.jp/jmaxml1/"><Control><Title>指定河川洪水予報</Title><Status>通常</Status><DateTime>2026-12-06T08:00:00+09:00</DateTime><EditorialOffice>例地方気象台</EditorialOffice><PublishingOffice>例川河川事務所 例地方気象台</PublishingOffice></Control>
<Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/"><Title>例川上流部レベル３氾濫警報</Title><ReportDateTime>2026-12-06T08:00:00+09:00</ReportDateTime><EventID>890000000100</EventID><InfoType>発表</InfoType><Serial>1</Serial><InfoKind>指定河川洪水予報</InfoKind><InfoKindVersion>1.1_1</InfoKindVersion>
<Headline><Text>例川上流部では、避難判断水位に到達</Text>
<Information type="指定河川洪水予報（予報区域）"><Item>${kind}<Areas codeType="指定河川洪水予報（予報区域）"><Area><Name>例川上流部</Name><Code>890000000100</Code></Area></Areas></Item></Information>
<Information type="指定河川洪水予報（河川）"><Item>${kind}<Areas codeType="河川"><Area><Name>例川</Name><Code>8900000001</Code></Area><Area><Name>支例川</Name><Code>8900000120</Code></Area></Areas></Item></Information>
<Information type="指定河川洪水予報（府県予報区等）"><Item>${kind}<Areas codeType="気象情報／府県予報区・細分区域等"><Area><Name>例岡県</Name><Code>400000</Code></Area></Areas></Item></Information>
</Headline></Head><Body/></Report>`;
const atom = (entries = "") =>
  `<feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`;
const entry = `<entry><title>指定河川洪水予報</title><updated>2026-12-06T08:00:00+09:00</updated><link href="${BULLETIN}"/></entry>`;

async function run(t, args, responses) {
  const output = [], errors = [], urls = [];
  const log = t.mock.method(console, "log", (...v) => output.push(v.join(" ")));
  const error = t.mock.method(console, "error", (...v) => errors.push(v.join(" ")));
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    urls.push(String(url));
    assert.equal(options.redirect, "error");
    const response = responses.get(String(url));
    if (response === undefined) throw new Error("unexpected offline request");
    return typeof response === "number"
      ? new Response(null, { status: response })
      : new Response(response);
  });
  try {
    const status = await main(["river-flood", ...args]);
    return { status, output: output.join("\n"), errors: errors.join("\n"), urls };
  } finally {
    log.mock.restore();
    error.mock.restore();
    fetch.mock.restore();
  }
}

test("river-flood CLI --river filters and JSON keeps provenance and caveats", async (t) => {
  const r = await run(t, ["--river", "支例川", "--json"], new Map([
    [FEED, atom(entry)],
    [BULLETIN, sample],
  ]));
  assert.equal(r.status, 0, r.errors);
  assert.deepEqual(r.urls, [FEED, BULLETIN]);
  const parsed = JSON.parse(r.output);
  assert.equal(parsed.data.currentStates[0].latest.level, 3);
  assert.equal(parsed.data.currentStates[0].forecastArea.code, "890000000100");
  assert.equal(parsed.data.filter.river, "支例川");
  assert.match(parsed.data.coverage, /水位周知河川/);
  assert.match(parsed.data.interpretation, /安全.*意味しません/);
  assert.ok(parsed.disclaimer);
  assert.ok(parsed.source.url);
});

test("river-flood CLI human output shows stale caveat, empty is unconfirmed, bad input never fetches", async (t) => {
  const human = await run(t, ["--area-code", "890000000100", "--quiet"], new Map([
    [FEED, atom(entry)],
    [BULLETIN, sample],
  ]));
  assert.equal(human.status, 0, human.errors);
  assert.match(human.output, /例川上流部（予報区域コード 890000000100）: レベル３氾濫警報（レベル3）/);
  assert.match(human.output, /24時間以上前の電文。現在の状態とは限りません/);
  assert.match(human.output, /対象河川: 例川、支例川/);
  assert.match(human.output, /水位周知河川の水位到達情報.*対象外/);
  assert.match(human.output, /出典: /);

  const empty = await run(t, ["--river", "存在しない川", "--quiet"], new Map([
    [FEED, atom(entry)],
    [BULLETIN, sample],
  ]));
  assert.equal(empty.status, 0, empty.errors);
  assert.match(empty.output, /氾濫警報なし・安全とは言えません/);
  assert.doesNotMatch(empty.output, /レベル３氾濫警報（レベル3）/);

  for (const args of [
    ["--area-code", "123"],
    ["--river", "  "],
    ["--limit", "3"],
  ]) {
    const bad = await run(t, args, new Map());
    assert.equal(bad.status, 2, args.join(" "));
    assert.deepEqual(bad.urls, []);
  }

  const fail = await run(t, ["--json"], new Map([[FEED, 503]]));
  assert.equal(fail.status, 1);
  assert.equal(JSON.parse(fail.output).ok, false);
});

test("river-flood CLI keeps stale and incomplete visible together (Q-05 slice 5)", async (t) => {
  // 33 matching entries exceed the bounded fetch cap (32), and every
  // fetched bulletin is the stale 2026-12-06 sample: the result is
  // both stale-only and incomplete, and neither fact may hide the
  // other or read as a current all-clear.
  const links = Array.from({ length: 33 }, (_, i) =>
    `https://www.data.jma.go.jp/developer/xml/data/20261206080000_${i}_VXKO54_400000.xml`);
  const entries = links.map((href) =>
    `<entry><title>指定河川洪水予報</title><updated>2026-12-06T08:00:00+09:00</updated><link href="${href}"/></entry>`,
  ).join("");
  const responses = new Map([[FEED, atom(entries)], ...links.map((href) => [href, sample])]);

  t.mock.method(Date, "now", () => Date.parse("2026-12-08T08:00:00+09:00"));
  const expectedRequests = [FEED, ...links.slice(0, 32)];
  const human = await run(t, ["--quiet"], responses);
  assert.equal(human.status, 0, human.errors);
  assert.deepEqual(human.urls, expectedRequests);
  assert.match(human.output, /例川上流部（予報区域コード 890000000100）: レベル３氾濫警報（レベル3）/);
  assert.match(human.output, /指定河川洪水予報の確認: 32\/33件、未取得 1件/);
  assert.match(human.output, /取得上限のため未確認の電文があります（確認は不完全です）/);
  assert.match(human.output, /24時間以上前の電文。現在の状態とは限りません/);
  assert.doesNotMatch(human.output, /氾濫警報なし・安全とは言えません。最新状況は未確認/);

  const json = await run(t, ["--json"], responses);
  assert.equal(json.status, 0, json.errors);
  assert.deepEqual(json.urls, expectedRequests);
  const parsed = JSON.parse(json.output);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.matchingEntries, 33);
  assert.equal(parsed.data.fetched, 32);
  assert.equal(parsed.data.uncheckedEntries, 1);
  assert.equal(parsed.data.incomplete, true);
  assert.equal(parsed.data.staleOnly, true);
  assert.equal(parsed.data.currentStates[0].stale, true);
  assert.match(parsed.data.interpretation, /安全.*意味しません/);
  assert.ok(parsed.source.url);
  assert.ok(parsed.disclaimer);
});
