import assert from "node:assert/strict";
import { test } from "node:test";
import {
  readRiverFloodBulletin,
  getRiverFloodForecasts,
} from "../dist/river-flood.js";

// Synthetic fixtures modeled on real VXKO bulletins inspected in the
// JMA long-term feed on 2026-12-13 (2026-12-06 bulletins: Kind Code
// 10/20/21/30, 12-digit forecast-area code, 10-digit river codes,
// 6-digit prefecture codes, InfoKindVersion 1.1_1, empty Body).
// River/area names and codes below are invented.
const host = "https://www.data.jma.go.jp/developer/xml";
const feedUrl = host + "/feed/extra_l.xml";
const now = Date.parse("2026-12-13T09:00:00+09:00");
const url = (seq = "0", code = "54") =>
  host + "/data/20261213080000_" + seq + "_VXKO" + code + "_400000.xml";
const source = (link = url()) => ({
  name: "気象庁防災情報XML（加工）",
  url: link,
  retrievedAt: new Date(now).toISOString(),
});
const KINDS = {
  "10": ["レベル２氾濫注意報解除", "レベル２氾濫注意報解除"],
  "20": ["レベル２氾濫注意報", "レベル２氾濫注意報（発表）"],
  "21": ["レベル２氾濫注意報", "レベル２氾濫注意報"],
  "30": ["レベル３氾濫警報", "レベル３氾濫警報（発表）"],
  "41": ["レベル４氾濫危険警報", "レベル４氾濫危険警報"],
  "53": ["レベル５氾濫特別警報（氾濫水の予報）", "レベル５氾濫特別警報"],
};
function sample({
  kindCode = "20",
  kindName,
  kindCondition,
  status = "通常",
  infoType = "発表",
  issued = "2026-12-13T08:00:00+09:00",
  transmitted = issued,
  office = "例地方気象台",
  serial = "1",
  areaName = "例川上流部",
  areaCode = "890000000100",
  rivers = [["例川", "8900000001"], ["支例川", "8900000120"]],
  version = "1.1_1",
} = {}) {
  const [name, condition] = KINDS[kindCode] ?? ["不明", "不明"];
  const kind = `<Kind><Name>${kindName ?? name}</Name><Code>${kindCode}</Code><Condition>${kindCondition ?? condition}</Condition></Kind>`;
  const areas = (list) =>
    list.map(([n, c]) => `<Area><Name>${n}</Name><Code>${c}</Code></Area>`).join("");
  return `<Report xmlns="http://xml.kishou.go.jp/jmaxml1/"><Control><Title>指定河川洪水予報</Title><Status>${status}</Status><DateTime>${transmitted}</DateTime><EditorialOffice>${office}</EditorialOffice><PublishingOffice>例川河川事務所 例地方気象台</PublishingOffice></Control>
<Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/"><Title>${areaName}${kindName ?? name}</Title><ReportDateTime>${issued}</ReportDateTime><EventID>${areaCode}</EventID><InfoType>${infoType}</InfoType><Serial>${serial}</Serial><InfoKind>指定河川洪水予報</InfoKind><InfoKindVersion>${version}</InfoKindVersion>
<Headline><Text>${areaName}では、氾濫注意水位に到達</Text>
<Information type="指定河川洪水予報（予報区域）"><Item>${kind}<Areas codeType="指定河川洪水予報（予報区域）">${areas([[areaName, areaCode]])}</Areas></Item></Information>
<Information type="指定河川洪水予報（河川）"><Item>${kind}<Areas codeType="河川">${areas(rivers)}</Areas></Item></Information>
<Information type="指定河川洪水予報（府県予報区等）"><Item>${kind}<Areas codeType="気象情報／府県予報区・細分区域等">${areas([["例岡県", "400000"]])}</Areas></Item></Information>
</Headline></Head><Body/></Report>`;
}
function feed(links, updated = "2026-12-13T08:00:00+09:00") {
  return "<feed>" + links.map((h) =>
    `<entry><title>指定河川洪水予報</title><updated>${updated}</updated><link href="${h}"/></entry>`).join("") + "</feed>";
}
const fetchFrom = (map) => async (resource) => {
  assert.ok(map.has(resource), `unexpected fetch ${resource}`);
  return new Response(map.get(resource));
};

test("parses level/kind/areas from the exact official kind table", () => {
  const read = readRiverFloodBulletin(sample(), source(), now);
  assert.equal(read.ok, true);
  assert.equal(read.data.level, 2);
  assert.equal(read.data.kindStatus, "new");
  assert.deepEqual(read.data.forecastArea, { name: "例川上流部", code: "890000000100" });
  assert.deepEqual(read.data.rivers.map((r) => r.name), ["例川", "支例川"]);
  assert.deepEqual(read.data.prefectures, [{ name: "例岡県", code: "400000" }]);
  assert.equal(read.source.publishedAt, "2026-12-13T08:00:00+09:00");
  const cancel = readRiverFloodBulletin(sample({ kindCode: "10", serial: "4" }), source(), now);
  assert.equal(cancel.data.kindStatus, "level2-cancelled");
  assert.equal(readRiverFloodBulletin(sample({ kindCode: "53" }), source(), now).data.level, 5);
  assert.equal(readRiverFloodBulletin(sample({ kindCode: "53" }), source(), now).data.kindStatus, "floodwater-forecast");
});

