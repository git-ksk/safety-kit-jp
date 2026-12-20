import { test } from "node:test";
import assert from "node:assert/strict";
import { getTyphoons } from "../dist/index.js";
import { parseTyphoonBulletin } from "../dist/typhoon.js";

// Spec-based fixtures (not captured operational bulletins): element
// names, attributes and value expressions follow the official JMA
// 電文解説資料「台風解析・予報情報（延長予報）XMLの解説」
// (rev. 2021-04-23) worked examples — Body/MeteorologicalInfos
// [@type=台風情報]/MeteorologicalInfo[DateTime[@type]]/Item/Kind/
// Property[@type=呼称|階級|中心|風] with TyphoonNamePart / ClassPart /
// CenterPart (Coordinate, ProbabilityCircle) / WindPart +
// WarningAreaPart. No live VPTW bulletin was in the feed on
// 2026-12-10 when this client was implemented.

const EB = 'xmlns:jmx_eb="http://xml.kishou.go.jp/jmaxml1/elementBasis1/"';

function analysisInfo({
  validTime = "2026-08-04T03:00:00+09:00",
  name = "MORAKOT",
  nameKana = "モーラコット",
  number = "2608",
  remark = "",
  coordinate = "+27.4+127.7/",
} = {}) {
  return `<MeteorologicalInfo>
    <DateTime type="実況">${validTime}</DateTime>
    <Item>
      <Kind><Property><Type>呼称</Type><TyphoonNamePart>
        <Name>${name}</Name><NameKana>${nameKana}</NameKana>
        <Number>${number}</Number><Remark>${remark}</Remark>
      </TyphoonNamePart></Property></Kind>
      <Kind><Property><Type>階級</Type><ClassPart>
        <jmx_eb:TyphoonClass ${EB} type="熱帯擾乱種類">台風(TY)</jmx_eb:TyphoonClass>
        <jmx_eb:AreaClass ${EB} type="大きさ階級">大型</jmx_eb:AreaClass>
        <jmx_eb:IntensityClass ${EB} type="強さ階級">非常に強い</jmx_eb:IntensityClass>
      </ClassPart></Property></Kind>
      <Kind><Property><Type>中心</Type><CenterPart>
        <jmx_eb:Coordinate ${EB} type="中心位置（度）" condition="正確" description="北緯２７．４度東経１２７．７度">${coordinate}</jmx_eb:Coordinate>
        <jmx_eb:Coordinate ${EB} type="中心位置（度分）" condition="正確" description="北緯２７度２５分東経１２７度４０分">+2725+12740/</jmx_eb:Coordinate>
        <Location>与論島の西北西約80km</Location>
        <jmx_eb:Direction ${EB} type="移動方向" unit="１６方位漢字">北</jmx_eb:Direction>
        <jmx_eb:Speed ${EB} type="移動速度" description="１４ノット" unit="ノット">14</jmx_eb:Speed>
        <jmx_eb:Speed ${EB} type="移動速度" description="毎時２５キロ" unit="km/h">25</jmx_eb:Speed>
        <jmx_eb:Pressure ${EB} type="中心気圧" description="中心気圧９４０ヘクトパスカル" unit="hPa">940</jmx_eb:Pressure>
      </CenterPart></Property></Kind>
      <Kind><Property><Type>風</Type>
        <WindPart>
          <jmx_eb:WindSpeed ${EB} type="最大風速" condition="中心付近" description="中心付近の最大風速９０ノット" unit="ノット">90</jmx_eb:WindSpeed>
          <jmx_eb:WindSpeed ${EB} type="最大風速" condition="中心付近" description="中心付近の最大風速４５メートル" unit="m/s">45</jmx_eb:WindSpeed>
          <jmx_eb:WindSpeed ${EB} type="最大瞬間風速" description="最大瞬間風速６５メートル" unit="m/s">65</jmx_eb:WindSpeed>
        </WindPart>
        <WarningAreaPart type="暴風域">
          <jmx_eb:WindSpeed ${EB} type="風速" condition="以上" description="風速２５メートル以上" unit="m/s">25</jmx_eb:WindSpeed>
          <jmx_eb:Circle ${EB}><jmx_eb:Axes>
            <jmx_eb:Axis>
              <jmx_eb:Direction type="方向" unit="８方位漢字">南東</jmx_eb:Direction>
              <jmx_eb:Radius description="１９０海里" unit="海里" type="半径">190</jmx_eb:Radius>
              <jmx_eb:Radius description="３５０キロ" unit="km" type="半径">350</jmx_eb:Radius>
            </jmx_eb:Axis>
            <jmx_eb:Axis>
              <jmx_eb:Direction type="方向" unit="８方位漢字">北西</jmx_eb:Direction>
              <jmx_eb:Radius description="１９０キロ" unit="km" type="半径">190</jmx_eb:Radius>
            </jmx_eb:Axis>
          </jmx_eb:Axes></jmx_eb:Circle>
        </WarningAreaPart>
        <WarningAreaPart type="強風域">
          <jmx_eb:Circle ${EB}><jmx_eb:Axes><jmx_eb:Axis>
            <jmx_eb:Direction type="方向" unit="８方位漢字">南東</jmx_eb:Direction>
            <jmx_eb:Radius description="６５０キロ" unit="km" type="半径">650</jmx_eb:Radius>
          </jmx_eb:Axis></jmx_eb:Axes></jmx_eb:Circle>
        </WarningAreaPart>
      </Property></Kind>
      <Area><Name>熱帯低気圧</Name></Area>
    </Item>
  </MeteorologicalInfo>`;
}

