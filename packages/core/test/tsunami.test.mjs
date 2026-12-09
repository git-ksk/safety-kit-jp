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
