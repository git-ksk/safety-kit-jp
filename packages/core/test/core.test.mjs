import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GENERAL_DISCLAIMER,
  geocodeAddress,
  getElevation,
  getHazardAt,
  getQuakes,
  getSeismicHazard,
  getWarnings,
  USER_AGENT,
} from "../dist/index.js";
// Internal helpers, not part of the public API: imported from their
// defining modules (relative paths bypass the package exports map).
import { fetchText } from "../dist/types.js";
import { parseQuakes, scaleLabel } from "../dist/quakes.js";
import {
  MAX_WARNING_AREA_QUERY_MATCHES,
  parseFeed,
  parseWarningBulletin,
  resolveForecastAreaQuery,
  resolveMunicipalityQuery,
  warningAreaMatches,
} from "../dist/warnings.js";

const here = dirname(fileURLToPath(import.meta.url));

// Fixture: trimmed excerpt of a real JMA bulletin fetched 2026-12-08.
// Fixture quakes.json: real P2P地震情報 API response fetched 2026-12-08.

test("parseWarningBulletin extracts warning items from fixture", () => {
  const xml = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const res = parseWarningBulletin(xml, "https://example.invalid/bulletin.xml");
  assert.equal(res.ok, true);
  assert.match(res.data.title, /気象警報・注意報/);
  assert.ok(res.data.reportDateTime);
  assert.ok(res.data.warnings.length >= 1);
  for (const w of res.data.warnings) {
    assert.ok(w.kindName.length > 0);
    assert.ok(w.areaName.length > 0);
    assert.notEqual(w.kindName, "発表警報・注意報はなし");
  }
  assert.equal(res.source.name, "気象庁");
  assert.ok(res.source.retrievedAt);
});

test("parseWarningBulletin fails closed on garbage", () => {
  const res = parseWarningBulletin("<not-a-bulletin/>", "https://example.invalid/");
  assert.equal(res.ok, false);
});

test("parseQuakes parses real P2P response fixture", () => {
  const json = readFileSync(join(here, "fixtures", "quakes.json"), "utf8");
  const res = parseQuakes(json, "https://api.p2pquake.net/v2/jma/quake?limit=3");
  assert.equal(res.ok, true);
  assert.ok(res.data.length >= 1);
  for (const q of res.data) {
    assert.equal(typeof q.maxScale, "number");
    assert.match(q.maxScaleLabel, /震度/);
  }
  assert.equal(res.source.name, "P2P地震情報");
});