function forecastInfo(hours, validTime) {
  return `<MeteorologicalInfo>
    <DateTime type="予報 ${hours} 時間後">${validTime}</DateTime>
    <Item>
      <Kind><Property><Type>階級</Type><ClassPart>
        <jmx_eb:TyphoonClass ${EB} type="熱帯擾乱種類">台風(TY)</jmx_eb:TyphoonClass>
        <jmx_eb:IntensityClass ${EB} type="強さ階級">強い</jmx_eb:IntensityClass>
      </ClassPart></Property></Kind>
      <Kind><Property><Type>中心</Type><CenterPart>
        <ProbabilityCircle type="予報円">
          <jmx_eb:BasePoint ${EB} type="中心位置（度）" description="北緯３１．７度東経１３０．５度">+31.7+130.5/</jmx_eb:BasePoint>
          <jmx_eb:BasePoint ${EB} type="中心位置（度分）" description="北緯３１度４０分東経１３０度３０分">+3140+13030/</jmx_eb:BasePoint>
          <jmx_eb:Axes ${EB}><jmx_eb:Axis>
            <jmx_eb:Direction type="方向" condition="全域" description="全域" unit="８方位漢字"/>
            <jmx_eb:Radius type="７０パーセント確率半径" description="半径１００海里" unit="海里">100</jmx_eb:Radius>
            <jmx_eb:Radius type="７０パーセント確率半径" description="半径１９０キロ" unit="km">190</jmx_eb:Radius>
          </jmx_eb:Axis></jmx_eb:Axes>
        </ProbabilityCircle>
        <Location>鹿児島市付近</Location>
        <jmx_eb:Direction ${EB} type="移動方向" unit="１６方位漢字">北東</jmx_eb:Direction>
        <jmx_eb:Speed ${EB} type="移動速度" description="毎時３０キロ" unit="km/h">30</jmx_eb:Speed>
        <jmx_eb:Pressure ${EB} type="中心気圧" description="中心気圧９５０ヘクトパスカル" unit="hPa">950</jmx_eb:Pressure>
      </CenterPart></Property></Kind>
      <Kind><Property><Type>風</Type>
        <WindPart>
          <jmx_eb:WindSpeed ${EB} type="最大風速" condition="中心付近" description="中心付近の最大風速４０メートル" unit="m/s">40</jmx_eb:WindSpeed>
          <jmx_eb:WindSpeed ${EB} type="最大瞬間風速" description="最大瞬間風速６０メートル" unit="m/s">60</jmx_eb:WindSpeed>
        </WindPart>
        <WarningAreaPart type="暴風警戒域">
          <jmx_eb:Circle ${EB}><jmx_eb:Axes><jmx_eb:Axis>
            <jmx_eb:Direction type="方向" unit="８方位漢字">南東</jmx_eb:Direction>
            <jmx_eb:Radius description="５４０キロ" unit="km" type="半径">540</jmx_eb:Radius>
          </jmx_eb:Axis></jmx_eb:Axes></jmx_eb:Circle>
        </WarningAreaPart>
      </Property></Kind>
      <Area><Name>熱帯低気圧</Name></Area>
    </Item>
  </MeteorologicalInfo>`;
}

