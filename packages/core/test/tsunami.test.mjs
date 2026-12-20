import { test } from "node:test";
import assert from "node:assert/strict";
import { getTsunami } from "../dist/index.js";
import { parseTsunamiBulletin } from "../dist/tsunami.js";

// Synthetic bulletins mirroring the official VTSE41/VTSE42 sample
// structure (xml.kishou.go.jp sample set, updated 2026-12-09):
// Control/Status, Head/InfoKind・InfoType・EventID, Body/Tsunami/
// Forecast/Item with Area/Category(Kind,LastKind)/FirstHeight/
// MaxHeight(jmx_eb:TsunamiHeight). Wording is abbreviated; element
// names, kind codes and height expressions follow the samples.

function bulletinXml({
  status = "通常",
  infoType = "発表",
  title = "大津波警報・津波警報・津波注意報・津波予報",
  validDateTime = "",
  items = "",
  eventId = "20261209000000",
} = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">
  <Control>
    <Title>津波警報・注意報・予報a</Title>
    <DateTime>2026-12-09T00:01:00Z</DateTime>
    <Status>${status}</Status>
    <EditorialOffice>気象庁本庁</EditorialOffice>
    <PublishingOffice>気象庁</PublishingOffice>
  </Control>
  <Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">
    <Title>${title}</Title>
    <ReportDateTime>2026-12-09T09:00:00+09:00</ReportDateTime>
    <TargetDateTime>2026-12-09T09:00:00+09:00</TargetDateTime>
    ${validDateTime ? `<ValidDateTime>${validDateTime}</ValidDateTime>` : ""}
    <EventID>${eventId}</EventID>
    <InfoType>${infoType}</InfoType>
    <Serial></Serial>
    <InfoKind>津波警報・注意報・予報</InfoKind>
    <InfoKindVersion>1.0_1</InfoKindVersion>
    <Headline><Text>見出し</Text></Headline>
  </Head>
  <Body xmlns="http://xml.kishou.go.jp/jmaxml1/body/seismology1/">
    ${items ? `<Tsunami><Forecast>${items}</Forecast></Tsunami>` : "<Text>本文</Text>"}
  </Body>
</Report>`;
}

const ACTIVE_ITEMS = `
  <Item>
    <Area><Name>宮城県</Name><Code>220</Code></Area>
    <Category>
      <Kind><Name>大津波警報：発表</Name><Code>53</Code></Kind>
      <LastKind><Name>津波なし</Name><Code>00</Code></LastKind>
    </Category>
    <FirstHeight><Condition>ただちに津波来襲と予測</Condition></FirstHeight>
    <MaxHeight><jmx_eb:TsunamiHeight xmlns:jmx_eb="http://xml.kishou.go.jp/jmaxml1/elementBasis1/" type="津波の高さ" unit="m" condition="不明" description="巨大">NaN</jmx_eb:TsunamiHeight></MaxHeight>
  </Item>
  <Item>
    <Area><Name>岩手県</Name><Code>210</Code></Area>
    <Category>
      <Kind><Name>津波警報</Name><Code>51</Code></Kind>
      <LastKind><Name>津波注意報</Name><Code>62</Code></LastKind>
    </Category>
    <FirstHeight><ArrivalTime>2026-12-09T09:30:00+09:00</ArrivalTime></FirstHeight>
    <MaxHeight><jmx_eb:TsunamiHeight xmlns:jmx_eb="http://xml.kishou.go.jp/jmaxml1/elementBasis1/" type="津波の高さ" unit="m" description="３ｍ">3</jmx_eb:TsunamiHeight></MaxHeight>
  </Item>
  <Item>
    <Area><Name>青森県太平洋沿岸</Name><Code>201</Code></Area>
    <Category>
      <Kind><Name>津波予報（若干の海面変動）</Name><Code>71</Code></Kind>
      <LastKind><Name>津波なし</Name><Code>00</Code></LastKind>
    </Category>
    <MaxHeight><jmx_eb:TsunamiHeight xmlns:jmx_eb="http://xml.kishou.go.jp/jmaxml1/elementBasis1/" type="津波の高さ" unit="m" description="０．２ｍ未満">0.2</jmx_eb:TsunamiHeight></MaxHeight>
  </Item>`;

function feedXml(entries) {
  const items = entries
    .map(
      (e) => `<entry><title>${e.title}</title><updated>${e.updated}</updated>` +
        `<link href="${e.link}"/></entry>`,
    )
    .join("");
  return `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${items}</feed>`;
}

const FEED_URL = "https://example.invalid/feed/eqvol_l.xml";
const BULLETIN_URL =
  "https://example.invalid/data/20261209000100_0_VTSE41_010000.xml";

function fetchFor(feed, bulletins) {
  return async (url) => {
    const body = url === FEED_URL ? feed : bulletins[url];
    if (body === undefined) return new Response("not found", { status: 404 });
    return new Response(body, { status: 200 });
  };
}

test("parseTsunamiBulletin: grades, qualitative height kept non-numeric", () => {
  const res = parseTsunamiBulletin(
    bulletinXml({ items: ACTIVE_ITEMS }),
    BULLETIN_URL,
  );
  assert.equal(res.ok, true);
  assert.equal(res.data.status, "通常");
  assert.deepEqual(res.data.eventIds, ["20261209000000"]);
  const [miyagi, iwate, aomori] = res.data.items;
  assert.equal(miyagi.grade, "major-warning");
  assert.equal(miyagi.kindName, "大津波警報：発表");
  assert.equal(miyagi.maxHeight.description, "巨大");
  assert.equal(miyagi.maxHeight.condition, "不明");
  assert.equal(miyagi.maxHeight.valueMeters, undefined);
  assert.equal(miyagi.firstHeight.condition, "ただちに津波来襲と予測");
  assert.equal(miyagi.firstHeight.arrivalTime, undefined);
  assert.equal(iwate.grade, "warning");
  assert.equal(iwate.lastKindName, "津波注意報");
  assert.equal(iwate.maxHeight.valueMeters, 3);
  assert.equal(iwate.maxHeight.description, "３ｍ");
  assert.equal(iwate.firstHeight.arrivalTime, "2026-12-09T09:30:00+09:00");
  assert.equal(aomori.grade, "forecast");
  assert.equal(res.source.publishedAt, "2026-12-09T09:00:00+09:00");
});

test("parseTsunamiBulletin preserves the unread identity on a repeated BOM", () => {
  const xml = bulletinXml({ items: ACTIVE_ITEMS });
  const plain = parseTsunamiBulletin(xml, BULLETIN_URL);
  assert.equal(plain.ok, true);
  const oneBom = parseTsunamiBulletin("\ufeff" + xml, BULLETIN_URL);
  assert.equal(oneBom.ok, true);
  assert.deepEqual(oneBom.data, plain.data);
  const twoBoms = parseTsunamiBulletin("\ufeff\ufeff" + xml, BULLETIN_URL);
  assert.equal(twoBoms.ok, false);
  assert.equal(twoBoms.error.code, "tsunami-identity-unverified");
});

test("parseTsunamiBulletin: VTSE42 cities are exposed when present", () => {
  const items = `
  <Item>
    <Area><Name>茨城県</Name><Code>300</Code>
      <City><Name>日立市</Name><Code>0820200</Code></City>
      <City><Name>ひたちなか市</Name><Code>0822100</Code></City>
    </Area>
    <Category>
      <Kind><Name>津波注意報</Name><Code>62</Code></Kind>
      <LastKind><Name>津波なし</Name><Code>00</Code></LastKind>
    </Category>
  </Item>`;
  const res = parseTsunamiBulletin(bulletinXml({ items }), BULLETIN_URL);
  assert.equal(res.ok, true);
  assert.equal(res.data.items[0].grade, "advisory");
  assert.deepEqual(res.data.items[0].cities, [
    { name: "日立市", code: "0820200" },
    { name: "ひたちなか市", code: "0822100" },
  ]);
});

test("parseTsunamiBulletin: cancellation parses as cancelled, not cleared", () => {
  const res = parseTsunamiBulletin(
    bulletinXml({ infoType: "取消", title: "津波注意報・津波予報" }),
    BULLETIN_URL,
  );
  assert.equal(res.ok, true);
  assert.equal(res.data.infoType, "取消");
  assert.deepEqual(res.data.items, []);
});

test("parseTsunamiBulletin fails closed on wrong type / empty / broken item", () => {
  const wrong = bulletinXml({ items: ACTIVE_ITEMS }).replace(
    "<InfoKind>津波警報・注意報・予報</InfoKind>",
    "<InfoKind>地震情報</InfoKind>",
  );
  assert.equal(parseTsunamiBulletin(wrong, BULLETIN_URL).ok, false);
  // Non-cancellation with no forecast items must not read as all-clear.
  assert.equal(parseTsunamiBulletin(bulletinXml({}), BULLETIN_URL).ok, false);
  const broken = bulletinXml({
    items: `<Item><Area><Code>220</Code></Area><Category>
      <Kind><Name>津波警報</Name><Code>51</Code></Kind></Category></Item>`,
  });
  assert.equal(parseTsunamiBulletin(broken, BULLETIN_URL).ok, false);
  assert.equal(parseTsunamiBulletin("<garbage/>", BULLETIN_URL).ok, false);
});

test("getTsunami: active state from newest operational bulletin", async () => {
  const feed = feedXml([
    { title: "津波警報・注意報・予報", updated: "2026-12-09T00:01:00Z", link: BULLETIN_URL },
    { title: "震源・震度情報", updated: "2026-12-09T00:02:00Z", link: "https://example.invalid/data/20261209000200_0_VXSE53_010000.xml" },
  ]);
  const res = await getTsunami({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(feed, { [BULLETIN_URL]: bulletinXml({ items: ACTIVE_ITEMS }) }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.state, "active");
  assert.equal(res.data.bulletin.items.length, 3);
  assert.equal(res.data.skippedNonOperational, 0);
});

test("getTsunami: no bulletin in feed is not an all-clear state", async () => {
  const feed = feedXml([
    { title: "震源・震度情報", updated: "2026-12-09T00:02:00Z", link: "https://example.invalid/data/20261209000200_0_VXSE53_010000.xml" },
  ]);
  const res = await getTsunami({ feedUrl: FEED_URL, fetchFn: fetchFor(feed, {}) });
  assert.equal(res.ok, true);
  assert.equal(res.data.state, "no-bulletin-in-feed");
  assert.equal(res.data.bulletin, undefined);
  assert.equal(res.data.feedCoverage.entriesChecked, 1);
});

test("getTsunami: training bulletins are skipped, never presented", async () => {
  const trainingUrl =
    "https://example.invalid/data/20261209000500_0_VTSE41_010000.xml";
  const feed = feedXml([
    { title: "津波警報・注意報・予報", updated: "2026-12-09T00:05:00Z", link: trainingUrl },
    { title: "津波警報・注意報・予報", updated: "2026-12-09T00:01:00Z", link: BULLETIN_URL },
  ]);
  const res = await getTsunami({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(feed, {
      [trainingUrl]: bulletinXml({ status: "訓練", items: ACTIVE_ITEMS }),
      [BULLETIN_URL]: bulletinXml({
        title: "津波予報",
        validDateTime: "2999-01-01T00:00:00+09:00",
        items: `<Item><Area><Name>宮城県</Name><Code>220</Code></Area>
          <Category><Kind><Name>津波予報（若干の海面変動）</Name><Code>72</Code></Kind>
          <LastKind><Name>津波注意報</Name><Code>62</Code></LastKind></Category></Item>`,
      }),
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.state, "forecast-only");
  assert.equal(res.data.skippedNonOperational, 1);
  assert.equal(res.data.expired, false);
});

test("getTsunami: expired forecast-only bulletin is flagged", async () => {
  const feed = feedXml([
    { title: "津波予報", updated: "2026-12-09T00:01:00Z", link: BULLETIN_URL },
  ]);
  const res = await getTsunami({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(feed, {
      [BULLETIN_URL]: bulletinXml({
        title: "津波予報",
        validDateTime: "2020-01-01T00:00:00+09:00",
        items: `<Item><Area><Name>宮城県</Name><Code>220</Code></Area>
          <Category><Kind><Name>津波予報（若干の海面変動）</Name><Code>72</Code></Kind>
          <LastKind><Name>津波注意報</Name><Code>62</Code></LastKind></Category></Item>`,
      }),
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.state, "forecast-only");
  assert.equal(res.data.expired, true);
});

test("getTsunami: area filter matches named area, unknown area errors", async () => {
  const feed = feedXml([
    { title: "津波警報・注意報・予報", updated: "2026-12-09T00:01:00Z", link: BULLETIN_URL },
  ]);
  const fetchFn = fetchFor(feed, {
    [BULLETIN_URL]: bulletinXml({ items: ACTIVE_ITEMS }),
  });
  const hit = await getTsunami({ feedUrl: FEED_URL, fetchFn, area: "宮城" });
  assert.equal(hit.ok, true);
  assert.equal(hit.data.bulletin.items.length, 1);
  assert.deepEqual(hit.data.areaFilter.matchedAreas, [
    { name: "宮城県", code: "220" },
  ]);
  const miss = await getTsunami({ feedUrl: FEED_URL, fetchFn, area: "神奈川県" });
  assert.equal(miss.ok, false);
  assert.equal(miss.error.code, "unknown-tsunami-area");
});

test("getTsunami: cross-origin bulletin link is refused", async () => {
  const feed = feedXml([
    { title: "津波警報・注意報・予報", updated: "2026-12-09T00:01:00Z", link: "https://evil.invalid/data/20261209000100_0_VTSE41_010000.xml" },
  ]);
  const res = await getTsunami({ feedUrl: FEED_URL, fetchFn: fetchFor(feed, {}) });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "bulletin-link-origin");
});

test("getTsunami validates options fail-closed", async () => {
  assert.equal((await getTsunami(null)).ok, false);
  assert.equal((await getTsunami({ area: "  " })).ok, false);
  assert.equal((await getTsunami({ feedUrl: "ftp://x" })).ok, false);
});

// ---- PR #12 review fixes ----

const mkItem = (name, code, kindName, kindCode, extra = "") => `
  <Item>
    <Area><Name>${name}</Name><Code>${code}</Code></Area>
    <Category><Kind><Name>${kindName}</Name>${
      kindCode === null ? "" : `<Code>${kindCode}</Code>`
    }</Kind></Category>
    ${extra}
  </Item>`;
const heightItem = (attrs, value) =>
  mkItem("宮城県", "220", "津波警報", "51",
    `<MaxHeight><jmx_eb:TsunamiHeight xmlns:jmx_eb="http://xml.kishou.go.jp/jmaxml1/elementBasis1/" type="津波の高さ" ${attrs}>${value}</jmx_eb:TsunamiHeight></MaxHeight>`);

test("grade: kind code/name mismatch or unknown code is unknown, never cleared", async () => {
  // Code 50 （警報解除） + name 大津波警報 must not read as cleared.
  const mismatch = parseTsunamiBulletin(
    bulletinXml({ items: mkItem("宮城県", "220", "大津波警報", "50") }),
    BULLETIN_URL,
  );
  assert.equal(mismatch.ok, true);
  assert.equal(mismatch.data.items[0].grade, "unknown");
  // Unknown code + known name, and missing code + known name: unknown.
  for (const [name, code] of [["津波警報", "99"], ["津波警報", null]]) {
    const res = parseTsunamiBulletin(
      bulletinXml({ items: mkItem("宮城県", "220", name, code) }),
      BULLETIN_URL,
    );
    assert.equal(res.data.items[0].grade, "unknown", `${name}/${code}`);
  }
  // State derivation: forecast + unknown is unknown, not forecast-only;
  // cleared + unknown is unknown; active + unknown stays active with
  // hasUnknownGrade and gradeCounts explicit.
  const feed = feedXml([
    { title: "津波警報・注意報・予報", updated: "2026-12-09T00:01:00Z", link: BULLETIN_URL },
  ]);
  const run = (items) =>
    getTsunami({ feedUrl: FEED_URL, fetchFn: fetchFor(feed, {
      [BULLETIN_URL]: bulletinXml({ items }),
    }) });
  const forecastUnknown = await run(
    mkItem("青森県太平洋沿岸", "201", "津波予報（若干の海面変動）", "71") +
    mkItem("宮城県", "220", "大津波警報", "50"),
  );
  assert.equal(forecastUnknown.data.state, "unknown");
  assert.equal(forecastUnknown.data.hasUnknownGrade, true);
  const clearedUnknown = await run(
    mkItem("岩手県", "210", "警報解除", "50") +
    mkItem("宮城県", "220", "津波警報", "99"),
  );
  assert.equal(clearedUnknown.data.state, "unknown");
  const activeUnknown = await run(
    mkItem("宮城県", "220", "大津波警報", "52") +
    mkItem("岩手県", "210", "津波警報", "99"),
  );
  assert.equal(activeUnknown.data.state, "active");
  assert.equal(activeUnknown.data.hasUnknownGrade, true);
  assert.deepEqual(activeUnknown.data.gradeCounts, {
    "major-warning": 1, unknown: 1,
  });
});

test("candidate ordering: invalid updated falls back to filename time, old cleared cannot hide new major warning", async () => {
  const oldUrl = "https://example.invalid/data/20261209000000_0_VTSE41_010000.xml";
  const newUrl = "https://example.invalid/data/20261209010000_0_VTSE41_010000.xml";
  const feed = feedXml([
    { title: "津波警報・注意報・予報", updated: "2026-12-09T00:00:00Z", link: oldUrl },
    { title: "津波警報・注意報・予報", updated: "not-a-date", link: newUrl },
  ]);
  const res = await getTsunami({ feedUrl: FEED_URL, fetchFn: fetchFor(feed, {
    [oldUrl]: bulletinXml({ items: mkItem("宮城県", "220", "警報解除", "50") }),
    [newUrl]: bulletinXml({ items: mkItem("宮城県", "220", "大津波警報", "52") }),
  }) });
  assert.equal(res.ok, true);
  assert.equal(res.data.state, "active");
  assert.equal(res.data.bulletin.items[0].grade, "major-warning");
  // Neither updated nor a filename timestamp: parse error, not a guess.
  const badFeed = feedXml([
    { title: "津波警報・注意報・予報", updated: "", link: "https://example.invalid/data/x_VTSE41_010000.xml" },
  ]);
  const bad = await getTsunami({ feedUrl: FEED_URL, fetchFn: fetchFor(badFeed, {}) });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, "tsunami-entry-time");
  // A VTSE entry without a title is not silently dropped.
  const noTitle = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">` +
    `<entry><updated>2026-12-09T00:01:00Z</updated><link href="${BULLETIN_URL}"/></entry></feed>`;
  const dropped = await getTsunami({ feedUrl: FEED_URL, fetchFn: fetchFor(noTitle, {}) });
  assert.equal(dropped.ok, false);
  assert.equal(dropped.error.kind, "parse");
  // A tsunami-titled entry whose link is not VTSE41/42 is an error.
  const wrongLink = feedXml([
    { title: "津波警報・注意報・予報", updated: "2026-12-09T00:01:00Z",
      link: "https://example.invalid/data/20261209000100_0_VXSE53_010000.xml" },
  ]);
  const wrong = await getTsunami({ feedUrl: FEED_URL, fetchFn: fetchFor(wrongLink, {}) });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error.code, "tsunami-entry-link");
});

