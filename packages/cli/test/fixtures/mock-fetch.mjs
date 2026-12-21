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
//   http-error       every fetch returns HTTP 503
//   lookup-no-data   exact geocode at the existing offshore no-data fixture point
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
import { appendFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const scenario = process.env.SKJ_CLI_TEST_SCENARIO ?? "ok";
const requestLog = process.env.SKJ_CLI_TEST_REQUEST_LOG;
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


function logRequest(method, url) {
  if (requestLog) {
    appendFileSync(requestLog, `${JSON.stringify({ method, url })}\n`);
  }
}

// --- JMA warnings ---------------------------------------------------

const WARNING_ITEMS = [
  { kind: "大雨警報", code: "03", status: "発表", area: "神奈川県", areaCode: "140000" },
  { kind: "強風注意報", code: "15", status: "継続", area: "神奈川県", areaCode: "140000" },
  { kind: "洪水警報", code: "04", status: "継続", area: "東京都", areaCode: "130000" },
  // Unknown phenomenon: must stay untranslated (marker, no guidance)
  // in easy/en output instead of being guessed at.
  { kind: "謎現象警報", code: "99", status: "発表", area: "千葉県", areaCode: "120000" },
];

// ok-v2: 東京都 洪水警報 cleared, 千葉県 波浪警報 newly issued.
const WARNING_ITEMS_V2 = [
  WARNING_ITEMS[0],
  WARNING_ITEMS[1],
  WARNING_ITEMS[3],
  { kind: "波浪警報", code: "08", status: "発表", area: "千葉県", areaCode: "120000" },
];

// Municipality-level items （市町村等 block), mirroring the real
// bulletin structure. ok: 横浜市 大雨警報 / 川崎市 強風注意報 /
// 相模原市 なし. ok-v2: 横浜市 cleared, 藤沢市 波浪警報 newly issued.
const MUNICIPALITY_ITEMS = [
  { kind: "大雨警報", code: "03", status: "発表", area: "横浜市", areaCode: "1410030" },
  { kind: "強風注意報", code: "15", status: "継続", area: "川崎市", areaCode: "1413050" },
];
const MUNICIPALITY_ITEMS_V2 = [
  { kind: "強風注意報", code: "15", status: "継続", area: "川崎市", areaCode: "1413050" },
  { kind: "波浪警報", code: "08", status: "発表", area: "藤沢市", areaCode: "1420510" },
];
const MUNICIPALITY_NONE = ["相模原市", "1415020"];

function bulletinXml(
  items,
  municipalityItems = MUNICIPALITY_ITEMS,
  municipalityBlocks = 1,
) {
  const next = items === WARNING_ITEMS_V2;
  const itemXml = items
    .map(
      (w) => `<Item><Kind><Name>${w.kind}</Name><Code>${w.code}</Code>` +
        `<Status>${w.status}</Status>` +
        `<DateTime type="発表時刻">2026-12-09T08:00:00+09:00</DateTime></Kind>` +
        `<Area><Name>${w.area}</Name><Code>${w.areaCode}</Code></Area></Item>`,
    )
    .join("");
  const noneXml =
    `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
    `<Area><Name>上川地方</Name><Code>012010</Code></Area></Item>` +
    (next ? `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
      `<Area><Name>東京都</Name><Code>130000</Code></Area></Item>` : "");
  const municipalityXml = (municipalityItems ?? [])
    .map(
      (w) => `<Item><Kind><Name>${w.kind}</Name><Code>${w.code}</Code>` +
        `<Status>${w.status}</Status>` +
        `<DateTime type="発表時刻">2026-12-09T08:00:00+09:00</DateTime></Kind>` +
        `<Area><Name>${w.area}</Name><Code>${w.areaCode}</Code></Area></Item>`,
    )
    .join("");
  const municipalityNoneXml =
    `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
    `<Area><Name>${MUNICIPALITY_NONE[0]}</Name>` +
    `<Code>${MUNICIPALITY_NONE[1]}</Code></Area></Item>` +
    // 横浜市 stays a known municipality in ok-v2 (cleared there).
    ((municipalityItems ?? []).some((w) => w.area === "横浜市")
      ? ""
      : `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
        `<Area><Name>横浜市</Name><Code>1410030</Code></Area></Item>`);
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Report><Control><Title>気象警報・注意報（Ｒ０６）（集約通報）</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>` +
    `<Head><Title>警戒・注意事項集約定時通報</Title>` +
    `<ReportDateTime>2026-12-09T${next ? "09:30" : "08:30"}:00+09:00</ReportDateTime><InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>` +
    `<Body><Warning type="気象警報・注意報（府県予報区等）">` +
    `${itemXml}${noneXml}</Warning>` +
    (municipalityItems === null
      ? ""
      : `<Warning type="気象警報・注意報（市町村等）">${municipalityXml}${municipalityNoneXml}</Warning>`.repeat(
          municipalityBlocks,
        )) +
    `</Body></Report>`
  );
}

const FEED_XML =
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<feed xmlns="http://www.w3.org/2005/Atom">` +
  // An unrelated entry first: the CLI must pick the 集約通報 bulletin.
  `<entry><title>震度速報</title><updated>2026-12-09T08:00:00+09:00</updated>` +
  `<link href="https://www.data.jma.go.jp/developer/xml/data/test_VXSE51.xml"/></entry>` +
  `<entry><title>気象警報・注意報（Ｒ０６）（集約通報）</title>` +
  `<updated>2026-12-09T08:30:00+09:00</updated>` +
  `<link href="https://www.data.jma.go.jp/developer/xml/data/test_VPWS50.xml"/></entry>` +
  `</feed>`;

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