function bulletinXml({
  status = "通常",
  infoType = "発表",
  eventId = "TC2608",
  serial = "12",
  reportDateTime = "2026-08-04T03:50:00+09:00",
  infos = analysisInfo() + forecastInfo(24, "2026-08-05T03:00:00+09:00"),
} = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">
  <Control>
    <Title>台風解析・予報情報（５日予報）（Ｈ３０）</Title>
    <DateTime>2026-08-03T18:50:00Z</DateTime>
    <Status>${status}</Status>
    <EditorialOffice>気象庁本庁</EditorialOffice>
    <PublishingOffice>気象庁予報部</PublishingOffice>
  </Control>
  <Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">
    <Title>台風解析・予報情報</Title>
    <ReportDateTime>${reportDateTime}</ReportDateTime>
    <TargetDateTime>2026-08-04T03:00:00+09:00</TargetDateTime>
    <TargetDuration>PT120H</TargetDuration>
    <EventID>${eventId}</EventID>
    <InfoType>${infoType}</InfoType>
    <Serial>${serial}</Serial>
    <InfoKind>台風解析・予報情報（５日予報）</InfoKind>
    <InfoKindVersion>1.0_2</InfoKindVersion>
    <Headline><Text></Text></Headline>
  </Head>
  <Body xmlns="http://xml.kishou.go.jp/jmaxml1/body/meteorology1/">
    ${infoType === "取消" ? "<Text>取消</Text>" : `<MeteorologicalInfos type="台風情報">${infos}</MeteorologicalInfos>`}
  </Body>
</Report>`;
}

function feedXml(entries) {
  const items = entries
    .map(
      (e) =>
        `<entry><title>${e.title ?? "台風解析・予報情報（５日予報）（Ｈ３０）"}</title>` +
        `<updated>${e.updated}</updated><link href="${e.link}"/></entry>`,
    )
    .join("");
  return `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${items}</feed>`;
}

const FEED_URL = "https://example.invalid/feed/extra_l.xml";
const url60 = "https://example.invalid/data/20260803185000_0_VPTW60_010000.xml";
const url61 = "https://example.invalid/data/20260803191000_0_VPTW61_010000.xml";

function fetchFor(feed, bulletins) {
  return async (url) => {
    const body = url === FEED_URL ? feed : bulletins[url];
    if (body === undefined) return new Response("not found", { status: 404 });
    return new Response(body, { status: 200 });
  };
}

function isoHoursAgo(hours) {
  return new Date(Date.now() - hours * 3600_000).toISOString();
}

test("parseTyphoonBulletin: analysis + forecast from spec structure", () => {
  const res = parseTyphoonBulletin(bulletinXml(), url60);
  assert.equal(res.ok, true);
  const b = res.data;
  assert.equal(b.eventId, "TC2608");
  assert.equal(b.name, "MORAKOT");
  assert.equal(b.nameKana, "モーラコット");
  assert.equal(b.number, "2608");
  assert.equal(b.remark, undefined);
  assert.equal(b.ended, false);
  assert.deepEqual(b.analysis.center, { lat: 27.4, lon: 127.7 });
  assert.equal(b.analysis.centerCondition, "正確");
  assert.equal(b.analysis.cycloneClass, "台風(TY)");
  assert.equal(b.analysis.sizeClass, "大型");
  assert.equal(b.analysis.intensityClass, "非常に強い");
  assert.equal(b.analysis.location, "与論島の西北西約80km");
  assert.equal(b.analysis.movementDirection, "北");
  assert.equal(b.analysis.movementSpeedKmh, 25);
  assert.equal(b.analysis.centralPressureHpa, 940);
  assert.equal(b.analysis.maxWindSpeedMs, 45);
  assert.equal(b.analysis.maxWindSpeedCondition, "中心付近");
  assert.equal(b.analysis.maxGustSpeedMs, 65);
  assert.equal(b.analysis.windAreas.length, 2);
  assert.equal(b.analysis.windAreas[0].type, "暴風域");
  assert.deepEqual(b.analysis.windAreas[0].axes[0], {
    direction: "南東",
    radiusKm: 350,
  });
  assert.equal(b.analysis.windAreas[1].type, "強風域");
  assert.equal(b.forecasts.length, 1);
  const f = b.forecasts[0];
  assert.equal(f.forecastHours, 24);
  assert.equal(f.validTime, "2026-08-05T03:00:00+09:00");
  assert.deepEqual(f.center, { lat: 31.7, lon: 130.5 });
  assert.equal(f.forecastCircleRadiusKm, 190);
  assert.equal(f.centralPressureHpa, 950);
  assert.equal(f.maxWindSpeedMs, 40);
  assert.equal(f.stormWarningArea.type, "暴風警戒域");
  assert.equal(f.stormWarningArea.axes[0].radiusKm, 540);
  assert.equal(res.source.name, "気象庁");
  assert.equal(res.source.publishedAt, "2026-08-04T03:50:00+09:00");
  assert.match(res.disclaimer, /公式の緊急速報/);
});

test("parseTyphoonBulletin: ended remark flagged, fields stay absent", () => {
  const res = parseTyphoonBulletin(
    bulletinXml({
      infos: analysisInfo({ remark: "台風消滅（温帯低気圧化）" }),
    }),
    url60,
  );
  assert.equal(res.ok, true);
  assert.equal(res.data.ended, true);
  assert.equal(res.data.remark, "台風消滅（温帯低気圧化）");
});

test("parseTyphoonBulletin: malformed XML / wrong kind / bad coordinate fail closed", () => {
  assert.equal(parseTyphoonBulletin("<Report><Head>", url60).ok, false);
  assert.equal(
    parseTyphoonBulletin(
      bulletinXml().replace("台風解析・予報情報（５日予報）</InfoKind>", "全般台風情報</InfoKind>"),
      url60,
    ).ok,
    false,
  );
  const bad = parseTyphoonBulletin(
    bulletinXml({ infos: analysisInfo({ coordinate: "north" }) }),
    url60,
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.error.kind, "parse");
});

test("getTyphoons: multiple simultaneous typhoons (VPTW60 + VPTW61)", async () => {
  const report = isoHoursAgo(1);
  const feed = feedXml([
    { updated: report, link: url60 },
    { updated: report, link: url61 },
    {
      title: "気象特別警報・警報・注意報",
      updated: report,
      link: "https://example.invalid/data/x_VPWW53_130000.xml",
    },
  ]);
  const res = await getTyphoons({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(feed, {
      [url60]: bulletinXml({ reportDateTime: report }),
      [url61]: bulletinXml({
        reportDateTime: report,
        eventId: "TC2609",
        infos:
          analysisInfo({ name: "ETAU", nameKana: "アータウ", number: "2609" }) +
          forecastInfo(24, "2026-08-05T03:00:00+09:00"),
      }),
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.state, "bulletins-in-feed");
  assert.equal(res.data.typhoons.length, 2);
  assert.equal(res.data.activeCount, 2);
  assert.equal(res.data.endedCount, 0);
  assert.equal(res.data.stale, false);
  assert.deepEqual(
    res.data.typhoons.map((t) => t.eventId).sort(),
    ["TC2608", "TC2609"],
  );
});

test("getTyphoons: no bulletin in feed is unknown, not 'no typhoon'", async () => {
  const feed = feedXml([
    {
      title: "気象特別警報・警報・注意報",
      updated: isoHoursAgo(1),
      link: "https://example.invalid/data/x_VPWW53_130000.xml",
    },
  ]);
  const res = await getTyphoons({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(feed, {}),
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.state, "no-bulletin-in-feed");
  assert.equal(res.data.typhoons.length, 0);
  assert.equal(res.data.activeCount, 0);
});

test("getTyphoons: fetch failure is an error, never an empty result", async () => {
  const res = await getTyphoons({
    feedUrl: FEED_URL,
    fetchFn: async () => new Response("boom", { status: 500 }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.source.name, "気象庁");
});

test("getTyphoons: stale bulletins are retained as metadata when all data is old", async () => {
  const feed = feedXml([
    { updated: isoHoursAgo(10), link: url60 },
    { updated: isoHoursAgo(20), link: url61 },
  ]);
  const res = await getTyphoons({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(feed, {
      [url60]: bulletinXml({ reportDateTime: isoHoursAgo(10) }),
      [url61]: bulletinXml({
        reportDateTime: isoHoursAgo(20),
        eventId: "TC2607",
      }),
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.state, "bulletins-in-feed");
  assert.deepEqual(res.data.typhoons, []);
  assert.equal(res.data.activeCount, 0);
  assert.equal(res.data.stale, true);
  assert.deepEqual(res.data.staleBulletins.map((b) => b.eventId), ["TC2608", "TC2607"]);
  assert.ok(res.data.staleBulletins.every((b) =>
    b.reportDateTime && !("analysis" in b) && !("forecasts" in b)));
});

test("getTyphoons: current and stale cyclones stay distinct", async () => {
  const fresh = isoHoursAgo(2);
  const old = isoHoursAgo(7);
  const res = await getTyphoons({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(feedXml([{ updated: fresh, link: url60 }, { updated: old, link: url61 }]), {
      [url60]: bulletinXml({ reportDateTime: fresh }),
      [url61]: bulletinXml({ reportDateTime: old, eventId: "TC2609" }),
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.activeCount, 1);
  assert.equal(res.data.stale, false);
  assert.deepEqual(res.data.typhoons.map((b) => b.eventId), ["TC2608"]);
  assert.deepEqual(res.data.staleBulletins.map((b) => [b.eventId, b.reportDateTime]), [["TC2609", old]]);
});

test("getTyphoons: cancellation is its own state; training skipped", async () => {
  const report = isoHoursAgo(1);
  const cancelled = await getTyphoons({
    feedUrl: FEED_URL,
    fetchFn: fetchFor(feedXml([{ updated: report, link: url60 }]), {
      [url60]: bulletinXml({ reportDateTime: report, infoType: "取消" }),
    }),
  });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.data.state, "cancelled");
  assert.equal(cancelled.data.cancelledCount, 1);
  assert.equal(cancelled.data.orderExclusions.length, 1);
  assert.equal(cancelled.data.orderExclusions[0].reason, "cancelled");
  assert.equal(cancelled.data.orderExclusions[0].eventId, "TC2608");
  assert.equal(cancelled.data.typhoons.length, 0);

  for (const status of ["訓練", "試験"]) {
    const simulated = bulletinXml({
      reportDateTime: report, status, infos: analysisInfo({ name: "MORA&#9;KOT" }),
    }).replace("<Title>台風解析・予報情報</Title>", "<Title>台風解析\t・予報情報</Title>");
    const training = await getTyphoons({
      feedUrl: FEED_URL,
      fetchFn: fetchFor(feedXml([{ updated: report, link: url60 }]), { [url60]: simulated }),
    });
    assert.equal(training.ok, true);
    assert.equal(training.data.state, "no-bulletin-in-feed");
    assert.equal(training.data.skippedNonOperational, 1);
    const mixed = await getTyphoons({
      feedUrl: FEED_URL,
      fetchFn: fetchFor(feedXml([{ updated: report, link: url60 }, { updated: report, link: url61 }]), {
        [url60]: simulated, [url61]: bulletinXml({ reportDateTime: report }),
      }),
    });
    assert.equal(mixed.ok, true);
    assert.equal(mixed.data.skippedNonOperational, 1);
    assert.deepEqual(mixed.data.typhoons.map((item) => item.name), ["MORAKOT"]);
  }
});

test("official full-width forecast labels parse without relaxing other types", () => {
  const xml = bulletinXml({
    infos: analysisInfo() +
      forecastInfo(12, "2026-08-04T15:00:00+09:00").replace(/予報\s*12\s*時間後/, "予報　１２時間後"),
  });
  assert.match(xml, /予報　１２時間後/);
  const res = parseTyphoonBulletin(xml, url60);
  assert.equal(res.ok, true);
  assert.equal(res.data.forecasts[0].forecastHours, 12);
});

test("getTyphoons: limit exposes only genuinely uninspected slots", async () => {
  const report = isoHoursAgo(1);
  const training = Array.from({ length: 12 }, (_, i) => ({
    updated: new Date(Date.parse(report) - i * 1000).toISOString(),
    link: `https://example.invalid/data/training_VPTW61_${i}.xml`,
  }));
  const bulletins = Object.fromEntries(training.map((e) =>
    [e.link, bulletinXml({ reportDateTime: report, status: "訓練" })],
  ));
  bulletins[url60] = bulletinXml({ reportDateTime: report });
  for (const length of [11, 12]) {
    const feed = feedXml([{ updated: report, link: url60 }, ...training.slice(0, length)]);
    const res = await getTyphoons({ feedUrl: FEED_URL, fetchFn: fetchFor(feed, bulletins) });
    assert.equal(res.ok, true);
    assert.equal(res.data.activeCount, 1);
    assert.equal(res.data.feedCoverage.bulletinsFetched, 12);
    assert.deepEqual(res.data.feedCoverage.uncheckedSlots, length === 12 ? ["VPTW61"] : []);
  }
});