test("bulletin strictness: InfoType/InfoKindVersion whitelist, dates must parse", () => {
  const bad = (xml) => parseTsunamiBulletin(xml, BULLETIN_URL).ok;
  const base = bulletinXml({ items: ACTIVE_ITEMS });
  assert.equal(bad(base.replace("<InfoType>発表</InfoType>", "<InfoType>速報</InfoType>")), false);
  assert.equal(bad(base.replace("<InfoKindVersion>1.0_1</InfoKindVersion>", "<InfoKindVersion>9.9_9</InfoKindVersion>")), false);
  assert.equal(bad(base.replace("<InfoKindVersion>1.0_1</InfoKindVersion>", "")), false);
  assert.equal(bad(base.replace("2026-12-09T09:00:00+09:00</ReportDateTime>", "garbage</ReportDateTime>")), false);
  assert.equal(bad(bulletinXml({ items: ACTIVE_ITEMS, validDateTime: "garbage" })), false);
  // Q-01 slice 13: identity/clock fields are plain scalars. A
  // value embedded in an element with attributes or child
  // elements is not a trustworthy status, issuance state, or
  // clock; a present-but-non-scalar optional clock is corrupt,
  // not "no expiry/target". An empty optional clock stays absent.
  for (const xml of [
    base.replace("<Status>通常</Status>", "<Status>通常<Child/></Status>"),
    base.replace("<Status>通常</Status>", '<Status x="1">通常</Status>'),
    base.replace("<InfoType>発表</InfoType>", "<InfoType>発表<Child/></InfoType>"),
    base.replace("<InfoKind>津波警報・注意報・予報</InfoKind>",
      "<InfoKind>津波警報・注意報・予報<Child/></InfoKind>"),
    base.replace("<InfoKindVersion>1.0_1</InfoKindVersion>",
      '<InfoKindVersion x="1">1.0_1</InfoKindVersion>'),
    base.replace("2026-12-09T09:00:00+09:00</ReportDateTime>",
      "2026-12-09T09:00:00+09:00<Child/></ReportDateTime>"),
    base.replace("<TargetDateTime>2026-12-09T09:00:00+09:00</TargetDateTime>",
      "<TargetDateTime><Child/></TargetDateTime>"),
    bulletinXml({ items: ACTIVE_ITEMS, validDateTime: "<Child/>" }),
    bulletinXml({ items: ACTIVE_ITEMS,
      validDateTime: "2026-12-09T12:00:00+09:00<Child/>" }),
  ]) {
    assert.equal(bad(xml), false, xml);
  }
  assert.equal(bad(base.replace(
    "<TargetDateTime>2026-12-09T09:00:00+09:00</TargetDateTime>",
    "<TargetDateTime></TargetDateTime>")), true);
  // City without a name and duplicate areas are parse errors.
  const cityNoName = mkItem("茨城県", "300", "津波警報", "51").replace(
    "<Code>300</Code></Area>", "<Code>300</Code><City><Code>0820200</Code></City></Area>");
  assert.equal(bad(bulletinXml({ items: cityNoName })), false);
  const dup = mkItem("宮城県", "220", "津波警報", "51") +
    mkItem("宮城県", "220", "津波注意報", "62");
  assert.equal(bad(bulletinXml({ items: dup })), false);
});

