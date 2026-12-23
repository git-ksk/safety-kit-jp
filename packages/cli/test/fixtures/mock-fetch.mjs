// Offline fetch stub for CLI tests, loaded into the CLI process with
// `node --import <this file> dist/index.js ...`.
//
// Why a preload instead of a production seam: every core/watcher
// client defaults to the global `fetch` at call time
// (`options.fetchFn ?? fetch`), and the CLI deliberately exposes no
// fetch-injection flag. Replacing globalThis.fetch before the CLI
// module loads therefore exercises the real CLI surface (argument
// parsing, formatting, exit codes) end to end with zero network and
// zero production-code changes.
//
// Any URL this stub does not recognize throws, so a test can never
// silently reach the real network: an unexpected endpoint fails the
// command closed (network error) instead of leaking a request.
//
// Scenario selection via SKJ_CLI_TEST_SCENARIO:
//   ok               synthetic success responses for every endpoint
//   ok-v2            like ok, but warnings/quakes changed (watch diff)
//   warnings-empty   bulletin with only "発表警報・注意報はなし"
//   warnings-no-municipality  bulletin without a municipality block
//   warnings-partial-all-unusable  same bulletin; every other source returns 503
//   warnings-dup-municipality bulletin with duplicate municipality blocks
//   tsunami-10 / tsunami-over-10 / tsunami-no-band   same 10, different labels
//   tsunami-none     eqvol long feed without any VTSE41/42 entry
//   typhoon-none     extra long feed without any VPTW60-65 entry
//   typhoon-ended    one ended (dissipated) + stale VPTW60 bulletin
//   typhoon-cancelled newest VPTW60 bulletin is a cancellation
//   typhoon-stale-partial stale VPTW60 bulletin + unchecked VPTW61 slot
//   hazard-all-error every hazard tile returns HTTP 503
//   hazard-tile-truncated flood tile body is a truncated PNG; rest as ok
//   hazard-tiles-truncated flood and tsunami tiles are truncated PNGs
//   hazard-tile-html flood tile is an HTTP 200 HTML error page
//   hazard-tiles-html flood and tsunami tiles are HTML error pages
//   hazard-tile-empty flood tile is an HTTP 200 empty body
//   hazard-tiles-empty flood and tsunami tiles are empty bodies
//   hazard-tile-oversize flood tile is a 512x512 PNG
//   hazard-tiles-oversize flood and tsunami tiles are 512x512 PNGs
//   hazard-tile-interlaced flood tile is a 256x256 interlaced (Adam7) PNG
//   hazard-tiles-interlaced flood and tsunami tiles are interlaced PNGs
//   hazard-tile-unknown-critical flood tile carries an unknown critical PNG chunk
//   hazard-tiles-unknown-critical flood and tsunami tiles carry unknown critical chunks
//   hazard-tile(s)-unknown-ancillary same bytes except the ancillary bit and CRC
//   hazard-tile-bad-plte flood tile carries a malformed 4-byte PLTE chunk
//   hazard-tiles-bad-plte flood and tsunami tiles carry malformed PLTE chunks
//   hazard-tile-bad-filter flood tile final scanline filter byte is undefined (5)
//   hazard-tiles-bad-filter flood and tsunami final scanline filter bytes are undefined (5)
//   hazard-tile-bad-palette-index flood palette tile final index has no PLTE entry
//   hazard-tiles-bad-palette-index flood and tsunami palette tiles final indices have no PLTE entry
//   hazard-tile-idat-trailing flood tile IDAT has a byte after the zlib stream
//   hazard-tiles-idat-trailing flood and tsunami tile IDATs have bytes after the zlib stream
//   hazard-tile-palette flood tile is a 256x256 palette PNG, same pixel
//   hazard-tiles-palette flood and tsunami tiles are palette PNGs
//   hazard-trns-*    same truecolor IHDR/IDAT with different tRNS keys
//   http-error       every fetch returns HTTP 503
//   lookup-no-data   exact geocode at the existing offshore no-data fixture point
//   lookup-partial   elevation without hsrc; seismic missing the I60 band
//   geocode-partial  exact geocode + same-title candidate with no coordinate
//   geocode-unknown  sole candidate is official iLvl=-1 (coordinate unknown)
//   geocode-truncated complete exact candidate, then a truncated tail
//   network-error    every fetch throws
//   sink-error       like ok, but notification POSTs return HTTP 500
//
// Endpoint-specific no-data is keyed by input, mirroring the real
// services: elevation/seismic at (30, 145) (open sea) return their
// explicit no-data responses, and geocoding returns [] for a query
// containing 存在しない and two unrelated candidates for a query
// containing 曖昧 (ambiguous), otherwise one exact-match candidate.
//
// If SKJ_CLI_TEST_REQUEST_LOG names a file, each request is appended
// as one JSON line ({method, url}) so tests can assert that invalid
// input is rejected before any fetch, and that flags reach the
// upstream URL. Only ever point this at a temp file in tests: sink
// URLs are credentials in real use.
import { completeSeismicJson, truncatedSeismicJson } from "../../../core/test/fixtures/downstream-lookup-contract.mjs";
import { appendFileSync } from "node:fs";
import { hazardTileMockResponse, hazardTileReceipt } from "../../../core/test/fixtures/hazard-tiles-synthetic.mjs";
import { WARNING_FEED_XML, warningBulletinFixture } from "../../../core/test/fixtures/warnings-synthetic.mjs";