test("getTyphoons: equal-time conflicting reports for one cyclone are not resolved by slot order", async () => {
  const report = isoHoursAgo(1);
  const other = "https://example.invalid/data/20260803191000_0_VPTW62_010000.xml";
  const entries = [url60, url61, other].map((link) => ({ updated: report, link }));
  const active = bulletinXml({ reportDateTime: report });
  const cancelled = bulletinXml({ reportDateTime: report, infoType: "取消" });
  const earlier = isoHoursAgo(2);
  const unrelated = bulletinXml({ reportDateTime: earlier, eventId: "TC2611" });
  for (const [first, second] of [[active, cancelled], [cancelled, active]]) {
    const partial = await getTyphoons({ feedUrl: FEED_URL, fetchFn: fetchFor(feedXml(entries), {
      [url60]: first, [url61]: second, [other]: unrelated,
    }) });
    assert.equal(partial.ok, true);
    assert.deepEqual(partial.data.typhoons.map((t) => t.eventId), ["TC2611"]);
    assert.deepEqual(partial.data.feedCoverage.uncheckedSlots, ["VPTW60", "VPTW61"]);
    assert.equal(partial.data.cancelledCount, 0);
    assert.equal(partial.source.url, other);
    assert.equal(partial.source.publishedAt, earlier);
    assert.deepEqual(partial.data.orderExclusions, [{
      eventId: "TC2608", reportDateTime: report, reason: "conflict", sourceUrls: [url60, url61],
    }]);

    const noProof = await getTyphoons({ feedUrl: FEED_URL, fetchFn: fetchFor(feedXml(entries.slice(0, 2)), {
      [url60]: first, [url61]: second,
    }) });
    assert.equal(noProof.ok, true);
    assert.equal(noProof.data.state, "unverified");
    assert.equal(noProof.data.typhoons.length, 0);
    assert.equal(noProof.source.url, FEED_URL);
  }
  const same = await getTyphoons({ feedUrl: FEED_URL, fetchFn: fetchFor(feedXml(entries.slice(0, 2)), {
    [url60]: active, [url61]: active,
  }) });
  assert.equal(same.ok, true);
  assert.deepEqual(same.data.typhoons.map((t) => t.eventId), ["TC2608"]);
  assert.deepEqual(same.data.feedCoverage.uncheckedSlots, []);
});