test("getWarnings fails closed on network error", async () => {
  const res = await getWarnings({
    fetchFn: async () => {
      throw new Error("offline");
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "network");
});

test("getQuakes fails closed on HTTP error", async () => {
  const res = await getQuakes({
    fetchFn: async () => new Response("nope", { status: 503 }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "http");
});

test("getQuakes fails closed on malformed JSON, never an empty ok", async () => {
  for (const body of ["not json", '{"earthquake":{}}', "null", "42"]) {
    const res = await getQuakes({
      fetchFn: async () => new Response(body),
    });
    assert.equal(res.ok, false, body);
    assert.equal(res.error.kind, "parse", body);
    assert.equal(res.source.name, "P2P地震情報");
  }
});

test("getQuakes fails closed when an entry lacks numeric maxScale", async () => {
  // Schema drift must not silently drop entries: a partial list (or an
  // empty ok) would read as "no (big) earthquakes".
  const valid = {
    earthquake: {
      time: "2026/12/09 12:00:00",
      maxScale: 40,
      domesticTsunami: "None",
      hypocenter: { name: "テスト震源", magnitude: 5.0, depth: 10 },
    },
  };
  for (const doc of [
    [{ code: 551 }],
    [{ earthquake: { maxScale: "40" } }],
    [valid, { earthquake: {} }],
    [null],
  ]) {
    const res = await getQuakes({
      fetchFn: async () => new Response(JSON.stringify(doc)),
    });
    assert.equal(res.ok, false, JSON.stringify(doc));
    assert.equal(res.error.kind, "parse");
  }
  // Missing/non-string occurrence time is schema drift too.
  for (const doc of [
    [{ earthquake: { maxScale: 40 } }],
    [{ earthquake: { maxScale: 40, time: {} } }],
    [{ earthquake: { maxScale: 40, time: "  " } }],
  ]) {
    const res = await getQuakes({
      fetchFn: async () => new Response(JSON.stringify(doc)),
    });
    assert.equal(res.ok, false, JSON.stringify(doc));
    assert.equal(res.error.kind, "parse");
  }
  // An actually empty array is a legitimate "no recent quakes".
  const empty = await getQuakes({
    fetchFn: async () => new Response("[]"),
  });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.data, []);
});

test("quake scale domain is discrete; unknown intensity survives minScale", async () => {
  const entry = (maxScale, time = "2026/12/09 12:00:00") => ({
    earthquake: { time, maxScale, domesticTsunami: "None" },
  });
  // In-between integers have no intensity meaning: 46 must not rank
  // above 震度5弱 (45) in numeric comparisons, 0 not below 震度1.
  for (const bad of [0, 15, 35, 46, 65, 71, -2, 40.5]) {
    const res = parseQuakes(
      JSON.stringify([entry(bad)]),
      "https://api.p2pquake.net/v2/jma/quake?limit=1",
    );
    assert.equal(res.ok, false, `maxScale ${bad}`);
    assert.equal(res.error.kind, "parse", `maxScale ${bad}`);
  }
  // -1 is the documented unknown (ScalePrompt first report).
  const unknown = parseQuakes(
    JSON.stringify([entry(-1)]),
    "https://api.p2pquake.net/v2/jma/quake?limit=1",
  );
  assert.equal(unknown.ok, true);
  assert.equal(unknown.data[0].maxScale, -1);
  assert.equal(unknown.data[0].maxScaleLabel, "震度不明");
  assert.equal(scaleLabel(-1), "震度不明");
  // minScale keeps the unknown quake: it cannot be shown to be below
  // the threshold. The known 震度3 quake is filtered out.
  const doc = [
    entry(-1, "2026/12/09 12:02:00"),
    entry(30, "2026/12/09 12:01:00"),
    entry(45, "2026/12/09 12:00:00"),
  ];
  const res = await getQuakes({
    minScale: 40,
    fetchFn: async () => new Response(JSON.stringify(doc)),
  });
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.data.map((q) => q.maxScale),
    [-1, 45],
  );
});

test("parseQuakes drops malformed optional fields instead of passing them through", () => {
  // JSON text (not JSON.stringify) so 1e999 reaches the parser and
  // becomes Infinity, as a drifted/hostile upstream could send.
  const json =
    '[{"earthquake":{"time":"2026/12/09 12:00:00","maxScale":40,' +
    '"domesticTsunami":123,"hypocenter":{"name":{},"magnitude":1e999,' +
    '"depth":-1,"latitude":999,"longitude":"139.0"}}},' +
    '{"earthquake":{"time":"2026/12/09 12:05:00","maxScale":30,' +
    '"domesticTsunami":"None","hypocenter":{"name":"テスト震源",' +
    '"magnitude":4.5,"depth":20,"latitude":35.0,"longitude":139.0}}}]';
  const res = parseQuakes(json, "https://api.p2pquake.net/v2/jma/quake?limit=2");
  assert.equal(res.ok, true);
  const [bad, good] = res.data;
  assert.equal(bad.hypocenterName, undefined);
  assert.equal(bad.magnitude, undefined);
  assert.equal(bad.depthKm, undefined);
  assert.equal(bad.lat, undefined);
  assert.equal(bad.lon, undefined);
  assert.equal(bad.tsunami, undefined);
  assert.equal(good.hypocenterName, "テスト震源");
  assert.equal(good.magnitude, 4.5);
  assert.equal(good.depthKm, 20);
  assert.equal(good.lat, 35.0);
  assert.equal(good.lon, 139.0);
  assert.equal(good.tsunami, "None");
});

test("broad area queries are refused, not silently widened", () => {
  // A query matching more than the cap is not one place's scope: for
  // the watcher it would silently widen notifications to a whole
  // region. Exactly at the cap is still a legitimate scope.
  const master = (n, name, code) =>
    Array.from({ length: n }, (_, i) => ({
      name: `${name}${i}`,
      code: `${code}${String(i).padStart(2, "0")}`,
    }));
  const cap = MAX_WARNING_AREA_QUERY_MATCHES;
  // Pin the cap itself: deriving every case from it would let a
  // silent widening of the broad-query guard pass unnoticed.
  assert.equal(cap, 20);

  const municipalities = Array.from({ length: cap + 1 }, (_, i) => ({
    name: `テスト市${i}`,
    code: `14100${i % 10}`,
  }));
  const broadName = resolveMunicipalityQuery(municipalities, "市");
  assert.equal(broadName.status, "broad");
  assert.equal(broadName.matched.length, cap + 1);
  assert.match(broadName.message, /対象が広すぎます/);
  const broadCode = resolveMunicipalityQuery(municipalities, "14100");
  assert.equal(broadCode.status, "broad");
  const atCap = resolveMunicipalityQuery(
    master(cap, "テスト市", "1410"),
    "市",
  );
  assert.equal(atCap.status, "ok");
  assert.equal(atCap.matched.length, cap);

  const areas = master(cap + 1, "テスト県", "14");
  const broadArea = resolveForecastAreaQuery(areas, "県");
  assert.equal(broadArea.status, "broad");
  assert.match(broadArea.message, /対象が広すぎます/);
  const areaAtCap = resolveForecastAreaQuery(master(cap, "テスト県", "14"), "県");
  assert.equal(areaAtCap.status, "ok");
  assert.equal(
    resolveForecastAreaQuery(areas, "存在しない県").status,
    "unknown",
  );
});

test("unknown ward query lists same-city bulletin areas, never guesses the subdivision", () => {
  // Designated-city wards are not bulletin area names: the master
  // carries subdivisions such as 横浜市北部 / 横浜市南部. The query
  // stays unknown (no ward-to-subdivision mapping is inferred), but
  // the message names the same-city areas the bulletin actually
  // carries so the caller can re-specify after checking the
  // official area definition.
  const master = [
    { name: "横浜市北部", code: "1410010" },
    { name: "横浜市南部", code: "1410020" },
    { name: "川崎市", code: "1413050" },
    { name: "世田谷区", code: "1311210" },
  ];
  for (const q of ["横浜市港北区", "神奈川県横浜市港北区"]) {
    const res = resolveMunicipalityQuery(master, q);
    assert.equal(res.status, "unknown");
    assert.deepEqual(res.matched, []);
    assert.match(res.message, /横浜市北部（コード 1410010）/);
    assert.match(res.message, /横浜市南部（コード 1410020）/);
    assert.match(res.message, /推測で割り当てない/);
    assert.doesNotMatch(res.message, /川崎市/);
  }
  // Prefecture scoping applies to the candidates too: scoped to
  // another prefecture, no Yokohama candidates are offered.
  const scopedOut = resolveMunicipalityQuery(master, "横浜市港北区", ["13"]);
  assert.equal(scopedOut.status, "unknown");
  assert.doesNotMatch(scopedOut.message, /横浜市北部/);
  // A plain city entry is itself a candidate (broader scope, chosen
  // explicitly by the caller, never silently substituted).
  const plain = resolveMunicipalityQuery(
    [{ name: "横浜市", code: "1410030" }],
    "横浜市港北区",
  );
  assert.equal(plain.status, "unknown");
  assert.match(plain.message, /横浜市（コード 1410030）/);
  // No same-city area in the bulletin: bare unknown, no candidates
  // invented. A ward name alone (no city) likewise gets none, since
  // ward names repeat across cities.
  for (const q of ["存在しない市中央区", "港北区", "x横浜市港北区"]) {
    const res = resolveMunicipalityQuery(master, q);
    assert.equal(res.status, "unknown");
    assert.equal(res.message, "");
  }
  // The subdivision name itself still resolves normally.
  const okRes = resolveMunicipalityQuery(master, "横浜市北部");
  assert.equal(okRes.status, "ok");
  assert.deepEqual(okRes.matched, [{ name: "横浜市北部", code: "1410010" }]);
});

test("outbound fetches identify the project in User-Agent", async () => {
  assert.equal(
    USER_AGENT,
    "safety-kit-jp/0.1 (+https://github.com/git-ksk/safety-kit-jp)",
  );
  // fetchText backs warnings / quakes / geocode.
  const seen = [];
  const capture = async (url, init) => {
    seen.push(init.headers["user-agent"]);
    return new Response("ok", { status: 200 });
  };
  const text = await fetchText("https://example.invalid/", capture);
  assert.equal(text.ok, true);
  // Hazard tile fetch does not go through fetchText; it must agree.
  const hazard = await getHazardAt({
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2"],
    tileCache: false,
    fetchFn: async (url, init) => {
      seen.push(init.headers["user-agent"]);
      return new Response("not found", { status: 404 });
    },
  });
  assert.equal(hazard.ok, true);
  assert.deepEqual(seen, [USER_AGENT, USER_AGENT]);
});

test("parseWarningBulletin keeps no-warning areas in areas, disclaimer attached", () => {
  const xml = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const res = parseWarningBulletin(xml, "https://example.invalid/bulletin.xml");
  assert.equal(res.ok, true);
  assert.equal(res.disclaimer, GENERAL_DISCLAIMER);
  const areaNames = res.data.areas.map((a) => a.name);
  // Areas whose only entry is 発表警報・注意報はなし are still known areas.
  assert.ok(areaNames.includes("上川地方"), areaNames.join(","));
  assert.ok(areaNames.includes("宗谷地方"));
  // Deduped: 宗谷地方 appears in several items but once in areas.
  assert.equal(areaNames.filter((n) => n === "宗谷地方").length, 1);
  for (const a of res.data.areas) assert.ok(a.name.length > 0);

  const bad = parseWarningBulletin("<not-a-bulletin/>", "https://example.invalid/b.xml");
  assert.equal(bad.ok, false);
  assert.equal(bad.disclaimer, GENERAL_DISCLAIMER);
  assert.equal(bad.source.name, "気象庁");
  assert.equal(bad.source.url, "https://example.invalid/b.xml");
  assert.ok(bad.source.retrievedAt);
});

test("parseWarningBulletin fails closed when the bulletin names no areas", () => {
  // A corrupt/truncated bulletin whose Warning block names zero
  // forecast areas must not read as a successful all-clear: the
  // watcher would fabricate 解除 notices for every active warning.
  const emptyBlock =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Report><Control><Title>気象警報・注意報（Ｒ０６）（集約通報）</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>` +
    `<Head><ReportDateTime>2026-12-09T08:30:00+09:00</ReportDateTime><InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>` +
    `<Body><Warning type="気象警報・注意報（府県予報区等）"></Warning></Body></Report>`;
  const res = parseWarningBulletin(emptyBlock, "https://example.invalid/b.xml");
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "parse");
  assert.equal(res.disclaimer, GENERAL_DISCLAIMER);
  assert.equal(res.source.name, "気象庁");
  // Items without any Area name are just as corrupt.
  const noAreaNames =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Report><Head><ReportDateTime>2026-12-09T08:30:00+09:00</ReportDateTime><InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>` +
    `<Body><Warning type="気象警報・注意報（府県予報区等）">` +
    `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind></Item>` +
    `</Warning></Body></Report>`;
  assert.equal(
    parseWarningBulletin(noAreaNames, "https://example.invalid/b.xml").ok,
    false,
  );
});

const FEED_XML =
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<feed xmlns="http://www.w3.org/2005/Atom">` +
  `<entry><title>気象警報・注意報（Ｒ０６）（集約通報）</title>` +
  `<updated>2026-12-09T08:30:00+09:00</updated>` +
  `<link href="https://www.data.jma.go.jp/developer/xml/data/test_VPWS50.xml"/></entry></feed>`;
const BULLETIN_XML =
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<Report><Control><Title>気象警報・注意報（Ｒ０６）（集約通報）</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>` +
  `<Head><Title>集約</Title><ReportDateTime>2026-12-09T08:30:00+09:00</ReportDateTime><InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>` +
  `<Body><Warning type="気象警報・注意報（府県予報区等）">` +
  `<Item><Kind><Name>大雨警報</Name><Code>03</Code><Status>発表</Status></Kind>` +
  `<Area><Name>神奈川県</Name><Code>140000</Code></Area></Item>` +
  `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
  `<Area><Name>上川地方</Name><Code>012010</Code></Area></Item>` +
  `</Warning></Body></Report>`;
const warningsFetch = async (url) =>
  new Response(String(url).endsWith("regular.xml") ? FEED_XML : BULLETIN_XML, {
    status: 200,
  });

test("getWarnings: known area with no warnings vs unknown area typo", async () => {
  const known = await getWarnings({ area: "上川", fetchFn: warningsFetch });
  assert.equal(known.ok, true);
  assert.deepEqual(known.data.warnings, []);
  assert.deepEqual(known.data.areaFilter, {
    query: "上川",
    matchedAreas: [{ name: "上川地方", code: "012010" }],
  });
  assert.equal(known.disclaimer, GENERAL_DISCLAIMER);
  assert.equal(known.source.name, "気象庁");

  const byCode = await getWarnings({ area: "14", fetchFn: warningsFetch });
  assert.equal(byCode.ok, true);
  assert.equal(byCode.data.warnings.length, 1);
  assert.deepEqual(byCode.data.areaFilter.matchedAreas, [
    { name: "神奈川県", code: "140000" },
  ]);

  const typo = await getWarnings({ area: "神奈川県x", fetchFn: warningsFetch });
  assert.equal(typo.ok, false);
  assert.equal(typo.error.kind, "not-found");
  assert.equal(typo.error.code, "unknown-area");
  assert.match(typo.error.message, /unknown warning area/);
  assert.match(typo.error.message, /警報がないことを意味しません/);
  assert.equal(typo.source.name, "気象庁");
  assert.ok(typo.source.retrievedAt);
  assert.equal(typo.disclaimer, GENERAL_DISCLAIMER);

  const empty = await getWarnings({ area: "  ", fetchFn: warningsFetch });
  assert.equal(empty.ok, false);
  assert.equal(empty.error.kind, "invalid-input");
  assert.equal(empty.disclaimer, GENERAL_DISCLAIMER);
});

test("warnings validate the XML transmission clock without conflating the Atom clock (Q-01)", async () => {
  const bulletin = (report, control) =>
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Report><Control><Title>気象警報・注意報（Ｒ０６）（集約通報）</Title>` +
    (control === undefined ? "" : `<DateTime>${control}</DateTime>`) +
    `<Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>` +
    `<Head><ReportDateTime>${report}</ReportDateTime><InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>` +
    `<Body><Warning type="気象警報・注意報（府県予報区等）">` +
    `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
    `<Area><Name>神奈川県</Name><Code>140000</Code></Area></Item>` +
    `</Warning></Body></Report>`;
  const entry = (updated, name) =>
    `<entry><title>気象警報・注意報（Ｒ０６）（集約通報）</title>` +
    `<updated>${updated}</updated>` +
    `<link href="https://www.data.jma.go.jp/developer/xml/data/${name}"/></entry>`;
  const fetchWith = (feedEntries, body) => async (url) =>
    new Response(
      String(url).endsWith("regular.xml")
        ? `<?xml version="1.0" encoding="UTF-8"?>` +
            `<feed xmlns="http://www.w3.org/2005/Atom">${feedEntries}</feed>`
        : body,
      { status: 200 },
    );

  // Normal live shape (2026-12-17): announcement on the 10-minute
  // mark, transmission ~1 minute later, Atom updated equal to the
  // transmission time, older candidates before it.
  const normal = await getWarnings({
    fetchFn: fetchWith(
      entry("2026-12-17T01:01:22Z", "new_VPWS50.xml") +
        entry("2026-12-17T00:50:55Z", "old_VPWS50.xml"),
      bulletin("2026-12-17T10:00:00+09:00", "2026-12-17T01:01:22Z"),
    ),
  });
  assert.equal(normal.ok, true);
  assert.equal(normal.data.reportDateTime, "2026-12-17T10:00:00+09:00");
  assert.equal(normal.data.controlDateTime, "2026-12-17T01:01:22Z");

  // The Atom update of another URL may reflect a publication delay
  // or a repost. Do not compare it with this selected XML's clock.
  const twoClocks = await getWarnings({
    fetchFn: fetchWith(
      entry("2026-12-17T01:07:00Z", "new_VPWS50.xml") +
        entry("2026-12-17T01:06:00Z", "old_VPWS50.xml"),
      bulletin("2026-12-17T10:00:00+09:00", "2026-12-17T01:05:00Z"),
    ),
  });
  assert.equal(twoClocks.ok, true);
  assert.equal(twoClocks.data.controlDateTime, "2026-12-17T01:05:00Z");

  // A reposted entry for the same bulletin (same link, newer
  // updated) is not proof of a newer aggregate.
  const reposted = await getWarnings({
    fetchFn: fetchWith(
      entry("2026-12-17T01:11:22Z", "new_VPWS50.xml") +
        entry("2026-12-17T01:01:22Z", "new_VPWS50.xml"),
      bulletin("2026-12-17T10:00:00+09:00", "2026-12-17T01:01:22Z"),
    ),
  });
  assert.equal(reposted.ok, true);

  // Report time carries note 1 (a few minutes of error) while
  // transmission is the system clock: report after transmission
  // is accepted, each clock still validated on its own.
  const reportAfterSend = parseWarningBulletin(
    bulletin("2026-12-17T10:00:00+09:00", "2026-12-17T00:59:00Z"),
    "https://example.invalid/b.xml",
  );
  assert.equal(reportAfterSend.ok, true);
  assert.equal(reportAfterSend.data.controlDateTime, "2026-12-17T00:59:00Z");
  // A present-but-unparseable transmission time is corrupt.
  for (const body of [
    ...["not-a-time", "", "2026-12-17", "2026-12-17T01:01:22",
      "2026-02-30T01:01:22Z", "2026-12-17T01:01:22+14:01",
      "2026-12-17T01:01:22Z</DateTime><DateTime>2026-12-17T01:01:23Z",
    ].map((control) => bulletin("2026-12-17T10:00:00+09:00", control)),
  ]) {
    const res = parseWarningBulletin(body, "https://example.invalid/b.xml");
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "parse");
  }

  for (const body of [
    bulletin("2099-12-17T10:00:00+09:00", "2026-12-17T00:59:00Z"),
    bulletin("2026-12-17T10:00:00+09:00", "2099-12-17T00:59:00Z"),
    bulletin("2026-02-30T10:00:00+09:00", "2026-12-17T00:59:00Z"),
  ]) {
    const result = await getWarnings({
      fetchFn: fetchWith(entry("2026-12-17T01:01:22Z", "new_VPWS50.xml"), body),
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.kind, "parse");
    assert.equal("data" in result, false);
  }

  // No Control/DateTime: divergence cannot be proven, previous
  // behavior (selection by Atom updated) is kept, field absent.
  const noControl = await getWarnings({
    fetchFn: fetchWith(
      entry("2026-12-17T01:01:22Z", "new_VPWS50.xml") +
        entry("2026-12-17T00:50:55Z", "old_VPWS50.xml"),
      bulletin("2026-12-17T09:40:00+09:00", undefined),
    ),
  });
  assert.equal(noControl.ok, true);
  assert.equal("controlDateTime" in noControl.data, false);
});

test("error results carry source + attempt time + disclaimer", async () => {
  const warnings = await getWarnings({
    fetchFn: async () => {
      throw new Error("offline");
    },
  });
  assert.equal(warnings.ok, false);
  assert.equal(warnings.source.name, "気象庁");
  assert.match(warnings.source.url, /regular\.xml$/);
  assert.ok(warnings.source.retrievedAt);
  assert.equal(warnings.disclaimer, GENERAL_DISCLAIMER);

  const quakes = await getQuakes({
    fetchFn: async () => new Response("nope", { status: 503 }),
  });
  assert.equal(quakes.ok, false);
  assert.equal(quakes.source.name, "P2P地震情報");
  assert.ok(quakes.source.retrievedAt);
  assert.equal(quakes.disclaimer, GENERAL_DISCLAIMER);
});

test("invalid options fail closed before any fetch (no silent empty ok)", async () => {
  let fetches = 0;
  const fetchFn = async () => {
    fetches++;
    throw new Error("must not be called");
  };
  for (const opts of [
    { limit: NaN }, { limit: Infinity }, { limit: 0 }, { limit: -1 },
    { limit: 1.5 }, { minScale: NaN }, { minScale: Infinity },
    { minScale: -10 }, { minScale: "30" }, { minScale: 0 },
    { minScale: 4.5 }, { minScale: 35 }, { minScale: 46 },
    { minScale: 71 }, { minScale: 999 },
  ]) {
    const res = await getQuakes({ ...opts, fetchFn });
    assert.equal(res.ok, false, JSON.stringify(opts));
    assert.equal(res.error.kind, "invalid-input", JSON.stringify(opts));
  }
  const area = await getWarnings({ area: 14, fetchFn });
  assert.equal(area.ok, false);
  assert.equal(area.error.kind, "invalid-input");
  for (const layers of [[], ["flood", "meteor"], "flood"]) {
    const res = await getHazardAt({ lat: 35.46, lon: 139.62, layers, fetchFn });
    assert.equal(res.ok, false, JSON.stringify(layers));
    assert.equal(res.error.kind, "invalid-input", JSON.stringify(layers));
  }
  assert.equal(fetches, 0);
  // The error must not echo the caller URL (it may embed credentials).
  const res = await getWarnings({
    feedUrl: "https://user:secretpass@",
    fetchFn: async () => { throw new Error("must not be called"); },
  });
  assert.equal(res.ok, false);
  assert.ok(!res.error.message.includes("secretpass"), res.error.message);
});

test("core entries reject null/non-object options as invalid-input, never throw", async () => {
  // Explicit null is a realistic JS caller mistake where a default
  // parameter exists; it must be a Result error like every other
  // package's entry points, not a raw TypeError.
  const point = { lat: 35.4657, lon: 139.6223 };
  for (const bad of [null, "options", 42, []]) {
    const results = await Promise.all([
      getQuakes(bad),
      getWarnings(bad),
      getHazardAt(bad),
      getElevation(point, bad),
      geocodeAddress("横浜市西区", bad),
      getSeismicHazard(point, bad),
    ]);
    for (const res of results) {
      assert.equal(res.ok, false, JSON.stringify(bad));
      assert.equal(res.error.kind, "invalid-input", JSON.stringify(bad));
      assert.ok(res.disclaimer.length > 0);
    }
  }
  // A non-function fetchFn is invalid-input before any fetch attempt.
  const res = await getQuakes({ fetchFn: "not-a-function" });
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "invalid-input");
});

// Municipality-level warnings （市町村等 block). Structure verified
// against a live VPWS50 bulletin on 2026-12-09: four Warning blocks
// （府県予報区等 / 一次細分区域等 / 市町村等をまとめた地域等 / 市町村等）,
// same Item/Kind/Area shape, municipality items carry 7-digit codes
// and explicit 発表警報・注意報はなし items for all-clear municipalities.
const MUNICIPALITY_BULLETIN_XML =
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<Report><Control><Title>気象警報・注意報（Ｒ０６）（集約通報）</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>` +
  `<Head><Title>集約</Title><ReportDateTime>2026-12-09T15:10:00+09:00</ReportDateTime><InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>` +
  `<Body>` +
  `<Warning type="気象警報・注意報（府県予報区等）">` +
  `<Item><Kind><Name>強風注意報</Name><Code>15</Code><Status>継続</Status></Kind>` +
  `<Area><Name>神奈川県</Name><Code>140000</Code></Area></Item>` +
  `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
  `<Area><Name>上川地方</Name><Code>012010</Code></Area></Item>` +
  `</Warning>` +
  // Intermediate granularity: must not be relabeled as either level.
  `<Warning type="気象警報・注意報（市町村等をまとめた地域等）">` +
  `<Item><Kind><Name>強風注意報</Name><Code>15</Code><Status>継続</Status></Kind>` +
  `<Area><Name>湘南</Name><Code>140012</Code></Area></Item>` +
  `</Warning>` +
  `<Warning type="気象警報・注意報（市町村等）">` +
  `<Item><Kind><Name>大雨警報</Name><Code>03</Code><Status>発表</Status>` +
  `<DateTime type="発表時刻">2026-12-09T15:00:00+09:00</DateTime></Kind>` +
  `<Kind><Name>強風注意報</Name><Code>15</Code><Status>継続</Status></Kind>` +
  `<Area><Name>横浜市</Name><Code>1410030</Code></Area></Item>` +
  `<Item><Kind><Name>強風注意報</Name><Code>15</Code><Status>継続</Status></Kind>` +
  `<Area><Name>川崎市</Name><Code>1413050</Code></Area></Item>` +
  `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
  `<Area><Name>相模原市</Name><Code>1415020</Code></Area></Item>` +
  `</Warning></Body></Report>`;
const municipalityFetch = async (url) =>
  new Response(
    String(url).endsWith("regular.xml") ? FEED_XML : MUNICIPALITY_BULLETIN_XML,
    { status: 200 },
  );

test("parseWarningBulletin exposes municipality block with granularity", () => {
  const res = parseWarningBulletin(
    MUNICIPALITY_BULLETIN_XML,
    "https://example.invalid/bulletin.xml",
  );
  assert.equal(res.ok, true);
  // Forecast-area level unchanged, granularity declared.
  assert.deepEqual(
    res.data.warnings.map((w) => [w.areaName, w.kindName, w.granularity]),
    [["神奈川県", "強風注意報", "forecast-area"]],
  );
  assert.deepEqual(res.data.areas.map((a) => a.name), ["神奈川県", "上川地方"]);
  // Municipality level: all-clear 相模原市 is in the master but not
  // in the warnings; the area-less 洪水警報 is dropped; the
  // intermediate 湘南 block appears at neither level.
  assert.deepEqual(
    res.data.municipalityWarnings.map((w) => [
      w.areaName,
      w.areaCode,
      w.kindName,
      w.granularity,
    ]),
    [
      ["横浜市", "1410030", "大雨警報", "municipality"],
      ["横浜市", "1410030", "強風注意報", "municipality"],
      ["川崎市", "1413050", "強風注意報", "municipality"],
    ],
  );
  assert.equal(
    res.data.municipalityWarnings[0].announcedAt,
    "2026-12-09T15:00:00+09:00",
  );
  assert.deepEqual(res.data.municipalities, [
    { name: "横浜市", code: "1410030" },
    { name: "川崎市", code: "1413050" },
    { name: "相模原市", code: "1415020" },
  ]);
  assert.equal(res.source.name, "気象庁");
  assert.ok(res.source.retrievedAt);
  assert.equal(res.disclaimer, GENERAL_DISCLAIMER);
});

test("parseWarningBulletin: absent municipality block stays absent, malformed blocks fail closed", () => {
  // BULLETIN_XML has no municipality block: fields absent (unknown),
  // not empty lists that would read as an all-clear.
  const noMuni = parseWarningBulletin(BULLETIN_XML, "https://example.invalid/b.xml");
  assert.equal(noMuni.ok, true);
  assert.equal(noMuni.data.municipalityWarnings, undefined);
  assert.equal(noMuni.data.municipalities, undefined);

  const wrap = (body) =>
    `<Report><Control><Title>気象警報・注意報（Ｒ０６）（集約通報）</Title>` +
    `<Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>` +
    `<Head><ReportDateTime>2026-12-09T15:10:00+09:00</ReportDateTime><InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>` +
    `<Body>${body}</Body></Report>`;
  const forecast =
    `<Warning type="気象警報・注意報（府県予報区等）">` +
    `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
    `<Area><Name>神奈川県</Name><Code>140000</Code></Area></Item></Warning>`;
  // Only a municipality block: never presented as forecast areas.
  const muniOnly = parseWarningBulletin(
    wrap(
      `<Warning type="気象警報・注意報（市町村等）">` +
        `<Item><Kind><Name>大雨警報</Name><Code>03</Code><Status>発表</Status></Kind>` +
        `<Area><Name>横浜市</Name><Code>1410030</Code></Area></Item></Warning>`,
    ),
    "https://example.invalid/b.xml",
  );
  assert.equal(muniOnly.ok, false);
  assert.equal(muniOnly.error.kind, "parse");
  // Present-but-empty municipality block: corrupt, not all-clear.
  // It degrades only the municipality data; forecast-area data
  // stays usable and municipality status is unknown, not empty.
  const emptyMuni = parseWarningBulletin(
    wrap(forecast + `<Warning type="気象警報・注意報（市町村等）"></Warning>`),
    "https://example.invalid/b.xml",
  );
  assert.equal(emptyMuni.ok, true);
  assert.equal(emptyMuni.data.municipalityWarnings, undefined);
  assert.match(emptyMuni.data.municipalityUnavailableReason, /市町村/);
  assert.deepEqual(emptyMuni.data.areas.map((x) => x.name), ["神奈川県"]);
  // Duplicate municipality blocks degrade the same way.
  const muniBlock =
    `<Warning type="気象警報・注意報（市町村等）">` +
    `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
    `<Area><Name>横浜市</Name><Code>1410030</Code></Area></Item></Warning>`;
  const dupMuni = parseWarningBulletin(
    wrap(forecast + muniBlock + muniBlock),
    "https://example.invalid/b.xml",
  );
  assert.equal(dupMuni.ok, true);
  assert.equal(dupMuni.data.municipalityWarnings, undefined);
  assert.match(dupMuni.data.municipalityUnavailableReason, /複数/);
  // Duplicate forecast-area blocks: refuse to silently drop one.
  const dup = parseWarningBulletin(
    wrap(forecast + forecast),
    "https://example.invalid/b.xml",
  );
  assert.equal(dup.ok, false);
  assert.equal(dup.error.kind, "parse");
});

test("getWarnings municipality filter: known, all-clear, typo, unavailable", async () => {
  const yokohama = await getWarnings({
    municipality: "横浜市",
    fetchFn: municipalityFetch,
  });
  assert.equal(yokohama.ok, true);
  assert.deepEqual(
    yokohama.data.municipalityWarnings.map((w) => w.kindName),
    ["大雨警報", "強風注意報"],
  );
  assert.deepEqual(yokohama.data.municipalityFilter, {
    query: "横浜市",
    matchedMunicipalities: [{ name: "横浜市", code: "1410030" }],
  });
  // Forecast-area list is untouched by the municipality filter.
  assert.equal(yokohama.data.warnings.length, 1);
  assert.equal(yokohama.data.areaFilter, undefined);

  const byCode = await getWarnings({
    municipality: "1413050",
    fetchFn: municipalityFetch,
  });
  assert.equal(byCode.ok, true);
  assert.deepEqual(
    byCode.data.municipalityWarnings.map((w) => w.areaName),
    ["川崎市"],
  );

  // Known municipality with no warnings: empty success, named.
  const allClear = await getWarnings({
    municipality: "相模原",
    fetchFn: municipalityFetch,
  });
  assert.equal(allClear.ok, true);
  assert.deepEqual(allClear.data.municipalityWarnings, []);
  assert.equal(allClear.data.municipalityUnavailableReason, undefined);
  assert.deepEqual(allClear.data.municipalityFilter.matchedMunicipalities, [
    { name: "相模原市", code: "1415020" },
  ]);

  // Combined with the forecast-area filter: both apply, separately.
  const both = await getWarnings({
    area: "神奈川",
    municipality: "横浜市",
    fetchFn: municipalityFetch,
  });
  assert.equal(both.ok, true);
  assert.equal(both.data.warnings.length, 1);
  assert.equal(both.data.municipalityWarnings.length, 2);

  // Typo: error, never an all-clear and never forecast fallback.
  const typo = await getWarnings({
    municipality: "横浜市x",
    fetchFn: municipalityFetch,
  });
  assert.equal(typo.ok, false);
  assert.equal(typo.error.kind, "not-found");
  assert.equal(typo.error.code, "unknown-municipality");
  assert.match(typo.error.message, /警報がないことを意味しません/);
  // Same-city candidate is named (not silently substituted).
  assert.match(typo.error.message, /横浜市（コード 1410030）があります/);
  assert.equal(typo.source.name, "気象庁");
  assert.equal(typo.disclaimer, GENERAL_DISCLAIMER);

  // Bulletin without a municipality block (warningsFetch fixture):
  // unavailable error, not forecast-area data relabeled.
  const unavailable = await getWarnings({
    municipality: "横浜市",
    fetchFn: warningsFetch,
  });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.code, "municipality-unavailable");
  assert.match(unavailable.error.message, /警報がないことを意味しません/);

  // Invalid input is rejected before any fetch.
  let fetches = 0;
  const countingFetch = async () => {
    fetches++;
    throw new Error("must not be called");
  };
  for (const municipality of ["  ", 1410030, null]) {
    const res = await getWarnings({ municipality, fetchFn: countingFetch });
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "invalid-input");
  }
  assert.equal(fetches, 0);
});