const scenario = process.env.SKJ_CLI_TEST_SCENARIO ?? "ok";
const requestLog = process.env.SKJ_CLI_TEST_REQUEST_LOG;
const tileResponseLog = process.env.SKJ_CLI_TEST_TILE_RESPONSE_LOG;
// Opt-in child-process clock for bulletin-age assertions; leave
// all other scenarios and explicit timestamps unchanged.
const fixedNow = process.env.SKJ_CLI_TEST_NOW;
if (fixedNow !== undefined) {
  const now = Date.parse(fixedNow);
  if (!Number.isFinite(now)) throw new Error("invalid SKJ_CLI_TEST_NOW");
  globalThis.Date = new Proxy(Date, {
    construct(target, args, newTarget) {
      return Reflect.construct(target, args.length ? args : [now], newTarget);
    },
    apply(target) { return new target(now).toString(); },
    get(target, key, receiver) {
      return key === "now" ? () => now : Reflect.get(target, key, receiver);
    },
  });
}


function logRequest(method, url, redirect) {
  if (requestLog) {
    appendFileSync(requestLog, `${JSON.stringify({ method, url, ...(scenario.startsWith("hazard-trns-") || ["hazard-tile-truncated", "hazard-tiles-truncated", "hazard-tiles-complete", "hazard-tile-corrupt", "hazard-tiles-corrupt", "hazard-tile-html", "hazard-tiles-html", "hazard-tile-empty", "hazard-tiles-empty", "hazard-tile-oversize", "hazard-tiles-oversize", "hazard-tile-interlaced", "hazard-tiles-interlaced", "hazard-tile-palette", "hazard-tiles-palette", "hazard-tile-unknown-critical", "hazard-tiles-unknown-critical", "hazard-tile-unknown-ancillary", "hazard-tiles-unknown-ancillary", "hazard-tile-bad-plte", "hazard-tiles-bad-plte", "hazard-tile-bad-filter", "hazard-tiles-bad-filter", "hazard-tile-bad-palette-index", "hazard-tiles-bad-palette-index", "hazard-tile-idat-trailing", "hazard-tiles-idat-trailing"].includes(scenario) ? { redirect } : {}) })}\n`);
  }
}

// --- JMA tsunami (VTSE41) -------------------------------------------
// Synthetic bulletin mirroring the official sample structure:
// 宮城県 大津波警報：発表（巨大・ただちに津波来襲と予測）,
// 岩手県 津波警報（３ｍ）, 青森県太平洋沿岸 津波予報（０．２ｍ未満）.
const TSUNAMI_BULLETIN_XML =
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<Report><Control><Title>津波警報・注意報・予報a</Title>` +
  `<Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>` +
  `<Head><Title>大津波警報・津波警報・津波予報</Title>` +
  `<ReportDateTime>2026-12-09T09:00:00+09:00</ReportDateTime>` +
  `<EventID>20261209000000</EventID><InfoType>発表</InfoType>` +
  `<InfoKind>津波警報・注意報・予報</InfoKind>` +
  `<InfoKindVersion>1.0_1</InfoKindVersion></Head>` +
  `<Body><Tsunami><Forecast>` +
  `<Item><Area><Name>宮城県</Name><Code>220</Code></Area>` +
  `<Category><Kind><Name>大津波警報：発表</Name><Code>53</Code></Kind>` +
  `<LastKind><Name>津波なし</Name><Code>00</Code></LastKind></Category>` +
  `<FirstHeight><Condition>ただちに津波来襲と予測</Condition></FirstHeight>` +
  `<MaxHeight><TsunamiHeight type="津波の高さ" unit="m" condition="不明" description="巨大">NaN</TsunamiHeight></MaxHeight></Item>` +
  `<Item><Area><Name>岩手県</Name><Code>210</Code></Area>` +
  `<Category><Kind><Name>津波警報</Name><Code>51</Code></Kind>` +
  `<LastKind><Name>津波注意報</Name><Code>62</Code></LastKind></Category>` +
  `<FirstHeight><ArrivalTime>2026-12-09T09:30:00+09:00</ArrivalTime></FirstHeight>` +
  `<MaxHeight><TsunamiHeight type="津波の高さ" unit="m" description="３ｍ">3</TsunamiHeight></MaxHeight></Item>` +
  `<Item><Area><Name>青森県太平洋沿岸</Name><Code>201</Code></Area>` +
  `<Category><Kind><Name>津波予報（若干の海面変動）</Name><Code>71</Code></Kind>` +
  `<LastKind><Name>津波なし</Name><Code>00</Code></LastKind></Category>` +
  `<MaxHeight><TsunamiHeight type="津波の高さ" unit="m" description="０．２ｍ未満">0.2</TsunamiHeight></MaxHeight></Item>` +
  `</Forecast></Tsunami></Body></Report>`;

const EQVOL_FEED_XML =
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<feed xmlns="http://www.w3.org/2005/Atom">` +
  `<entry><title>津波警報・注意報・予報</title>` +
  `<updated>2026-12-09T00:01:00Z</updated>` +
  `<link href="https://www.data.jma.go.jp/developer/xml/data/20261209000100_0_VTSE41_010000.xml"/></entry>` +
  `</feed>`;