test("getTyphoons: distinct same-slot feed peers stay unverified, exact links dedupe", async () => {
  const report = isoHoursAgo(1);
  const peer = "https://example.invalid/data/20260803185000_1_VPTW60_010000.xml";
  const entries = [url60, peer, url60, url61].map((link) => ({ updated: report, link }));
  for (const order of [entries, [...entries].reverse()]) {
    const partial = await getTyphoons({ feedUrl: FEED_URL, fetchFn: fetchFor(feedXml(order), {
      [url61]: bulletinXml({ reportDateTime: report, eventId: "TC2611" }),
    }) });
    assert.equal(partial.ok, true);
    assert.deepEqual(partial.data.typhoons.map((t) => t.eventId), ["TC2611"]);
    assert.deepEqual(partial.data.feedCoverage.uncheckedSlots, ["VPTW60"]);
    assert.equal(partial.data.feedCoverage.bulletinsFetched, 1);
    assert.deepEqual(partial.data.feedCoverage.orderingGapSlots, ["VPTW60"]);
  }
  const onlyTie = await getTyphoons({ feedUrl: FEED_URL, fetchFn: fetchFor(
    feedXml(entries.filter((entry) => entry.link !== url61)), {},
  ) });
  assert.equal(onlyTie.ok, true);
  assert.equal(onlyTie.data.state, "unverified");
  assert.deepEqual(onlyTie.data.feedCoverage.orderingGapSlots, ["VPTW60"]);
  const duplicate = await getTyphoons({ feedUrl: FEED_URL, fetchFn: fetchFor(
    feedXml(entries.filter((entry) => entry.link === url60)),
    { [url60]: bulletinXml({ reportDateTime: report }) },
  ) });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.data.feedCoverage.bulletinsFetched, 1);
  assert.deepEqual(duplicate.data.feedCoverage.uncheckedSlots, []);
});

test("getTyphoons: cancellation does not resurrect an older bulletin for the same slot", async () => {
  const fresh = isoHoursAgo(1);
  const old = isoHoursAgo(9);
  const prior = "https://example.invalid/data/prior_VPTW60_0.xml";
  const feed = feedXml([
    { updated: fresh, link: url60 },
    { updated: old, link: prior },
    { updated: fresh, link: url61 },
  ]);
  const requested = [];
  const fetch = fetchFor(feed, {
    [url60]: bulletinXml({ reportDateTime: fresh, infoType: "取消" }),
    [prior]: bulletinXml({ reportDateTime: old }),
    [url61]: bulletinXml({ reportDateTime: fresh, eventId: "TC2609" }),
  });
  const res = await getTyphoons({
    feedUrl: FEED_URL,
    fetchFn: (url) => { requested.push(url); return fetch(url); },
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.cancelledCount, 1);
  assert.deepEqual(res.data.typhoons.map((b) => b.eventId), ["TC2609"]);
  assert.deepEqual(res.data.staleBulletins, []);
  assert.ok(!requested.includes(prior));
});

test("Q-01 slice 9: operational EventID/Serial must be official-form", () => {
  // EventID is TC + 2-digit year + 2-digit TC number, Serial n(1..)
  // (head/control operation table row 10). A cancellation whose
  // cyclone cannot be identified must fail closed instead of
  // leaving the older bulletin standing as current.
  for (const infoType of ["発表", "訂正", "取消"]) {
    for (const eventId of ["", "2608", "TC260", "TC26080", "tc2608", "TC26O8"]) {
      const res = parseTyphoonBulletin(bulletinXml({ infoType, eventId }), url60);
      assert.equal(res.ok, false, `${infoType} EventID ${JSON.stringify(eventId)}`);
    }
    for (const serial of ["", "0", "01", "-1", "1-2", "x"]) {
      const res = parseTyphoonBulletin(bulletinXml({ infoType, serial }), url60);
      assert.equal(res.ok, false, `${infoType} Serial ${JSON.stringify(serial)}`);
    }
  }
  const base = bulletinXml({ infoType: "取消" });
  for (const xml of [
    base.replace("<EventID>TC2608</EventID>", ""),
    base.replace("<EventID>TC2608</EventID>",
      "<EventID>TC2608</EventID><EventID>TC2609</EventID>"),
    base.replace("<EventID>TC2608</EventID>",
      "<EventID>TC2608<Unrelated/></EventID>"),
    base.replace("<Serial>12</Serial>", ""),
    base.replace("<Serial>12</Serial>", "<Serial>12</Serial><Serial>13</Serial>"),
    base.replace("<Serial>12</Serial>", "<Serial><Value>12</Value></Serial>"),
  ]) {
    assert.equal(parseTyphoonBulletin(xml, url60).ok, false);
  }
  // Training/test bulletins keep synthetic identifiers; they are
  // skipped upstream and must not mask operational bulletins.
  const training = parseTyphoonBulletin(
    bulletinXml({ status: "訓練", eventId: "TRAINING", serial: "" }), url60);
  assert.equal(training.ok, true);
  assert.equal(training.data.eventId, "TRAINING");
});

test("Q-01 slice 13: typhoon identity/clock fields are plain scalars", () => {
  // A value embedded in an element with attributes or child
  // elements is not a trustworthy bulletin kind, title, or clock;
  // a present-but-non-scalar TargetDateTime is corrupt, not
  // "no target". An empty TargetDateTime stays absent.
  const base = bulletinXml({ infoType: "取消" });
  for (const xml of [
    base.replace("<InfoKind>台風解析・予報情報（５日予報）</InfoKind>",
      "<InfoKind>台風解析・予報情報（５日予報）<Child/></InfoKind>"),
    base.replace("<Title>台風解析・予報情報</Title>",
      "<Title>台風解析・予報情報<Child/></Title>"),
    base.replace("2026-08-04T03:50:00+09:00</ReportDateTime>",
      "2026-08-04T03:50:00+09:00<Child/></ReportDateTime>"),
    base.replace("<TargetDateTime>2026-08-04T03:00:00+09:00</TargetDateTime>",
      "<TargetDateTime><Child/></TargetDateTime>"),
    base.replace("<TargetDateTime>2026-08-04T03:00:00+09:00</TargetDateTime>",
      '<TargetDateTime x="1">2026-08-04T03:00:00+09:00</TargetDateTime>'),
  ]) {
    const result = parseTyphoonBulletin(xml, url60);
    assert.equal(result.ok, false, xml);
    assert.equal(result.error.code, "typhoon-identity-unverified");
  }
  assert.equal(parseTyphoonBulletin(base.replace(
    "<TargetDateTime>2026-08-04T03:00:00+09:00</TargetDateTime>",
    "<TargetDateTime></TargetDateTime>"), url60).ok, true);
  const target = "<TargetDateTime>2026-08-04T03:00:00+09:00</TargetDateTime>";
  const nil = '<TargetDateTime xmlns:s="http://www.w3.org/2001/XMLSchema-instance" s:nil="true"/>';
  const valid = parseTyphoonBulletin(base.replace(target, nil), url60);
  assert.equal(valid.ok, true);
  assert.equal(valid.data.targetDateTime, undefined);
  const wrongNamespace = parseTyphoonBulletin(base.replace(target,
    nil.replace("http://www.w3.org/2001/XMLSchema-instance", "urn:other")), url60);
  assert.equal(wrongNamespace.ok, false);
  assert.equal(wrongNamespace.error.code, "typhoon-identity-unverified");
});

test("getTyphoons: an unreadable operational cancellation cannot restore an older report", async () => {
  const fresh = isoHoursAgo(1);
  const old = isoHoursAgo(2);
  const prior = "https://example.invalid/data/prior_VPTW60_0.xml";
  const latest = bulletinXml({ reportDateTime: fresh, infoType: "取消" });
  const badReports = [
    bulletinXml({ reportDateTime: fresh, infoType: "取消", eventId: "" }),
    bulletinXml({ reportDateTime: fresh, infoType: "取消", serial: "0" }),
    latest.replace("<InfoType>取消</InfoType>", "<InfoType>取消<Other>発表</Other></InfoType>"),
    latest.replace("<InfoType>取消</InfoType>", "<InfoType>取消</InfoType><InfoType>発表</InfoType>"),
    latest.replace("<Status>通常</Status>", '<Status observed="yes">通常</Status>'),
    latest.replace("<InfoKindVersion>1.0_2</InfoKindVersion>",
      "<InfoKindVersion>1.0_2<Other/></InfoKindVersion>"),
    latest.replace("<InfoKindVersion>1.0_2</InfoKindVersion>",
      "<InfoKindVersion>1.0_0</InfoKindVersion>"),
    latest.replace("</Report>", ""),
    latest.replace("<Report ", "<!DOCTYPE Report><Report "),
  ];
  assert.equal(new Set(badReports).size, badReports.length);
  for (const bad of badReports) {
    const fetch = fetchFor(feedXml([
      { updated: fresh, link: url60 }, { updated: old, link: prior },
    ]), {
      [url60]: bad,
      [prior]: bulletinXml({ reportDateTime: old }),
    });
    const requested = [];
    const result = await getTyphoons({ feedUrl: FEED_URL,
      fetchFn: (url) => { requested.push(url); return fetch(url); } });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "typhoon-identity-unverified");
    assert.ok(!requested.includes(prior));
  }
});