test("height: the same raw 10 preserves distinct official wording or no description", () => {
  for (const description of ["１０ｍ", "１０ｍ超", undefined]) {
    const attrs = 'unit="m"' + (description ? ` description="${description}"` : "");
    const result = parseTsunamiBulletin(
      bulletinXml({ items: heightItem(attrs, "10") }), BULLETIN_URL,
    );
    assert.equal(result.ok, true);
    const height = result.data.items[0].maxHeight;
    assert.equal(height.valueMeters, 10);
    assert.equal(height.description, description);
  }
});

test("height: numeric value only for unit=m, finite, non-negative, non-qualitative", () => {
  const value = (attrs, v) =>
    parseTsunamiBulletin(bulletinXml({ items: heightItem(attrs, v) }), BULLETIN_URL)
      .data.items[0].maxHeight.valueMeters;
  assert.equal(value('unit="m" description="３ｍ"', "3"), 3);
  assert.equal(value('unit="m" condition="不明" description="３ｍ"', "3"), undefined);
  assert.equal(value('unit="m" description="巨大"', "10"), undefined);
  assert.equal(value('unit="m" description="高い"', "5"), undefined);
  assert.equal(value('unit="cm" description="３００ｃｍ"', "300"), undefined);
  assert.equal(value('description="３ｍ"', "3"), undefined);
  assert.equal(value('unit="m" description="３ｍ"', "-1"), undefined);
  assert.equal(value('unit="m" description="３ｍ"', "Infinity"), undefined);
});

test("area semantics: exact/prefix name, exact code, ambiguous, cancelled/no-bulletin unresolved, filteredState", async () => {
  const feed = feedXml([
    { title: "津波警報・注意報・予報", updated: "2026-12-09T00:01:00Z", link: BULLETIN_URL },
  ]);
  const fetchFn = fetchFor(feed, {
    [BULLETIN_URL]: bulletinXml({ items: ACTIVE_ITEMS }),
  });
  const byCode = await getTsunami({ feedUrl: FEED_URL, fetchFn, area: "220" });
  assert.equal(byCode.ok, true);
  assert.equal(byCode.data.state, "active");
  assert.equal(byCode.data.globalState, "active");
  assert.equal(byCode.data.filteredState, "active");
  // Code prefix no longer matches.
  const codePrefix = await getTsunami({ feedUrl: FEED_URL, fetchFn, area: "22" });
  assert.equal(codePrefix.ok, false);
  assert.equal(codePrefix.error.code, "unknown-tsunami-area");
  // Filtering to the forecast area: global state stays active.
  const forecast = await getTsunami({ feedUrl: FEED_URL, fetchFn, area: "青森県太平洋沿岸" });
  assert.equal(forecast.data.state, "active");
  assert.equal(forecast.data.filteredState, "forecast-only");
  assert.deepEqual(forecast.data.gradeCounts, {
    "major-warning": 1, warning: 1, forecast: 1,
  });
  // Prefix matching several areas is ambiguous and lists candidates.
  const chibaFeed = fetchFor(feed, {
    [BULLETIN_URL]: bulletinXml({ items:
      mkItem("千葉県九十九里・外房", "310", "津波警報", "51") +
      mkItem("千葉県内房", "320", "津波注意報", "62") }),
  });
  const ambiguous = await getTsunami({ feedUrl: FEED_URL, fetchFn: chibaFeed, area: "千葉県" });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, "ambiguous-tsunami-area");
  assert.match(ambiguous.error.message, /千葉県九十九里・外房/);
  assert.match(ambiguous.error.message, /千葉県内房/);
  // Cancelled + area: cancellation is returned, area unresolved.
  const cancelled = await getTsunami({
    feedUrl: FEED_URL, area: "宮城県",
    fetchFn: fetchFor(feed, {
      [BULLETIN_URL]: bulletinXml({ infoType: "取消", items: "" }),
    }),
  });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.data.state, "cancelled");
  assert.equal(cancelled.data.filteredState, "unknown");
  assert.equal(cancelled.data.areaFilter.unresolved, true);
  // No bulletin + area: state returned, area unresolved (not all-clear).
  const none = await getTsunami({
    feedUrl: FEED_URL, area: "宮城県",
    fetchFn: fetchFor(feedXml([
      { title: "震源・震度に関する情報", updated: "2026-12-09T00:01:00Z",
        link: "https://example.invalid/data/20261209000100_0_VXSE53_010000.xml" },
    ]), {}),
  });
  assert.equal(none.ok, true);
  assert.equal(none.data.state, "no-bulletin-in-feed");
  assert.equal(none.data.areaFilter.unresolved, true);
});