const EQVOL_FEED_NO_TSUNAMI_XML =
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<feed xmlns="http://www.w3.org/2005/Atom">` +
  `<entry><title>震源・震度情報</title>` +
  `<updated>2026-12-09T00:02:00Z</updated>` +
  `<link href="https://www.data.jma.go.jp/developer/xml/data/20261209000200_0_VXSE53_010000.xml"/></entry>` +
  `</feed>`;


// --- JMA typhoon (VPTW60-65) ----------------------------------------
// Synthetic bulletins mirroring the official spec structure (same
// shape as packages/core/test/typhoon.test.mjs). Report/valid times
// are relative to now so staleness (>6h) is deterministic: "ok" has
// two fresh bulletins, "typhoon-ended" one ended+stale bulletin,
// "typhoon-cancelled" a cancellation, "typhoon-none" no VPTW entry.
const EB = 'xmlns:jmx_eb="http://xml.kishou.go.jp/jmaxml1/elementBasis1/"';
const hoursFromNow = (h) => new Date(Date.now() + h * 3600_000).toISOString();

function typhoonBulletinXml({
  name = "MORAKOT",
  nameKana = "モーラコット",
  number = "2608",
  eventId = "TC2608",
  remark = "",
  infoType = "発表",
  reportHoursAgo = 1,
  forecasts = true,
  stormWarningArea = true,
} = {}) {
  const report = hoursFromNow(-reportHoursAgo);
  const analysis =
    `<MeteorologicalInfo><DateTime type="実況">${hoursFromNow(-reportHoursAgo - 1)}</DateTime><Item>` +
    `<Kind><Property><Type>呼称</Type><TyphoonNamePart>` +
    `<Name>${name}</Name><NameKana>${nameKana}</NameKana>` +
    `<Number>${number}</Number><Remark>${remark}</Remark>` +
    `</TyphoonNamePart></Property></Kind>` +
    `<Kind><Property><Type>階級</Type><ClassPart>` +
    `<jmx_eb:TyphoonClass ${EB} type="熱帯擾乱種類">台風(TY)</jmx_eb:TyphoonClass>` +
    `<jmx_eb:AreaClass ${EB} type="大きさ階級">大型</jmx_eb:AreaClass>` +
    `<jmx_eb:IntensityClass ${EB} type="強さ階級">非常に強い</jmx_eb:IntensityClass>` +
    `</ClassPart></Property></Kind>` +
    `<Kind><Property><Type>中心</Type><CenterPart>` +
    `<jmx_eb:Coordinate ${EB} type="中心位置（度）" condition="正確">+27.4+127.7/</jmx_eb:Coordinate>` +
    `<Location>与論島の西北西約80km</Location>` +
    `<jmx_eb:Direction ${EB} type="移動方向" unit="１６方位漢字">北</jmx_eb:Direction>` +
    `<jmx_eb:Speed ${EB} type="移動速度" unit="km/h">25</jmx_eb:Speed>` +
    `<jmx_eb:Pressure ${EB} type="中心気圧" unit="hPa">940</jmx_eb:Pressure>` +
    `</CenterPart></Property></Kind>` +
    `<Kind><Property><Type>風</Type><WindPart>` +
    `<jmx_eb:WindSpeed ${EB} type="最大風速" condition="中心付近" unit="m/s">45</jmx_eb:WindSpeed>` +
    `<jmx_eb:WindSpeed ${EB} type="最大瞬間風速" unit="m/s">65</jmx_eb:WindSpeed>` +
    `</WindPart>` +
    `<WarningAreaPart type="暴風域"><jmx_eb:Circle ${EB}><jmx_eb:Axes>` +
    `<jmx_eb:Axis><jmx_eb:Direction type="方向" unit="８方位漢字">南東</jmx_eb:Direction>` +
    `<jmx_eb:Radius unit="km" type="半径">350</jmx_eb:Radius></jmx_eb:Axis>` +
    `<jmx_eb:Axis><jmx_eb:Direction type="方向" unit="８方位漢字">北西</jmx_eb:Direction>` +
    `<jmx_eb:Radius unit="km" type="半径">190</jmx_eb:Radius></jmx_eb:Axis>` +
    `</jmx_eb:Axes></jmx_eb:Circle></WarningAreaPart>` +
    `<WarningAreaPart type="強風域"><jmx_eb:Circle ${EB}><jmx_eb:Axes><jmx_eb:Axis>` +
    `<jmx_eb:Direction type="方向" unit="８方位漢字">南東</jmx_eb:Direction>` +
    `<jmx_eb:Radius unit="km" type="半径">650</jmx_eb:Radius>` +
    `</jmx_eb:Axis></jmx_eb:Axes></jmx_eb:Circle></WarningAreaPart>` +
    `</Property></Kind><Area><Name>熱帯低気圧</Name></Area></Item></MeteorologicalInfo>`;
  const forecast = forecasts
    ? `<MeteorologicalInfo><DateTime type="予報 24 時間後">${hoursFromNow(23)}</DateTime><Item>` +
      `<Kind><Property><Type>階級</Type><ClassPart>` +
      `<jmx_eb:TyphoonClass ${EB} type="熱帯擾乱種類">台風(TY)</jmx_eb:TyphoonClass>` +
      `<jmx_eb:IntensityClass ${EB} type="強さ階級">強い</jmx_eb:IntensityClass>` +
      `</ClassPart></Property></Kind>` +
      `<Kind><Property><Type>中心</Type><CenterPart>` +
      `<ProbabilityCircle type="予報円">` +
      `<jmx_eb:BasePoint ${EB} type="中心位置（度）">+31.7+130.5/</jmx_eb:BasePoint>` +
      `<jmx_eb:Axes ${EB}><jmx_eb:Axis>` +
      `<jmx_eb:Direction type="方向" condition="全域" unit="８方位漢字"/>` +
      `<jmx_eb:Radius type="７０パーセント確率半径" unit="km">190</jmx_eb:Radius>` +
      `</jmx_eb:Axis></jmx_eb:Axes></ProbabilityCircle>` +
      `<Location>鹿児島市付近</Location>` +
      `<jmx_eb:Direction ${EB} type="移動方向" unit="１６方位漢字">北東</jmx_eb:Direction>` +
      `<jmx_eb:Speed ${EB} type="移動速度" unit="km/h">30</jmx_eb:Speed>` +
      `<jmx_eb:Pressure ${EB} type="中心気圧" unit="hPa">950</jmx_eb:Pressure>` +
      `</CenterPart></Property></Kind>` +
      `<Kind><Property><Type>風</Type><WindPart>` +
      `<jmx_eb:WindSpeed ${EB} type="最大風速" condition="中心付近" unit="m/s">40</jmx_eb:WindSpeed>` +
      `<jmx_eb:WindSpeed ${EB} type="最大瞬間風速" unit="m/s">60</jmx_eb:WindSpeed>` +
      `</WindPart>` +
      (stormWarningArea
        ? `<WarningAreaPart type="暴風警戒域"><jmx_eb:Circle ${EB}><jmx_eb:Axes><jmx_eb:Axis>` +
          `<jmx_eb:Direction type="方向" unit="８方位漢字">南東</jmx_eb:Direction>` +
          `<jmx_eb:Radius unit="km" type="半径">540</jmx_eb:Radius>` +
          `</jmx_eb:Axis></jmx_eb:Axes></jmx_eb:Circle></WarningAreaPart>`
        : "") +
      `</Property></Kind><Area><Name>熱帯低気圧</Name></Area></Item></MeteorologicalInfo>`
    : "";
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">` +
    `<Control><Title>台風解析・予報情報（５日予報）（Ｈ３０）</Title>` +
    `<Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>` +
    `<Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">` +
    `<Title>台風解析・予報情報</Title>` +
    `<ReportDateTime>${report}</ReportDateTime>` +
    `<TargetDateTime>${hoursFromNow(-reportHoursAgo - 1)}</TargetDateTime>` +
    `<EventID>${eventId}</EventID><InfoType>${infoType}</InfoType>` +
    `<Serial>12</Serial><InfoKind>台風解析・予報情報（５日予報）</InfoKind>` +
    `<InfoKindVersion>1.0_2</InfoKindVersion></Head>` +
    `<Body xmlns="http://xml.kishou.go.jp/jmaxml1/body/meteorology1/">` +
    (infoType === "取消"
      ? `<Text>取消</Text>`
      : `<MeteorologicalInfos type="台風情報">${analysis}${forecast}</MeteorologicalInfos>`) +
    `</Body></Report>`
  );
}