// Q-01 slice 17: ValidDateTime is unused for typhoon bulletins.
// Absent/empty stays accepted; valued, duplicated, or nil is an
// identity-unverified parse error. Training bulletins keep their
// prior parsing, as with EventID/Serial.
test("valued ValidDateTime fails closed; empty and training are unchanged", () => {
  const insert = (v, opts) => bulletinXml(opts).replace(
    "<TargetDateTime>", v + "<TargetDateTime>");
  assert.equal(parseTyphoonBulletin(insert("<ValidDateTime/>"), url60).ok, true);
  for (const v of [
    "<ValidDateTime>2026-08-04T06:00:00+09:00</ValidDateTime>",
    "<ValidDateTime/><ValidDateTime/>",
    '<ValidDateTime schema:nil="true"/>',
  ]) {
    const res = parseTyphoonBulletin(insert(v), url60);
    assert.equal(res.ok, false, v);
    assert.equal(res.error.code, "typhoon-identity-unverified", v);
  }
  const training = parseTyphoonBulletin(
    insert("<ValidDateTime>2026-08-04T06:00:00+09:00</ValidDateTime>", { status: "訓練" }),
    url60);
  assert.equal(training.ok, true);
  assert.equal(training.data.status, "訓練");
});

// Q-01 slice 18: TargetDuration IS used for typhoon bulletins
// (forecast period; the fixture's PT120H keeps parsing), while
// TargetDTDubious is unused and a valued one fails closed.
test("valued TargetDTDubious fails closed; TargetDuration and training unchanged", () => {
  const insert = (v, opts) => bulletinXml(opts).replace(
    "<TargetDateTime>", v + "<TargetDateTime>");
  assert.equal(parseTyphoonBulletin(bulletinXml(), url60).ok, true);
  assert.equal(parseTyphoonBulletin(insert("<TargetDTDubious/>"), url60).ok, true);
  for (const v of [
    "<TargetDTDubious>頃</TargetDTDubious>",
    "<TargetDTDubious/><TargetDTDubious/>",
    '<TargetDTDubious schema:nil="true"/>',
  ]) {
    const res = parseTyphoonBulletin(insert(v), url60);
    assert.equal(res.ok, false, v);
    assert.equal(res.error.code, "typhoon-identity-unverified", v);
  }
  const training = parseTyphoonBulletin(
    insert("<TargetDTDubious>頃</TargetDTDubious>", { status: "訓練" }), url60);
  assert.equal(training.ok, true);
});