test("unknown kind, mismatched name/condition, bad codes, future issue fail closed", () => {
  for (const change of [
    { kindCode: "99" },
    { kindCode: "20", kindName: "レベル３氾濫警報" },
    { kindCode: "20", kindCondition: "レベル２氾濫注意報" },
    { areaCode: "89000000010" },
    { rivers: [["例川", "bad"]] },
    { version: "9.9_9" },
    { infoType: "不明" },
    { issued: "2026-12-13T10:00:00+09:00" },
  ]) {
    assert.equal(readRiverFloodBulletin(sample(change), source(), now).ok, false, JSON.stringify(change));
  }
  assert.equal(readRiverFloodBulletin(sample({ status: "訓練" }), source(), now).data, null);
  assert.equal(readRiverFloodBulletin(sample({ status: "試験" }), source(), now).data, null);
  assert.equal(readRiverFloodBulletin(sample({ status: "不明" }), source(), now).ok, false);
});

test("latest bulletin per forecast area is the current-state candidate", async () => {
  const links = [url("1"), url("2"), url("3")];
  const map = new Map([
    [feedUrl, feed(links)],
    [links[0], sample({ kindCode: "20", serial: "1", issued: "2026-12-13T06:00:00+09:00" })],
    [links[1], sample({ kindCode: "30", serial: "2", issued: "2026-12-13T07:00:00+09:00" })],
    [links[2], sample({ kindCode: "10", serial: "3", issued: "2026-12-13T08:00:00+09:00" })],
  ]);
  const r = await getRiverFloodForecasts({ nowMs: now, fetchFn: fetchFrom(map) });
  assert.equal(r.ok, true);
  assert.equal(r.data.state, "bulletins-in-feed");
  assert.equal(r.data.bulletins.length, 3);
  assert.equal(r.data.currentStates.length, 1);
  assert.equal(r.data.currentStates[0].latest.kindCode, "10");
  assert.equal(r.data.currentStates[0].stale, false);
  assert.equal(r.data.staleOnly, false);
  assert.match(r.data.interpretation, /他河川・流域全体の安全を意味しません/);
  assert.match(r.data.coverage, /水位周知河川/);
  assert.match(r.data.coverage, /対象外/);
});

test("river and areaCode filters; no match is unknown, never an all-clear", async () => {
  const links = [url("1"), url("2")];
  const map = new Map([
    [feedUrl, feed(links)],
    [links[0], sample({ kindCode: "30" })],
    [links[1], sample({
      kindCode: "20", areaName: "別例川", areaCode: "890000000200",
      rivers: [["別例川", "8900000002"]],
    })],
  ]);
  const byRiver = await getRiverFloodForecasts({ nowMs: now, river: "支例川", fetchFn: fetchFrom(map) });
  assert.deepEqual(byRiver.data.currentStates.map((s) => s.forecastArea.code), ["890000000100"]);
  const byCode = await getRiverFloodForecasts({ nowMs: now, areaCode: "890000000200", fetchFn: fetchFrom(map) });
  assert.deepEqual(byCode.data.currentStates.map((s) => s.latest.level), [2]);
  const none = await getRiverFloodForecasts({ nowMs: now, river: "存在しない川", fetchFn: fetchFrom(map) });
  assert.equal(none.data.state, "no-matching-bulletin-in-feed");
  assert.match(none.data.interpretation, /安全.*意味しません/);
  for (const bad of [{ areaCode: "123" }, { river: "  " }, { river: 3 }, { timeoutMs: 0 }]) {
    const r = await getRiverFloodForecasts({ nowMs: now, fetchFn: fetchFrom(map), ...bad });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, "invalid-input");
  }
});

test("no bulletin, training-only, stale-only, and bounded incomplete reads", async () => {
  const empty = await getRiverFloodForecasts({
    nowMs: now,
    fetchFn: async () => new Response(feed([host + "/data/other.xml"])),
  });
  assert.equal(empty.data.state, "no-bulletin-in-feed");
  assert.match(empty.data.interpretation, /氾濫警報なし/);

  const training = await getRiverFloodForecasts({
    nowMs: now,
    fetchFn: fetchFrom(new Map([[feedUrl, feed([url()])], [url(), sample({ status: "訓練" })]])),
  });
  assert.equal(training.data.state, "no-operational-bulletin-inspected");
  assert.equal(training.data.skippedNonOperational, 1);

  const stale = await getRiverFloodForecasts({
    nowMs: now,
    fetchFn: fetchFrom(new Map([
      [feedUrl, feed([url()])],
      [url(), sample({ kindCode: "41", issued: "2026-12-06T08:00:00+09:00" })],
    ])),
  });
  assert.equal(stale.data.currentStates[0].stale, true);
  assert.equal(stale.data.staleOnly, true);
  assert.equal(stale.data.currentStates[0].latest.level, 4);

  const many = Array.from({ length: 33 }, (_, i) => url(String(i)));
  const map = new Map([[feedUrl, feed(many)], ...many.map((l) => [l, sample()])]);
  const bounded = await getRiverFloodForecasts({ nowMs: now, fetchFn: fetchFrom(map) });
  assert.equal(bounded.data.fetched, 32);
  assert.equal(bounded.data.uncheckedEntries, 1);
  assert.equal(bounded.data.incomplete, true);
});