test("scaleLabel maps every P2P scale value and never guesses unknown ones", () => {
  const expected = new Map([
    [10, "震度1"], [20, "震度2"], [30, "震度3"], [40, "震度4"],
    [45, "震度5弱"], [50, "震度5強"], [55, "震度6弱"], [60, "震度6強"],
    [70, "震度7"],
  ]);
  for (const [scale, label] of expected) assert.equal(scaleLabel(scale), label);
  // -1 is the documented unknown intensity.
  assert.equal(scaleLabel(-1), "震度不明");
  // Other off-table values stay explicitly unknown, raw value shown.
  for (const scale of [0, 15, 46, 80]) {
    assert.equal(scaleLabel(scale), `震度不明(${scale})`);
  }
});

test("warningAreaMatches matches name substring or code prefix only", () => {
  const area = { name: "神奈川県東部", code: "140010" };
  assert.equal(warningAreaMatches(area, "神奈川"), true);
  assert.equal(warningAreaMatches(area, "県東"), true);
  assert.equal(warningAreaMatches(area, "1400"), true);
  assert.equal(warningAreaMatches(area, "140010"), true);
  // A code suffix is not a prefix match, and unrelated names do not match.
  assert.equal(warningAreaMatches(area, "0010"), false);
  assert.equal(warningAreaMatches(area, "東京"), false);
  assert.equal(warningAreaMatches(area, "150000"), false);
  // Areas without a code match by name only; a numeric query must not
  // throw or match against a missing code.
  const noCode = { name: "横浜市" };
  assert.equal(warningAreaMatches(noCode, "横浜"), true);
  assert.equal(warningAreaMatches(noCode, "1410030"), false);
});


// Same-named municipalities in different prefectures （府中市 in
// Tokyo/Hiroshima, 伊達市 in Hokkaido/Fukushima) must never be
// silently matched together.
const DUPLICATE_NAME_BULLETIN_XML =
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<Report><Control><Title>気象警報・注意報（Ｒ０６）（集約通報）</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>` +
  `<Head><Title>集約</Title><ReportDateTime>2026-12-09T15:10:00+09:00</ReportDateTime><InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>` +
  `<Body>` +
  `<Warning type="気象警報・注意報（府県予報区等）">` +
  `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
  `<Area><Name>東京都</Name><Code>130000</Code></Area></Item>` +
  `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
  `<Area><Name>広島県</Name><Code>340000</Code></Area></Item>` +
  `</Warning>` +
  `<Warning type="気象警報・注意報（市町村等）">` +
  `<Item><Kind><Name>大雨警報</Name><Code>03</Code><Status>発表</Status></Kind>` +
  `<Area><Name>府中市</Name><Code>1320620</Code></Area></Item>` +
  `<Item><Kind><Name>洪水警報</Name><Code>04</Code><Status>発表</Status></Kind>` +
  `<Area><Name>府中市</Name><Code>3420820</Code></Area></Item>` +
  `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
  `<Area><Name>伊達市</Name><Code>0123350</Code></Area></Item>` +
  `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
  `<Area><Name>伊達市</Name><Code>0721350</Code></Area></Item>` +
  `</Warning></Body></Report>`;
const duplicateNameFetch = async (url) =>
  new Response(
    String(url).endsWith("regular.xml") ? FEED_XML : DUPLICATE_NAME_BULLETIN_XML,
    { status: 200 },
  );

test("getWarnings municipality: same-named municipalities are ambiguous, area scopes them", async () => {
  const ambiguous = await getWarnings({
    municipality: "府中市",
    fetchFn: duplicateNameFetch,
  });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, "ambiguous-municipality");
  // The error names both, with codes, so the user can disambiguate.
  assert.match(ambiguous.error.message, /府中市（コード 1320620）/);
  assert.match(ambiguous.error.message, /府中市（コード 3420820）/);
  // Scoped by the forecast area's prefecture: only Tokyo's 府中市.
  const scoped = await getWarnings({
    area: "東京",
    municipality: "府中市",
    fetchFn: duplicateNameFetch,
  });
  assert.equal(scoped.ok, true);
  assert.deepEqual(scoped.data.municipalityFilter.matchedMunicipalities, [
    { name: "府中市", code: "1320620" },
  ]);
  assert.deepEqual(
    scoped.data.municipalityWarnings.map((w) => w.areaCode),
    ["1320620"],
  );
  // A full code is unambiguous on its own.
  const byCode = await getWarnings({
    municipality: "3420820",
    fetchFn: duplicateNameFetch,
  });
  assert.equal(byCode.ok, true);
  assert.deepEqual(
    byCode.data.municipalityWarnings.map((w) => w.kindName),
    ["洪水警報"],
  );
  // Broad queries and short code prefixes error instead of
  // silently matching a huge set.
  for (const municipality of ["市", "13", "1"]) {
    const broad = await getWarnings({
      municipality,
      fetchFn: duplicateNameFetch,
    });
    assert.equal(broad.ok, false, municipality);
    assert.equal(broad.error.code, "ambiguous-municipality", municipality);
  }
  // Municipality exists but outside the scoped prefecture: loud
  // inconsistency, not an all-clear.
  const inconsistent = await getWarnings({
    area: "広島",
    municipality: "伊達市",
    fetchFn: duplicateNameFetch,
  });
  assert.equal(inconsistent.ok, false);
  assert.equal(inconsistent.error.code, "unknown-municipality");
  assert.match(inconsistent.error.message, /範囲にはありません/);
});


test("getWarnings area+municipality: same-prefecture different forecast area is disclosed, not asserted (B4)", async () => {
  // Hokkaido forecast areas all share the "01" prefecture prefix,
  // so scoping Sapporo by Soya (a different forecast area) still
  // matches by prefecture code alone. The result must name that
  // constraint instead of implying Sapporo belongs to Soya, and
  // Soya's own zero must stay zero even though another prefecture
  // carries a special warning in the same bulletin.
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Report><Control><Title>気象警報・注意報（Ｒ０６）（集約通報）</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>` +
    `<Head><Title>集約</Title><ReportDateTime>2026-12-09T15:10:00+09:00</ReportDateTime><InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>` +
    `<Body>` +
    `<Warning type="気象警報・注意報（府県予報区等）">` +
    `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
    `<Area><Name>宗谷地方</Name><Code>011000</Code></Area></Item>` +
    `<Item><Kind><Name>風雪注意報</Name><Code>13</Code><Status>発表</Status></Kind>` +
    `<Area><Name>石狩・空知・後志地方</Name><Code>016000</Code></Area></Item>` +
    `<Item><Kind><Name>暴風特別警報</Name><Code>32</Code><Status>発表</Status></Kind>` +
    `<Area><Name>青森県</Name><Code>020000</Code></Area></Item>` +
    `</Warning>` +
    `<Warning type="気象警報・注意報（市町村等）">` +
    `<Item><Kind><Name>大雨警報</Name><Code>03</Code><Status>発表</Status></Kind>` +
    `<Area><Name>札幌市</Name><Code>0110000</Code></Area></Item>` +
    `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
    `<Area><Name>稚内市</Name><Code>0121400</Code></Area></Item>` +
    `</Warning></Body></Report>`;
  const fetchFn = async (url) =>
    new Response(String(url).endsWith("regular.xml") ? FEED_XML : xml, {
      status: 200,
    });
  const both = await getWarnings({
    area: "宗谷",
    municipality: "札幌市",
    fetchFn,
  });
  assert.equal(both.ok, true);
  // Local forecast-area zero stays zero: Aomori's special warning
  // is not the local one and is not mixed in.
  assert.deepEqual(both.data.warnings, []);
  assert.deepEqual(both.data.areaFilter.matchedAreas, [
    { name: "宗谷地方", code: "011000" },
  ]);
  // Sapporo matches by prefecture prefix only; the constraint is
  // named in the data, membership in Soya is never asserted.
  assert.deepEqual(
    both.data.municipalityWarnings.map((w) => [w.areaName, w.kindName]),
    [["札幌市", "大雨警報"]],
  );
  assert.equal(
    both.data.municipalityFilter.areaConstraint,
    "prefecture-prefix-only",
  );
  // Municipality-only: no area constraint was applied, none claimed.
  const muniOnly = await getWarnings({ municipality: "札幌市", fetchFn });
  assert.equal(muniOnly.ok, true);
  assert.equal(muniOnly.data.municipalityFilter.areaConstraint, undefined);
});