function typhoonFeedXml(entries) {
  const items = entries
    .map(
      (e) =>
        `<entry><title>${e.title ?? "台風解析・予報情報（５日予報）（Ｈ３０）"}</title>` +
        `<updated>${e.updated}</updated><link href="${e.link}"/></entry>`,
    )
    .join("");
  return `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${items}</feed>`;
}

const TYPHOON_URL60 =
  "https://www.data.jma.go.jp/developer/xml/data/20260803185000_0_VPTW60_010000.xml";
const TYPHOON_URL61 =
  "https://www.data.jma.go.jp/developer/xml/data/20260803191000_0_VPTW61_010000.xml";

function typhoonScenario() {
  if (scenario === "typhoon-partial" || scenario === "typhoon-stale-partial") {
    const training = Array.from({ length: 12 }, (_, i) => ({
      updated: hoursFromNow(-2 - i),
      link: "https://www.data.jma.go.jp/developer/xml/data/training_VPTW61_" + i + ".xml",
    }));
    const bulletin = typhoonBulletinXml().replace("<Status>通常</Status>", "<Status>訓練</Status>");
    // Stale variant: the only operational bulletin is 8 hours old
    // (>6h stale threshold) while the VPTW61 slot stays unchecked.
    const reportHoursAgo = scenario === "typhoon-stale-partial" ? 8 : 1;
    return {
      feed: typhoonFeedXml([{ updated: hoursFromNow(-reportHoursAgo), link: TYPHOON_URL60 }, ...training]),
      bulletins: { [TYPHOON_URL60]: typhoonBulletinXml({ reportHoursAgo }), ...Object.fromEntries(training.map((e) => [e.link, bulletin])) },
    };
  }
  if (scenario === "typhoon-none") {
    return {
      feed: typhoonFeedXml([
        {
          title: "震源・震度情報",
          updated: hoursFromNow(-1),
          link: "https://www.data.jma.go.jp/developer/xml/data/20261209000200_0_VXSE53_010000.xml",
        },
      ]),
      bulletins: {},
    };
  }
  if (scenario === "typhoon-ended" || scenario === "typhoon-ended-held") {
    const reportHoursAgo = scenario === "typhoon-ended" ? 8 : 1;
    return {
      feed: typhoonFeedXml([{ updated: hoursFromNow(-reportHoursAgo), link: TYPHOON_URL60 }]),
      bulletins: {
        [TYPHOON_URL60]: typhoonBulletinXml({
          remark: "台風消滅（温帯低気圧化）",
          reportHoursAgo,
          forecasts: false,
        }),
      },
    };
  }
  if (scenario === "typhoon-cancelled") {
    return {
      feed: typhoonFeedXml([{ updated: hoursFromNow(-1), link: TYPHOON_URL60 }]),
      bulletins: {
        [TYPHOON_URL60]: typhoonBulletinXml({ infoType: "取消" }),
      },
    };
  }
  // ok (and watch scenarios): two simultaneous fresh bulletins; the
  // second forecast omits 暴風警戒域 (absent must not read as safe).
  return {
    feed: typhoonFeedXml([
      { updated: hoursFromNow(-1), link: TYPHOON_URL60 },
      { updated: hoursFromNow(-2), link: TYPHOON_URL61 },
    ]),
    bulletins: {
      [TYPHOON_URL60]: typhoonBulletinXml(),
      [TYPHOON_URL61]: typhoonBulletinXml({
        name: "SAMPLE",
        nameKana: "サンプル",
        number: "2609",
        eventId: "TC2609",
        reportHoursAgo: 2,
        stormWarningArea: false,
      }),
    },
  };
}