// Q-01 slice 19: Control/EditorialOffice is part of the issuing
// identity (official samples: 気象庁本庁). Missing, empty,
// duplicated, or non-scalar office on an operational bulletin is
// unknown (a cancellation with unproven identity must not withdraw
// the cyclone); training keeps prior parsing.
test("missing/duplicated EditorialOffice fails closed; training unchanged", () => {
  const office = "<EditorialOffice>気象庁本庁</EditorialOffice>";
  const swap = (v, opts) => bulletinXml(opts).replace(office, v);
  assert.equal(parseTyphoonBulletin(swap(office), url60).ok, true);
  const equivalent = '<j:EditorialOffice xmlns:j="http://xml.kishou.go.jp/jmaxml1/">気象庁本庁</j:EditorialOffice>';
  assert.equal(parseTyphoonBulletin(swap(equivalent), url60).ok, true);
  for (const v of [
    "",
    "<EditorialOffice> </EditorialOffice>",
    "<EditorialOffice>気象庁</EditorialOffice>", // PublishingOffice is not EditorialOffice.
    '<x:EditorialOffice xmlns:x="urn:other">気象庁本庁</x:EditorialOffice>',
    '<EditorialOffice xmlns="urn:other">気象庁本庁</EditorialOffice>',
    '<EditorialOffice xmlns="">気象庁本庁</EditorialOffice>',
    equivalent + office,
    "<EditorialOffice>大阪管区気象台</EditorialOffice>",
    office + office,
    "<EditorialOffice>気象庁本庁<Child/></EditorialOffice>",
  ]) {
    const res = parseTyphoonBulletin(swap(v), url60);
    assert.equal(res.ok, false, v);
    assert.equal(res.error.code, "typhoon-identity-unverified", v);
  }
  assert.equal(parseTyphoonBulletin(
    swap("", { status: "訓練" }), url60).ok, true);
});

// Q-01 slice 20: Control/PublishingOffice (row 10: 気象庁) is the
// other half of the issuing identity, required on the same terms
// as EditorialOffice; training keeps prior parsing.
test("missing/duplicated PublishingOffice fails closed; training unchanged", () => {
  const office = "<PublishingOffice>気象庁予報部</PublishingOffice>";
  const swap = (v, opts) => bulletinXml(opts).replace(office, v);
  assert.equal(parseTyphoonBulletin(swap(office), url60).ok, true);
  for (const v of [
    "",
    "<PublishingOffice> </PublishingOffice>",
    office + office,
    "<PublishingOffice>気象庁<Child/></PublishingOffice>",
  ]) {
    const res = parseTyphoonBulletin(swap(v), url60);
    assert.equal(res.ok, false, v);
    assert.equal(res.error.code, "typhoon-identity-unverified", v);
  }
  assert.equal(parseTyphoonBulletin(
    swap("", { status: "訓練" }), url60).ok, true);
});

// Q-01 slice 22: a foreign-namespace InfoType (e.g. a lookalike
// cancellation) is identity-unverified; a correctly qualified
// alias passes and training stays skipped.
test("foreign-namespace header slots fail closed; alias and training unchanged", () => {
  const alias = bulletinXml({ infoType: "取消" }).replace("<InfoType>取消</InfoType>",
    '<ib:InfoType xmlns:ib="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">取消</ib:InfoType>');
  assert.equal(parseTyphoonBulletin(alias, url60).ok, true);
  const foreign = bulletinXml({ infoType: "取消" }).replace("<InfoType>取消</InfoType>",
    '<x:InfoType xmlns:x="urn:foreign">取消</x:InfoType>');
  const res = parseTyphoonBulletin(foreign, url60);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "typhoon-identity-unverified");
  const training = bulletinXml({ status: "訓練", infoType: "取消" })
    .replace("<InfoType>取消</InfoType>",
      '<x:InfoType xmlns:x="urn:foreign">取消</x:InfoType>');
  assert.equal(parseTyphoonBulletin(training, url60).ok, true);
});

test("a status in another namespace cannot be treated as a drill", () => {
  const original = bulletinXml();
  const doc = original.replace(/<Control(\s|>)/, '<Control xmlns:other="urn:example:other"$1')
    .replace("<Status>通常</Status>", "<other:Status>訓練</other:Status>");
  assert.notEqual(doc, original);
  const res = parseTyphoonBulletin(doc, url60);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "typhoon-identity-unverified");
});


test("official ProbabilityCircle BasePoint is elementBasis, not meteorology", () => {
  const xml = bulletinXml();
  assert.deepEqual(parseTyphoonBulletin(xml, url60).data?.forecasts[0].center, { lat: 31.7, lon: 130.5 });
  const bad = xml.replace(/<jmx_eb:BasePoint [^>]*type="中心位置（度）"/u, '<BasePoint type="中心位置（度）"')
    .replace("</jmx_eb:BasePoint>", "</BasePoint>");
  assert.notEqual(bad, xml);
  assert.equal(parseTyphoonBulletin(bad, url60).error?.code, "typhoon-identity-unverified");
});


test("Q-09 slice 40: invalid character references fail closed, valid ones decode", () => {
  const base = bulletinXml();
  const title = "<Title>台風解析・予報情報</Title>";
  const encoded = parseTyphoonBulletin(
    base.replace(title, "<Title>&#x53f0;&#x98a8;解析・予報情報</Title>"),
    url60,
  );
  assert.equal(encoded.ok, true);
  assert.equal(encoded.data.title, "台風解析・予報情報");
  for (const bad of ["&#0;", "&#xD800;", "&foo;", "\u0000"]) {
    const res = parseTyphoonBulletin(
      base.replace(title, `<Title>${bad}</Title>`),
      url60,
    );
    assert.equal(res.ok, false, bad);
    assert.equal(res.error.kind, "parse", bad);
    assert.equal(res.error.code, "typhoon-identity-unverified", bad);
  }
});