test("malformed VXKO URL and conflicting feed timestamps fail closed", async () => {
  const badHost = await getRiverFloodForecasts({
    nowMs: now,
    fetchFn: async () => new Response(feed([url().replace("www.data.jma.go.jp", "example.org")])),
  });
  assert.equal(badHost.ok, false);
  const link = url();
  const atom = feed([link, link]).replace(
    "</entry><entry><title>指定河川洪水予報</title><updated>2026-12-13T08:00:00+09:00",
    "</entry><entry><title>指定河川洪水予報</title><updated>2026-12-13T08:01:00+09:00");
  const conflict = await getRiverFloodForecasts({
    nowMs: now, fetchFn: async () => new Response(atom),
  });
  assert.equal(conflict.ok, false);
  assert.match(conflict.error.message, /conflicting/);
});

test("transmission time orders same-time reports; serial does not override a correction", async () => {
  const links = [url("1"), url("2")];
  const map = new Map([
    [feedUrl, feed(links)],
    [links[0], sample({ kindCode: "30", serial: "99" })],
    [links[1], sample({ kindCode: "20", infoType: "訂正",
      transmitted: "2026-12-13T08:08:00+09:00", serial: "1" })],
  ]);
  const r = await getRiverFloodForecasts({ nowMs: now, fetchFn: fetchFrom(map) });
  assert.equal(r.data.currentStates[0].latest.infoType, "correction");
  assert.equal(r.data.currentStates[0].latest.level, 2);
  map.set(links[1], sample({ kindCode: "20", infoType: "訂正", serial: "1" }));
  assert.equal((await getRiverFloodForecasts({ nowMs: now, fetchFn: fetchFrom(map) })).ok, false);
  map.set(links[1], sample({ kindCode: "20", office: "別地方気象台" }));
  assert.equal((await getRiverFloodForecasts({ nowMs: now, fetchFn: fetchFrom(map) })).ok, false);
});

test("cancellation is not a warning or an all-clear and never resurrects history", async () => {
  const links = [url("1"), url("2"), url("3")];
  const map = new Map([
    [feedUrl, feed(links)],
    [links[0], sample({ kindCode: "30" })],
    [links[1], sample({ kindCode: "30", infoType: "取消",
      transmitted: "2026-12-13T08:08:00+09:00" })],
    [links[2], sample({ areaCode: "890000000200", areaName: "別例川", rivers: [["別例川", "8900000002"]] })],
  ]);
  const read = () => getRiverFloodForecasts({ nowMs: now, areaCode: "890000000100", fetchFn: fetchFrom(map) });
  const r = await read();
  assert.equal(r.data.state, "cancellation-only");
  assert.equal(r.data.currentStates.length, 0);
  assert.equal(r.data.cancelledAreas[0].infoType, "cancellation");
  const other = await getRiverFloodForecasts({ nowMs: now, areaCode: "890000000200", fetchFn: fetchFrom(map) });
  assert.equal(other.data.currentStates.length, 1);
  assert.equal(other.data.cancelledAreas.length, 0);
  map.set(links[1], sample({ infoType: "訂正", transmitted: "2026-12-13T08:08:00+09:00",
    areaName: "修正川上流", rivers: [["修正川", "8900000001"]] }));
  const filtered = await getRiverFloodForecasts({ nowMs: now, river: "支例川", fetchFn: fetchFrom(map) });
  assert.equal(filtered.data.state, "no-matching-bulletin-in-feed");
  assert.equal(filtered.data.currentStates.length, 0);
});

test("malformed transmission metadata and mismatched series fail closed", () => {
  for (const xml of [
    sample({ transmitted: "invalid" }),
    sample({ office: "" }),
    sample().replace("<EventID>890000000100", "<EventID>890000000200"),
  ]) assert.equal(readRiverFloodBulletin(xml, source(), now).ok, false);
});

// Headline-only cancellation (Q-01 slice 7): official operations
// table admits 取消 for VXKO and the schema makes
// Headline/Information optional; sibling bulletins cancel with a
// headline only. No real VXKO cancellation was found in the current
// feed or sampled archive listings, so this fixture is synthetic and
// the full-headline form above stays accepted too.
function headlineOnlyCancellation({
  issued = "2026-12-13T08:08:00+09:00",
  transmitted = issued,
  areaCode = "890000000100",
  title = "例川上流部レベル３氾濫警報",
  text = "例川上流部レベル３氾濫警報は取り消します",
  infoType = "取消",
  serial = "2",
} = {}) {
  return `<Report xmlns="http://xml.kishou.go.jp/jmaxml1/"><Control><Title>指定河川洪水予報</Title><Status>通常</Status><DateTime>${transmitted}</DateTime><EditorialOffice>例地方気象台</EditorialOffice><PublishingOffice>例川河川事務所 例地方気象台</PublishingOffice></Control>
<Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/"><Title>${title}</Title><ReportDateTime>${issued}</ReportDateTime><EventID>${areaCode}</EventID><InfoType>${infoType}</InfoType>${serial === null ? "" : `<Serial>${serial}</Serial>`}<InfoKind>指定河川洪水予報</InfoKind><InfoKindVersion>1.1_1</InfoKindVersion>
<Headline><Text>${text}</Text></Headline></Head><Body/></Report>`;
}