test("resolveMunicipalityQuery: codeless same-name entries are ambiguous, single stays usable", () => {
  // Same name, several entries, no codes: cannot prove one place,
  // so they must never be silently merged into one scope.
  const bothCodeless = resolveMunicipalityQuery(
    [{ name: "府中市" }, { name: "府中市" }],
    "府中市",
  );
  assert.equal(bothCodeless.status, "ambiguous");
  assert.match(bothCodeless.message, /地域コードのないものがあり/);
  // One coded, one codeless: still unprovable.
  const mixed = resolveMunicipalityQuery(
    [{ name: "府中市", code: "1320620" }, { name: "府中市" }],
    "府中市",
  );
  assert.equal(mixed.status, "ambiguous");
  assert.equal(resolveMunicipalityQuery(
    [{ name: "府中市", code: "1320620" }, { name: "府中市" }], "府中",
  ).reason, "municipality-code-missing");
  assert.equal(resolveMunicipalityQuery(
    [{ name: "府中市", code: "1320620" }, { name: "府中市", code: "99BAD" }], "府中市",
  ).reason, "municipality-code-missing");
  for (const code of ["1320620", "3420840"]) {
    const partial = resolveMunicipalityQuery(
      [{ name: "府中市", code }, { name: "府中市" }], "府中", ["13"],
    );
    assert.equal(partial.status, "unknown");
    assert.equal(partial.reason, "municipality-code-missing");
    assert.doesNotMatch(partial.message, /範囲にはありません/);
  }
  // A single codeless match is the only candidate: usable as-is.
  const single = resolveMunicipalityQuery([{ name: "府中市" }], "府中市");
  assert.equal(single.status, "ok");
  assert.deepEqual(single.matched, [{ name: "府中市" }]);
  // Differently named subdivisions without codes keep returning the
  // explicit matched list (the scope is named, not hidden).
  const subdivisions = resolveMunicipalityQuery(
    [{ name: "横浜市北部" }, { name: "横浜市南部" }],
    "横浜市",
  );
  assert.equal(subdivisions.status, "ok");
  assert.equal(subdivisions.matched.length, 2);
  // Under a prefecture scope, a codeless match is unknown with the
  // reason stated — never claimed to be outside the prefecture.
  const scopedCodeless = resolveMunicipalityQuery(
    [{ name: "府中市" }],
    "府中市",
    ["13"],
  );
  assert.equal(scopedCodeless.status, "unknown");
  assert.match(scopedCodeless.message, /地域コードがなく/);
  assert.match(scopedCodeless.message, /確認できません/);
  assert.doesNotMatch(scopedCodeless.message, /範囲にはありません/);
});

test("getWarnings area+municipality: codeless forecast area never widens nationwide", async () => {
  // 東京都 without a code: its prefecture is unprovable, so the
  // municipality search must not silently become nationwide (which
  // would merge Tokyo's and Hiroshima's 府中市）.
  const codelessAreaXml = DUPLICATE_NAME_BULLETIN_XML.replace(
    "<Area><Name>東京都</Name><Code>130000</Code></Area>",
    "<Area><Name>東京都</Name></Area>",
  );
  const fetchCodeless = async (url) =>
    new Response(
      String(url).endsWith("regular.xml") ? FEED_XML : codelessAreaXml,
      { status: 200 },
    );
  const combined = await getWarnings({
    area: "東京",
    municipality: "府中市",
    fetchFn: fetchCodeless,
  });
  assert.equal(combined.ok, false);
  assert.equal(combined.error.code, "area-code-missing");
  assert.match(combined.error.message, /地域コードがない/);
  assert.match(combined.error.message, /全国へ暗黙に広げて/);
  assert.match(combined.error.message, /警報がないことを意味しません/);
  // Area-only and municipality-code queries stay usable.
  const areaOnly = await getWarnings({ area: "東京", fetchFn: fetchCodeless });
  assert.equal(areaOnly.ok, true);
  const byCode = await getWarnings({
    municipality: "1320620",
    fetchFn: fetchCodeless,
  });
  assert.equal(byCode.ok, true);

  // Mixed match: one coded area and one codeless area both match
  // the query. Scoping by the coded prefecture only would silently
  // drop the codeless area's scope, so this fails closed too.
  const mixedAreaXml = DUPLICATE_NAME_BULLETIN_XML.replace(
    "<Area><Name>広島県</Name><Code>340000</Code></Area></Item>",
    "<Area><Name>広島県</Name><Code>340000</Code></Area></Item>" +
      "<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>" +
      "<Area><Name>東京諸島</Name></Area></Item>",
  );
  const fetchMixed = async (url) =>
    new Response(
      String(url).endsWith("regular.xml") ? FEED_XML : mixedAreaXml,
      { status: 200 },
    );
  const mixed = await getWarnings({
    area: "東京",
    municipality: "府中市",
    fetchFn: fetchMixed,
  });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.error.code, "area-code-missing");
  assert.match(mixed.error.message, /東京諸島/);
  const malformedAreaXml = DUPLICATE_NAME_BULLETIN_XML.replace(
    "<Code>130000</Code>", "<Code>13ABC</Code>",
  );
  const invalidArea = await getWarnings({
    area: "東京", municipality: "府中市",
    fetchFn: async (url) => new Response(
      String(url).endsWith("regular.xml") ? FEED_XML : malformedAreaXml,
    ),
  });
  assert.equal(invalidArea.ok, false);
  assert.equal(invalidArea.error.code, "area-code-missing");

  const partialCityXml = DUPLICATE_NAME_BULLETIN_XML.replace(
    /(<Area><Name>府中市<\/Name>)<Code>34\d+<\/Code>/, "$1",
  );
  assert.notEqual(partialCityXml, DUPLICATE_NAME_BULLETIN_XML);
  for (const options of [{ area: "東京" }, {}]) {
    const partialCity = await getWarnings({
      ...options, municipality: "府中",
      fetchFn: async (url) => new Response(
        String(url).endsWith("regular.xml") ? FEED_XML : partialCityXml,
      ),
    });
    assert.equal(partialCity.ok, false);
    assert.equal(partialCity.error.code, "municipality-code-missing");
    assert.match(partialCity.error.message, /警報がないことを意味しません/);
  }

});

test("getWarnings: malformed municipality block degrades, forecast consumers unaffected", async () => {
  const xml = DUPLICATE_NAME_BULLETIN_XML.replace(
    "</Warning></Body>",
    `</Warning><Warning type="気象警報・注意報（市町村等）"></Warning></Body>`,
  );
  const fetchFn = async (url) =>
    new Response(String(url).endsWith("regular.xml") ? FEED_XML : xml, {
      status: 200,
    });
  const forecastOnly = await getWarnings({ fetchFn });
  assert.equal(forecastOnly.ok, true);
  assert.equal(forecastOnly.data.municipalityWarnings, undefined);
  assert.match(forecastOnly.data.municipalityUnavailableReason, /複数/);
  const muni = await getWarnings({ municipality: "府中市", fetchFn });
  assert.equal(muni.ok, false);
  assert.equal(muni.error.code, "municipality-unavailable");
  assert.match(muni.error.message, /複数/);
});

test("getWarnings refuses a cross-origin bulletin link without fetching it", async () => {
  const feedWithLink = (href) =>
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<feed xmlns="http://www.w3.org/2005/Atom">` +
    `<entry><title>気象警報・注意報（Ｒ０６）（集約通報）</title>` +
    `<link href="${href}"/></entry></feed>`;
  for (const href of [
    "https://example.invalid/bulletin.xml",
    "http://www.data.jma.go.jp/developer/xml/data/x.xml", // downgrade
    "http://169.254.169.254/latest/meta-data/",
    "file:///etc/passwd",
    "//example.invalid/bulletin.xml", // protocol-relative
    "https://www.data.jma.go.jp@example.invalid/bulletin.xml", // userinfo spoof
    "https://www.data.jma.go.jp:8443/developer/xml/data/x.xml", // non-default port
  ]) {
    const fetched = [];
    const res = await getWarnings({
      fetchFn: async (url) => {
        fetched.push(String(url));
        return new Response(feedWithLink(href), { status: 200 });
      },
    });
    assert.equal(res.ok, false, href);
    assert.equal(res.error.code, "bulletin-link-origin", href);
    // Only the feed itself was fetched; the link never was.
    assert.equal(fetched.length, 1, href);
    assert.match(fetched[0], /regular\.xml$/);
    assert.equal(res.source.name, "気象庁");
    assert.ok(res.disclaimer.length > 0);
  }
});

test("getWarnings resolves a relative bulletin link against the feed URL", async () => {
  const feed =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<feed xmlns="http://www.w3.org/2005/Atom">` +
    `<entry><title>気象警報・注意報（Ｒ０６）（集約通報）</title>` +
    `<link href="../data/test_VPWS50.xml"/></entry></feed>`;
  const fetched = [];
  const res = await getWarnings({
    fetchFn: async (url) => {
      fetched.push(String(url));
      return new Response(
        String(url).endsWith("regular.xml") ? feed : BULLETIN_XML,
        { status: 200 },
      );
    },
  });
  assert.equal(res.ok, true);
  assert.equal(
    fetched[1],
    "https://www.data.jma.go.jp/developer/xml/data/test_VPWS50.xml",
  );
  assert.equal(res.source.url, fetched[1]);

  const read = (feedPrefix, bulletinPrefix) => getWarnings({
    fetchFn: async (url) => new Response(new TextEncoder().encode(
      String(url).endsWith("regular.xml")
        ? feedPrefix + feed : bulletinPrefix + BULLETIN_XML,
    )),
  });
  const oneBomEach = await read("\ufeff", "\ufeff");
  assert.equal(oneBomEach.ok, true);
  assert.deepEqual(oneBomEach.data, res.data);
  const twoFeedBoms = await read("\ufeff\ufeff", "");
  assert.equal(twoFeedBoms.ok, false);
  assert.equal(twoFeedBoms.error.code, "jma-feed-identity-unverified");
  const twoBulletinBoms = await read("", "\ufeff\ufeff");
  assert.equal(twoBulletinBoms.ok, false);
  assert.equal(twoBulletinBoms.error.code, "warnings-identity-unverified");
});

test("getWarnings rejects a non-http(s) feedUrl before any fetch", async () => {
  let fetches = 0;
  for (const feedUrl of ["not a url", "file:///etc/passwd", "ftp://x/y"]) {
    const res = await getWarnings({
      feedUrl,
      fetchFn: async () => {
        fetches++;
        throw new Error("must not be called");
      },
    });
    assert.equal(res.ok, false, feedUrl);
    assert.equal(res.error.kind, "invalid-input", feedUrl);
  }
  assert.equal(fetches, 0);
});