// Q-09 slice 86: title and name part are single-line; controls fail
// closed, and a cancellation title carrying one is an error, never a
// presented cancellation. Ordinary names parse as before.
test("parseTyphoonBulletin: title/name controls fail closed", () => {
  assert.equal(parseTyphoonBulletin(bulletinXml(), url60).data.name, "MORAKOT");
  for (const xml of [
    bulletinXml().replace("<Title>台風解析・予報情報</Title>", "<Title>台風解析\n・予報情報</Title>"),
    bulletinXml({ infoType: "取消" }).replace(
      "<Title>台風解析・予報情報</Title>", "<Title>台風解析\t・予報情報</Title>"),
    bulletinXml({ infos: analysisInfo({ name: "MORA\tKOT" }) }),
    bulletinXml({ infos: analysisInfo({ nameKana: "モーラ\nコット" }) }),
    bulletinXml({ infos: analysisInfo({ number: "26\r08" }) }),
  ]) {
    const res = parseTyphoonBulletin(xml, url60);
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "parse");
    assert.equal(res.error.code, "typhoon-identity-unverified");
  }
});

// XML list separators are accepted in qualified PublishingOffice text.
test("publishing office allows XML list whitespace; training unchanged", () => {
  const office = "<PublishingOffice>気象庁予報部</PublishingOffice>";
  const joint = "<PublishingOffice>気象庁予報部\n東京管区気象台&#9;大阪管区気象台</PublishingOffice>";
  assert.equal(parseTyphoonBulletin(bulletinXml().replace(office, joint), url60).ok, true);
  assert.equal(parseTyphoonBulletin(bulletinXml({ status: "訓練" }).replace(office, joint), url60).ok, true);
  const invalid = parseTyphoonBulletin(bulletinXml().replace(office,
    "<PublishingOffice>気象庁予報部&#x7f;</PublishingOffice>"), url60);
  assert.equal(invalid.error?.code, "typhoon-identity-unverified");
});

// Q-09 slice 97: point class/location wording is single-line
// display text; operational controls keep the identity hold,
// training unchanged, ordinary wording unchanged.
test("point wording carrying controls fails closed", () => {
  const ok = parseTyphoonBulletin(bulletinXml(), url60);
  assert.equal(ok.ok, true);
  assert.equal(ok.data.analysis.location, "与論島の西北西約80km");
  for (const bad of [
    bulletinXml().replace("<Location>与論島の西北西約80km</Location>",
      "<Location>与論島の\n西北西約80km</Location>"),
    bulletinXml().replace(">台風(TY)</jmx_eb:TyphoonClass>",
      ">台風\t(TY)</jmx_eb:TyphoonClass>"),
  ]) {
    const res = parseTyphoonBulletin(bad, url60);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "typhoon-identity-unverified");
  }
  assert.equal(parseTyphoonBulletin(
    bulletinXml({ status: "訓練" }).replace(
      "<Location>与論島の西北西約80km</Location>",
      "<Location>与論島の\n西北西約80km</Location>"), url60).ok, true);
});

// Q-09 slice 100: bulletin clocks (Report/Target/MeteorologicalInfo
// DateTime) are exposed single-line text and Date.parse tolerates
// interior tab/newline; operational controls keep the identity
// hold, training unchanged, ordinary ISO clocks unchanged.
test("bulletin clocks carrying controls fail closed", () => {
  const ok = parseTyphoonBulletin(bulletinXml(), url60);
  assert.equal(ok.ok, true);
  assert.equal(ok.data.reportDateTime, "2026-08-04T03:50:00+09:00");
  for (const bad of [
    bulletinXml().replace(
      "<ReportDateTime>2026-08-04T03:50:00+09:00</ReportDateTime>",
      "<ReportDateTime>2026-08-04\t03:50:00</ReportDateTime>"),
    bulletinXml().replace(
      "<TargetDateTime>2026-08-04T03:00:00+09:00</TargetDateTime>",
      "<TargetDateTime>2026-08-04\n03:00:00</TargetDateTime>"),
    bulletinXml().replace(
      '<DateTime type="実況">2026-08-04T03:00:00+09:00</DateTime>',
      '<DateTime type="実況">2026-08-04\r03:00:00</DateTime>'),
  ]) {
    const res = parseTyphoonBulletin(bad, url60);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "typhoon-identity-unverified");
  }
  assert.equal(parseTyphoonBulletin(
    bulletinXml({ status: "訓練" }).replace(
      "<ReportDateTime>2026-08-04T03:50:00+09:00</ReportDateTime>",
      "<ReportDateTime>2026-08-04\t03:50:00</ReportDateTime>"),
    url60).ok, true);
});

test("typhoon clocks normalize only valid XML edge padding", () => {
  const xml = bulletinXml();
  const clean = parseTyphoonBulletin(xml, url60);
  assert.equal(clean.ok, true);
  for (const [before, after] of [[" \n", "\r\t "], ["&#10; ", "&#9;&#13;"]]) {
    const padded = xml.replace(
      /(<(ReportDateTime|TargetDateTime|DateTime type="[^"]+")>)([^<]+)(<\/(?:ReportDateTime|TargetDateTime|DateTime)>)/g,
      (_match, open, _tag, clock, close) => open + before + clock + after + close);
    assert.notEqual(padded, xml);
    const result = parseTyphoonBulletin(padded, url60);
    assert.equal(result.ok, true);
    assert.deepEqual(result.data, clean.data);
    assert.equal(result.source.publishedAt, clean.source.publishedAt);
  }
  for (const malformed of ["&#13; ", "&#10;2026-08-04&#9;03:00:00&#13;"]) {
    const bad = parseTyphoonBulletin(xml.replace(
      "2026-08-04T03:00:00+09:00</TargetDateTime>", malformed + "</TargetDateTime>"), url60);
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, "typhoon-identity-unverified");
  }
});