test("headline-only cancellation is identified by EventID, never an all-clear", async () => {
  const read = readRiverFloodBulletin(headlineOnlyCancellation(), source(), now);
  assert.equal(read.ok, true);
  assert.equal(read.data.infoType, "cancellation");
  assert.equal(read.data.kindDetailsAbsent, true);
  assert.deepEqual(read.data.forecastArea, { code: "890000000100" });
  assert.equal("level" in read.data, false);
  assert.equal(read.data.eventId, "890000000100");

  const links = [url("1"), url("2"), url("3")];
  const map = new Map([
    [feedUrl, feed(links)],
    [links[0], sample({ kindCode: "30" })],
    [links[1], headlineOnlyCancellation()],
    [links[2], sample({ areaCode: "890000000200", areaName: "別例川", rivers: [["別例川", "8900000002"]] })],
  ]);
  const r = await getRiverFloodForecasts({ nowMs: now, fetchFn: fetchFrom(map) });
  assert.equal(r.ok, true);
  assert.equal(r.data.state, "bulletins-in-feed");
  assert.deepEqual(r.data.currentStates.map((s) => s.forecastArea.code), ["890000000200"]);
  assert.equal(r.data.cancelledAreas.length, 1);
  assert.equal(r.data.cancelledAreas[0].kindDetailsAbsent, true);
  assert.match(r.data.interpretation, /見出しのみの取消電文では区域名・レベルは不明/);
  const byRiver = await getRiverFloodForecasts({ nowMs: now, river: "例川上流部", fetchFn: fetchFrom(map) });
  assert.equal(byRiver.data.state, "cancellation-only");
  assert.equal(byRiver.data.currentStates.length, 0);
});

test("compact cancellation is discoverable by a prior structured same-series river alias", async () => {
  const links = [url("1"), url("2"), url("3")];
  const cancel = headlineOnlyCancellation({ title: "例地方の氾濫警報", text: "予報を取り消します" });
  const prior = sample({ rivers: [["支流甲", "8900000001"]] });
  const map = new Map([[feedUrl, feed(links.slice(0, 2))], [links[0], prior], [links[1], cancel]]);
  const run = () => getRiverFloodForecasts({ nowMs: now, river: "支流甲", fetchFn: fetchFrom(map) });
  const matched = await run();
  assert.equal(matched.ok, true);
  assert.equal(matched.data.state, "cancellation-only");
  assert.deepEqual(matched.data.cancelledAreas[0].forecastArea, { code: "890000000100" });
  assert.equal("level" in matched.data.cancelledAreas[0], false);
  assert.equal("rivers" in matched.data.cancelledAreas[0], false);
  assert.deepEqual(matched.data.currentStates, []);

  // Another forecast series must not lend its alias.
  map.set(links[0], sample({ areaCode: "890000000200", rivers: [["支流甲", "8900000002"]] }));
  const unrelated = await run();
  assert.equal(unrelated.ok, true);
  assert.equal(unrelated.data.cancelledAreas.length, 0);

  // Do not reach past an intervening correction whose names changed.
  map.set(feedUrl, feed(links));
  map.set(links[0], prior);
  map.set(links[2], sample({ infoType: "訂正", issued: "2026-12-13T08:06:00+09:00",
    rivers: [["別支流", "8900000003"]] }));
  const renamed = await run();
  assert.equal(renamed.ok, true);
  assert.equal(renamed.data.cancelledAreas.length, 0);
  assert.deepEqual(renamed.data.currentStates, []);

  // A predecessor whose note-1 report clock follows its
  // transmission system clock still lends its alias; ordering
  // is by transmission time.
  map.set(links[2], sample({ issued: "2026-12-13T08:07:00+09:00",
    transmitted: "2026-12-13T08:06:00+09:00", rivers: [["支流甲", "8900000001"]] }));
  const badPrior = await run();
  assert.equal(badPrior.ok, true);
  assert.equal(badPrior.data.cancelledAreas.length, 1);
  assert.deepEqual(badPrior.data.currentStates, []);

  // Tied historical transmissions do not identify the predecessor.
  const fourth = url("4");
  map.set(feedUrl, feed([...links, fourth]));
  map.set(links[2], sample({ issued: "2026-12-13T08:06:00+09:00",
    rivers: [["支流甲", "8900000001"]] }));
  map.set(fourth, sample({ issued: "2026-12-13T08:06:00+09:00",
    rivers: [["別支流", "8900000003"]] }));
  const tiedPrior = await run();
  assert.equal(tiedPrior.ok, true);
  assert.equal(tiedPrior.data.cancelledAreas.length, 0);
  assert.deepEqual(tiedPrior.data.currentStates, []);
});