test("freshness/coverage/userinfo: stale flag, epoch-sorted coverage, userinfo rejected", async () => {
  const staleUrl =
    "https://example.invalid/data/20261201020100_0_VTSE41_010000.xml";
  const feed = feedXml([
    { title: "津波警報・注意報・予報", updated: "2026-12-01T00:01:00Z", link: staleUrl },
    { title: "震源・震度に関する情報", updated: "2026-12-09T10:00:00+09:00",
      link: "https://example.invalid/data/20261209010000_0_VXSE53_010000.xml" },
    { title: "震源・震度に関する情報", updated: "2026-12-08T20:00:00Z",
      link: "https://example.invalid/data/20261208200000_0_VXSE53_010000.xml" },
  ]);
  const staleXml = bulletinXml({ items: ACTIVE_ITEMS }).replace(
    "2026-12-09T09:00:00+09:00</ReportDateTime>",
    "2026-12-01T09:00:00+09:00</ReportDateTime>");
  const res = await getTsunami({ feedUrl: FEED_URL, fetchFn: fetchFor(feed, {
    [staleUrl]: staleXml,
  }) });
  assert.equal(res.ok, true);
  assert.equal(res.data.stale, true);
  // 10:00+09:00 = 01:00Z is newest; the Dec 1 tsunami entry is oldest.
  assert.equal(res.data.feedCoverage.newestEntryUpdated, "2026-12-09T10:00:00+09:00");
  assert.equal(res.data.feedCoverage.oldestEntryUpdated, "2026-12-01T00:01:00Z");
  const userinfo = await getTsunami({
    feedUrl: "https://user:pass@example.invalid/feed/eqvol_l.xml",
    fetchFn: fetchFor(feed, {}),
  });
  assert.equal(userinfo.ok, false);
  assert.equal(userinfo.error.kind, "invalid-input");
  assert.doesNotMatch(userinfo.error.message, /pass/);
  const linkUserinfo = await getTsunami({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(feedXml([
      { title: "津波警報・注意報・予報", updated: "2026-12-09T00:01:00Z",
        link: "https://user@example.invalid/data/20261209000100_0_VTSE41_010000.xml" },
    ]), {}),
  });
  assert.equal(linkUserinfo.ok, false);
});

