
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../dist/index.js";

const url = "https://www.data.jma.go.jp/developer/xml";
const feed = url + "/feed/extra_l.xml";
const tornado = url + "/data/20261207202700_0_VPHW51_130000.xml";
// Observe 20 minutes after the fixture expires, within the feed history window.
const fixtureNowMs = Date.parse("2026-12-08T07:00:00+09:00");
const tornadoXml = `<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">
  <Control><Title>竜巻注意情報（目撃情報付き）</Title><DateTime>2026-12-07T20:26:00Z</DateTime><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>
  <Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/"><Title>東京都気象防災速報（竜巻注意）</Title><InfoKind>竜巻注意情報</InfoKind>
  <InfoKindVersion>1.1_0</InfoKindVersion><ReportDateTime>2026-12-08T05:26:00+09:00</ReportDateTime>
  <TargetDateTime>2026-12-08T05:26:00+09:00</TargetDateTime>
  <ValidDateTime>2026-12-08T06:40:00+09:00</ValidDateTime><InfoType>発表</InfoType><EventID /><Serial>1</Serial>
  <Headline><Information type="竜巻注意情報（発表細分）"><Item><Kind><Name>竜巻注意情報</Name><Code>1</Code><Condition>発表</Condition></Kind><Areas codeType="気象情報／府県予報区・細分区域等">
  <Area><Name>伊豆諸島北部</Name><Code>130020</Code></Area></Areas></Item></Information></Headline></Head></Report>`;
const atom = (...entries) => "<feed>" + entries.map((link) => `<entry><title>気象情報</title><updated>2026-12-08T05:26:00+09:00</updated><link href="${link}"/></entry>`).join("") + "</feed>";

async function run(t, args, network) {
  const output = [], errors = [], requests = [];
  const log = t.mock.method(console, "log", (...v) => output.push(v.join(" ")));
  const error = t.mock.method(console, "error", (...v) => errors.push(v.join(" ")));
  const fetch = t.mock.method(globalThis, "fetch", async (input, init) => {
    requests.push(String(input));
    assert.equal(init?.redirect, "error", "do not follow redirects");
    const body = network.get(String(input));
    if (body === undefined) throw new Error("unexpected offline request");
    return typeof body === "number" ? new Response("", { status: body }) : new Response(body);
  });
  const now = t.mock.method(Date, "now", () => fixtureNowMs);
  try {
    const code = await main(args);
    return { code, text: output.join("\n"), errors: errors.join("\n"), requests };
  } finally {
    now.mock.restore();
    log.mock.restore();
    error.mock.restore();
    fetch.mock.restore();
  }
}

test("tornado CLI distinguishes expiry and issuance area from a sighting", async (t) => {
  const r = await run(t, ["tornado", "--quiet"], new Map([[feed, atom(tornado)], [tornado, tornadoXml]]));
  assert.equal(r.code, 0, r.errors);
  assert.deepEqual(r.requests, [feed, tornado]);
  assert.match(r.text, /竜巻注意.*期限経過/);
  assert.match(r.text, /発表区域（電文の発表細分。発生地点ではない）: 伊豆諸島北部/);
  assert.match(r.text, /危険がないことを意味しません/);
  assert.match(r.text, /取得時刻/);
  assert.match(r.text, /出典: 気象庁防災情報XML（加工）/);
});

test("tornado CLI keeps expired-only and unchecked visible together (Q-05 slice 11)", async (t) => {
  // Counterexample to "expired means all clear": 9 feed entries exceed the
  // 8-fetch cap, so one bulletin stays unchecked while every fetched
  // bulletin is past its stated validity. Neither representation may read
  // as no tornado / safe. The feed is synthetic and reuses the same test XML.
  const links = Array.from({ length: 9 }, (_, i) =>
    url + "/data/20261207202700_" + i + "_VPHW51_130000.xml");
  const network = new Map([[feed, atom(...links)],
    ...links.slice(0, 8).map((link) => [link, tornadoXml])]);
  const human = await run(t, ["tornado", "--quiet"], network);
  assert.equal(human.code, 0, human.errors);
  assert.deepEqual(human.requests, [feed, ...links.slice(0, 8)]);
  assert.match(human.text, /竜巻関連の確認: 8\/9件、未取得 1件/);
  assert.equal((human.text.match(/期限経過/g) ?? []).length, 8);
  assert.doesNotMatch(human.text, /記載の期限内/);
  assert.match(human.text, /未掲載・未取得・期限切れは危険がないことを意味しません/);
  const json = await run(t, ["tornado", "--json"], network);
  assert.equal(json.code, 0, json.errors);
  assert.deepEqual(json.requests, [feed, ...links.slice(0, 8)]);
  const parsed = JSON.parse(json.text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.state, "bulletins-in-feed");
  assert.equal(parsed.data.matchingEntries, 9);
  assert.equal(parsed.data.fetched, 8);
  assert.equal(parsed.data.uncheckedEntries, 1);
  assert.equal(parsed.data.bulletins.length, 8);
  assert.ok(parsed.data.bulletins.every((b) => b.disposition === "expired"));
  assert.match(parsed.data.interpretation, /危険がないことを意味しません/);
  assert.ok(parsed.source && parsed.disclaimer);
});