test("partial or unidentified headline-only cancellation fails closed", () => {
  for (const xml of [
    headlineOnlyCancellation({ areaCode: "89000000010" }),
    headlineOnlyCancellation({ areaCode: "" }),
    headlineOnlyCancellation({ text: "" }),
    headlineOnlyCancellation({ infoType: "発表" }),
    // Some Information blocks but not the full set: ambiguous.
    headlineOnlyCancellation().replace("</Headline>",
      `<Information type="指定河川洪水予報（予報区域）"><Item><Kind><Name>レベル３氾濫警報</Name><Code>30</Code><Condition>レベル３氾濫警報（発表）</Condition></Kind><Areas codeType="指定河川洪水予報（予報区域）"><Area><Name>例川上流部</Name><Code>890000000100</Code></Area></Areas></Item></Information></Headline>`),
  ]) assert.equal(readRiverFloodBulletin(xml, source(), now).ok, false);
});

test("headline-only cancellation requires valid clocks and a positive Serial", () => {
  const timezoneBoundary = readRiverFloodBulletin(headlineOnlyCancellation({
    issued: "2026-12-13T09:00:00+09:00",
    transmitted: "2026-12-13T00:00:00Z",
    serial: "1",
  }), source(), now);
  assert.equal(timezoneBoundary.ok, true);
  assert.equal(timezoneBoundary.data.serial, "1");
  // Note 1 report clock can follow the transmission system clock.
  assert.equal(readRiverFloodBulletin(headlineOnlyCancellation({
    transmitted: "2026-12-13T08:07:59+09:00",
  }), source(), now).ok, true);
  for (const change of [
    { transmitted: "2026-12-13T09:00:01+09:00" },
    { transmitted: "2026-12-13T08:09:00" },
    { transmitted: "2026-02-30T08:09:00+09:00" },
    { serial: null }, { serial: "" }, { serial: "0" }, { serial: "00" },
    { serial: "-1" }, { serial: "1.2" }, { serial: "第2号" },
  ]) {
    const rejected = readRiverFloodBulletin(headlineOnlyCancellation(change), source(), now);
    assert.equal(rejected.ok, false, JSON.stringify(change));
    assert.equal(rejected.error.kind, "parse");
  }
});

test("a future-transmitted compact cancellation cannot replace an inspected active warning", async () => {
  const links = [url("1"), url("2")];
  const map = new Map([
    [feedUrl, feed(links)],
    [links[0], sample({ kindCode: "30" })],
    [links[1], headlineOnlyCancellation({ transmitted: "2026-12-13T09:00:01+09:00" })],
  ]);
  const rejected = await getRiverFloodForecasts({ nowMs: now, fetchFn: fetchFrom(map) });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.kind, "parse");
  assert.match(rejected.error.message, /future transmission/);
  assert.equal("data" in rejected, false);
});

// Q-01 slice 17: ValidDateTime is unused for VXKO (operation table
// row 16). Absent/empty stays accepted; valued, duplicated, or nil
// is unknown, never a silently ignored expiry. Training bulletins
// still read as non-operational.
test("valued ValidDateTime fails closed; empty and training are unchanged", () => {
  const withValid = (v, opts) => sample(opts).replace(
    "<InfoKind>指定河川洪水予報</InfoKind>", v + "<InfoKind>指定河川洪水予報</InfoKind>");
  assert.equal(readRiverFloodBulletin(withValid("<ValidDateTime/>"), source(), now).ok, true);
  for (const v of [
    "<ValidDateTime>2026-12-13T12:00:00+09:00</ValidDateTime>",
    "<ValidDateTime/><ValidDateTime/>",
    '<ValidDateTime schema:nil="true"/>',
  ]) assert.equal(readRiverFloodBulletin(withValid(v), source(), now).ok, false, v);
  const training = readRiverFloodBulletin(
    withValid("<ValidDateTime>2026-12-13T12:00:00+09:00</ValidDateTime>", { status: "訓練" }),
    source(), now);
  assert.equal(training.ok, true);
  assert.equal(training.data, null);
});

// Q-01 slice 18: TargetDTDubious/TargetDuration are unused for
// VXKO (row 16), like ValidDateTime. Empty stays accepted; valued
// or duplicated is unknown. Training still reads non-operational.
test("valued TargetDuration/TargetDTDubious fails closed; empty and training unchanged", () => {
  const withField = (v, opts) => sample(opts).replace(
    "<InfoKind>指定河川洪水予報</InfoKind>", v + "<InfoKind>指定河川洪水予報</InfoKind>");
  assert.equal(readRiverFloodBulletin(
    withField("<TargetDTDubious/><TargetDuration/>"), source(), now).ok, true);
  for (const v of [
    "<TargetDuration>PT3H</TargetDuration>",
    "<TargetDTDubious>頃</TargetDTDubious>",
    "<TargetDuration/><TargetDuration/>",
    '<TargetDTDubious schema:nil="true"/>',
  ]) assert.equal(readRiverFloodBulletin(withField(v), source(), now).ok, false, v);
  const training = readRiverFloodBulletin(
    withField("<TargetDuration>PT3H</TargetDuration>", { status: "訓練" }),
    source(), now);
  assert.equal(training.ok, true);
  assert.equal(training.data, null);
});