test("non-well-formed tsunami bulletin/feed never reads as cleared (Q-01)", async () => {
  const cleared = bulletinXml({ items: mkItem("岩手県", "210", "警報解除", "50") });
  assert.equal(parseTsunamiBulletin(cleared, BULLETIN_URL).ok, true);
  for (const malformed of [
    // Truncated tail may hold areas still under warning.
    cleared.replace("</Report>", ""),
    cleared.replace("</Body>", "</Wrong>"),
    // Entity expansion must never rewrite a Kind name/code.
    cleared.replace("<Report", '<!DOCTYPE Report [<!ENTITY x "警報解除">]><Report'),
  ]) {
    const result = parseTsunamiBulletin(malformed, BULLETIN_URL);
    assert.equal(result.ok, false);
    assert.equal(result.error.kind, "parse");
  }
  // End to end: a feed truncated after an old cleared entry must not
  // present that entry's bulletin as the current (cleared) state.
  const feed = feedXml([
    { title: "津波警報・注意報・予報", updated: "2026-12-09T00:01:00Z", link: BULLETIN_URL },
  ]).replace("</feed>", "");
  const res = await getTsunami({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(feed, { [BULLETIN_URL]: cleared }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "parse");
});

test("old cleared and cancelled bulletins are stale despite distinct issuance and transmission clocks", async () => {
  const oldBulletin = bulletinXml({
    items: mkItem("岩手県", "210", "警報解除", "50"),
  }).replace(
    "2026-12-09T09:00:00+09:00</ReportDateTime>",
    "2026-12-01T09:00:00+09:00</ReportDateTime>");
  // An old 解除/取消 bulletin is returned, but flagged
  // stale like an old active one: it does not prove the coast is
  // clear now if the feed is delayed or stopped.
  const oldUrl =
    "https://example.invalid/data/20261201020100_0_VTSE41_010000.xml";
  const oldFeed = feedXml([
    { title: "津波警報・注意報・予報", updated: "2026-12-01T02:01:00Z", link: oldUrl },
  ]);
  const oldCleared = await getTsunami({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(oldFeed, { [oldUrl]: oldBulletin }),
  });
  assert.equal(oldCleared.ok, true);
  assert.equal(oldCleared.data.state, "cleared");
  assert.equal(oldCleared.data.stale, true);
  const oldCancelled = await getTsunami({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(oldFeed, {
      [oldUrl]: bulletinXml({ infoType: "取消", items: "" }).replace(
        "2026-12-09T09:00:00+09:00</ReportDateTime>",
        "2026-12-01T09:00:00+09:00</ReportDateTime>"),
    }),
  });
  assert.equal(oldCancelled.ok, true);
  assert.equal(oldCancelled.data.state, "cancelled");
  assert.equal(oldCancelled.data.stale, true);
});

// ---- B3: same-time bulletin conflict ----

const sameTimeUrl = (n) =>
  `https://example.invalid/data/20261209000100_${n}_VTSE41_010000.xml`;
const SAME_UPDATED = "2026-12-09T00:01:00Z";
const sameTimeFeed = (urls) =>
  feedXml(urls.map((link) => ({
    title: "津波警報・注意報・予報", updated: SAME_UPDATED, link,
  })));

test("B3: same-time warning vs cleared/cancelled is unknown, any order or file name", async () => {
  const warning = bulletinXml({ items: mkItem("宮城県", "220", "大津波警報", "52") });
  const cleared = bulletinXml({ items: mkItem("宮城県", "220", "警報解除", "50") });
  const cancelled = bulletinXml({ infoType: "取消", items: "" });
  for (const other of [cleared, cancelled]) {
    // Both feed orders and both file-name assignments: the outcome
    // must never be whichever bulletin sorting would pick first.
    for (const [first, second] of [[warning, other], [other, warning]]) {
      for (const swapNames of [false, true]) {
        const urlA = sameTimeUrl(swapNames ? 1 : 0);
        const urlB = sameTimeUrl(swapNames ? 0 : 1);
        const res = await getTsunami({
          feedUrl: FEED_URL,
          fetchFn: fetchFor(sameTimeFeed([urlA, urlB]), {
            [urlA]: first, [urlB]: second,
          }),
        });
        assert.equal(res.ok, false);
        assert.equal(res.error.code, "tsunami-same-time-conflict");
      }
    }
  }
});

test("B3: official operation has no 訂正/Serial; EventID is 14-digit", async () => {
  const item = mkItem("宮城県", "220", "津波警報", "51");
  // 訂正 is outside the official operation table for VTSE41/42
  // (発表/取消 only, no correction ordering): unknown, never a
  // preferred correction -- alone or beside a same-time 発表.
  const corrected = bulletinXml({ infoType: "訂正", items: item });
  const alone = parseTsunamiBulletin(corrected, BULLETIN_URL);
  assert.equal(alone.ok, false);
  assert.match(alone.error.message, /InfoType is not 発表\/取消/);
  const warning = bulletinXml({ items: item });
  for (const [first, second] of [[warning, corrected], [corrected, warning]]) {
    const res = await getTsunami({
      feedUrl: FEED_URL,
      fetchFn: fetchFor(sameTimeFeed([sameTimeUrl(0), sameTimeUrl(1)]), {
        [sameTimeUrl(0)]: first, [sameTimeUrl(1)]: second,
      }),
    });
    assert.equal(res.ok, false);
  }
  // Serial is unused for this bulletin: a value cannot order it.
  const withSerial = warning.replace(
    "<Serial></Serial>", "<Serial>2</Serial>");
  const serialRes = parseTsunamiBulletin(withSerial, BULLETIN_URL);
  assert.equal(serialRes.ok, false);
  assert.match(serialRes.error.message, /carries a Serial/);
  // EventID: one or more distinct 14-digit 地震識別番号.
  const multi = parseTsunamiBulletin(
    bulletinXml({ items: item, eventId: "20261209000000 20261209010000" }),
    BULLETIN_URL);
  assert.equal(multi.ok, true);
  assert.deepEqual(multi.data.eventIds,
    ["20261209000000", "20261209010000"]);
  for (const eventId of ["", "202612090001", "2026120900000a",
      "20261209000000 20261209000000"]) {
    const res = parseTsunamiBulletin(
      bulletinXml({ items: item, eventId }), BULLETIN_URL);
    assert.equal(res.ok, false, `EventID ${JSON.stringify(eventId)}`);
    assert.match(res.error.message, /14-digit/);
  }
});

test("B3: synthetic training/test metadata cannot mask an operational warning", async () => {
  const items = mkItem("宮城県", "220", "津波警報", "51");
  const warning = bulletinXml({ items });
  for (const status of ["訓練", "試験"]) {
    // New display checks must not prevent a recognized drill or test
    // from being skipped, even when compared at the same epoch.
    const simulated = bulletinXml({
      status, infoType: "訂正", eventId: "simulation", title: "津波\t訓練",
      items: items.replace("<Name>宮城県</Name>", "<Name>宮城&#10;県</Name>"),
    }).replace("<Serial></Serial>", "<Serial>1</Serial>");
    const alone = await getTsunami({
      feedUrl: FEED_URL,
      fetchFn: fetchFor(sameTimeFeed([sameTimeUrl(0)]), { [sameTimeUrl(0)]: simulated }),
    });
    assert.equal(alone.ok, true);
    assert.equal(alone.data.state, "no-bulletin-in-feed");
    assert.equal(alone.data.bulletin, undefined);
    assert.equal(alone.data.skippedNonOperational, 1);
    for (const [first, second] of [[warning, simulated], [simulated, warning]]) {
      const res = await getTsunami({
        feedUrl: FEED_URL,
        fetchFn: fetchFor(sameTimeFeed([sameTimeUrl(0), sameTimeUrl(1)]), {
          [sameTimeUrl(0)]: first, [sameTimeUrl(1)]: second,
        }),
      });
      assert.equal(res.ok, true);
      assert.equal(res.data.state, "active");
      assert.equal(res.data.skippedNonOperational, 1);
    }
  }
});

test("B3: malformed operational Serial and false EventID delimiters are unknown", () => {
  const items = mkItem("宮城県", "220", "警報解除", "50");
  const bulletin = bulletinXml({ items });
  for (const serial of ["<Serial/><Serial>2</Serial>",
      "<Serial><Value>2</Value></Serial>", "<Serial/><Serial/>"]) {
    const res = parseTsunamiBulletin(
      bulletin.replace("<Serial></Serial>", serial), BULLETIN_URL);
    assert.equal(res.ok, false);
    if ((serial.match(/<Serial[\/>]/g) ?? []).length > 1) assert.equal(res.error.code, "tsunami-identity-unverified");
    else assert.match(res.error.message, /carries a Serial/);
  }
  for (const eventIdXml of [
    "<EventID>20261209000100<Unrelated/></EventID>",
    "<EventID>20261209000100</EventID><EventID>20261209000200</EventID>",
  ]) {
    const res = parseTsunamiBulletin(
      bulletin.replace(/<EventID>[^<]+<\/EventID>/, eventIdXml), BULLETIN_URL);
    assert.equal(res.ok, false);
    if ((eventIdXml.match(/<EventID>/g) ?? []).length > 1) assert.equal(res.error.code, "tsunami-identity-unverified");
    else assert.match(res.error.message, /14-digit/);
  }
  const eventIds = ["20261209000000", "20261209010000"];
  const res = parseTsunamiBulletin(
    bulletinXml({ items, eventId: eventIds.join("\u00a0") }), BULLETIN_URL);
  assert.equal(res.ok, false);
  assert.match(res.error.message, /14-digit/);
  const allowed = parseTsunamiBulletin(
    bulletinXml({ items, eventId: eventIds.join("\n\t") }), BULLETIN_URL);
  assert.equal(allowed.ok, true);
  assert.deepEqual(allowed.data.eventIds, eventIds);
});

test("B3: agreeing same-time bulletins merge; VTSE42 city copy is presented", async () => {
  const plain = bulletinXml({ items:
    mkItem("宮城県", "220", "津波警報", "51") +
    mkItem("岩手県", "210", "津波注意報", "62") });
  // Same state, items in the other order.
  const reordered = bulletinXml({ items:
    mkItem("岩手県", "210", "津波注意報", "62") +
    mkItem("宮城県", "220", "津波警報", "51") });
  const merged = await getTsunami({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(sameTimeFeed([sameTimeUrl(0), sameTimeUrl(1)]), {
      [sameTimeUrl(0)]: plain, [sameTimeUrl(1)]: reordered,
    }),
  });
  assert.equal(merged.ok, true);
  assert.equal(merged.data.state, "active");
  assert.equal(merged.data.bulletin.items.length, 2);
  // VTSE42 copy naming municipalities wins presentation either way.
  const withCities = bulletinXml({ items:
    mkItem("宮城県", "220", "津波警報", "51").replace(
      "<Code>220</Code></Area>",
      "<Code>220</Code><City><Name>石巻市</Name><Code>0420200</Code></City></Area>") +
    mkItem("岩手県", "210", "津波注意報", "62"),
  }).replace("<InfoKindVersion>1.0_1</InfoKindVersion>",
             "<InfoKindVersion>1.1_0</InfoKindVersion>");
  for (const [a, b] of [[plain, withCities], [withCities, plain]]) {
    const res = await getTsunami({
      feedUrl: FEED_URL,
      fetchFn: fetchFor(sameTimeFeed([sameTimeUrl(0), sameTimeUrl(1)]), {
        [sameTimeUrl(0)]: a, [sameTimeUrl(1)]: b,
      }),
    });
    assert.equal(res.ok, true);
    const miyagi = res.data.bulletin.items.find((i) => i.areaName === "宮城県");
    assert.deepEqual(miyagi.cities, [{ name: "石巻市", code: "0420200" }]);
  }
});

test("B3: conflicting same-time headlines cannot supply all-clear wording", async () => {
  const mixed = bulletinXml({ items:
    mkItem("宮城県", "220", "津波警報", "51") +
    mkItem("岩手県", "210", "警報解除", "50"),
  });
  const conflict = mixed.replace("<Text>見出し</Text>", "<Text>すべて解除</Text>");
  for (const [a, b] of [[mixed, conflict], [conflict, mixed]]) {
    const res = await getTsunami({
      feedUrl: FEED_URL,
      fetchFn: fetchFor(sameTimeFeed([sameTimeUrl(0), sameTimeUrl(1)]), {
        [sameTimeUrl(0)]: a, [sameTimeUrl(1)]: b,
      }),
    });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "tsunami-same-time-conflict");
  }
});

test("B3: compare municipality sets for every copy, independent of order", async () => {
  const miyagi = (cities) => mkItem("宮城県", "220", "津波警報", "51")
    .replace("</Area>", cities.map(([name, code]) =>
      `<City><Name>${name}</Name><Code>${code}</Code></City>`).join("") + "</Area>");
  const a = ["石巻市", "0420200"];
  const b = ["気仙沼市", "0420500"];
  const c = ["塩竈市", "0420300"];
  const iwate = mkItem("岩手県", "210", "津波注意報", "62");
  const inlandCopy = bulletinXml({ items: iwate.replace("</Area>",
    "<City><Name>宮古市</Name><Code>0320200</Code></City>" +
    "<City><Name>釜石市</Name><Code>0321100</Code></City>" +
    "<City><Name>大船渡市</Name><Code>0320300</Code></City></Area>") +
    miyagi([]) });
  const copy = (cities) => bulletinXml({ items: miyagi(cities) + iwate });
  for (const [last, ok] of [[copy([b, a]), true], [copy([a, c]), false]]) {
    const urls = [sameTimeUrl(2), sameTimeUrl(1), sameTimeUrl(0)];
    const res = await getTsunami({
      feedUrl: FEED_URL,
      fetchFn: fetchFor(sameTimeFeed(urls), {
        [urls[0]]: inlandCopy, [urls[1]]: copy([a, b]), [urls[2]]: last,
      }),
    });
    assert.equal(res.ok, ok);
    if (!ok) assert.equal(res.error.code, "tsunami-same-time-conflict");
  }
});

test("B3: training at the same time does not conflict; older differing bulletin is not compared", async () => {
  const warning = bulletinXml({ items: mkItem("宮城県", "220", "大津波警報", "52") });
  const trainingCleared = bulletinXml({
    status: "訓練", items: mkItem("宮城県", "220", "警報解除", "50"),
  });
  const res = await getTsunami({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(sameTimeFeed([sameTimeUrl(0), sameTimeUrl(1)]), {
      [sameTimeUrl(0)]: warning, [sameTimeUrl(1)]: trainingCleared,
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.state, "active");
  assert.equal(res.data.skippedNonOperational, 1);
  // An older cleared bulletin is superseded, not a same-time conflict.
  const olderUrl =
    "https://example.invalid/data/20261209000000_0_VTSE41_010000.xml";
  const older = await getTsunami({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(feedXml([
      { title: "津波警報・注意報・予報", updated: SAME_UPDATED, link: sameTimeUrl(0) },
      { title: "津波警報・注意報・予報", updated: "2026-12-09T00:00:00Z", link: olderUrl },
    ]), {
      [sameTimeUrl(0)]: warning,
      [olderUrl]: bulletinXml({ items: mkItem("宮城県", "220", "警報解除", "50") }),
    }),
  });
  assert.equal(older.ok, true);
  assert.equal(older.data.state, "active");
});

test("B3: same-time group beyond the fetch cap is unverifiable; duplicate entry fetched once", async () => {
  const warning = bulletinXml({ items: mkItem("宮城県", "220", "大津波警報", "52") });
  const urls = [0, 1, 2, 3, 4, 5].map(sameTimeUrl);
  const tooMany = await getTsunami({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(sameTimeFeed(urls),
      Object.fromEntries(urls.map((u) => [u, warning]))),
  });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.error.code, "tsunami-same-time-unverifiable");
  // The identical entry listed twice is one candidate.
  let bulletinFetches = 0;
  const base = fetchFor(sameTimeFeed([sameTimeUrl(0), sameTimeUrl(0)]), {
    [sameTimeUrl(0)]: warning,
  });
  const dup = await getTsunami({
    feedUrl: FEED_URL,
    fetchFn: async (url) => {
      if (url !== FEED_URL) bulletinFetches++;
      return base(url);
    },
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.data.state, "active");
  assert.equal(bulletinFetches, 1);
});

test("VTSE TargetDateTime accepts only the namespace-proven empty XSI nil form", () => {
  const base = bulletinXml({ items: ACTIVE_ITEMS });
  const pre = '<TargetDateTime>2026-12-09T09:00:00+09:00</TargetDateTime>';
  const xsi = "http://www.w3.org/2001/XMLSchema-instance";
  const head = '<Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">';
  const withInherited = base.replace(head, head.replace(">", ` xmlns:schema="${xsi}">`));
  for (const [xml, replacement] of [
    [base, `<TargetDateTime xmlns:xsi="${xsi}" xsi:nil="true"/>`],
    [withInherited, '<TargetDateTime schema:nil="1"></TargetDateTime>'],
  ]) {
    assert.notEqual(xml.replace(pre, replacement), xml);
    assert.equal(parseTsunamiBulletin(xml.replace(pre, replacement), sameTimeUrl(0)).ok, true);
  }
  for (const item of [
    '<TargetDateTime nil="true"/>',
    '<TargetDateTime schema:nil="false"/>',
    '<TargetDateTime schema:nil="true" extra="1"/>',
    '<TargetDateTime schema:nil="true"><Child/></TargetDateTime>',
    '<TargetDateTime schema:nil="true">2026-12-09T09:00:00+09:00</TargetDateTime>',
    '<TargetDateTime schema:nil="true" xmlns:schema="urn:other"/>',
    '<TargetDateTime schema:nil="true" xmlns="urn:other"/>',
    '<TargetDateTime schema:nil="true"/><TargetDateTime schema:nil="true"/>',
  ]) {
    assert.equal(parseTsunamiBulletin(withInherited.replace(pre, item), sameTimeUrl(0)).ok, false, item);
  }
  assert.equal(parseTsunamiBulletin(withInherited.replace(pre, pre +
    '<ValidDateTime schema:nil="true"/>'), sameTimeUrl(0)).ok, false);
});

// Q-01 slice 18: TargetDTDubious/TargetDuration are unused for
// tsunami bulletins (row 39); ValidDateTime expiry is unchanged.
test("valued TargetDuration/TargetDTDubious fails closed; empty and training unchanged", () => {
  const insert = (v, opts) => bulletinXml({ items: ACTIVE_ITEMS, ...opts })
    .replace("<EventID>", v + "<EventID>");
  assert.equal(parseTsunamiBulletin(
    insert("<TargetDTDubious/><TargetDuration/>"), BULLETIN_URL).ok, true);
  for (const v of [
    "<TargetDuration>PT3H</TargetDuration>",
    "<TargetDTDubious>頃</TargetDTDubious>",
    "<TargetDuration/><TargetDuration/>",
    '<TargetDTDubious schema:nil="true"/>',
  ]) assert.equal(parseTsunamiBulletin(insert(v), BULLETIN_URL).ok, false, v);
  assert.equal(parseTsunamiBulletin(
    insert("<TargetDuration>PT3H</TargetDuration>", { status: "訓練" }),
    BULLETIN_URL).ok, true);
});

// Q-01 slice 19: Control/EditorialOffice is part of the issuing
// identity (official samples: 気象庁本庁). Missing, empty,
// duplicated, or non-scalar office on an operational bulletin is
// unknown; training keeps prior parsing.
test("missing/duplicated EditorialOffice fails closed; training unchanged", () => {
  const office = "<EditorialOffice>気象庁本庁</EditorialOffice>";
  const swap = (v, opts) => bulletinXml({ items: ACTIVE_ITEMS, ...opts })
    .replace(office, v);
  assert.equal(parseTsunamiBulletin(swap(office), BULLETIN_URL).ok, true);
  const equivalent = '<j:EditorialOffice xmlns:j="http://xml.kishou.go.jp/jmaxml1/">気象庁本庁</j:EditorialOffice>';
  assert.equal(parseTsunamiBulletin(swap(equivalent), BULLETIN_URL).ok, true);
  assert.equal(parseTsunamiBulletin(
    swap("<EditorialOffice> 気象庁本庁 </EditorialOffice>"), BULLETIN_URL).ok, true);
  const wrongRoot = swap(office).replace(
    'xmlns="http://xml.kishou.go.jp/jmaxml1/"', 'xmlns=" http://xml.kishou.go.jp/jmaxml1/ "');
  assert.equal(parseTsunamiBulletin(wrongRoot, BULLETIN_URL).error.code, "tsunami-identity-unverified");

  const escaped = '<j:EditorialOffice xmlns:j="http://xml.kishou.go.jp/&#x6a;maxml1/">&#x6C17;&#35937;庁本庁</j:EditorialOffice>';
  assert.equal(parseTsunamiBulletin(swap(escaped), BULLETIN_URL).ok, true);
  const osaka = "<EditorialOffice>大阪管区気象台</EditorialOffice>";
  assert.equal(parseTsunamiBulletin(swap(osaka), BULLETIN_URL).ok, true);
  const withdrawal = parseTsunamiBulletin(swap(osaka, { infoType: "取消", items: "" }), BULLETIN_URL);
  assert.equal(withdrawal.ok, true);
  assert.deepEqual(withdrawal.data.eventIds, ["20261209000000"]);
  const missingBoth = parseTsunamiBulletin(
    swap("", { infoType: "" }), BULLETIN_URL);
  assert.equal(missingBoth.error.code, "tsunami-identity-unverified");
  for (const v of [
    "",
    "<EditorialOffice> </EditorialOffice>",
    "<EditorialOffice>気象庁</EditorialOffice>", // PublishingOffice is not EditorialOffice.
    '<x:EditorialOffice xmlns:x="urn:other">気象庁本庁</x:EditorialOffice>',
    '<EditorialOffice xmlns="urn:other">気象庁本庁</EditorialOffice>',
    '<EditorialOffice xmlns="">気象庁本庁</EditorialOffice>',
    "<EditorialOffice><![CDATA[&#x6C17;]]>象庁本庁</EditorialOffice>",
    "<EditorialOffice>&amp;#x6C17;象庁本庁</EditorialOffice>",
    '<j:EditorialOffice xmlns:j=" http://xml.kishou.go.jp/jmaxml1/ ">気象庁本庁</j:EditorialOffice>',
    '<EditorialOffice xmlns=" http://xml.kishou.go.jp/jmaxml1/ ">気象庁本庁</EditorialOffice>',
    '<xml:EditorialOffice xmlns:xml="http://xml.kishou.go.jp/jmaxml1/">気象庁本庁</xml:EditorialOffice>',
    '<xmlns:EditorialOffice xmlns:xmlns="http://xml.kishou.go.jp/jmaxml1/">気象庁本庁</xmlns:EditorialOffice>',
    equivalent + office,
    office + office,
    "<EditorialOffice>気象庁本庁<Child/></EditorialOffice>",
  ]) {
    const res = parseTsunamiBulletin(swap(v), BULLETIN_URL);
    assert.equal(res.ok, false, v);
    assert.equal(res.error.code, "tsunami-identity-unverified", v);
  }
  assert.equal(parseTsunamiBulletin(
    swap("", { status: "訓練" }), BULLETIN_URL).ok, true);
});

// Q-01 slice 20: Control/PublishingOffice (row 39: 気象庁) is the
// other half of the issuing identity, required on the same terms
// as EditorialOffice; training keeps prior parsing.
test("missing/duplicated PublishingOffice fails closed; training unchanged", () => {
  const office = "<PublishingOffice>気象庁</PublishingOffice>";
  const swap = (v, opts) => bulletinXml({ items: ACTIVE_ITEMS, ...opts })
    .replace(office, v);
  assert.equal(parseTsunamiBulletin(swap(office), BULLETIN_URL).ok, true);
  for (const v of [
    "",
    "<PublishingOffice> </PublishingOffice>",
    office + office,
    "<PublishingOffice>気象庁<Child/></PublishingOffice>",
  ]) {
    const res = parseTsunamiBulletin(swap(v), BULLETIN_URL);
    assert.equal(res.ok, false, v);
    assert.equal(res.error.code, "tsunami-identity-unverified", v);
  }
  const missingBoth = parseTsunamiBulletin(swap("").replace("<InfoType>発表</InfoType>", ""), BULLETIN_URL);
  assert.equal(missingBoth.ok, false);
  assert.equal(missingBoth.error.code, "tsunami-identity-unverified");
  assert.match(missingBoth.error.message, /PublishingOffice/);
  assert.equal(parseTsunamiBulletin(
    swap("", { status: "訓練" }), BULLETIN_URL).ok, true);
});

// Q-01 slice 22: a foreign-namespace InfoType (e.g. a lookalike
// cancellation) is identity-unverified, never an all-clear; a
// correctly qualified alias passes and training stays skipped.
test("foreign-namespace header slots fail closed; alias and training unchanged", () => {
  const alias = bulletinXml({ infoType: "取消" }).replace("<InfoType>取消</InfoType>",
    '<ib:InfoType xmlns:ib="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">取消</ib:InfoType>');
  assert.equal(parseTsunamiBulletin(alias, BULLETIN_URL).ok, true);
  const foreign = bulletinXml({ infoType: "取消" }).replace("<InfoType>取消</InfoType>",
    '<x:InfoType xmlns:x="urn:foreign">取消</x:InfoType>');
  const res = parseTsunamiBulletin(foreign, BULLETIN_URL);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "tsunami-identity-unverified");
  const training = bulletinXml({ status: "訓練", infoType: "取消" })
    .replace("<InfoType>取消</InfoType>",
      '<x:InfoType xmlns:x="urn:foreign">取消</x:InfoType>');
  assert.equal(parseTsunamiBulletin(training, BULLETIN_URL).ok, true);
});

// Q-01 slice 23: a foreign-namespace Body on a cancellation is
// identity-unverified, never an all-clear; training stays skipped.
test("foreign Body fails closed; training unchanged", () => {
  const foreign = bulletinXml({ infoType: "取消" }).replace(
    "http://xml.kishou.go.jp/jmaxml1/body/seismology1/", "urn:foreign");
  const res = parseTsunamiBulletin(foreign, BULLETIN_URL);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "tsunami-identity-unverified");
  const training = bulletinXml({ status: "訓練", infoType: "取消" }).replace(
    "http://xml.kishou.go.jp/jmaxml1/body/seismology1/", "urn:foreign");
  assert.equal(parseTsunamiBulletin(training, BULLETIN_URL).ok, true);
});

// Q-01 slice 24: a foreign-namespace Body child on a
// cancellation is identity-unverified; training stays skipped.
test("foreign Body child fails closed; training unchanged", () => {
  const insert = (doc) => doc.replace(
    '<Body xmlns="http://xml.kishou.go.jp/jmaxml1/body/seismology1/">',
    '<Body xmlns="http://xml.kishou.go.jp/jmaxml1/body/seismology1/">' +
    '<x:Tsunami xmlns:x="urn:foreign"/>');
  const res = parseTsunamiBulletin(
    insert(bulletinXml({ infoType: "取消" })), BULLETIN_URL);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "tsunami-identity-unverified");
  assert.equal(parseTsunamiBulletin(
    insert(bulletinXml({ status: "訓練", infoType: "取消" })),
    BULLETIN_URL).ok, true);
});

test("a status in another namespace cannot be treated as a drill", () => {
  const original = bulletinXml();
  const doc = original.replace(/<Control(\s|>)/, '<Control xmlns:other="urn:example:other"$1')
    .replace("<Status>通常</Status>", "<other:Status>訓練</other:Status>");
  assert.notEqual(doc, original);
  const res = parseTsunamiBulletin(doc, BULLETIN_URL);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "tsunami-identity-unverified");
  const unknownStatus = original.replace("<Status>通常</Status>", "<Status>不明</Status>");
  assert.notEqual(unknownStatus, original);
  const unknown = parseTsunamiBulletin(unknownStatus, BULLETIN_URL);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "tsunami-identity-unverified");
});