// --- P2P quakes -----------------------------------------------------

function quake(time, maxScale, name, magnitude, depth, domesticTsunami = "None", foreignTsunami) {
  return {
    code: 551,
    earthquake: {
      domesticTsunami,
      ...(foreignTsunami !== undefined ? { foreignTsunami } : {}),
      hypocenter: { depth, latitude: 35.4, longitude: 139.6, magnitude, name },
      maxScale,
      time,
    },
  };
}

const QUAKES = [
  quake("2026/12/09 07:50:00", 45, "神奈川県東部", 4.2, 30),
  quake("2026/12/09 06:10:00", 30, "千葉県北西部", 3.1, 60),
  quake("2026/12/09 01:05:00", 10, "茨城県南部", 2.4, 40),
];

const QUAKES_TSUNAMI = [
  quake("2026/12/09 08:00:00", 50, "岩手県沖", 6.0, 30, "Warning"),
  quake("2026/12/09 07:00:00", 45, "宮城県沖", 5.5, 40, "Watch"),
  quake("2026/12/09 06:00:00", 40, "福島県沖", 5.0, 50, "Checking"),
  quake("2026/12/09 05:00:00", 30, "茨城県沖", 4.5, 60, "NonEffective"),
  quake("2026/12/09 04:00:00", 30, "千葉県沖", 4.0, 70, "Unknown"),
  // Schema drift: an unrecognized assessment must read as unknown,
  // never as no tsunami concern.
  quake("2026/12/09 03:00:00", 30, "神奈川県沖", 4.0, 80, "MajorWarning", "Warning\nPacific"),
  { ...quake("2026/12/09 02:00:00", 20, "静岡県沖", 3.5, 0, "None", "WarningPacificWide"), issue: { type: "Foreign" } },
  quake("2026/12/09 01:00:00", 20, "制御\n文字", 3.5, 90, "No\nne"),
];