test("parseQuakes validates maxScale domain and time, trims strings", () => {
  const url = "https://api.p2pquake.net/v2/jma/quake?limit=1";
  const doc = (eq) => JSON.stringify([{ earthquake: eq }]);
  const valid = { time: "2026/12/09 12:00:00", maxScale: 40 };
  // Out-of-domain maxScale is schema drift: fail closed, never a
  // partial list. 1e999 needs raw JSON text (parses to Infinity).
  for (const maxScale of [-2, 0, 35, 46, 71, 40.5, "40", null]) {
    const res = parseQuakes(doc({ ...valid, maxScale }), url);
    assert.equal(res.ok, false, String(maxScale));
    assert.equal(res.error.kind, "parse");
  }
  const inf = parseQuakes(
    '[{"earthquake":{"time":"2026/12/09 12:00:00","maxScale":1e999}}]',
    url,
  );
  assert.equal(inf.ok, false);
  assert.equal(inf.error.kind, "parse");
  // -1 (unknown scale) and 70 （震度7) are real domain values.
  for (const maxScale of [-1, 70]) {
    const res = parseQuakes(doc({ ...valid, maxScale }), url);
    assert.equal(res.ok, true, String(maxScale));
    assert.equal(res.data[0].maxScale, maxScale);
  }
  // Time must be a real YYYY/MM/DD HH:MM:SS date/time.
  for (const time of [
    "2026-12-09 12:00:00",
    "2026/12/9 12:00:00",
    "2026/02/30 12:00:00",
    "2026/13/01 12:00:00",
    "2026/12/09 24:00:00",
    "2026/12/09 12:60:00",
    "2026/12/09 12:00:60",
    "not a time",
  ]) {
    const res = parseQuakes(doc({ ...valid, time }), url);
    assert.equal(res.ok, false, time);
    assert.equal(res.error.kind, "parse", time);
  }
  // Leap day is real; surrounding whitespace is trimmed, and string
  // fields are trimmed so "Warning " cannot downgrade the tsunami
  // assessment downstream.
  const trimmed = parseQuakes(
    doc({
      time: " 2024/02/29 23:59:59 ",
      maxScale: 45,
      domesticTsunami: "Warning ",
      hypocenter: { name: " テスト震源 ", magnitude: 5, depth: 10 },
    }),
    url,
  );
  assert.equal(trimmed.ok, true);
  assert.equal(trimmed.data[0].time, "2024/02/29 23:59:59");
  assert.equal(trimmed.data[0].tsunami, "Warning");
  assert.equal(trimmed.data[0].hypocenterName, "テスト震源");
  // ScalePrompt-style first report: unknown hypocenter sentinels
  // (magnitude/depth -1, coordinates -200, empty name) and unknown
  // scale -1 must parse, with the unknowns left undefined.
  const prompt = parseQuakes(
    doc({
      time: "2026/12/09 12:00:00",
      maxScale: -1,
      domesticTsunami: "Unknown",
      hypocenter: {
        name: "",
        magnitude: -1,
        depth: -1,
        latitude: -200,
        longitude: -200,
      },
    }),
    url,
  );
  assert.equal(prompt.ok, true);
  assert.equal(prompt.data[0].maxScale, -1);
  assert.equal(prompt.data[0].hypocenterName, undefined);
  assert.equal(prompt.data[0].magnitude, undefined);
  assert.equal(prompt.data[0].depthKm, undefined);
  assert.equal(prompt.data[0].lat, undefined);
  assert.equal(prompt.data[0].lon, undefined);
  assert.equal(prompt.data[0].tsunami, "Unknown");
});

test("parseQuakes adds each report's metadata without changing order or grouping", () => {
  const url = "https://api.p2pquake.net/v2/jma/quake?limit=10";
  const time = "2026/12/14 01:53:00";
  const issued = "2026/12/14 01:55:00";
  const named = { name: "岩手県沖", latitude: 39.3, longitude: 142.1 };
  const entry = (id, type, issueTime, scale, tsunami, hypocenter, correct = "None") => ({
    id, code: 551,
    issue: { source: "気象庁", time: issueTime, type, correct },
    earthquake: { time, maxScale: scale, domesticTsunami: tsunami, hypocenter },
  });
  const detail = entry("a", "DetailScale", issued, 30, "None", named);
  const strong = entry("b", "ScalePrompt", issued, 50, "Checking");
  const correction = entry("c", "DetailScale", undefined, 55, "Warning", named, "ScaleOnly");
  const unknown = entry(undefined, "FutureKind", "invalid", 30, "Watch", undefined, "invalid");
  const data = parseQuakes(JSON.stringify([detail, strong, correction, unknown, detail]), url);
  assert.equal(data.ok, true);
  assert.deepEqual(data.data.map(q => q.maxScale), [30, 50, 55, 30, 30]);
  assert.deepEqual(data.data.map(q => q.issueType), ["DetailScale", "ScalePrompt", "DetailScale", undefined, "DetailScale"]);
  assert.equal(data.data[1].hypocenterName, undefined);
  assert.equal(data.data[1].issuedAt, issued);
  assert.equal(data.data[2].issuedAt, undefined);
  assert.equal(data.data[2].tsunami, "Warning");
  assert.equal(data.data[2].correct, "ScaleOnly");
  assert.equal(data.data[3].correct, undefined);
});

test("parseWarningBulletin does not confuse malformed Kind or XML with explicit no-warning", () => {
  const area = "<Area><Name>神奈川県</Name><Code>140000</Code></Area>";
  const bulletin = (kind) =>
    '<Report><Control><Title>気象警報・注意報（Ｒ０６）（集約通報）</Title>' +
    '<Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>' +
    '<Head><ReportDateTime>2026-12-13T09:00:00+09:00</ReportDateTime><InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>' +
    '<Body><Warning type="気象警報・注意報（府県予報区等）">' +
    '<Item>' + kind + area + '</Item></Warning></Body></Report>';
  const good = bulletin("<Kind><Status>発表警報・注意報はなし</Status></Kind>");
  const valid = parseWarningBulletin(good, "https://example.invalid/b.xml");
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.data.warnings, []);
  assert.deepEqual(valid.data.areas, [{ name: "神奈川県", code: "140000" }]);
  for (const malformed of [
    bulletin(""),
    bulletin("<Kind/>"),
    bulletin("<Kind><Status>発表</Status></Kind>"),
    bulletin("<Kind><Status>解除</Status></Kind>"),
    good.replace("</Report>", ""),
  ]) {
    const result = parseWarningBulletin(malformed, "https://example.invalid/b.xml");
    assert.equal(result.ok, false);
    assert.equal(result.error.kind, "parse");
  }
  const cancelled = good.replace("<Head>", "<Head><InfoType>取消</InfoType>");
  assert.equal(parseWarningBulletin(cancelled, "https://example.invalid/b.xml").ok, false);
});

test("malformed municipality items are unavailable without discarding the valid forecast block", () => {
  const input = BULLETIN_XML.replace("</Body>",
    '<Warning type="気象警報・注意報（市町村等）"><Item>' +
    '<Kind><Status>発表</Status></Kind><Area><Name>横浜市</Name></Area>' +
    '</Item></Warning></Body>');
  const result = parseWarningBulletin(input, "https://example.invalid/b.xml");
  assert.equal(result.ok, true);
  assert.equal(result.data.warnings[0].kindName, "大雨警報");
  assert.equal(result.data.municipalities, undefined);
  assert.equal(result.data.municipalityWarnings, undefined);
  assert.match(result.data.municipalityUnavailableReason, /不明/);
});

test("getWarnings orders Atom candidates and refuses a newest training bulletin", async () => {
  const entry = (path, when) =>
    '<entry><title>気象警報・注意報（Ｒ０６）（集約通報）</title>' +
    '<updated>' + when + '</updated><link href="/' + path + '"/></entry>';
  const old = entry("old.xml", "2026-12-08T09:00:00+09:00");
  const current = entry("current.xml", "2026-12-09T09:00:00+09:00");
  const training = BULLETIN_XML.replace("<Status>通常</Status>", "<Status>訓練</Status>");
  const normal = BULLETIN_XML;
  const seen = [];
  const get = (feed, replies) => getWarnings({
    fetchFn: async (url) => {
      const path = new URL(String(url)).pathname;
      seen.push(path);
      return new Response(path.endsWith("/regular.xml") ? "<feed>" + feed + "</feed>" : replies[path]);
    },
  });
  const result = await get(old + current, { "/old.xml": training, "/current.xml": normal });
  assert.equal(result.ok, true);
  assert.equal(result.data.warnings[0].kindName, "大雨警報");
  assert.deepEqual(seen.splice(0), ["/developer/xml/feed/regular.xml", "/current.xml"]);

  const notOperational = await get(current + old, { "/old.xml": normal, "/current.xml": training });
  assert.equal(notOperational.ok, false);
  assert.match(notOperational.error.message, /not operational/);
  assert.deepEqual(seen.splice(0), ["/developer/xml/feed/regular.xml", "/current.xml"]);

  const tied = entry("other.xml", "2026-12-09T00:00:00Z");
  for (const feed of [current + tied, tied + current]) {
    const conflict = await get(feed, { "/current.xml": normal, "/other.xml": normal });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error.kind, "parse");
    assert.deepEqual(seen.splice(0), ["/developer/xml/feed/regular.xml"]);
  }

  const unordered = await get(entry("unknown.xml", "invalid") + current, {});
  assert.equal(unordered.ok, false);
  assert.deepEqual(seen, ["/developer/xml/feed/regular.xml"]);
});

test("Atom ignores legal comment and PI metadata without changing entry identity", () => {
  const entry =
    "<entry><title>気象警報・注意報（Ｒ０６）（集約通報）</title>" +
    "<updated>2026-12-13T00:00:00Z</updated>" +
    '<link href="https://example.invalid/warning.xml"/></entry>';
  const atom = '<feed xmlns="http://www.w3.org/2005/Atom">' + entry + "</feed>";
  const expected = parseFeed(atom);
  assert.equal(expected.ok, true);
  assert.equal(expected.data[0].link, "https://example.invalid/warning.xml");
  const literalPi = '<?metadata note="注記 &#133; &#x200e;"?>';
  for (const xml of [literalPi + atom, atom.replace("<entry>", literalPi + "<entry>")]) {
    const result = parseFeed(xml);
    assert.equal(result.ok, true);
    assert.deepEqual(result.data, expected.data);
  }
  for (const control of ["\u0085", "\u200e"]) {
    const comment = "<!-- 注記" + control + " -->";
    const pi = "<?metadata note=\"注記" + control + "\"?>";
    for (const xml of [comment + atom, pi + atom, atom.replace("<entry>", comment + pi + "<entry>")]) {
      const result = parseFeed(xml);
      assert.equal(result.ok, true);
      assert.deepEqual(result.data, expected.data);
    }
    const badTitle = parseFeed(atom.replace("気象警報", "気象" + control + "警報"));
    assert.equal(badTitle.error?.kind, "parse");
  }
  const invalid = parseFeed("<?metadata note=\"注記\u0000\"?>" + atom);
  assert.equal(invalid.error?.kind, "parse");
});

test("parseFeed refuses non-well-formed XML instead of recovering older entries (Q-01)", () => {
  const entry =
    "<entry><title>気象警報・注意報（Ｒ０６）（集約通報）</title>" +
    "<updated>2026-12-13T00:00:00Z</updated>" +
    '<link href="https://example.invalid/old.xml"/></entry>';
  const good = parseFeed(`<feed>${entry}</feed>`);
  assert.equal(good.ok, true);
  assert.equal(good.data.length, 1);
  for (const malformed of [
    // Truncated after a complete older entry: the missing tail may
    // hold the newest bulletin; recovering only the old entry would
    // let a stale bulletin masquerade as current.
    `<feed>${entry}`,
    `<feed>${entry}</wrong></feed>`,
    // Entity expansion must never rewrite a title/link.
    `<!DOCTYPE feed [<!ENTITY x "気象警報・注意報（Ｒ０６）（集約通報）">]>` +
      `<feed><entry><title>&x;</title>` +
      '<link href="https://example.invalid/old.xml"/></entry></feed>',
  ]) {
    const result = parseFeed(malformed);
    assert.equal(result.ok, false);
    assert.equal(result.error.kind, "parse");
  }
});

// Q-01 slice 29: feed entries and the title/updated/link fields
// candidate selection keys on must sit in the Atom namespace (or
// the namespace-less legacy form throughout). A foreign lookalike
// entry or a prefixed x:href must not supply a bulletin link.
test("parseFeed refuses foreign-namespace entries and href lookalikes (Q-01)", () => {
  const entry =
    "<entry><title>気象警報・注意報（Ｒ０６）（集約通報）</title>" +
    "<updated>2026-12-13T00:00:00Z</updated>" +
    '<link href="https://example.invalid/old.xml"/></entry>';
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom">${entry}</feed>`;
  assert.equal(parseFeed(atom).ok, true);
  assert.equal(parseFeed(`<feed>${entry}</feed>`).ok, true);
  const alias = '<a:feed xmlns:a="http://www.w3.org/2005/Atom">' +
    "<a:entry><a:title>気象警報・注意報（Ｒ０６）（集約通報）</a:title>" +
    "<a:updated>2026-12-13T00:00:00Z</a:updated>" +
    '<a:link href="https://example.invalid/old.xml"/></a:entry></a:feed>';
  assert.equal(parseFeed(alias).ok, true);
  for (const doc of [
    atom.replace("<entry>", '<x:entry xmlns:x="urn:foreign">')
      .replace("</entry>", "</x:entry>"),
    atom.replace("<title>", '<x:title xmlns:x="urn:foreign">')
      .replace("</title>", "</x:title>"),
    atom.replace('<link href=', '<link x:href="https://example.invalid/evil.xml" xmlns:x="urn:foreign" href='),
    atom.replace('xmlns="http://www.w3.org/2005/Atom"', 'xmlns="urn:foreign"'),
    // Namespace reset inside an Atom feed is not the legacy form.
    atom.replace("<entry>", '<entry xmlns="">'),
  ]) {
    assert.notEqual(doc, atom);
    const result = parseFeed(doc);
    assert.equal(result.ok, false);
    assert.equal(result.error.kind, "parse");
  }
});