test("tsunami height requires the official elementBasis QName in a seismology bulletin", () => {
  const doc = bulletinXml({ items: ACTIVE_ITEMS });
  const good = parseTsunamiBulletin(doc, BULLETIN_URL);
  assert.equal(good.ok, true);
  const bad = doc.replace(/<jmx_eb:TsunamiHeight xmlns:jmx_eb="[^"]+"/u, "<TsunamiHeight")
    .replace("</jmx_eb:TsunamiHeight>", "</TsunamiHeight>");
  assert.notEqual(bad, doc);
  assert.equal(parseTsunamiBulletin(bad, BULLETIN_URL).error?.code, "tsunami-identity-unverified");
});


test("Q-09 slice 40: invalid character references fail closed, valid ones decode", () => {
  const base = bulletinXml({ items: ACTIVE_ITEMS });
  const headline = "<Headline><Text>見出し</Text></Headline>";
  // Historical numeric-reference form still decodes to the same text.
  const encoded = parseTsunamiBulletin(
    base.replace(headline, "<Headline><Text>&#x898b;&#x51fa;&#x3057;</Text></Headline>"),
    BULLETIN_URL,
  );
  assert.equal(encoded.ok, true);
  assert.equal(encoded.data.headlineText, "見出し");
  // CDATA ampersands stay literal text, never re-scanned as markup.
  const cdata = parseTsunamiBulletin(
    base.replace(headline, "<Headline><Text><![CDATA[&]]>lt;</Text></Headline>"),
    BULLETIN_URL,
  );
  assert.equal(cdata.ok, true);
  assert.equal(cdata.data.headlineText, "&lt;");
  // References outside the XML character range, and undeclared
  // entities, are parse errors -- not silently emptied text.
  for (const bad of ["&#0;", "&#xD800;", "&#999999999;", "&foo;", "\u0000"]) {
    const res = parseTsunamiBulletin(
      base.replace(headline, `<Headline><Text>${bad}</Text></Headline>`),
      BULLETIN_URL,
    );
    assert.equal(res.ok, false, bad);
    assert.equal(res.error.kind, "parse", bad);
    assert.equal(res.error.code, "tsunami-identity-unverified", bad);
  }
});