// Q-01 slice 20: Control/PublishingOffice (row 16, joint
// publication) is part of the issuing identity like
// EditorialOffice; missing/empty/duplicated is unknown, including
// for cancellations. Training still reads non-operational.
test("missing/duplicated PublishingOffice fails closed; training unchanged", () => {
  const office = "<PublishingOffice>例川河川事務所 例地方気象台</PublishingOffice>";
  const swap = (v, opts) => sample(opts).replace(office, v);
  assert.equal(readRiverFloodBulletin(swap(office), source(), now).ok, true);
  const joint = "例川河川事務所 例地方気象台";
  const alternate = '<alternate:PublishingOffice xmlns:alternate="http://xml.kishou.go.jp/jmaxml1/">' +
    '&#x4F8B;川河川事務所 例地方気象台</alternate:PublishingOffice>';
  const xml = (v) => swap(v).replace(/<Report(?: [^>]+)?>/,
    '<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">');
  const qualified = readRiverFloodBulletin(xml(alternate), source(), now);
  assert.equal(qualified.ok, true);
  assert.equal(qualified.data.publishingOffice, joint);
  assert.equal(readRiverFloodBulletin(xml(office + alternate), source(), now).ok, false);
  assert.equal(readRiverFloodBulletin(xml(alternate.replace("http://xml.kishou.go.jp/jmaxml1/", "urn:foreign")),
    source(), now).ok, false);

  for (const v of [
    "",
    "<PublishingOffice> </PublishingOffice>",
    office + office,
    "<PublishingOffice>例川河川事務所<Child/></PublishingOffice>",
  ]) assert.equal(readRiverFloodBulletin(swap(v), source(), now).ok, false, v);
  assert.equal(readRiverFloodBulletin(
    swap("", { infoType: "取消" }), source(), now).ok, false);
  const training = readRiverFloodBulletin(
    swap("", { status: "訓練" }), source(), now);
  assert.equal(training.ok, true);
  assert.equal(training.data, null);
});

// Q-01 slice 21: EditorialOffice (row 16) gets the same qualified
// single-text check as PublishingOffice; local-office names and a
// correctly qualified alias still pass, training stays skipped.
test("wrong-namespace/duplicated EditorialOffice fails closed; alias and training unchanged", () => {
  const office = sample().match(/<EditorialOffice>[^<]*<\/EditorialOffice>/)[0];
  const name = office.replace(/<\/?EditorialOffice>/g, "");
  const swap = (v, opts) => sample(opts).replace(office, v);
  const alias = '<alternate:EditorialOffice xmlns:alternate="http://xml.kishou.go.jp/jmaxml1/">' +
    name + "</alternate:EditorialOffice>";
  const qualified = readRiverFloodBulletin(swap(alias), source(), now);
  assert.equal(qualified.ok, true);
  assert.equal(qualified.data.editorialOffice, name);
  for (const v of [
    "",
    "<EditorialOffice> </EditorialOffice>",
    office + office,
    office + alias,
    '<alternate:EditorialOffice xmlns:alternate="urn:foreign">' + name + "</alternate:EditorialOffice>",
    '<EditorialOffice type="override">' + name + "</EditorialOffice>",
    "<EditorialOffice>" + name + "<Child/></EditorialOffice>",
  ]) assert.equal(readRiverFloodBulletin(swap(v), source(), now).ok, false, v);
  assert.equal(readRiverFloodBulletin(
    swap("", { infoType: "取消" }), source(), now).ok, false);
  const training = readRiverFloodBulletin(
    swap("", { status: "訓練" }), source(), now);
  assert.equal(training.ok, true);
  assert.equal(training.data, null);
});

// Q-01 slice 22: Control/Head identity slots must sit in their
// official namespaces; a foreign InfoType lookalike (or a Head
// left in jmaxml1 instead of informationBasis1) fails closed,
// a correctly qualified alias passes, training stays skipped.
test("foreign-namespace header slots fail closed; alias and training unchanged", () => {
  const alias = sample({ infoType: "取消" }).replace("<InfoType>取消</InfoType>",
    '<ib:InfoType xmlns:ib="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">取消</ib:InfoType>');
  assert.equal(readRiverFloodBulletin(alias, source(), now).ok, true);
  for (const doc of [
    sample({ infoType: "取消" }).replace("<InfoType>取消</InfoType>",
      '<x:InfoType xmlns:x="urn:foreign">取消</x:InfoType>'),
    sample().replace(
      '<Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">', "<Head>"),
    sample().replace("<Status>通常</Status>",
      '<x:Status xmlns:x="urn:foreign">通常</x:Status>'),
  ]) assert.equal(readRiverFloodBulletin(doc, source(), now).ok, false);
  const training = sample({ status: "訓練", infoType: "取消" })
    .replace("<InfoType>取消</InfoType>",
      '<x:InfoType xmlns:x="urn:foreign">取消</x:InfoType>');
  assert.equal(readRiverFloodBulletin(training, source(), now).data, null);
});

// Q-01 slice 23: a foreign-namespace Body fails closed even
// though the forecast is headline-only; the inherited-jmaxml1
// empty Body and an official body namespace pass, training
// stays skipped.
test("foreign Body fails closed; inherited and official Body pass", () => {
  assert.equal(readRiverFloodBulletin(sample(), source(), now).ok, true);
  const official = sample().replace("<Body/>",
    '<Body xmlns="http://xml.kishou.go.jp/jmaxml1/body/meteorology1/"/>');
  assert.equal(readRiverFloodBulletin(official, source(), now).ok, true);
  const foreign = sample().replace("<Body/>", '<Body xmlns="urn:foreign"/>');
  assert.equal(readRiverFloodBulletin(foreign, source(), now).ok, false);
  const training = sample({ status: "訓練" }).replace(
    "<Body/>", '<Body xmlns="urn:foreign"/>');
  assert.equal(readRiverFloodBulletin(training, source(), now).data, null);
});