// Q-01 slice 30: a duplicated entry title/updated/link is
// contradictory identity. A duplicated updated used to drop
// silently to undefined, hiding the entry's order; it now fails
// closed like a missing title/link. A single entry still passes.
test("parseFeed refuses duplicated entry identity fields (Q-01)", () => {
  const entry =
    "<entry><title>気象警報・注意報（Ｒ０６）（集約通報）</title>" +
    "<updated>2026-12-13T00:00:00Z</updated>" +
    '<link href="https://example.invalid/old.xml"/></entry>';
  assert.equal(parseFeed(`<feed>${entry}</feed>`).ok, true);
  for (const doc of [
    `<feed>${entry.replace("</updated>",
      "</updated><updated>2026-12-14T00:00:00Z</updated>")}</feed>`,
    `<feed>${entry.replace("</title>", "</title><title>別題</title>")}</feed>`,
    `<feed>${entry.replace("</entry>",
      '<link href="https://example.invalid/other.xml"/></entry>')}</feed>`,
    `<feed>${entry.replace("<updated>", '<updated type="x">')}</feed>`,
  ]) {
    const result = parseFeed(doc);
    assert.equal(result.ok, false);
    assert.equal(result.error.kind, "parse");
  }
});

test("Atom aliases, scalar metadata and declarations preserve JMA entry data", () => {
  const ns = "http://www.w3.org/2005/Atom";
  const feed = '<a:feed xmlns:a="http://www.w3.org/2005/Ato&#109;">' +
    '<a:entry><a:title xml:lang="ja">気象警報・注意報（集約通報）</a:title>' +
    '<a:updated xml:lang="ja">2026-12-13T00:00:00Z</a:updated>' +
    '<href:link xmlns:href="' + ns + '" href="https://example.invalid/a.xml"/>' +
    '</a:entry></a:feed>';
  const good = parseFeed(feed);
  assert.equal(good.ok, true);
  assert.deepEqual(good.data, [{
    title: "気象警報・注意報（集約通報）", updated: "2026-12-13T00:00:00Z",
    link: "https://example.invalid/a.xml",
  }]);
  for (const invalid of [
    feed.replace("</a:updated>", '</a:updated><b:updated xmlns:b="' + ns + '">2026-12-13T00:00:01Z</b:updated>'),
    feed.replace("</a:title>", "<a:unsupported/>後半</a:title>"),
    feed.replace("</a:updated>", "<a:unsupported/></a:updated>"),
    feed.replace("href=\"https", "href:href=\"https"),
    feed.replace("<a:entry>", '<a:entry xml:base="https://example.invalid/changed/">')
      .replace("https://example.invalid/a.xml", "a.xml"),
    feed.replace("<a:entry>", '<a:entry xml:base="https://www.data.jma.go.jp/changed/">')
      .replace("https://example.invalid/a.xml", "https:a.xml"),
  ]) {
    assert.notEqual(invalid, feed);
    assert.equal(parseFeed(invalid).error?.code, "jma-feed-identity-unverified");
  }
});

test("JMA feeds preserve equal-time document order across interleaved Atom aliases", () => {
  const ns = "http://www.w3.org/2005/Atom";
  const entry = (prefix, id) => '<' + prefix + ':entry><a:title>' + id +
    '</a:title><a:updated>2026-12-13T00:00:00Z</a:updated><a:link href="' +
    id + '.xml"/></' + prefix + ':entry>';
  const value = parseFeed('<a:feed xmlns:a="' + ns + '" xmlns:b="' + ns + '">' +
    entry("a", "first") + entry("b", "second") + entry("a", "third") + '</a:feed>');
  assert.equal(value.ok, true);
  assert.deepEqual(value.data.map(({ link }) => link), ["first.xml", "second.xml", "third.xml"]);
});

test("unconsumed xsi:type metadata on Report does not change warnings", () => {
  const xml = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const url = "https://example.invalid/bulletin.xml";
  const decorated = xml.replace("<Report ", '<Report xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="jmx:type.report" ');
  assert.notEqual(decorated, xml);
  const original = parseWarningBulletin(xml, url);
  const result = parseWarningBulletin(decorated, url);
  assert.equal(original.ok, true);
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, original.data);
});

test("parseWarningBulletin handles cleared Kinds and rejects unknown/contradictory items (Q-01)", () => {
  const item = (kind, name = "神奈川県", code = "140000") =>
    `<Item>${kind}<Area><Name>${name}</Name><Code>${code}</Code></Area></Item>`;
  const named = (status, name = "大雨警報", code = "03") =>
    `<Kind><Name>${name}</Name><Code>${code}</Code>` +
    (status === undefined ? "" : `<Status>${status}</Status>`) +
    `</Kind>`;
  const none = "<Kind><Status>発表警報・注意報はなし</Status></Kind>";
  const bulletin = (items, head = "", control = undefined) =>
    "<Report><Control><Title>気象警報・注意報（Ｒ０６）（集約通報）</Title>" +
    (control ?? "<Status>通常</Status>") +
    "<EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control><Head>" +
    head +
    "<ReportDateTime>2026-12-13T09:00:00+09:00</ReportDateTime><InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>" +
    '<Body><Warning type="気象警報・注意報（府県予報区等）">' +
    items +
    "</Warning></Body></Report>";
  const parse = (xml) => parseWarningBulletin(xml, "https://example.invalid/b.xml");

  // Active statuses and several kinds for one area (separate items) stay valid.
  const active = parse(
    bulletin(
      item(named("発表")) +
        item(named("継続", "強風注意報", "15")) +
        item(none, "上川地方", "012010"),
    ),
  );
  assert.equal(active.ok, true);
  assert.deepEqual(
    active.data.warnings.map((w) => [w.kindName, w.status]),
    [
      ["大雨警報", "発表"],
      ["強風注意報", "継続"],
    ],
  );

  // Live shape (2026-12-17 aggregate): a cleared kind alongside a
  // continuing one. The cleared kind is not active; the explicit
  // active kind and the independent no-warnings area remain usable.
  const cleared = parse(
    bulletin(
      item(named("解除", "雷注意報", "14") + named("継続", "強風注意報", "15")) +
        item(none, "上川地方", "012010"),
    ),
  );
  assert.equal(cleared.ok, true);
  assert.deepEqual(
    cleared.data.warnings.map((w) => [w.areaName, w.kindName, w.status]),
    [["神奈川県", "強風注意報", "継続"]],
  );
  assert.deepEqual(
    cleared.data.areas.map((a) => a.name),
    ["神奈川県", "上川地方"],
  );

  // A clearance-only municipality cannot become a municipality
  // all-clear; an independent valid forecast block remains usable.
  const municipality = parse(bulletin(item(named("継続"))).replace(
    "</Body>",
    '<Warning type="気象警報・注意報（市町村等）">' +
      item(named("解除"), "横浜市", "1410000") + "</Warning></Body>",
  ));
  assert.equal(municipality.ok, true);
  assert.equal(municipality.data.warnings.length, 1);
  assert.equal(municipality.data.municipalities, undefined);
  assert.equal(municipality.data.municipalityWarnings, undefined);
  assert.match(municipality.data.municipalityUnavailableReason, /不明/);

  for (const malformed of [
    // The same kind claimed both cleared and active, either order,
    // and a kind cleared twice, are contradictory.
    bulletin(item(named("解除") + named("継続"))),
    bulletin(item(named("継続") + named("解除"))),
    bulletin(item(named("解除") + named("解除"))),
    // A named clearance cannot prove that other kinds are absent.
    bulletin(item(named("解除"))),
    bulletin(item(named("解除"), "上川地方", "012010") + item(named("継続"))),
    // A differing name does not neutralize conflicting identical kind codes.
    bulletin(item(named("解除") + named("継続", "別表記", "03"))),
    bulletin(item(named("継続", "別表記", "03") + named("解除"))),
    bulletin(item(none) + item(named("解除"))),
    bulletin(item(named("解除")) + item(none)),
    // A cleared Kind without a phenomenon name identifies nothing.
    bulletin(item("<Kind><Status>解除</Status></Kind>")),
    // Missing / unknown status: current state cannot be guessed.
    bulletin(item(named(undefined))),
    bulletin(item(named("切替"))),
    // No-warning for an area that also carries a named warning (either order).
    bulletin(item(none) + item(named("発表"))),
    bulletin(item(named("発表")) + item(none)),
    // The same kind twice for one area, and a duplicated no-warning item.
    bulletin(item(named("発表")) + item(named("継続"))),
    bulletin(item(none) + item(none)),
    // One area code under two names.
    bulletin(item(none) + item(none, "神奈川地方")),
    // No-warning Kind carrying a phenomenon code.
    bulletin(item("<Kind><Code>03</Code><Status>発表警報・注意報はなし</Status></Kind>")),
    // Unparseable announcement time.
    bulletin(
      item(
        "<Kind><Name>大雨警報</Name><Code>03</Code><Status>発表</Status>" +
          "<DateTime>not-a-time</DateTime></Kind>",
      ),
    ),
  ]) {
    const result = parse(malformed);
    assert.equal(result.ok, false, malformed);
    assert.equal(result.error.kind, "parse");
  }

  // A malformed municipality block (unknown Kind Status) degrades
  // only that granularity; forecast-area data stays usable,
  // municipality unknown.
  const degraded = parse(
    bulletin(item(named("発表"))).replace(
      "</Body>",
      '<Warning type="気象警報・注意報（市町村等）">' +
        item(named("切替"), "横浜市", "1410030") +
        "</Warning></Body>",
    ),
  );
  assert.equal(degraded.ok, true);
  assert.equal(degraded.data.warnings.length, 1);
  assert.equal(degraded.data.municipalityWarnings, undefined);
  assert.match(degraded.data.municipalityUnavailableReason, /不明/);
});