// Q-09 slice 87: title/area/kind/last-kind/city names are
// single-line; controls fail closed, including on a cancellation
// title (never presented as cancelled). Ordinary names unchanged.
test("parseTsunamiBulletin: title/name controls fail closed", () => {
  assert.equal(
    parseTsunamiBulletin(bulletinXml({ items: ACTIVE_ITEMS }), BULLETIN_URL).ok,
    true);
  for (const xml of [
    bulletinXml({ items: ACTIVE_ITEMS, title: "大津波警報\n・津波警報" }),
    bulletinXml({ infoType: "取消", title: "津波警報\t取消" }),
    bulletinXml({ items: ACTIVE_ITEMS.replace("<Name>宮城県</Name>", "<Name>宮城\n県</Name>") }),
    bulletinXml({ items: ACTIVE_ITEMS.replace("<Name>津波警報</Name>", "<Name>津波\t警報</Name>") }),
    bulletinXml({ items: ACTIVE_ITEMS.replace("<Name>津波注意報</Name>", "<Name>津波\r注意報</Name>") }),
    bulletinXml({ items: ACTIVE_ITEMS.replace(
      "<Area><Name>宮城県</Name><Code>220</Code></Area>",
      "<Area><Name>宮城県</Name><Code>220</Code><City><Name>仙台\t市</Name></City></Area>") }),
  ]) {
    const res = parseTsunamiBulletin(xml, BULLETIN_URL);
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "parse");
    assert.equal(res.error.code, "tsunami-identity-unverified");
  }
});