// Q-01 slice 24: a foreign-namespace Body child fails closed;
// training stays skipped.
test("foreign Body child fails closed; training unchanged", () => {
  const foreign = sample().replace("<Body/>",
    '<Body><x:Note xmlns:x="urn:foreign"/></Body>');
  assert.equal(readRiverFloodBulletin(foreign, source(), now).ok, false);
  const training = sample({ status: "訓練" }).replace("<Body/>",
    '<Body><x:Note xmlns:x="urn:foreign"/></Body>');
  assert.equal(readRiverFloodBulletin(training, source(), now).data, null);
});

// Q-01 slice 25: a foreign-namespace Headline Information
// lookalike fails closed; training stays skipped.
test("foreign Headline child fails closed; training unchanged", () => {
  const foreign = sample().replace("<Headline>", "<Headline>" +
    '<x:Information xmlns:x="urn:foreign" type="指定河川洪水予報（予報区域）"/>');
  assert.equal(readRiverFloodBulletin(foreign, source(), now).ok, false);
  const training = sample({ status: "訓練" }).replace("<Headline>",
    '<Headline><x:Information xmlns:x="urn:foreign"/>');
  assert.equal(readRiverFloodBulletin(training, source(), now).data, null);
});

// Q-01 slice 26: a foreign-namespace Item nested under a genuine
// Headline Information fails closed; training stays skipped.
test("foreign nested Headline Item fails closed; training unchanged", () => {
  const foreign = sample()
    .replace("<Information type=\"指定河川洪水予報（予報区域）\"><Item>",
      "<Information type=\"指定河川洪水予報（予報区域）\"><x:Item xmlns:x=\"urn:foreign\">")
    .replace("</Item>", "</x:Item>");
  assert.notEqual(foreign, sample());
  assert.equal(readRiverFloodBulletin(foreign, source(), now).ok, false);
  const training = sample({ status: "訓練" })
    .replace("<Information type=\"指定河川洪水予報（予報区域）\"><Item>",
      "<Information type=\"指定河川洪水予報（予報区域）\"><x:Item xmlns:x=\"urn:foreign\">")
    .replace("</Item>", "</x:Item>");
  assert.equal(readRiverFloodBulletin(training, source(), now).data, null);
});

// Q-01 slice 27: a foreign-namespace element nested under a
// genuine Body payload fails closed; training stays skipped.
test("foreign nested Body element fails closed; training unchanged", () => {
  const body = '<Body><Warning><x:Item xmlns:x="urn:foreign"/></Warning></Body>';
  assert.equal(readRiverFloodBulletin(
    sample().replace("<Body/>", body), source(), now).ok, false);
  assert.equal(readRiverFloodBulletin(
    sample({ status: "訓練" }).replace("<Body/>", body), source(), now).data, null);
});

test("a status in another namespace cannot be treated as a drill", () => {
  const original = sample();
  const doc = original.replace(/<Control(\s|>)/, '<Control xmlns:other="urn:example:other"$1')
    .replace("<Status>通常</Status>", "<other:Status>訓練</other:Status>");
  assert.notEqual(doc, original);
  const res = readRiverFloodBulletin(doc, source(), now);
  assert.equal(res.ok, false);
});

// Q-01 slice 76: entry-point validation matches the other core
// getters. A non-function fetchFn is invalid input, not a network
// failure; null fetchFn/nowMs do not silently fall back to the
// global fetch / current time. Omitted and valid values still work.
test("entry validation: bad fetchFn/nowMs rejected before any fetch", async () => {
  let fetched = 0;
  const countingFetch = async () => {
    fetched++;
    return new Response(feed([host + "/data/other.xml"]));
  };
  for (const bad of [
    { fetchFn: "fetch" },
    { fetchFn: null },
    { fetchFn: countingFetch, nowMs: null },
    { fetchFn: countingFetch, nowMs: NaN },
    { fetchFn: countingFetch, nowMs: Infinity },
    { fetchFn: countingFetch, nowMs: { toString: null } },
    { fetchFn: countingFetch, nowMs: Symbol("invalid") },
  ]) {
    const r = await getRiverFloodForecasts(bad);
    assert.equal(r.ok, false, JSON.stringify(Object.keys(bad)));
    assert.equal(r.error.kind, "invalid-input");
  }
  assert.equal(fetched, 0);
  const okRead = await getRiverFloodForecasts({ fetchFn: countingFetch, nowMs: now });
  assert.equal(okRead.ok, true);
  assert.equal(okRead.data.state, "no-bulletin-in-feed");
  assert.equal(fetched, 1);
});