// --- Hazard tiles ---------------------------------------------------

// Uniform-color 256x256 RGBA PNG (filter 0) with valid chunk CRCs,
// like the tiles the portal serves (the decoder verifies them; same
// approach as packages/core/test/hazard.test.mjs).
function pngCrc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function makeTilePng(rgba) {
  const width = 256;
  const height = 256;
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) raw.set(rgba, rowStart + 1 + x * 4);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngCrc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// --- Fetch stub -----------------------------------------------------

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const method = init.method ?? "GET";
  logRequest(method, url);

  if (scenario === "network-error") {
    throw new Error("offline (CLI test stub)");
  }
  if (scenario === "http-error") {
    return new Response("service unavailable (CLI test stub)", { status: 503 });
  }

  const u = new URL(url);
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
    return new Response(FEED_XML, { status: 200 });
  }
  if (u.hostname === "www.data.jma.go.jp" && u.pathname.endsWith("test_VPWS50.xml")) {
    const items =
      scenario === "warnings-empty"
        ? []
        : scenario === "ok-v2"
          ? WARNING_ITEMS_V2
          : WARNING_ITEMS;
    const municipalityItems =
      scenario === "warnings-empty"
        ? []
        : scenario === "warnings-no-municipality" || scenario === "warnings-partial-all-unusable"
          ? null
          : scenario === "ok-v2"
            ? MUNICIPALITY_ITEMS_V2
            : MUNICIPALITY_ITEMS;
    const municipalityBlocks =
      scenario === "warnings-dup-municipality" ? 2 : 1;
    return new Response(
      bulletinXml(items, municipalityItems, municipalityBlocks),
      { status: 200 },
    );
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
            T30_I60_PS: "0.100000",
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
    if (u.pathname.includes("01_flood")) {
      return new Response(makeTilePng([255, 0, 0, 200]), { status: 200 });
    }
    if (u.pathname.includes("02_naisui")) {
      return new Response(makeTilePng([247, 245, 169, 255]), { status: 200 });
    }
    if (u.pathname.includes("04_tsunami")) {
      return new Response(makeTilePng([0, 0, 0, 0]), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }

  throw new Error(`unexpected fetch in CLI test (offline stub): ${method} ${url}`);
};