// XML list separators are accepted in qualified PublishingOffice text.
test("publishing office allows XML list whitespace; training unchanged", () => {
  const office = "<PublishingOffice>気象庁</PublishingOffice>";
  const joint = "<PublishingOffice>気象庁\n東京管区気象台&#9;大阪管区気象台</PublishingOffice>";
  assert.equal(parseTsunamiBulletin(bulletinXml({ items: ACTIVE_ITEMS }).replace(office, joint), BULLETIN_URL).ok, true);
  assert.equal(parseTsunamiBulletin(bulletinXml({ items: ACTIVE_ITEMS, status: "訓練" }).replace(office, joint), BULLETIN_URL).ok, true);
  const invalid = parseTsunamiBulletin(bulletinXml({ items: ACTIVE_ITEMS }).replace(office,
    "<PublishingOffice>気象庁&#x7f;</PublishingOffice>"), BULLETIN_URL);
  assert.equal(invalid.error?.code, "tsunami-identity-unverified");
});

// Q-09 slice 95: area/kind/last-kind/city codes are single-line
// identity text; operational controls are an identity hold,
// training unchanged, ordinary codes unchanged.
test("area/kind/city codes carrying controls fail closed", () => {
  const xml = bulletinXml({ items: ACTIVE_ITEMS });
  assert.equal(parseTsunamiBulletin(xml, BULLETIN_URL).ok, true);
  for (const bad of [
    xml.replace("<Code>220</Code>", "<Code>22\n0</Code>"),
    xml.replace("<Code>53</Code>", "<Code>5\t3</Code>"),
    xml.replace("<Code>62</Code>", "<Code>6\r2</Code>"),
    xml.replace("<Area><Name>宮城県</Name><Code>220</Code></Area>",
      "<Area><Name>宮城県</Name><Code>220</Code>" +
      "<City><Name>仙台市</Name><Code>04100\n0</Code></City></Area>"),
  ]) {
    const res = parseTsunamiBulletin(bad, BULLETIN_URL);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "tsunami-identity-unverified");
  }
  assert.equal(parseTsunamiBulletin(
    bulletinXml({ items: ACTIVE_ITEMS, status: "訓練" })
      .replace("<Code>220</Code>", "<Code>22\n0</Code>"),
    BULLETIN_URL).ok, true);
});

// Q-09 slice 96: height condition/description/revise wording is
// single-line display text; operational controls are an identity
// hold, training unchanged, ordinary qualitative wording
// （巨大/ただちに津波来襲と予測） unchanged.
test("height wording carrying controls fails closed", () => {
  const xml = bulletinXml({ items: ACTIVE_ITEMS });
  const ok = parseTsunamiBulletin(xml, BULLETIN_URL);
  assert.equal(ok.ok, true);
  assert.equal(ok.data.items[0].firstHeight.condition, "ただちに津波来襲と予測");
  assert.equal(ok.data.items[0].maxHeight.description, "巨大");
  for (const bad of [
    xml.replace("<Condition>ただちに津波来襲と予測</Condition>",
      "<Condition>ただちに\n津波来襲と予測</Condition>"),
    xml.replace('description="巨大"', 'description="巨&#x9;大"'),
    xml.replace("<FirstHeight><Condition>",
      "<FirstHeight><Revise>上\t方修正</Revise><Condition>"),
  ]) {
    const res = parseTsunamiBulletin(bad, BULLETIN_URL);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "tsunami-identity-unverified");
  }
  assert.equal(parseTsunamiBulletin(
    bulletinXml({ items: ACTIVE_ITEMS, status: "訓練" })
      .replace("<Condition>ただちに津波来襲と予測</Condition>",
        "<Condition>ただちに\n津波来襲と予測</Condition>"),
    BULLETIN_URL).ok, true);
});

// Q-09 slice 99: bulletin clocks (Report/Valid/Target/Arrival) are
// exposed single-line text and Date.parse tolerates interior
// tab/newline; operational controls are an identity hold, training
// unchanged, ordinary ISO clocks and empty Valid/Target unchanged.
test("bulletin clocks carrying controls fail closed", () => {
  const xml = bulletinXml({ items: ACTIVE_ITEMS,
    validDateTime: "2026-12-10T09:00:00+09:00" });
  const ok = parseTsunamiBulletin(xml, BULLETIN_URL);
  assert.equal(ok.ok, true);
  assert.equal(ok.data.reportDateTime, "2026-12-09T09:00:00+09:00");
  for (const bad of [
    xml.replace("<ReportDateTime>2026-12-09T09:00:00+09:00</ReportDateTime>",
      "<ReportDateTime>2026-12-09\t09:00:00</ReportDateTime>"),
    xml.replace("<ValidDateTime>2026-12-10T09:00:00+09:00</ValidDateTime>",
      "<ValidDateTime>2026-12-10\n09:00:00</ValidDateTime>"),
    xml.replace("<TargetDateTime>2026-12-09T09:00:00+09:00</TargetDateTime>",
      "<TargetDateTime>2026-12-09\r09:00:00</TargetDateTime>"),
    xml.replace("<ArrivalTime>2026-12-09T09:30:00+09:00</ArrivalTime>",
      "<ArrivalTime>2026-12-09\t09:30:00</ArrivalTime>"),
  ]) {
    const res = parseTsunamiBulletin(bad, BULLETIN_URL);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "tsunami-identity-unverified");
  }
  assert.equal(parseTsunamiBulletin(
    bulletinXml({ items: ACTIVE_ITEMS, status: "訓練" })
      .replace("<ReportDateTime>2026-12-09T09:00:00+09:00</ReportDateTime>",
        "<ReportDateTime>2026-12-09\t09:00:00</ReportDateTime>"),
    BULLETIN_URL).ok, true);
});

test("tsunami clocks normalize only valid XML edge padding", () => {
  const xml = bulletinXml({ items: ACTIVE_ITEMS,
    validDateTime: "2026-12-10T09:00:00+09:00" });
  const clean = parseTsunamiBulletin(xml, BULLETIN_URL);
  assert.equal(clean.ok, true);
  assert.ok(clean.data.items.some((item) => item.firstHeight?.arrivalTime));
  for (const [before, after] of [[" \t", "\r\n "], ["&#9; ", "&#13;&#10;"]]) {
    const padded = xml.replace(
      /(<(ReportDateTime|ValidDateTime|TargetDateTime|ArrivalTime)>)([^<]+)(<\/\2>)/g,
      (_match, open, _tag, clock, close) => open + before + clock + after + close);
    assert.notEqual(padded, xml);
    const result = parseTsunamiBulletin(padded, BULLETIN_URL);
    assert.equal(result.ok, true);
    assert.deepEqual(result.data, clean.data);
    assert.equal(result.source.publishedAt, clean.source.publishedAt);
  }
  for (const endOfDay of ["2026-12-10T24:00:00Z", "2026-12-10T24:00:00.000+09:00"]) {
    const bare = parseTsunamiBulletin(xml.replace(
      "2026-12-10T09:00:00+09:00</ValidDateTime>", endOfDay + "</ValidDateTime>"), BULLETIN_URL);
    const padded = parseTsunamiBulletin(xml.replace("2026-12-10T09:00:00+09:00</ValidDateTime>",
      "&#9;" + endOfDay + "&#13;</ValidDateTime>"), BULLETIN_URL);
    assert.equal(bare.ok, true);
    assert.equal(padded.ok, true);
    assert.equal(padded.data.validDateTime, endOfDay);
    assert.deepEqual(padded.data, bare.data);
  }
  for (const malformed of ["&#9;&#10;", "&#9;12/10/2026&#10;",
    "&#9;2026-12-10T24:00:01Z&#10;", "&#9;2026-12-10T24:00:00.000001Z&#10;",
    "&#9;2026-02-30T09:00:00+09:00&#10;",
    "&#9;2026-12-10&#9;09:00:00&#10;"]) {
    const bad = parseTsunamiBulletin(xml.replace(
      "2026-12-10T09:00:00+09:00</ValidDateTime>", malformed + "</ValidDateTime>"), BULLETIN_URL);
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, "tsunami-identity-unverified");
  }
  const optional = xml.replace(
    "<TargetDateTime>2026-12-09T09:00:00+09:00</TargetDateTime>",
    '<TargetDateTime xmlns:s="http://www.w3.org/2001/XMLSchema-instance" s:nil="true"/>')
    .replace("<ValidDateTime>2026-12-10T09:00:00+09:00</ValidDateTime>", "<ValidDateTime/>");
  const absent = parseTsunamiBulletin(optional, BULLETIN_URL);
  assert.equal(absent.ok, true);
  assert.equal(absent.data.validDateTime, undefined);
});