// Q-01 slice 86: future transmission in structured VXKO bulletins.
// Ordering is by transmittedAt, so a structured forecast or
// cancellation stamped ahead of now would become the area's latest
// (superseding or cancelling the inspected state) before it was
// sent. The headline-only cancellation already rejected this; the
// structured forms now do too. The official few-minutes clock
// difference between report and transmission stays accepted.
test("future transmission in structured forecast/cancellation fails closed", () => {
  for (const change of [
    { kindCode: "30", transmitted: "2026-12-13T09:00:01+09:00" },
    { kindCode: "10", infoType: "取消", transmitted: "2026-12-13T09:00:01+09:00" },
    { kindCode: "30", infoType: "訂正", transmitted: "2026-12-13T09:00:01+09:00" },
  ]) {
    const rejected = readRiverFloodBulletin(sample(change), source(), now);
    assert.equal(rejected.ok, false, JSON.stringify(change));
    assert.equal(rejected.error.kind, "parse");
    assert.match(rejected.error.message, /future transmission/);
  }
  // Still passes as before: transmission a few minutes before the
  // report time (note 1 clock difference), and exactly at now.
  for (const change of [
    { kindCode: "30", transmitted: "2026-12-13T07:57:00+09:00" },
    { kindCode: "10", infoType: "取消", transmitted: "2026-12-13T07:57:00+09:00" },
    { kindCode: "30", transmitted: "2026-12-13T09:00:00+09:00" },
  ]) {
    assert.equal(
      readRiverFloodBulletin(sample(change), source(), now).ok, true,
      JSON.stringify(change));
  }
});

test("future-transmitted structured cancellation/forecast cannot replace inspected state", async () => {
  for (const change of [
    { kindCode: "10", infoType: "取消", transmitted: "2026-12-13T09:00:01+09:00" },
    { kindCode: "10", transmitted: "2026-12-13T09:00:01+09:00" },
  ]) {
    const links = [url("1"), url("2")];
    const map = new Map([
      [feedUrl, feed(links)],
      [links[0], sample({ kindCode: "30" })],
      [links[1], sample(change)],
    ]);
    const rejected = await getRiverFloodForecasts({
      nowMs: now, fetchFn: fetchFrom(map),
    });
    assert.equal(rejected.ok, false, JSON.stringify(change));
    assert.equal(rejected.error.kind, "parse");
    assert.match(rejected.error.message, /future transmission/);
    assert.equal("data" in rejected, false);
  }
});

test("live clock admits a bulletin transmitted during fetch, but not after receipt", async (t) => {
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  const link = url("1");
  const transmitted = "2026-12-13T09:00:02+09:00";
  const read = async (options, receipt) => {
    clock = now;
    return getRiverFloodForecasts({
      ...options,
      fetchFn: async (resource) => {
        if (resource === feedUrl) {
          clock = now + 1_000;
          return new Response(feed([link]));
        }
        assert.equal(resource, link);
        await Promise.resolve();
        clock = receipt;
        return new Response(sample({ kindCode: "30", transmitted }));
      },
    });
  };
  const live = await read({}, now + 2_000);
  assert.equal(live.ok, true);
  assert.equal(live.data.currentStates[0].latest.transmittedAt, transmitted);
  for (const result of [
    await read({}, now + 1_999),
    await read({ nowMs: now }, now + 2_000),
  ]) {
    assert.equal(result.ok, false);
    assert.match(result.error.message, /future transmission/);
  }
});


test("Q-09 slice 41: invalid character references fail closed, valid ones decode", () => {
  const headline = "<Headline><Text>例川上流部では、氾濫注意水位に到達</Text>";
  const encoded = readRiverFloodBulletin(
    sample().replace(headline, "<Headline><Text>&#x4f8b;川上流部では、氾濫注意水位に到達</Text>"),
    source(), now,
  );
  assert.equal(encoded.ok, true);
  assert.equal(encoded.data.headlineText, "例川上流部では、氾濫注意水位に到達");
  for (const bad of ["&#0;", "&#xD800;", "&foo;"]) {
    assert.equal(
      readRiverFloodBulletin(
        sample().replace(headline, `<Headline><Text>${bad}では、氾濫注意水位に到達</Text>`),
        source(), now,
      ).ok,
      false, bad,
    );
  }
});

test("area/river names and title carrying controls fail closed", () => {
  for (const change of [
    { areaName: "例川\n上流部" },
    { areaName: "例川\t上流部" },
    { rivers: [["例\n川", "8900000001"]] },
    { rivers: [["例川", "8900000001"], ["支例&#x9;川", "8900000120"]] },
  ]) {
    const res = readRiverFloodBulletin(sample(change), source(), now);
    assert.equal(res.ok, false, JSON.stringify(change));
    assert.equal(res.error.kind, "parse", JSON.stringify(change));
  }
  // Ordinary names as before.
  assert.equal(readRiverFloodBulletin(sample(), source(), now).ok, true);
});

// Q-09 slice 90: office names are single-line; controls fail
// closed, joint space-separated publishing office unchanged.
test("office names carrying controls fail closed", () => {
  assert.equal(readRiverFloodBulletin(sample(), source(), now).ok, true);
  assert.equal(readRiverFloodBulletin(
    sample({ office: "例地方\n気象台" }), source(), now).ok, false);
  assert.equal(readRiverFloodBulletin(
    sample().replace("例川河川事務所 例地方気象台", "例川河川事務所\t例地方気象台"),
    source(), now).ok, false);
});