const QUAKES_V2 = [
  quake("2026/12/09 09:15:00", 50, "東京湾", 4.8, 20),
  ...QUAKES,
];

// --- Fetch stub -----------------------------------------------------

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const method = init.method ?? "GET";
  logRequest(method, url, init.redirect);

  if (scenario === "network-error") {
    throw new Error("offline (CLI test stub)");
  }
  if (scenario === "http-error") {
    return new Response("service unavailable (CLI test stub)", { status: 503 });
  }

  const u = new URL(url);
  // lookup-outage-*: geocoding succeeds, every downstream lookup is
  // down (HTTP 503 or connection failure), to pin that a downstream
  // outage is not reported as a geocoding failure or empty data.
  if (scenario.startsWith("lookup-outage-") &&
      u.hostname !== "geocode.csis.u-tokyo.ac.jp") {
    if (scenario === "lookup-outage-network") {
      throw new Error("offline downstream (CLI test stub)");
    }
    return new Response("service unavailable (CLI test stub)", { status: 503 });
  }
  if (scenario === "warnings-partial-all-unusable" &&
      !(u.hostname === "www.data.jma.go.jp" &&
        (u.pathname.endsWith("/regular.xml") || u.pathname.endsWith("test_VPWS50.xml")))) {
    return new Response("service unavailable (CLI test stub)", { status: 503 });
  }

  // Notification sinks (ntfy / Discord): tests only ever pass
  // example.invalid URLs. Success unless the scenario says otherwise.
  if (method === "POST" && (u.hostname.endsWith(".invalid") || url === "https://hooks.slack.com/services/TMOCK/BMOCK/SECRET-MOCK")) {
    return scenario === "sink-error"
      ? new Response("sink error (CLI test stub)", { status: 500 })
      : new Response("ok", { status: 200 });
  }

  // JMA feed + bulletin.
  if (u.hostname === "www.data.jma.go.jp" && u.pathname.endsWith("/regular.xml")) {
    return new Response(WARNING_FEED_XML, { status: 200 });
  }
  if (u.hostname === "www.data.jma.go.jp" && u.pathname.endsWith("test_VPWS50.xml")) {
    return new Response(warningBulletinFixture(scenario), { status: 200 });
  }

  if (u.hostname === "www.data.jma.go.jp" && u.pathname.endsWith("/eqvol_l.xml")) {
    return new Response(
      scenario === "tsunami-none" ? EQVOL_FEED_NO_TSUNAMI_XML : EQVOL_FEED_XML,
      { status: 200 },
    );
  }
  if (u.hostname === "www.data.jma.go.jp" && u.pathname.includes("_VTSE41_")) {
    const numericBand = {
      "tsunami-10": 'description="１０ｍ">10',
      "tsunami-over-10": 'description="１０ｍ超">10',
      "tsunami-no-band": '>10',
    }[scenario];
    const xml = numericBand
      ? TSUNAMI_BULLETIN_XML.replace('condition="不明" description="巨大">NaN', numericBand)
      : TSUNAMI_BULLETIN_XML;
    return new Response(xml, { status: 200 });
  }
  if (u.hostname === "www.data.jma.go.jp" && u.pathname.endsWith("/extra_l.xml")) {
    return new Response(typhoonScenario().feed, { status: 200 });
  }
  if (u.hostname === "www.data.jma.go.jp" && /_VPTW6[0-5]_/.test(u.pathname)) {
    const body = typhoonScenario().bulletins[url];
    if (body !== undefined) return new Response(body, { status: 200 });
    return new Response("not found", { status: 404 });
  }

  // P2P地震情報. Honor ?limit= like the real API.
  if (u.hostname === "api.p2pquake.net") {
    const limit = Number(u.searchParams.get("limit") ?? "10");
    const all = scenario === "ok-v2" ? QUAKES_V2 : scenario === "quakes-tsunami" ? QUAKES_TSUNAMI : QUAKES;
    return Response.json(all.slice(0, limit));
  }

  // CSIS Simple Geocoding (XML). See header for query keying.
  if (u.hostname === "geocode.csis.u-tokyo.ac.jp") {
    const q = u.searchParams.get("addr") ?? "";
    const xml = (iConf, candidates) =>
      new Response(
        `<results><query>${q}</query><geodetic>wgs1984</geodetic><iConf>${iConf}</iConf>` +
          candidates.map((c) =>
            `<candidate><address>${c.address}</address><longitude>${c.lon}</longitude>` +
            `<latitude>${c.lat}</latitude><iLvl>${c.iLvl}</iLvl></candidate>`,
          ).join("") + "</results>",
        { status: 200, headers: { "content-type": "text/xml" } },
      );
    if (q.includes("存在しない")) return xml(3, []);
    if (q.includes("曖昧")) {
      return xml(4, [
        { address: "神奈川県/横浜市/西区/高島二丁目/16番", lon: 139.623001, lat: 35.465988, iLvl: 7 },
        { address: "青森県/上北郡/横浜町", lon: 141.247498, lat: 41.083328, iLvl: 3 },
      ]);
    }
    if (scenario === "lookup-no-data") {
      return xml(5, [{ address: q, lon: 145, lat: 30, iLvl: 7 }]);
    }
    if (scenario === "geocode-partial") {
      return xml(5, [
        { address: q, lon: 139.6223, lat: 35.4657, iLvl: 7 },
        { address: q, lon: "", lat: "", iLvl: 7 },
      ]);
    }
    if (scenario === "geocode-unknown") {
      return xml(5, [{ address: q, lon: -99999.9, lat: -99999.9, iLvl: -1 }]);
    }
    if (scenario === "geocode-truncated") {
      // A complete exact candidate followed by a cut-off second
      // candidate: the partial body must not let the first
      // candidate be adopted.
      return new Response(
        `<results><query>${q}</query><geodetic>wgs1984</geodetic><iConf>5</iConf>` +
          `<candidate><address>${q}</address><longitude>139.6223</longitude>` +
          `<latitude>35.4657</latitude><iLvl>7</iLvl></candidate>` +
          `<candidate><address>${q}</address><longitude>139.6`,
        { status: 200, headers: { "content-type": "text/xml" } },
      );
    }
    // Exact-title candidate at Yokohama station coordinates.
    return xml(5, [{ address: q, lon: 139.6223, lat: 35.4657, iLvl: 7 }]);
  }

  // GSI elevation API. (30, 145) is open sea: explicit no-data.
  if (u.hostname === "cyberjapandata2.gsi.go.jp") {
    const lat = Number(u.searchParams.get("lat"));
    const lon = Number(u.searchParams.get("lon"));
    if (lat === 30 && lon === 145) {
      return Response.json({ elevation: "-----", hsrc: "-----" });
    }
    if (scenario === "lookup-partial") {
      // A value without its provenance (hsrc) is partial data.
      return Response.json({ elevation: 3.6 });
    }
    if (scenario === "lookup-truncated") {
      // Complete-looking value, body cut off before it ends.
      return new Response('{"elevation":3.6,"hsrc":"1m', {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    return Response.json({ elevation: 3.6, hsrc: "1m（レーザ）" });
  }

  // J-SHIS seismic hazard. metaData must echo the requested
  // version/case/eqcode from the URL path, or core refuses the data.
  if (u.hostname === "www.j-shis.bosai.go.jp") {
    const position = u.searchParams.get("position") ?? "";
    if (position === "145,30") {
      return Response.json(
        {
          type: "FeatureCollection",
          status: "Error",
          error: { code: "NOT_FOUND", message: "No data is found for the query" },
          features: [{ geometry: { coordinates: [[]] } }],
        },
        { status: 404 },
      );
    }
    if (scenario === "lookup-truncated" || scenario === "lookup-truncated-repaired") {
      return new Response(scenario === "lookup-truncated" ? truncatedSeismicJson : completeSeismicJson,
        { status: 200, headers: { "content-type": "application/json" } });
    }
    const parts = u.pathname.split("/").filter(Boolean);
    // .../pshm/<version>/<case>/<eqcode>/meshinfo.geojson
    const [version, probabilityCase, eqcode] = parts.slice(-4, -1);
    return Response.json({
      type: "FeatureCollection",
      status: "Success",
      features: [
        {
          type: "Feature",
          geometry: { type: "Polygon", coordinates: [] },
          properties: {
            meshcode: "5339145944",
            T30_I45_PS: "0.900000",
            T30_I50_PS: "0.800000",
            T30_I55_PS: "0.500000",
            // lookup-partial omits the strongest band: the remaining
            // three must not be shown as a complete answer.
            ...(scenario === "lookup-partial"
              ? {}
              : { T30_I60_PS: "0.100000" }),
          },
        },
      ],
      metaData: { meshcode: "5339145944", version, case: probabilityCase, eqcode },
    });
  }

  // Hazard-map tiles: flood colored, inland-flood colored with its
  // legend color 247,245,169 (0.1-0.5m), tsunami clear, rest no-tile.
  if (u.hostname === "disaportaldata.gsi.go.jp") {
    if (scenario === "hazard-all-error") {
      return new Response("tile error (CLI test stub)", { status: 503 });
    }
    const response = hazardTileMockResponse(u, {
      truncateFlood:
        scenario === "hazard-tile-truncated" ||
        scenario === "hazard-tiles-truncated",
      truncateTsunami: scenario === "hazard-tiles-truncated",
      corruptFlood:
        scenario === "hazard-tile-corrupt" ||
        scenario === "hazard-tiles-corrupt",
      corruptTsunami: scenario === "hazard-tiles-corrupt",
      htmlFlood:
        scenario === "hazard-tile-html" ||
        scenario === "hazard-tiles-html",
      htmlTsunami: scenario === "hazard-tiles-html",
      emptyFlood:
        scenario === "hazard-tile-empty" ||
        scenario === "hazard-tiles-empty",
      emptyTsunami: scenario === "hazard-tiles-empty",
      oversizeFlood:
        scenario === "hazard-tile-oversize" ||
        scenario === "hazard-tiles-oversize",
      oversizeTsunami: scenario === "hazard-tiles-oversize",
      interlacedFlood:
        scenario === "hazard-tile-interlaced" ||
        scenario === "hazard-tiles-interlaced",
      interlacedTsunami: scenario === "hazard-tiles-interlaced",
      paletteFlood:
        scenario === "hazard-tile-palette" ||
        scenario === "hazard-tiles-palette",
      paletteTsunami: scenario === "hazard-tiles-palette",
      privateChunkFlood: ["hazard-tile-unknown-critical", "hazard-tiles-unknown-critical"].includes(scenario)
        ? "critical" : ["hazard-tile-unknown-ancillary", "hazard-tiles-unknown-ancillary"].includes(scenario)
          ? "ancillary" : undefined,
      privateChunkTsunami: scenario === "hazard-tiles-unknown-critical"
        ? "critical" : scenario === "hazard-tiles-unknown-ancillary" ? "ancillary" : undefined,
      badPlteFlood:
        scenario === "hazard-tile-bad-plte" ||
        scenario === "hazard-tiles-bad-plte",
      badPlteTsunami: scenario === "hazard-tiles-bad-plte",
      badFilterFlood:
        scenario === "hazard-tile-bad-filter" ||
        scenario === "hazard-tiles-bad-filter",
      badFilterTsunami: scenario === "hazard-tiles-bad-filter",
      badPaletteIndexFlood:
        scenario === "hazard-tile-bad-palette-index" ||
        scenario === "hazard-tiles-bad-palette-index",
      badPaletteIndexTsunami: scenario === "hazard-tiles-bad-palette-index",
      idatTrailingFlood:
        scenario === "hazard-tile-idat-trailing" ||
        scenario === "hazard-tiles-idat-trailing",
      idatTrailingTsunami: scenario === "hazard-tiles-idat-trailing",
      trnsMode: scenario.startsWith("hazard-trns-") ? scenario.slice("hazard-trns-".length) : undefined,
    });
    if (tileResponseLog) {
      const receipt = await hazardTileReceipt(url, response);
      if (receipt) appendFileSync(tileResponseLog, JSON.stringify(receipt) + "\n");
    }
    return response;
  }

  throw new Error(`unexpected fetch in CLI test (offline stub): ${method} ${url}`);
};