test("parseWarningBulletin requires aggregate identity and report time (Q-01)", () => {
  const body =
    '<Body><Warning type="気象警報・注意報（府県予報区等）">' +
    "<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>" +
    "<Area><Name>神奈川県</Name><Code>140000</Code></Area></Item>" +
    "</Warning></Body>";
  const head = (inner) =>
    `<Head>${inner}<InfoKind>気象警報・注意報</InfoKind>` +
    "<InfoKindVersion>1.5_0</InfoKindVersion></Head>";
  const reportTime =
    "<ReportDateTime>2026-12-13T09:00:00+09:00</ReportDateTime>";
  const control = (title, status) =>
    `<Control><Title>${title}</Title>${status}` +
    "<EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>";
  const published = "<InfoType>発表</InfoType>";
  const aggregate = "気象警報・注意報（Ｒ０６）（集約通報）";
  const parse = (xml) => parseWarningBulletin(xml, "https://example.invalid/b.xml");

  const valid = parse(
    `<Report>${control(aggregate, "<Status>通常</Status>")}` +
      `${head(`<InfoType>訂正</InfoType>${reportTime}`)}${body}</Report>`,
  );
  // Q-01 slice 11: empty EventID/Serial elements are the official
  // form for this bulletin (unused fields, as in the real fixture).
  const validEmptyIdentity = parse(
    `<Report>${control(aggregate, "<Status>通常</Status>")}` +
      `${head(`<EventID/><InfoType>発表</InfoType><Serial/><TargetDTDubious/><TargetDuration/><ValidDateTime/>${reportTime}`)}${body}</Report>`,
  );
  assert.equal(validEmptyIdentity.ok, true);
  assert.equal(valid.ok, true);
  assert.equal(valid.data.title, aggregate);
  assert.equal(valid.data.reportDateTime, "2026-12-13T09:00:00+09:00");
  assert.deepEqual(valid.data.warnings, []);

  for (const malformed of [
    // Not the nationwide aggregate (per-prefecture bulletin shape).
    `<Report>${control("気象警報・注意報（Ｒ０６）", "<Status>通常</Status>")}${head(published + reportTime)}${body}</Report>`,
    // No Control identity at all.
    `<Report>${head(published + reportTime)}${body}</Report>`,
    // Missing Control/Status is not assumed operational.
    `<Report>${control(aggregate, "")}${head(published + reportTime)}${body}</Report>`,
    // Unknown InfoType.
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`<InfoType>試験</InfoType>${reportTime}`)}${body}</Report>`,
    // Q-01 slice 8: official operation table row 15 gives this
    // bulletin InfoType 発表/訂正 only (no 取消). Missing, empty,
    // or duplicated InfoType (including 取消 alongside 発表) must
    // not present the aggregate -- and its all-clear areas -- as
    // current.
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(reportTime)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`<InfoType></InfoType>${reportTime}`)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`<InfoType>発表</InfoType><InfoType>取消</InfoType>${reportTime}`)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`<InfoType>発表</InfoType><InfoType>発表</InfoType>${reportTime}`)}${body}</Report>`,
    // An apparently valid word embedded in non-scalar XML is malformed.
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`<InfoType>発表<Child>取消</Child></InfoType>${reportTime}`)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`<InfoType type="override">訂正</InfoType>${reportTime}`)}${body}</Report>`,
    // Do not reflect arbitrary upstream text in errors/logs.
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`<InfoType>fixture-status-marker&#10;second-line-marker</InfoType>${reportTime}`)}${body}</Report>`,
    // Q-01 slice 11: EventID/Serial are unused for this bulletin
    // (official operation table row 15). Valued, duplicated, or
    // non-scalar identity fields mean the document is not operating
    // as the aggregate it claims to be.
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`<EventID>20261213090000</EventID>${published}${reportTime}`)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`${published}<Serial>1</Serial>${reportTime}`)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`<EventID/><EventID/>${published}${reportTime}`)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`${published}<Serial/><Serial>2</Serial>${reportTime}`)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`<EventID type="override"/>${published}${reportTime}`)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`${published}<Serial><Child>1</Child></Serial>${reportTime}`)}${body}</Report>`,
    // Q-01 slice 17: ValidDateTime is likewise unused (row 15); a
    // valued, duplicated, or nil expiry must not be silently
    // ignored while all-clear areas read as current. The empty
    // element above stays accepted.
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`${published}<ValidDateTime>2026-12-13T12:00:00+09:00</ValidDateTime>${reportTime}`)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`${published}<ValidDateTime/><ValidDateTime/>${reportTime}`)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`${published}<ValidDateTime schema:nil="true"/>${reportTime}`)}${body}</Report>`,
    // Q-01 slice 18: TargetDTDubious/TargetDuration are likewise
    // unused (row 15); valued or duplicated forms are unknown,
    // the empty elements above stay accepted.
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`${published}<TargetDuration>PT3H</TargetDuration>${reportTime}`)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`${published}<TargetDTDubious>頃</TargetDTDubious>${reportTime}`)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(`${published}<TargetDuration/><TargetDuration/>${reportTime}`)}${body}</Report>`,
    // Q-01 slice 19: Control/EditorialOffice is part of the issuing
    // identity (real fixture: 気象庁本庁). Missing, empty, duplicated,
    // or non-scalar office is unknown, not a current aggregate.
    `<Report><Control><Title>${aggregate}</Title><Status>通常</Status></Control>${head(published + reportTime)}${body}</Report>`,
    `<Report><Control><Title>${aggregate}</Title><Status>通常</Status><EditorialOffice> </EditorialOffice></Control>${head(published + reportTime)}${body}</Report>`,
    `<Report><Control><Title>${aggregate}</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><EditorialOffice>気象庁本庁</EditorialOffice></Control>${head(published + reportTime)}${body}</Report>`,
    `<Report><Control><Title>${aggregate}</Title><Status>通常</Status><EditorialOffice>気象庁本庁<Child/></EditorialOffice></Control>${head(published + reportTime)}${body}</Report>`,
    ...[
      "<EditorialOffice>気象庁</EditorialOffice>",
      "<EditorialOffice>大阪管区気象台</EditorialOffice>",
      '<x:EditorialOffice xmlns:x="urn:other">気象庁本庁</x:EditorialOffice>',
    ].map((office) => `<Report><Control><Title>${aggregate}</Title><Status>通常</Status>${office}</Control>${head(published + reportTime)}${body}</Report>`),
    `<Report><Control><Title>${aggregate}</Title><Status>通常</Status><EditorialOffice> </EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>${head(published + reportTime)}${body}</Report>`,
    `<Report><Control><Title>${aggregate}</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>${head(published + reportTime)}${body}</Report>`,
    `<Report><Control><Title>${aggregate}</Title><Status>通常</Status><EditorialOffice>気象庁本庁<Child/></EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>${head(published + reportTime)}${body}</Report>`,
    // Q-01 slice 20: Control/PublishingOffice (row 15 aggregate:
    // 気象庁) is the other half of the issuing identity. Missing,
    // empty, duplicated, or non-scalar is likewise unknown.
    `<Report><Control><Title>${aggregate}</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice></Control>${head(published + reportTime)}${body}</Report>`,
    `<Report><Control><Title>${aggregate}</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice> </PublishingOffice></Control>${head(published + reportTime)}${body}</Report>`,
    `<Report><Control><Title>${aggregate}</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice><PublishingOffice>気象庁</PublishingOffice></Control>${head(published + reportTime)}${body}</Report>`,
    `<Report><Control><Title>${aggregate}</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁<Child/></PublishingOffice></Control>${head(published + reportTime)}${body}</Report>`,
    // Q-01 slice 12: Head/InfoKind + InfoKindVersion must name this
    // bulletin in its known format (気象警報・注意報 / 1.5_0, real
    // fixture and live aggregate). Missing, other-kind, unknown
    // version, duplicated, or non-scalar identity is unknown, even
    // with an aggregate Control/Title.
    `<Report>${control(aggregate, "<Status>通常</Status>")}<Head>${published}${reportTime}</Head>${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}<Head>${published}${reportTime}<InfoKind>地震情報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}<Head>${published}${reportTime}<InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>9.9_9</InfoKindVersion></Head>${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}<Head>${published}${reportTime}<InfoKind>気象警報・注意報</InfoKind><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}<Head>${published}${reportTime}<InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0<Child/></InfoKindVersion></Head>${body}</Report>`,
    // Q-01 slice 13: identity/clock fields are plain scalars.
    // A value embedded in an element with attributes or child
    // elements ({"#text": ...}) is not a trustworthy aggregate
    // title, operational status, or clock.
    `<Report>${control(`${aggregate}<Child/>`, "<Status>通常</Status>")}${head(published + reportTime)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常<Child/></Status>")}${head(published + reportTime)}${body}</Report>`,
    `<Report>${control(aggregate, '<Status x="1">通常</Status>')}${head(published + reportTime)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(published + "<ReportDateTime>2026-12-13T09:00:00+09:00<Child/></ReportDateTime>")}${body}</Report>`,
    `<Report>${control(aggregate, "<DateTime>2026-12-13T00:00:01Z<Child/></DateTime><Status>通常</Status>")}${head(published + reportTime)}${body}</Report>`,
    // Missing / unparseable report time: freshness unknown.
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(published)}${body}</Report>`,
    `<Report>${control(aggregate, "<Status>通常</Status>")}${head(published + "<ReportDateTime>soon</ReportDateTime>")}${body}</Report>`,
    // Entity expansion must never rewrite identity or Status.
    `<!DOCTYPE Report [<!ENTITY x "集約通報">]>` +
      `<Report>${control("気象警報・注意報（Ｒ０６）（&x;）", "<Status>通常</Status>")}${head(published + reportTime)}${body}</Report>`,
  ]) {
    const result = parse(malformed);
    assert.equal(result.ok, false, malformed);
    assert.equal(result.error.kind, "parse");
    assert.doesNotMatch(result.error.message, /fixture-status-marker|second-line-marker/);
  }
});

// Q-01 slice 22: Control/Head identity slots must sit in their
// official namespaces (jmaxml1 / informationBasis1). A foreign
// InfoType/Status lookalike must not be read as the JMA field; a
// correctly qualified alias and the namespace-less legacy form
// (covered above) still pass.
test("foreign-namespace header slots fail closed; qualified alias passes", () => {
  const xml = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const url = "https://example.invalid/bulletin.xml";
  const alias = xml.replace("<InfoType>発表</InfoType>",
    '<ib:InfoType xmlns:ib="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">発表</ib:InfoType>');
  assert.equal(parseWarningBulletin(alias, url).ok, true);
  for (const doc of [
    xml.replace("<InfoType>発表</InfoType>",
      '<x:InfoType xmlns:x="urn:foreign">発表</x:InfoType>'),
    xml.replace("<Status>通常</Status>",
      '<x:Status xmlns:x="urn:foreign">通常</x:Status>'),
    xml.replace('xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/"',
      'xmlns="urn:foreign"'),
  ]) {
    const res = parseWarningBulletin(doc, url);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "warnings-identity-unverified");
  }
});

// Q-01 slice 23: a present Body must be the single JMA body. A
// foreign-namespace or duplicated Body lookalike must not supply
// all-clear Warning blocks; the official body namespace and the
// namespace-less legacy Body still pass.
test("foreign or duplicated Body fails closed; official and legacy Body pass", () => {
  const xml = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const url = "https://example.invalid/bulletin.xml";
  assert.equal(parseWarningBulletin(xml, url).ok, true);
  const legacy = xml.replace(
    /<Body xmlns="http:\/\/xml\.kishou\.go\.jp\/jmaxml1\/body\/meteorology1\/"[^>]*>/,
    "<Body>");
  assert.notEqual(legacy, xml);
  assert.equal(parseWarningBulletin(legacy, url).ok, true);
  for (const doc of [
    xml.replace("http://xml.kishou.go.jp/jmaxml1/body/meteorology1/",
      "urn:foreign"),
    xml.replace("http://xml.kishou.go.jp/jmaxml1/body/meteorology1/",
      "http://xml.kishou.go.jp/jmaxml1/informationBasis1/"),
    xml.replace("</Report>", "<Body/></Report>"),
  ]) {
    const res = parseWarningBulletin(doc, url);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "warnings-identity-unverified");
  }
});

// Q-01 slice 24: direct Body children must sit in a JMA
// namespace; a foreign lookalike child fails closed, an
// elementBasis1 child and the official fixture still pass.
test("foreign Body child fails closed; JMA-namespace child passes", () => {
  const xml = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const url = "https://example.invalid/bulletin.xml";
  const bodyTag = xml.match(/<Body[^>]*>/)[0];
  const jmaChild = xml.replace(bodyTag, bodyTag +
    '<jmx_eb:Note xmlns:jmx_eb="http://xml.kishou.go.jp/jmaxml1/elementBasis1/"/>');
  assert.equal(parseWarningBulletin(jmaChild, url).ok, true);
  const foreign = xml.replace(bodyTag, bodyTag +
    '<x:Warning xmlns:x="urn:foreign" type="気象警報・注意報（府県予報区等）"/>');
  const res = parseWarningBulletin(foreign, url);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "warnings-identity-unverified");
});

// Q-01 slice 25: Headline direct children must sit in the Head
// namespace; a foreign Text lookalike fails closed, a correctly
// qualified child passes.
test("foreign Headline child fails closed; qualified child passes", () => {
  const xml = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const url = "https://example.invalid/bulletin.xml";
  assert.ok(xml.includes("<Headline>"));
  const qualified = xml.replace("<Headline>", "<Headline>" +
    '<ib:Note xmlns:ib="http://xml.kishou.go.jp/jmaxml1/informationBasis1/"/>');
  assert.equal(parseWarningBulletin(qualified, url).ok, true);
  const foreign = xml.replace("<Headline>",
    '<Headline><x:Text xmlns:x="urn:foreign">解除</x:Text>');
  const res = parseWarningBulletin(foreign, url);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "warnings-identity-unverified");
});

// Q-01 slice 26: Headline descendants (Information/Item/Kind/
// Areas/Area/...) must also sit in the Head namespace; a foreign
// nested Area fails closed, a correctly qualified one passes
// with identical data.
test("foreign nested Headline element fails closed; qualified passes", () => {
  const xml = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const url = "https://example.invalid/bulletin.xml";
  const baseline = parseWarningBulletin(xml, url);
  assert.equal(baseline.ok, true);
  const qualified = xml.replace("<Area>",
    '<ib:Area xmlns:ib="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">')
    .replace("</Area>", "</ib:Area>");
  assert.notEqual(qualified, xml);
  const equivalent = parseWarningBulletin(qualified, url);
  assert.equal(equivalent.ok, true);
  assert.deepEqual(equivalent.data, baseline.data);
  const foreign = xml.replace("<Area>", '<x:Area xmlns:x="urn:foreign">')
    .replace("</Area>", "</x:Area>");
  const res = parseWarningBulletin(foreign, url);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "warnings-identity-unverified");
});

// Q-01 slice 27: Body descendants must sit in Body's namespace
// (official elementBasis1/addition1 extensions excepted); a
// foreign nested Status fails closed, an elementBasis1 element
// still passes.
test("foreign nested Body element fails closed; elementBasis passes", () => {
  const xml = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const url = "https://example.invalid/bulletin.xml";
  assert.equal(parseWarningBulletin(xml, url).ok, true);
  const extended = xml.replace(
    '<Warning type="気象警報・注意報（府県予報区等）">\n<Item>',
    '<Warning type="気象警報・注意報（府県予報区等）">\n<Item><jmx_eb:Note/>');
  assert.notEqual(extended, xml);
  assert.equal(parseWarningBulletin(extended, url).ok, true);
  const foreign = xml.replace("<Status>継続</Status>",
    '<x:Status xmlns:x="urn:foreign">発表警報・注意報はなし</x:Status>');
  assert.notEqual(foreign, xml);
  const res = parseWarningBulletin(foreign, url);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "warnings-identity-unverified");
});

// Q-01 slice 28: attributes the parsers read (type/codeType/...)
// are unqualified in the official form. The ordinary parser strips
// attribute prefixes, so a foreign x:type was read as the JMA type
// and could overwrite a genuine one; it now fails closed, while
// unrelated prefixed attributes still pass.
test("foreign-namespace consumed attribute fails closed; unrelated passes", () => {
  const xml = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const url = "https://example.invalid/bulletin.xml";
  const baseline = parseWarningBulletin(xml, url);
  assert.equal(baseline.ok, true);
  const unrelated = xml.replace("<Warning type=",
    '<Warning x:note="n" xmlns:x="urn:foreign" type=');
  assert.notEqual(unrelated, xml);
  const equivalent = parseWarningBulletin(unrelated, url);
  assert.equal(equivalent.ok, true);
  assert.deepEqual(equivalent.data, baseline.data);
  for (const doc of [
    // Foreign type alone, read as the block type before this slice.
    xml.replace('<Information type="気象警報・注意報（府県予報区等）">',
      '<Information x:type="気象警報・注意報（府県予報区等）" xmlns:x="urn:foreign">'),
    // Foreign type after a genuine one, overwriting it in the
    // prefix-stripping parser.
    xml.replace('<Warning type="気象警報・注意報（府県予報区等）">',
      '<Warning type="気象警報・注意報（府県予報区等）" x:type="気象警報・注意報（市町村等）" xmlns:x="urn:foreign">'),
    xml.replace('<Areas codeType="気象情報／府県予報区・細分区域等">',
      '<Areas x:codeType="気象情報／府県予報区・細分区域等" xmlns:x="urn:foreign">'),
  ]) {
    assert.notEqual(doc, xml);
    const res = parseWarningBulletin(doc, url);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "warnings-identity-unverified");
  }
});

test("Body payload uses the product dictionary, not an arbitrary JMA-like URI", () => {
  const xml = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const url = "https://example.invalid/bulletin.xml";
  const met = "http://xml.kishou.go.jp/jmaxml1/body/meteorology1/";
  const eb = "http://xml.kishou.go.jp/jmaxml1/elementBasis1/";
  const alias = xml.replaceAll("<Warning ", '<m:Warning xmlns:m="' + met + '" ')
    .replaceAll("</Warning>", "</m:Warning>");
  assert.notEqual(alias, xml);
  const baseline = parseWarningBulletin(xml, url);
  const equivalent = parseWarningBulletin(alias, url);
  assert.equal(baseline.ok, true);
  assert.equal(equivalent.ok, true);
  assert.deepEqual(equivalent.data, baseline.data);
  for (const bad of [
    xml.replace(met, met.replace("meteorology1", "unknown1")),
    xml.replace(met, met.replace("meteorology1", "seismology1")),
    xml.replace(met, ""),
    xml.replace("<Warning ", '<Warning xmlns="" '),
    xml.replace("<Warning ", '<Warning xmlns="' + eb + '" '),
  ]) {
    assert.notEqual(bad, xml);
    assert.equal(parseWarningBulletin(bad, url).error?.code, "warnings-identity-unverified");
  }
});

test("Headline Text aliases cannot create a second scalar display value", () => {
  const xml = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const url = "https://example.invalid/bulletin.xml";
  const ib = ' xmlns:h="http://xml.kishou.go.jp/jmaxml1/informationBasis1/"';
  const normalized = xml.replace(/(<Headline>\s*)<Text\/>/u, "$1<Text>通常見出し</Text>");
  assert.notEqual(normalized, xml);
  const aliased = normalized.replace("<Text>", "<h:Text" + ib + ">")
    .replace("</Text>", "</h:Text>");
  assert.notEqual(aliased, normalized);
  const baseline = parseWarningBulletin(normalized, url);
  const equivalent = parseWarningBulletin(aliased, url);
  assert.equal(baseline.ok, true);
  assert.equal(equivalent.ok, true);
  assert.equal(baseline.data.headlineText, "通常見出し");
  assert.deepEqual(equivalent.data, baseline.data);
  const double = xml.replace("<Headline>", "<Headline><h:Text" + ib + ">別の見出し</h:Text>");
  assert.equal(parseWarningBulletin(double, url).error?.code, "warnings-identity-unverified");
});

test("a status in another namespace cannot be treated as a drill", () => {
  const original = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const doc = original.replace(/<Control(\s|>)/, '<Control xmlns:other="urn:example:other"$1')
    .replace("<Status>通常</Status>", "<other:Status>訓練</other:Status>");
  assert.notEqual(doc, original);
  const res = parseWarningBulletin(doc, "https://example.invalid/bulletin.xml");
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "warnings-identity-unverified");
  const unknownStatus = original.replace("<Status>通常</Status>", "<Status>不明</Status>");
  assert.notEqual(unknownStatus, original);
  const unknown = parseWarningBulletin(unknownStatus, "https://example.invalid/bulletin.xml");
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "warnings-identity-unverified");
});


test("official Headline geometry and opaque Item additions do not change the warning data", () => {
  const xml = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const url = "https://example.invalid/bulletin.xml";
  const eb = "http://xml.kishou.go.jp/jmaxml1/elementBasis1/";
  const addition = "http://xml.kishou.go.jp/jmaxml1/addition1/";
  const updated = xml.replace("</Area>", '<eb:Coordinate xmlns:eb="' + eb +
    '" description="北緯45度 東経142度">+45.0+142.0/</eb:Coordinate></Area>')
    .replace("</Item>", '<ext:Note xmlns:ext="' + addition + '">補足</ext:Note></Item>');
  const expected = parseWarningBulletin(xml, url);
  const result = parseWarningBulletin(updated, url);
  assert.notEqual(updated, xml);
  assert.equal(expected.ok, true);
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, expected.data);
  const bad = updated.replace("<ext:Note ", "<ext:Kind ").replace("</ext:Note>", "</ext:Kind>");
  assert.equal(parseWarningBulletin(bad, url).error?.code, "warnings-identity-unverified");
});

test("extension namespaces cannot qualify the warning status or its clock", () => {
  const xml = readFileSync(join(here, "fixtures", "warning-bulletin.xml"), "utf8");
  const url = "https://example.invalid/bulletin.xml";
  for (const domain of ["elementBasis1", "addition1"]) {
    for (const [slot, start] of [["Status", "<Status>発表警報・注意報はなし"], ["DateTime", '<DateTime type="発表時刻"']]) {
      const i = xml.indexOf(start);
      assert.ok(i >= 0);
      const scoped = xml.slice(0, i) + xml.slice(i)
        .replace("<" + slot, '<ext:' + slot + ' xmlns:ext="http://xml.kishou.go.jp/jmaxml1/' + domain + '/"')
        .replace("</" + slot + ">", "</ext:" + slot + ">");
      assert.equal(parseWarningBulletin(scoped, url).error?.code, "warnings-identity-unverified");
    }
  }
});


test("Q-09 slice 40: warning bulletin character references decode once or fail closed", () => {
  const encoded = parseWarningBulletin(
    BULLETIN_XML.replace("<Name>神奈川県</Name>", "<Name>&#x795e;奈川県</Name>"),
    "https://example.invalid/b.xml",
  );
  assert.equal(encoded.ok, true);
  assert.equal(encoded.data.areas[0].name, "神奈川県");
  const url = "https://example.invalid/b.xml";
  const metadata = '<?metadata note="注記 &#133; &#x200e;"?>';
  const expected = parseWarningBulletin(BULLETIN_XML, url);
  assert.equal(expected.ok, true);
  const withMetadata = parseWarningBulletin(
    BULLETIN_XML.replace("<Control>", metadata + "<Control>"), url,
  );
  assert.equal(withMetadata.ok, true);
  assert.deepEqual(withMetadata.data, expected.data);
  for (const bad of ["&#0;", "&#xD800;", "&foo;", "\u0000", "\u0085", "\u200e", "&#133;", "&#x200e;"]) {
    const res = parseWarningBulletin(
      BULLETIN_XML.replace("<Name>神奈川県</Name>", `<Name>${bad}</Name>`),
      "https://example.invalid/b.xml",
    );
    assert.equal(res.ok, false, bad);
    assert.equal(res.error.kind, "parse", bad);
    assert.equal(res.error.code, "warnings-identity-unverified", bad);
  }
});

// Q-09 slice 88: warning area/kind names are single-line; controls
// make the block malformed. Forecast block: parse error (never an
// all-clear). Municipality block: degrades to unavailable while
// forecast-area warnings stay usable, as with other malformed
// municipality blocks. Ordinary names parse as before.
test("parseWarningBulletin: area/kind name controls fail closed", () => {
  const url = "https://example.invalid/b.xml";
  assert.equal(parseWarningBulletin(BULLETIN_XML, url).ok, true);
  for (const xml of [
    BULLETIN_XML.replace("<Name>神奈川県</Name>", "<Name>神奈\n川県</Name>"),
    BULLETIN_XML.replace("<Name>大雨警報</Name>", "<Name>大雨\t警報</Name>"),
    BULLETIN_XML.replace("<Name>上川地方</Name>", "<Name>上川\r地方</Name>"),
  ]) {
    const res = parseWarningBulletin(xml, url);
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "parse");
    assert.equal(res.error.code, "warnings-identity-unverified");
  }
  const degraded = parseWarningBulletin(
    BULLETIN_XML.replace("</Body>",
      `<Warning type="気象警報・注意報（市町村等）">` +
      `<Item><Kind><Name>大雨警報</Name><Code>03</Code><Status>発表</Status></Kind>` +
      `<Area><Name>横浜\n市</Name><Code>1410030</Code></Area></Item></Warning></Body>`),
    url);
  assert.equal(degraded.ok, true);
  assert.equal(degraded.data.warnings.length, 1);
  assert.equal(degraded.data.municipalityWarnings, undefined);
  assert.ok(degraded.data.municipalityUnavailableReason);
  assert.equal(degraded.data.municipalityIdentityUnverified, true);
});

// JMA PublishingOffice is an XML list; separators are valid but the
// field still has to be a qualified scalar with valid XML text.
test("publishing office accepts XML list separators without exposing the field", () => {
  const url = "https://example.invalid/bulletin.xml";
  const office = "<PublishingOffice>気象庁</PublishingOffice>";
  for (const value of ["気象庁 東京管区気象台", "気象庁\t東京管区気象台",
    "気象庁\n東京管区気象台", "気象庁&#13;東京管区気象台", "気象\n<![CDATA[庁]]>"]) {
    const res = parseWarningBulletin(BULLETIN_XML.replace(office,
      "<PublishingOffice>" + value + "</PublishingOffice>"), url);
    assert.equal(res.ok, true, JSON.stringify(value));
    assert.equal(res.data.publishingOffice, undefined);
  }
  for (const invalid of [
    "<PublishingOffice>気象庁&#x7f;</PublishingOffice>",
    '<x:PublishingOffice xmlns:x="urn:foreign">気象庁</x:PublishingOffice>',
  ]) {
    const res = parseWarningBulletin(BULLETIN_XML.replace(office, invalid), url);
    assert.equal(res.error?.code, "warnings-identity-unverified");
  }
});

// Q-09 slice 93: Control/Title is exposed single-line text;
// operational controls are an identity hold, training keeps the
// non-operational rejection, ordinary title unchanged.
test("control title carrying controls fails closed", () => {
  const url = "https://example.invalid/bulletin.xml";
  const ok = parseWarningBulletin(BULLETIN_XML, url);
  assert.equal(ok.ok, true);
  assert.equal(ok.data.title, "気象警報・注意報（Ｒ０６）（集約通報）");
  for (const title of [
    "気象警報・注意報（Ｒ０６）\n（集約通報）",
    "気象警&#9;報・注意報（Ｒ０６）（集約通報）",
    "気象警報・注意報（Ｒ０６）（集約\n通報）",
  ]) {
    const res = parseWarningBulletin(
      BULLETIN_XML.replace("気象警報・注意報（Ｒ０６）（集約通報）", title), url);
    assert.equal(res.error?.code, "warnings-identity-unverified", JSON.stringify(title));
  }
  for (const title of ["別の電文", "別の\n電文"]) {
    const res = parseWarningBulletin(
      BULLETIN_XML.replace("気象警報・注意報（Ｒ０６）（集約通報）", title), url);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, undefined);
    assert.match(res.error.message, /not identified/);
  }
  const narrative = parseWarningBulletin(BULLETIN_XML.replace(
    "</InfoKindVersion>", "</InfoKindVersion><Headline><Text>一行目\n二行目</Text></Headline>"), url);
  assert.equal(narrative.data?.headlineText, "一行目\n二行目");
  const training = parseWarningBulletin(
    BULLETIN_XML.replace("<Status>通常</Status>", "<Status>訓練</Status>")
      .replace("気象警報・注意報（Ｒ０６）（集約通報）",
        "気象警報・注意報（Ｒ０６）\n（集約通報）"), url);
  assert.equal(training.ok, false);
  assert.equal(training.error.code, undefined);
  assert.match(training.error.message, /not operational/);
});

// Q-09 slice 94: area/kind codes are single-line identity text;
// controls are unreadable identity like names (forecast: identity
// hold, municipality: degraded + flagged), ordinary unchanged.
test("area/kind codes carrying controls fail closed", () => {
  const url = "https://example.invalid/bulletin.xml";
  assert.equal(parseWarningBulletin(BULLETIN_XML, url).ok, true);
  for (const xml of [
    BULLETIN_XML.replace("<Code>140000</Code>", "<Code>140\n000</Code>"),
    BULLETIN_XML.replace("<Code>03</Code>", "<Code>0\t3</Code>"),
  ]) {
    const res = parseWarningBulletin(xml, url);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "warnings-identity-unverified");
  }
  const degraded = parseWarningBulletin(
    BULLETIN_XML.replace("</Body>",
      `<Warning type="気象警報・注意報（市町村等）">` +
      `<Item><Kind><Name>大雨警報</Name><Code>03</Code><Status>発表</Status></Kind>` +
      `<Area><Name>横浜市</Name><Code>14100\n30</Code></Area></Item></Warning></Body>`),
    url);
  assert.equal(degraded.ok, true);
  assert.equal(degraded.data.warnings.length, 1);
  assert.equal(degraded.data.municipalityWarnings, undefined);
  assert.ok(degraded.data.municipalityUnavailableReason);
  assert.equal(degraded.data.municipalityIdentityUnverified, true);
});

// Q-09 slice 98: Kind/DateTime (announcedAt) is exposed single-line
// text and Date.parse tolerates interior tab/newline; controls are
// unreadable identity like names/codes (forecast: identity hold,
// municipality: degraded + flagged). The official
// <DateTime type="発表時刻"> ISO form stays unchanged.
test("kind announcedAt carrying controls fails closed", () => {
  const url = "https://example.invalid/bulletin.xml";
  const dated = BULLETIN_XML.replace(
    "<Status>発表</Status></Kind>",
    '<Status>発表</Status><DateTime type="発表時刻">' +
      "2026-12-09T08:00:00+09:00</DateTime></Kind>");
  const ok = parseWarningBulletin(dated, url);
  assert.equal(ok.ok, true);
  assert.equal(ok.data.warnings[0].announcedAt, "2026-12-09T08:00:00+09:00");
  for (const padded of [" \t2026-12-09T08:00:00+09:00\r\n ",
    "&#9;2026-12-09T08:00:00+09:00&#10;&#13;"]) {
    const result = parseWarningBulletin(dated.replace("2026-12-09T08:00:00+09:00", padded), url);
    assert.equal(result.ok, true);
    assert.deepEqual(result.data.warnings, ok.data.warnings);
  }
  for (const bad of [
    dated.replace("2026-12-09T08:00:00+09:00", "&#9;&#10;"),
    dated.replace("2026-12-09T08:00:00+09:00", "&#9;2026-12-09&#10;08:00:00&#13;"),
    dated.replace("2026-12-09T08:00:00+09:00", "2026-12-09\t08:00:00"),
    dated.replace("2026-12-09T08:00:00+09:00", "2026-12-09\n08:00:00"),
  ]) {
    const res = parseWarningBulletin(bad, url);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "warnings-identity-unverified");
  }
  const municipality = BULLETIN_XML.replace("</Body>",
      `<Warning type="気象警報・注意報（市町村等）">` +
      `<Item><Kind><Name>大雨警報</Name><Code>03</Code><Status>発表</Status>` +
      `<DateTime type="発表時刻">2026-12-09\t08:00:00</DateTime></Kind>` +
      `<Area><Name>横浜市</Name><Code>1410030</Code></Area></Item></Warning></Body>`);
  const goodMunicipality = parseWarningBulletin(
    municipality.replace("2026-12-09\t08:00:00", "&#13;2026-12-09T08:00:00+09:00&#9;"), url);
  assert.equal(goodMunicipality.ok, true);
  assert.equal(goodMunicipality.data.municipalityWarnings?.[0]?.announcedAt,
    "2026-12-09T08:00:00+09:00");
  const degraded = parseWarningBulletin(municipality, url);
  assert.equal(degraded.ok, true);
  assert.equal(degraded.data.warnings.length, 1);
  assert.equal(degraded.data.municipalityWarnings, undefined);
  assert.ok(degraded.data.municipalityUnavailableReason);
  assert.equal(degraded.data.municipalityIdentityUnverified, true);
});
