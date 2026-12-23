import { test } from "node:test";
import { completeSeismicJson, downstreamOutagePoint, downstreamOutageUrls, truncatedSeismicJson } from "../../core/test/fixtures/downstream-lookup-contract.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { HazardTileCache, fetchHeatAlertArchive, fetchWbgtObservationMonth, getHazardAt, getQuakes, getRiverFloodForecasts, getElevation, getSeismicHazard, geocodeAddress, getShortHeavyRainBulletins, getTornadoBulletins, getTsunami, getVolcanoObservations, getWarnings } from "@safety-kit-jp/core";
import { archiveRetrievedAt, assertHistoricalHeatAlertSnapshot, heatAlertArchiveCases, syntheticHeatAlertArchive } from "../../core/test/fixtures/heat-alert-archive-synthetic.mjs";
import { assertBadFilterControls, assertBadPaletteIndexControls, assertBadPlteControls, assertHazardTileReceipts, assertIdatTrailingControls, assertPrivateChunkControls, assertPrivateChunkSuccess, assertTrnsTileControls, hazardTileMockResponse, hazardTileReceipt } from "../../core/test/fixtures/hazard-tiles-synthetic.mjs";
import { WARNING_FEED_XML, warningBulletinFixture } from "../../core/test/fixtures/warnings-synthetic.mjs";
import { DISCLAIMER, TOOLS, handleMessage } from "../dist/index.js";
import { encodeStdioReply, encodeStdioFrameReply, readStdioFrames, MAX_STDIO_FRAME_BYTES } from "../dist/stdio.js";

const source = {
  name: "テスト出典",
  url: "https://example.invalid/",
  retrievedAt: "2026-12-08T00:00:00.000Z",
};

// Offline fakes: no network, no bundled-data reads.
const deps = {
  searchShelters: (opts) => ({
    ok: true,
    data: {
      hits: [{ name: "テスト避難場所", distanceKm: 0.1, lat: opts.lat, lon: opts.lon }],
      manifest: {},
    },
    source,
  }),
  getWarnings: async (opts) => {
    if (opts.municipality === "存在しない市") {
      return {
        ok: false,
        error: {
          kind: "not-found",
          code: "unknown-municipality",
          message:
            "unknown municipality: 「存在しない市」に一致する市町村等がありません。警報がないことを意味しません",
        },
        source,
        disclaimer: DISCLAIMER,
      };
    }
    if (opts.area === "存在しない地域") {
      return {
        ok: false,
        error: {
          kind: "not-found",
          message:
            "unknown warning area: 「存在しない地域」に一致する予報区がありません。警報がないことを意味しません",
        },
        source,
        disclaimer: DISCLAIMER,
      };
    }
    return {
    ok: true,
    data: {
      title: "気象警報・注意報",
      warnings: [
        { kindName: "大雨警報", areaName: opts.area ?? "全国", granularity: "forecast-area" },
        { kindName: "強風注意報", areaName: "神奈川県", granularity: "forecast-area" },
        { kindName: "波浪注意報", areaName: "神奈川県", granularity: "forecast-area" },
      ],
      municipalityWarnings: [
        { kindName: "大雨警報", areaName: "横浜市", areaCode: "1410030", granularity: "municipality" },
        { kindName: "強風注意報", areaName: "川崎市", areaCode: "1413050", granularity: "municipality" },
      ],
      municipalities: [
        { name: "横浜市", code: "1410030" },
        { name: "川崎市", code: "1413050" },
        { name: "相模原市", code: "1415020" },
      ],
      areas: [
        { name: "神奈川県", code: "140" },
        { name: "宮城県", code: "220" },
      ],
      ...(opts.area
        ? {
            areaFilter: {
              query: opts.area,
              matchedAreas: [{ name: "神奈川県", code: "140" }],
            },
          }
        : {}),
      ...(opts.municipality
        ? {
            municipalityFilter: {
              query: opts.municipality,
              matchedMunicipalities: [{ name: "横浜市", code: "1410030" }],
            },
          }
        : {}),
    },
    source,
    };
  },
  getQuakes: async () => ({
    ok: false,
    error: { kind: "network", message: "offline in test" },
    source,
    disclaimer: DISCLAIMER,
  }),
  getTsunami: async (opts) => {
    if (opts.area === "神奈川県") {
      return {
        ok: false,
        error: {
          kind: "not-found",
          code: "unknown-tsunami-area",
          message:
            "unknown tsunami forecast area: 「神奈川県」に一致する津波予報区がありません。津波警報・注意報がないことを意味しません",
        },
        source,
        disclaimer: DISCLAIMER,
      };
    }
    return {
      ok: true,
      data: {
        state: "active",
        bulletin: {
          title: "大津波警報・津波警報・津波予報",
          status: "通常",
          infoType: "発表",
          eventIds: ["20261209000000"],
          reportDateTime: "2026-12-09T09:00:00+09:00",
          items: [
            {
              areaName: "宮城県",
              areaCode: "220",
              kindName: "大津波警報：発表",
              kindCode: "53",
              grade: "major-warning",
              firstHeight: { condition: "ただちに津波来襲と予測" },
              maxHeight: { description: "巨大", condition: "不明" },
            },
            {
              areaName: "岩手県",
              areaCode: "210",
              kindName: "津波警報",
              kindCode: "51",
              grade: "warning",
              maxHeight: { valueMeters: 3, description: "３ｍ" },
            },
          ],
        },
        skippedNonOperational: 0,
        feedCoverage: { entriesChecked: 325 },
        ...(opts.area
          ? { areaFilter: { query: opts.area, matchedAreas: [{ name: "宮城県", code: "220" }] } }
          : {}),
      },
      source,
      disclaimer: DISCLAIMER,
    };
  },
  getTyphoons: async () => ({
    ok: true,
    data: {
      state: "bulletins-in-feed",
      typhoons: [
        {
          title: "台風解析・予報情報",
          status: "通常",
          infoType: "発表",
          eventId: "TC2601",
          number: "2601",
          name: "ENDEDONE",
          remark: "台風消滅（温帯低気圧化）",
          ended: true,
          reportDateTime: "2026-12-10T09:00:00+09:00",
          forecasts: [],
        },
        {
          title: "台風解析・予報情報",
          status: "通常",
          infoType: "発表",
          eventId: "TC2602",
          number: "2602",
          name: "ACTIVEONE",
          ended: false,
          reportDateTime: "2026-12-10T06:00:00+09:00",
          analysis: {
            validTime: "2026-12-10T06:00:00+09:00",
            cycloneClass: "台風",
            center: { lat: 20.0, lon: 130.0 },
            windAreas: [],
          },
          forecasts: [
            {
              validTime: "2026-12-11T06:00:00+09:00",
              forecastHours: 24,
              center: { lat: 22.0, lon: 131.0 },
              forecastCircleRadiusKm: 120,
            },
          ],
        },
        {
          title: "台風解析・予報情報",
          status: "通常",
          infoType: "発表",
          eventId: "TC2603",
          ended: false,
          stale: false,
          reportDateTime: "2026-12-10T01:00:00+09:00",
          forecasts: [],
        },
      ],
      activeCount: 2,
      endedCount: 1,
      cancelledCount: 0,
      staleBulletins: [{ eventId: "TC2604", reportDateTime: "2026-12-09T21:00:00+09:00", ended: false }],
      skippedNonOperational: 0,
      feedCoverage: { entriesChecked: 400, bulletinsFetched: 12, uncheckedSlots: ["VPTW62"] },
    },
    source,
    disclaimer: DISCLAIMER,
  }),
  getHazardAt: async (opts) => ({
    ok: true,
    data: {
      lat: opts.lat,
      lon: opts.lon,
      requestedLayers: opts.layers ?? null,
      requestedIncludeLandslide: opts.includeLandslide ?? null,
      requestedZoom: opts.zoom ?? null,
      layers: [
        { layer: "flood-l2", labelJa: "洪水浸水想定区域（想定最大規模）", status: "not-colored" },
        { layer: "tsunami", labelJa: "津波浸水想定", status: "no-tile" },
      ],
      disclaimer: "着色なし・タイルなしは安全を意味しません。",
    },
    source,
  }),
  geocodeAddress: async (address) => {
    if (address.includes("横浜駅")) {
      const candidates = [
        { title: "青森県横浜", lat: 41.083328, lon: 141.247498 },
        { title: "神奈川県横浜市", lat: 35.450336, lon: 139.634216 },
      ];
      return {
        ok: true,
        data: { query: address, candidates, selection: { kind: "ambiguous", candidates } },
        source,
      };
    }
    const candidate = { title: "神奈川県横浜市西区高島", lat: 35.46199, lon: 139.625412 };
    return {
      ok: true,
      data: {
        query: address,
        candidates: [candidate],
        selection: { kind: "exact", candidate },
      },
      source,
    };
  },
  getElevation: async ({ lat, lon }) => {
    if (lat === 35.4 && lon === 139.8) {
      return {
        ok: false,
        error: {
          kind: "not-found",
          message: 'no elevation data: GSI returned "-----"; elevation is unknown, not 0m',
        },
      };
    }
    return {
      ok: true,
      data: { lat, lon, elevationMeters: 3.6, hsrc: "1m（レーザ）" },
      source,
    };
  },
  getSeismicHazard: async ({ lat, lon }, options) => {
    if (lat === 30.0 && lon === 145.0) {
      return {
        ok: false,
        error: {
          kind: "not-found",
          message: "no J-SHIS seismic hazard data: NOT_FOUND; probability is unknown, not 0%",
        },
      };
    }
    return {
      ok: true,
      data: {
        lat,
        lon,
        meshcode: "5339145944",
        version: "Y2024",
        case: options?.case ?? "AVR",
        eqcode: "TTL_MTTL",
        eqcodeLabelJa: "全ての地震",
        meshSizeMeters: 250,
        probabilities: [
          { attr: "T30_I45_PS", labelJa: "震度5弱以上", fraction: 0.9, percent: 90 },
          { attr: "T30_I50_PS", labelJa: "震度5強以上", fraction: 0.8, percent: 80 },
          { attr: "T30_I55_PS", labelJa: "震度6弱以上", fraction: 0.5, percent: 50 },
          { attr: "T30_I60_PS", labelJa: "震度6強以上", fraction: 0.1, percent: 10 },
        ],
        disclaimer:
          "確率は250mメッシュの代表値です。確率が低いことは安全を意味しません。",
      },
      source,
    };
  },
};

const req = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });

test("initialize negotiates a supported protocol version and carries the disclaimer", async () => {
  const res = await handleMessage(
    req(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } }),
    deps,
  );
  assert.equal(res.result.protocolVersion, "2025-03-26");
  assert.equal(res.result.serverInfo.name, "safety-kit-jp");
  assert.ok(res.result.instructions.includes("公式の緊急速報"));
  const fallback = await handleMessage(req(2, "initialize", { protocolVersion: "1999-01-01" }), deps);
  assert.notEqual(fallback.result.protocolVersion, "1999-01-01");
});

test("notifications are not answered; ping and unknown methods behave", async () => {
  assert.equal(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, deps), null);
  assert.deepEqual((await handleMessage(req(3, "ping"), deps)).result, {});
  const unknown = await handleMessage(req(4, "resources/list"), deps);
  assert.equal(unknown.error.code, -32601);
  const invalid = await handleMessage({ hello: "world", id: 5 }, deps);
  assert.equal(invalid.error.code, -32600);
});

test("tools/list exposes the fifteen read-only tools with strict schemas", async () => {
  const res = await handleMessage(req(6, "tools/list"), deps);
  assert.deepEqual(
    res.result.tools.map((t) => t.name),
    ["search_shelters", "get_warnings", "get_quakes", "get_tsunami", "get_tornado_bulletins", "get_short_heavy_rain_bulletins", "get_volcano_observations", "get_typhoons", "get_river_flood_forecasts", "get_wbgt_observations", "get_heat_alert_archive", "get_hazard", "geocode_address", "get_elevation", "get_seismic_hazard"],
  );
  for (const tool of res.result.tools) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.annotations.readOnlyHint, true);
    // Q-05: every tool declares the common Result envelope.
    assert.equal(tool.outputSchema.type, "object", tool.name);
    assert.deepEqual(tool.outputSchema.required, ["ok", "disclaimer"], tool.name);
    assert.equal(tool.outputSchema.additionalProperties, false, tool.name);
    assert.equal(tool.outputSchema.anyOf.length, 2, tool.name);
  }
  assert.equal(TOOLS.length, 15);
  // The tsunami field's semantics must be in the tool description:
  // a missing value is unknown, never "no tsunami", and Warning
  // declares neither an active warning nor conditions outside Japan.
  const quakes = res.result.tools.find((t) => t.name === "get_quakes");
  assert.match(quakes.description, /tsunami が無い場合は不明であり、津波なしではありません/);
  assert.match(quakes.description, /報告時点の国内への津波区分/);
  assert.match(quakes.description, /Warning=津波予報あり・種類不明/);
  assert.match(quakes.description, /現在の国内津波情報は get_tsunami/);
  assert.match(quakes.description, /depthKm=0 は「ごく浅い」/);
  assert.match(quakes.description, /foreignTsunami は報告時点の海外での津波区分/);
  assert.match(quakes.description, /foreignTsunami が無い場合も不明であり、海外で津波なしではありません/);
});

test("search_shelters returns structured data with source and disclaimer", async () => {
  const res = await handleMessage(
    req(7, "tools/call", {
      name: "search_shelters",
      arguments: { lat: 35.4657, lon: 139.6223, disasterType: "tsunami", limit: 5 },
    }),
    deps,
  );
  assert.equal(res.result.isError, false);
  assert.equal(res.result.structuredContent.ok, true);
  assert.equal(res.result.structuredContent.data.hits[0].name, "テスト避難場所");
  assert.equal(res.result.structuredContent.source.name, "テスト出典");
  assert.equal(res.result.structuredContent.disclaimer, DISCLAIMER);
  assert.deepEqual(JSON.parse(res.result.content[0].text), res.result.structuredContent);
});

test("invalid arguments fail closed as tool errors, never fabricated data", async () => {
  const cases = [
    { name: "search_shelters", arguments: { lat: 999, lon: 0 } },
    { name: "search_shelters", arguments: { lon: 139 } },
    { name: "search_shelters", arguments: { lat: 35, lon: 139, disasterType: "meteor" } },
    { name: "search_shelters", arguments: { lat: 35, lon: 139, radiusKm: 0 } },
    { name: "search_shelters", arguments: { lat: 35, lon: 139, petAccompanied: "yes" } },
    { name: "search_shelters", arguments: { lat: 35, lon: 139, surprise: true } },
    { name: "get_quakes", arguments: { minScale: 35 } },
    { name: "get_warnings", arguments: { limit: 0 } },
    { name: "get_warnings", arguments: { area: "   " } },
    { name: "get_warnings", arguments: { municipality: "   " } },
    { name: "get_warnings", arguments: { municipality: 1410030 } },
    { name: "search_shelters", arguments: { lat: 35, lon: 139, prefectures: ["  "] } },
    { name: "get_hazard", arguments: { lat: 999, lon: 0 } },
    { name: "get_hazard", arguments: { lon: 139 } },
    { name: "get_hazard", arguments: { lat: 35, lon: 139, layers: [] } },
    { name: "get_hazard", arguments: { lat: 35, lon: 139, layers: ["meteor"] } },
    { name: "get_hazard", arguments: { lat: 35, lon: 139, layers: ["tsunami", "tsunami"] } },
    { name: "get_hazard", arguments: { lat: 35, lon: 139, zoom: 18 } },
    { name: "get_hazard", arguments: { lat: 35, lon: 139, surprise: true } },
    { name: "get_hazard", arguments: { lat: 35, lon: 139, includeLandslide: "yes" } },
    { name: "geocode_address", arguments: {} },
    { name: "geocode_address", arguments: { address: "  " } },
    { name: "geocode_address", arguments: { address: 123 } },
    { name: "geocode_address", arguments: { address: "横浜市", surprise: true } },
    { name: "get_elevation", arguments: { lat: 999, lon: 0 } },
    { name: "get_elevation", arguments: { lon: 139 } },
    { name: "get_elevation", arguments: { lat: 35, lon: 139, surprise: true } },
    { name: "get_seismic_hazard", arguments: { lat: 10, lon: 139 } },
    { name: "get_seismic_hazard", arguments: { lat: 35, lon: 100 } },
    { name: "get_seismic_hazard", arguments: { lon: 139 } },
    { name: "get_seismic_hazard", arguments: { lat: 35, lon: 139, case: "MIN" } },
    { name: "get_seismic_hazard", arguments: { lat: 35, lon: 139, surprise: true } },
  ];
  for (const params of cases) {
    const res = await handleMessage(req(8, "tools/call", params), deps);
    assert.equal(res.result.isError, true, JSON.stringify(params));
    assert.equal(res.result.structuredContent.ok, false);
    assert.equal(res.result.structuredContent.error.kind, "invalid-input");
    assert.equal(res.result.structuredContent.data, undefined);
  }
});

test("get_warnings slices to limit and reports truncation honestly", async () => {
  const res = await handleMessage(
    req(9, "tools/call", { name: "get_warnings", arguments: { area: "神奈川", limit: 2 } }),
    deps,
  );
  assert.equal(res.result.isError, false);
  assert.equal(res.result.structuredContent.data.warnings.length, 2);
  assert.equal(res.result.structuredContent.data.totalCount, 3);
  assert.equal(res.result.structuredContent.data.truncated, true);
  assert.equal(res.result.structuredContent.data.truncatedCount, 1);
  assert.deepEqual(res.result.structuredContent.data.omittedLevelCounts, {
    "special-warning": 0,
    warning: 0,
    unknown: 0,
    advisory: 1,
  });
});

test("get_warnings limit keeps severe/unknown items late in the bulletin", async () => {
  const severeDeps = {
    ...deps,
    getWarnings: async () => ({
      ok: true,
      data: {
        title: "気象警報・注意報",
        warnings: [
          { kindName: "雷注意報", areaName: "A", granularity: "forecast-area" },
          { kindName: "強風注意報", areaName: "B", granularity: "forecast-area" },
          { kindName: "何か情報", areaName: "C", granularity: "forecast-area" },
          { kindName: "暴風特別警報", areaName: "D", granularity: "forecast-area" },
        ],
        municipalityWarnings: [
          { kindName: "雷注意報", areaName: "横浜市", areaCode: "1410030", granularity: "municipality" },
          { kindName: "大雨警報", areaName: "横浜市", areaCode: "1410030", granularity: "municipality" },
        ],
        areas: [],
      },
      source,
      disclaimer: DISCLAIMER,
    }),
  };
  const res = await handleMessage(
    req(90, "tools/call", {
      name: "get_warnings",
      arguments: { limit: 3, lang: "en" },
    }),
    severeDeps,
  );
  assert.equal(res.result.isError, false);
  const data = res.result.structuredContent.data;
  // Source-order slicing would have kept A/B/C and dropped the
  // special warning D; severity retention keeps A/C/D in source order.
  assert.deepEqual(data.warnings.map((x) => x.areaName), ["A", "C", "D"]);
  assert.equal(data.truncatedCount, 1);
  assert.deepEqual(data.omittedLevelCounts, {
    "special-warning": 0,
    warning: 0,
    unknown: 0,
    advisory: 1,
  });
  // Municipality selection keeps the warning over the advisory.
  assert.deepEqual(
    data.municipalityWarnings.map((x) => x.kindName),
    ["雷注意報", "大雨警報"],
  );
  assert.equal(data.municipalityTruncatedCount, 0);
  // localizedWarnings covers the same selected set, not a different one.
  assert.deepEqual(
    data.localizedWarnings.map((x) => x.areaName).sort(),
    ["A", "C", "D"],
  );
});

test("get_warnings municipality: sliced, master dropped, unknown is a tool error", async () => {
  const res = await handleMessage(
    req(30, "tools/call", {
      name: "get_warnings",
      arguments: { municipality: "横浜市", limit: 1, lang: "en" },
    }),
    deps,
  );
  assert.equal(res.result.isError, false);
  const data = res.result.structuredContent.data;
  assert.equal(data.municipalityWarnings.length, 1);
  assert.equal(data.municipalityWarnings[0].granularity, "municipality");
  assert.equal(data.municipalityTotalCount, 2);
  assert.equal(data.municipalityTruncated, true);
  assert.deepEqual(data.municipalityFilter.matchedMunicipalities, [
    { name: "横浜市", code: "1410030" },
  ]);
  // The ~1,800-entry municipality master is not in the response.
  assert.equal(data.municipalities, undefined);
  assert.equal(data.localizedMunicipalityWarnings.length, 1);

  const unknown = await handleMessage(
    req(31, "tools/call", {
      name: "get_warnings",
      arguments: { municipality: "存在しない市" },
    }),
    deps,
  );
  assert.equal(unknown.result.isError, true);
  assert.equal(unknown.result.structuredContent.error.code, "unknown-municipality");
  assert.equal(unknown.result.structuredContent.disclaimer, DISCLAIMER);
});


test("get_warnings scope labels each array/count nationwide vs filtered", async () => {
  const call = async (id, args, d = deps) => {
    const res = await handleMessage(
      req(id, "tools/call", { name: "get_warnings", arguments: args }),
      d,
    );
    assert.equal(res.result.isError, false, JSON.stringify(res.result));
    return res.result.structuredContent.data;
  };
  // No filter: both granularities and the area master are nationwide.
  const national = await call(60, {});
  assert.deepEqual(national.scope, {
    warnings: { kind: "nationwide" },
    municipalityWarnings: { kind: "nationwide" },
    areas: { kind: "nationwide" },
  });
  // area only: forecast-area counts are the filtered scope, but the
  // municipality array/counts stay nationwide — another prefecture's
  // special warning in there is not the local one.
  const areaOnly = await call(61, { area: "神奈川" });
  assert.deepEqual(areaOnly.scope.warnings, {
    kind: "filtered",
    query: "神奈川",
    matchedAreas: [{ name: "神奈川県", code: "140" }],
  });
  assert.deepEqual(areaOnly.scope.municipalityWarnings, {
    kind: "nationwide",
  });
  assert.deepEqual(areaOnly.scope.areas, { kind: "nationwide" });
  // municipality only: the reverse — forecast-area warnings/counts
  // stay nationwide even though the municipality list is local.
  const muniOnly = await call(62, { municipality: "横浜市" });
  assert.deepEqual(muniOnly.scope.warnings, { kind: "nationwide" });
  assert.deepEqual(muniOnly.scope.municipalityWarnings, {
    kind: "filtered",
    query: "横浜市",
    matchedMunicipalities: [{ name: "横浜市", code: "1410030" }],
  });
  // Both filters: both filtered, each with its own matched scope.
  const both = await call(63, { area: "神奈川", municipality: "横浜市" });
  assert.equal(both.scope.warnings.kind, "filtered");
  assert.equal(both.scope.municipalityWarnings.kind, "filtered");
  assert.equal(both.scope.municipalityWarnings.areaConstraint, "prefecture-prefix-only");
  // Localized arrays are the same selected sets, so the same scope
  // labels cover them; the tool description must say so explicitly
  // (B4 final check: every returned array has a named scope).
  const localized = await call(67, {
    area: "神奈川",
    municipality: "横浜市",
    lang: "en",
  });
  assert.ok(Array.isArray(localized.localizedWarnings));
  assert.ok(Array.isArray(localized.localizedMunicipalityWarnings));
  assert.equal(localized.scope.warnings.kind, "filtered");
  assert.equal(localized.scope.municipalityWarnings.kind, "filtered");
  const warningsTool = TOOLS.find((t) => t.name === "get_warnings");
  assert.match(
    warningsTool.description,
    /localizedWarnings も同じ.*localizedMunicipalityWarnings も同じ/,
  );
  // A city match is not proof of the combined scope. Core can
  // return an empty result for a different prefecture in this case.
  for (const [areaCode, municipalityCode] of [
    [undefined, "3410000"],
    ["", "1410030"],
    ["14x", "1410030"],
    ["140", "3410000"],
    ["140", undefined],
  ]) {
    const unprovenCombined = await call(66, { area: "神奈川", municipality: "横浜市" }, {
      ...deps,
      getWarnings: async () => ({
        ok: true,
        data: {
          title: "気象警報・注意報", warnings: [], areas: [], municipalityWarnings: [],
          areaFilter: { query: "神奈川", matchedAreas: [{ name: "神奈川県", code: areaCode }] },
          municipalityFilter: { query: "横浜市", matchedMunicipalities: [{ name: "横浜市", code: municipalityCode }] },
        },
        source, disclaimer: DISCLAIMER,
      }),
    });
    assert.deepEqual(unprovenCombined.scope.municipalityWarnings, { kind: "unknown", query: "横浜市" });
    assert.equal(unprovenCombined.municipalityTotalCount, 0);
  }

  // Existing keys keep their meaning alongside the new scope field.
  assert.equal(both.totalCount, both.warnings.length);
  assert.equal(
    both.municipalityTotalCount,
    both.municipalityWarnings.length,
  );
  // No municipality block: unavailable (unknown), never a zero count.
  const noMuniDeps = {
    ...deps,
    getWarnings: async () => ({
      ok: true,
      data: { title: "気象警報・注意報", warnings: [], areas: [] },
      source,
      disclaimer: DISCLAIMER,
    }),
  };
  const noMuni = await call(64, {}, noMuniDeps);
  assert.deepEqual(noMuni.scope.municipalityWarnings, {
    kind: "unavailable",
  });
  assert.equal(noMuni.municipalityWarnings, undefined);
  assert.equal(noMuni.municipalityTotalCount, undefined);
  // A requested filter whose proof core did not return is unknown,
  // never asserted as filtered (and never silently nationwide).
  const unprovenDeps = {
    ...deps,
    getWarnings: async () => ({
      ok: true,
      data: {
        title: "気象警報・注意報",
        warnings: [],
        municipalityWarnings: [],
        areas: [],
      },
      source,
      disclaimer: DISCLAIMER,
    }),
  };
  const unproven = await call(
    65,
    { area: "神奈川", municipality: "横浜市" },
    unprovenDeps,
  );
  assert.deepEqual(unproven.scope.warnings, {
    kind: "unknown",
    query: "神奈川",
  });
  assert.deepEqual(unproven.scope.municipalityWarnings, {
    kind: "unknown",
    query: "横浜市",
  });
});

test("upstream failure is a tool error with the original kind/message", async () => {
  const res = await handleMessage(
    req(10, "tools/call", { name: "get_quakes", arguments: { minScale: 30 } }),
    deps,
  );
  assert.equal(res.result.isError, true);
  assert.deepEqual(res.result.structuredContent.error, {
    kind: "network",
    message: "offline in test",
  });
  // Error results carry attribution + disclaimer too, not just success.
  assert.deepEqual(res.result.structuredContent.source, source);
  assert.equal(res.result.structuredContent.disclaimer, DISCLAIMER);
});

test("get_warnings unknown area is a tool error with source and disclaimer", async () => {
  const res = await handleMessage(
    req(11, "tools/call", {
      name: "get_warnings",
      arguments: { area: "存在しない地域" },
    }),
    deps,
  );
  assert.equal(res.result.isError, true);
  assert.equal(res.result.structuredContent.ok, false);
  assert.equal(res.result.structuredContent.error.kind, "not-found");
  assert.match(
    res.result.structuredContent.error.message,
    /unknown warning area/,
  );
  assert.deepEqual(res.result.structuredContent.source, source);
  assert.equal(res.result.structuredContent.disclaimer, DISCLAIMER);
  assert.equal(res.result.structuredContent.data, undefined);
});

test("get_hazard passes layers/zoom through and keeps the not-safe disclaimer", async () => {
  const res = await handleMessage(
    req(12, "tools/call", {
      name: "get_hazard",
      arguments: { lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"], zoom: 15, includeLandslide: true },
    }),
    deps,
  );
  assert.equal(res.result.isError, false);
  assert.equal(res.result.structuredContent.ok, true);
  assert.deepEqual(res.result.structuredContent.data.requestedLayers, ["flood-l2", "tsunami"]);
  assert.equal(res.result.structuredContent.data.requestedZoom, 15);
  assert.equal(res.result.structuredContent.data.requestedIncludeLandslide, true);
  assert.ok(
    res.result.structuredContent.data.disclaimer.includes("安全を意味しません"),
  );
  assert.equal(res.result.structuredContent.source.name, "テスト出典");
  assert.equal(res.result.structuredContent.disclaimer, DISCLAIMER);
});

test("get_hazard accepts explicit inland-flood and describes its narrow coverage", async () => {
  const res = await handleMessage(
    req(16, "tools/call", {
      name: "get_hazard",
      arguments: { lat: 35.4657, lon: 139.6223, layers: ["inland-flood"] },
    }),
    deps,
  );
  assert.equal(res.result.isError, false);
  assert.deepEqual(res.result.structuredContent.data.requestedLayers, ["inland-flood"]);
  const tool = TOOLS.find((t) => t.name === "get_hazard");
  assert.match(tool.description, /内水（雨水出水）浸水想定レイヤーは掲載が65市町村のみ/);
  assert.match(tool.description, /inlandFloodIncluded \/ inlandFloodNotice を必ず併記/);
  assert.ok(
    tool.inputSchema.properties.layers.items.enum.includes("inland-flood"),
  );
});

test("geocode_address returns candidates and selection with source and disclaimer", async () => {
  const res = await handleMessage(
    req(13, "tools/call", {
      name: "geocode_address",
      arguments: { address: "神奈川県横浜市西区高島" },
    }),
    deps,
  );
  assert.equal(res.result.isError, false);
  assert.equal(res.result.structuredContent.data.selection.kind, "exact");
  assert.equal(
    res.result.structuredContent.data.selection.candidate.title,
    "神奈川県横浜市西区高島",
  );
  assert.equal(res.result.structuredContent.source.name, "テスト出典");
  assert.equal(res.result.structuredContent.disclaimer, DISCLAIMER);
  const tool = TOOLS.find((t) => t.name === "geocode_address");
  assert.match(tool.description, /CSISシンプルジオコーディング実験を利用/);
  assert.match(tool.description, /実験のため予告なく制限・停止/);
  assert.match(tool.description, /ambiguous/);
});

test("geocode_address ambiguous selection is surfaced, never silently picked", async () => {
  const res = await handleMessage(
    req(14, "tools/call", {
      name: "geocode_address",
      arguments: { address: "横浜駅" },
    }),
    deps,
  );
  assert.equal(res.result.isError, false);
  assert.equal(res.result.structuredContent.data.selection.kind, "ambiguous");
  assert.equal(res.result.structuredContent.data.selection.candidate, undefined);
  assert.equal(res.result.structuredContent.data.candidates.length, 2);
});

test("get_elevation returns elevation and hsrc with source and disclaimer", async () => {
  const res = await handleMessage(
    req(15, "tools/call", {
      name: "get_elevation",
      arguments: { lat: 35.4657, lon: 139.6223 },
    }),
    deps,
  );
  assert.equal(res.result.isError, false);
  assert.equal(res.result.structuredContent.data.elevationMeters, 3.6);
  assert.equal(res.result.structuredContent.data.hsrc, "1m（レーザ）");
  assert.equal(res.result.structuredContent.source.name, "テスト出典");
  assert.equal(res.result.structuredContent.disclaimer, DISCLAIMER);
  const tool = TOOLS.find((t) => t.name === "get_elevation");
  assert.match(tool.description, /試験公開/);
  assert.match(tool.description, /0m ではない/);
  assert.match(tool.description, /出典：国土地理院/);
});

test("get_elevation no-data (sea) is a not-found tool error, never 0m", async () => {
  const res = await handleMessage(
    req(16, "tools/call", {
      name: "get_elevation",
      arguments: { lat: 35.4, lon: 139.8 },
    }),
    deps,
  );
  assert.equal(res.result.isError, true);
  assert.equal(res.result.structuredContent.ok, false);
  assert.equal(res.result.structuredContent.error.kind, "not-found");
  assert.equal(res.result.structuredContent.data, undefined);
});

test("get_seismic_hazard returns 30-year probabilities with source and disclaimer", async () => {
  const res = await handleMessage(
    req(17, "tools/call", {
      name: "get_seismic_hazard",
      arguments: { lat: 35.4657, lon: 139.6223, case: "MAX" },
    }),
    deps,
  );
  assert.equal(res.result.isError, false);
  const data = res.result.structuredContent.data;
  assert.equal(data.meshcode, "5339145944");
  assert.equal(data.version, "Y2024");
  assert.equal(data.case, "MAX");
  assert.equal(data.eqcode, "TTL_MTTL");
  assert.equal(data.probabilities.length, 4);
  assert.equal(data.probabilities[0].percent, 90);
  assert.ok(data.disclaimer.includes("安全を意味しません"));
  assert.equal(res.result.structuredContent.source.name, "テスト出典");
  assert.equal(res.result.structuredContent.disclaimer, DISCLAIMER);
  const tool = TOOLS.find((t) => t.name === "get_seismic_hazard");
  assert.match(tool.description, /250mメッシュの代表値/);
  assert.match(tool.description, /安全を意味しない/);
  assert.match(tool.description, /0% ではない/);
  assert.match(tool.description, /出典：防災科学技術研究所 J-SHIS/);
});

test("get_seismic_hazard no-data is a not-found tool error, never 0%", async () => {
  const res = await handleMessage(
    req(18, "tools/call", {
      name: "get_seismic_hazard",
      arguments: { lat: 30.0, lon: 145.0 },
    }),
    deps,
  );
  assert.equal(res.result.isError, true);
  assert.equal(res.result.structuredContent.ok, false);
  assert.equal(res.result.structuredContent.error.kind, "not-found");
  assert.equal(res.result.structuredContent.data, undefined);
});

test("unknown tool is a protocol error", async () => {
  const res = await handleMessage(
    req(11, "tools/call", { name: "launch_missiles", arguments: {} }),
    deps,
  );
  assert.equal(res.error.code, -32602);
});

test("stdio server answers initialize/tools/list and an offline shelter search", () => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
  const input = [
    req(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } }),
    { jsonrpc: "2.0", method: "notifications/initialized" },
    req(2, "tools/list"),
    req(3, "tools/call", {
      name: "search_shelters",
      arguments: { lat: 35.4657, lon: 139.6223, limit: 1, prefectures: ["神奈川県"] },
    }),
  ]
    .map((m) => JSON.stringify(m))
    .join("\n") + "\n";
  const proc = spawnSync(process.execPath, [cli], { input, encoding: "utf8", timeout: 30000 });
  assert.equal(proc.status, 0, proc.stderr);
  const lines = proc.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 3); // notification produced no response
  assert.equal(lines[0].result.serverInfo.name, "safety-kit-jp");
  assert.equal(lines[1].result.tools.length, 15);
  assert.equal(lines[2].result.isError, false);
  assert.equal(lines[2].result.structuredContent.data.hits.length, 1);
  assert.ok(lines[2].result.structuredContent.source.name.includes("国土地理院"));
});

test("get_warnings lang adds localizedWarnings, originals unchanged", async () => {
  const res = await handleMessage(
    req(20, "tools/call", {
      name: "get_warnings",
      arguments: { area: "神奈川", lang: "en" },
    }),
    deps,
  );
  assert.equal(res.result.isError, false);
  const data = res.result.structuredContent.data;
  assert.equal(data.locale, "en");
  assert.equal(data.warnings[0].kindName, "大雨警報");
  assert.equal(data.localizedWarnings.length, 3);
  // Severity order: the warning precedes the advisories.
  assert.match(data.localizedWarnings[0].kindName, /^Heavy rain warning/);
  assert.equal(data.localizedWarnings[0].translated, true);
  assert.match(data.localizedWarnings[0].guidance, /not an official instruction/);

  const easy = await handleMessage(
    req(21, "tools/call", {
      name: "get_warnings",
      arguments: { lang: "easy", limit: 1 },
    }),
    deps,
  );
  assert.match(
    easy.result.structuredContent.data.localizedWarnings[0].kindName,
    /とても強い雨/,
  );

  // Without lang, no localized field is added; bad lang fails closed.
  const plain = await handleMessage(
    req(22, "tools/call", { name: "get_warnings", arguments: {} }),
    deps,
  );
  assert.equal(plain.result.structuredContent.data.localizedWarnings, undefined);
  const bad = await handleMessage(
    req(23, "tools/call", { name: "get_warnings", arguments: { lang: "fr" } }),
    deps,
  );
  assert.equal(bad.result.isError, true);
  assert.equal(bad.result.structuredContent.error.kind, "invalid-input");
});

test("JSON-RPC envelope validation: bad id / non-object params fail closed", async () => {
  for (const id of [true, {}, [], 1.5]) {
    const res = await handleMessage({ jsonrpc: "2.0", id, method: "ping" }, deps);
    assert.equal(res.error.code, -32600, JSON.stringify(id));
    assert.equal(res.id, null);
  }
  for (const params of ["x", [], 5, null]) {
    const res = await handleMessage(req(20, "tools/list", params), deps);
    assert.equal(res.error.code, -32602, JSON.stringify(params));
    assert.equal(res.id, 20);
  }
  // Valid ids (string / integer / null) still work.
  assert.deepEqual((await handleMessage(req("a", "ping"), deps)).result, {});
  assert.deepEqual((await handleMessage(req(null, "ping"), deps)).result, {});
});

test("get_tsunami returns state, grades and qualitative height verbatim", async () => {
  const res = await handleMessage(
    req(30, "tools/call", { name: "get_tsunami", arguments: {} }),
    deps,
  );
  assert.equal(res.result.isError, false);
  const data = res.result.structuredContent.data;
  assert.equal(data.state, "active");
  assert.equal(data.bulletin.items[0].grade, "major-warning");
  assert.equal(data.bulletin.items[0].maxHeight.description, "巨大");
  assert.equal(data.bulletin.items[0].maxHeight.valueMeters, undefined);
  assert.equal(data.totalCount, 2);
  assert.equal(data.truncated, false);
  assert.equal(res.result.structuredContent.disclaimer, DISCLAIMER);
});

test("get_tsunami treats raw 10 as ambiguous without the official height wording", async () => {
  const tools = await handleMessage(req(34, "tools/list"), deps);
  const tool = tools.result.tools.find((t) => t.name === "get_tsunami");
  assert.match(tool.description, /「１０ｍ」は5m超10m以下.*「１０ｍ超」は10mを超える/);
  assert.match(tool.description, /description がなければ高さ区分は不明/);
  assert.doesNotMatch(tool.description, /valueMeters は区分の上限/);
  for (const maxHeight of [{ valueMeters: 10, description: "１０ｍ超" }, { valueMeters: 10 }]) {
    const result = await deps.getTsunami({});
    result.data.bulletin.items[0].maxHeight = maxHeight;
    const res = await handleMessage(
      req(35, "tools/call", { name: "get_tsunami", arguments: {} }),
      { ...deps, getTsunami: async () => result },
    );
    assert.equal(res.result.isError, false);
    assert.deepEqual(res.result.structuredContent.data.bulletin.items[0].maxHeight, maxHeight);
  }
});

test("get_tsunami unknown area is an error, limit truncates with counts", async () => {
  const miss = await handleMessage(
    req(31, "tools/call", { name: "get_tsunami", arguments: { area: "神奈川県" } }),
    deps,
  );
  assert.equal(miss.result.isError, true);
  assert.equal(miss.result.structuredContent.error.code, "unknown-tsunami-area");
  const limited = await handleMessage(
    req(32, "tools/call", { name: "get_tsunami", arguments: { limit: 1 } }),
    deps,
  );
  assert.equal(limited.result.structuredContent.data.bulletin.items.length, 1);
  assert.equal(limited.result.structuredContent.data.totalCount, 2);
  assert.equal(limited.result.structuredContent.data.truncated, true);
  const bad = await handleMessage(
    req(33, "tools/call", { name: "get_tsunami", arguments: { area: " " } }),
    deps,
  );
  assert.equal(bad.result.isError, true);
});

test("get_tsunami limit truncates in severity order with omitted counts", async () => {
  const item = (areaName, grade, kindName) => ({
    areaName, kindName, grade,
  });
  const customDeps = {
    ...deps,
    getTsunami: async () => ({
      ok: true,
      data: {
        state: "active",
        globalState: "active",
        hasUnknownGrade: true,
        gradeCounts: { cleared: 1, unknown: 1, "major-warning": 1, advisory: 1 },
        bulletin: {
          title: "津波警報・注意報・予報",
          status: "通常",
          infoType: "発表",
          eventIds: ["20261209000000"],
          items: [
            item("解除区", "cleared", "警報解除"),
            item("不明区", "unknown", "未知の区分"),
            item("大津波区", "major-warning", "大津波警報"),
            item("注意区", "advisory", "津波注意報"),
          ],
        },
        skippedNonOperational: 0,
        feedCoverage: { entriesChecked: 10 },
      },
      source,
      disclaimer: DISCLAIMER,
    }),
  };
  const res = await handleMessage(
    req(40, "tools/call", { name: "get_tsunami", arguments: { limit: 2 } }),
    customDeps,
  );
  const data = res.result.structuredContent.data;
  assert.deepEqual(
    data.bulletin.items.map((i) => i.areaName),
    ["大津波区", "不明区"],
  );
  assert.equal(data.truncatedCount, 2);
  assert.deepEqual(data.omittedGradeCounts, { advisory: 1, cleared: 1 });
  assert.equal(data.hasUnknownGrade, true);
  // Shelter description keeps the processing notice (B5 regression).
  const tools = await handleMessage(req(41, "tools/list", {}), deps);
  const shelter = tools.result.tools.find((t) => t.name === "search_shelters");
  assert.match(shelter.description, /加工して作成/);
  assert.match(shelter.description, /source\.retrievedAt/);
});

test("get_typhoons returns state, bulletins and feed coverage verbatim", async () => {
  const res = await handleMessage(
    req(50, "tools/call", { name: "get_typhoons", arguments: {} }),
    deps,
  );
  const sc = res.result.structuredContent;
  assert.equal(sc.ok, true);
  assert.equal(sc.data.state, "bulletins-in-feed");
  assert.equal(sc.data.activeCount, 2);
  assert.equal(sc.data.endedCount, 1);
  assert.equal(sc.data.feedCoverage.entriesChecked, 400);
  assert.equal(sc.data.feedCoverage.bulletinsFetched, 12);
  assert.deepEqual(sc.data.feedCoverage.uncheckedSlots, ["VPTW62"]);
  // Not-ended bulletins come first (newest first within each group),
  // so an ended bulletin never leads the list; nothing is omitted.
  assert.deepEqual(
    sc.data.typhoons.map((b) => b.eventId),
    ["TC2602", "TC2603", "TC2601"],
  );
  assert.equal(sc.data.totalCount, 3);
  assert.equal(sc.data.truncated, false);
  assert.equal(sc.data.truncatedCount, 0);
  assert.equal(sc.data.typhoons[0].forecasts[0].forecastCircleRadiusKm, 120);
  assert.ok(sc.disclaimer.includes("公式の緊急速報"));
  assert.equal(sc.source.name, source.name);
  const tool = TOOLS.find((t) => t.name === "get_typhoons");
  assert.ok(tool.description.includes("台風が存在しない・接近していない証明ではない"));
  assert.ok(tool.description.includes("確率70%"));
});

test("get_typhoons limit keeps not-ended bulletins first with omitted counts", async () => {
  const res = await handleMessage(
    req(51, "tools/call", { name: "get_typhoons", arguments: { limit: 1 } }),
    deps,
  );
  const sc = res.result.structuredContent;
  assert.equal(sc.ok, true);
  // The newest bulletin is ended; truncation must not keep it while
  // dropping a current cyclone.
  assert.deepEqual(
    sc.data.typhoons.map((b) => b.eventId),
    ["TC2602"],
  );
  assert.equal(sc.data.truncated, true);
  assert.equal(sc.data.truncatedCount, 2);
  assert.equal(sc.data.omittedActiveCount, 1);
  assert.equal(sc.data.omittedEndedCount, 1);
  assert.deepEqual(sc.data.staleBulletins, [{ eventId: "TC2604", reportDateTime: "2026-12-09T21:00:00+09:00", ended: false }]);
  // Feed-level counts are unchanged by truncation.
  assert.equal(sc.data.activeCount, 2);
  assert.equal(sc.data.endedCount, 1);
});

test("get_typhoons rejects invalid arguments and passes fetch errors through", async () => {
  for (const args of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { area: "x" }]) {
    const res = await handleMessage(
      req(52, "tools/call", { name: "get_typhoons", arguments: args }),
      deps,
    );
    assert.equal(res.result.isError, true, JSON.stringify(args));
    assert.equal(res.result.structuredContent.error.kind, "invalid-input");
  }
  const failing = {
    ...deps,
    getTyphoons: async () => ({
      ok: false,
      error: { kind: "network", message: "offline in test" },
      source,
      disclaimer: DISCLAIMER,
    }),
  };
  const res = await handleMessage(
    req(53, "tools/call", { name: "get_typhoons", arguments: {} }),
    failing,
  );
  assert.equal(res.result.isError, true);
  assert.equal(res.result.structuredContent.error.kind, "network");
  assert.equal(res.result.structuredContent.source.name, source.name);
});

test("WBGT MCP requires explicit station and month and limits output without changing the latest slot", async () => {
  const name = "get_wbgt_observations";
  const source = { name: "環境省熱中症予防情報サイト", url: "https://www.wbgt.env.go.jp/est15WG/dl/wbgt_43056_202604.csv" };
  const rows = [{ status: "reported", observationTime: "2026-04-30T23:00:00+09:00", wbgt: 18 },
    { status: "empty", observationTime: "2026-05-01T00:00:00+09:00" }];
  let calls = 0;
  const mocks = { ...deps, fetchWbgtObservationMonth: async (input) => {
    calls++;
    assert.deepEqual(input, { stationCode: "43056", yearMonth: "202604" });
    return { ok: true, data: { rows, latestExpectedHour: rows[1] }, source, disclaimer: "参考情報" };
  } };
  for (const args of [{}, { stationCode: 43056, yearMonth: "202604" },
    { stationCode: "43056", yearMonth: "202613" },
    { stationCode: "43056", yearMonth: "202604", limit: 169 },
    { stationCode: "43056", yearMonth: "202604", lat: 35 }]) {
    const bad = await handleMessage(req(200, "tools/call", { name, arguments: args }), mocks);
    assert.equal(bad.result.isError, true);
  }
  assert.equal(calls, 0);
  const r = await handleMessage(req(201, "tools/call", { name, arguments: { stationCode: "43056", yearMonth: "202604", limit: 1 } }), mocks);
  assert.equal(calls, 1);
  const v = JSON.parse(r.result.content[0].text);
  assert.deepEqual(v.data.rows, [rows[1]]);
  assert.equal(v.data.totalRows, 2);
  assert.equal(v.data.omittedRows, 1);
  assert.deepEqual(v.data.latestExpectedHour, rows[1]);
  assert.deepEqual(v.source, source);
  assert.match(v.disclaimer, /公式の緊急速報/);
});

test("get_river_flood_forecasts passes filters through and returns the read verbatim", async () => {
  const calls = [];
  const mocks = { ...deps, getRiverFloodForecasts: async (opts) => {
    calls.push(opts);
    return {
      ok: true,
      data: {
        state: "bulletins-in-feed",
        bulletins: [{ code: "VXKO54", level: 3, kindName: "レベル３氾濫警報" }],
        currentStates: [{
          forecastArea: { name: "テスト川上流", code: "123456789012" },
          latest: { code: "VXKO54", level: 3 },
          stale: false,
        }],
        cancelledAreas: [],
        matchingEntries: 1,
        fetched: 1,
        uncheckedEntries: 0,
        skippedNonOperational: 0,
        incomplete: false,
        staleOnly: false,
        filter: { river: "テスト川", areaCode: "123456789012" },
        coverage: "指定河川のみ対象",
        interpretation: "電文なしは安全を意味しません",
      },
      source,
      disclaimer: DISCLAIMER,
    };
  } };
  const res = await handleMessage(
    req(60, "tools/call", { name: "get_river_flood_forecasts", arguments: { river: " テスト川 ", areaCode: "123456789012" } }),
    mocks,
  );
  const sc = res.result.structuredContent;
  assert.equal(sc.ok, true);
  // river is trimmed before it reaches core; areaCode is exact.
  assert.deepEqual(calls, [{ river: "テスト川", areaCode: "123456789012" }]);
  assert.equal(sc.data.state, "bulletins-in-feed");
  assert.equal(sc.data.currentStates[0].latest.level, 3);
  assert.equal(sc.data.coverage, "指定河川のみ対象");
  assert.equal(sc.data.interpretation, "電文なしは安全を意味しません");
  assert.equal(sc.source.name, source.name);
  assert.ok(sc.disclaimer.includes("公式の緊急速報"));
  const tool = TOOLS.find((t) => t.name === "get_river_flood_forecasts");
  assert.ok(tool.description.includes("「氾濫警報なし」「安全」を意味しない"));
  assert.ok(tool.description.includes("水位周知河川"));
  assert.equal(tool.inputSchema.properties.areaCode.pattern, "^[0-9]{12}$");
});

test("get_river_flood_forecasts rejects invalid arguments without fetching and passes errors through", async () => {
  let calls = 0;
  const mocks = { ...deps, getRiverFloodForecasts: async () => { calls++; throw new Error("must not be called"); } };
  for (const args of [
    { river: "" }, { river: "   " }, { river: 42 }, { river: "あ".repeat(101) },
    { areaCode: "123" }, { areaCode: "12345678901a" }, { areaCode: 123456789012 },
    { area: "テスト川" },
  ]) {
    const res = await handleMessage(
      req(61, "tools/call", { name: "get_river_flood_forecasts", arguments: args }),
      mocks,
    );
    assert.equal(res.result.isError, true, JSON.stringify(args));
    assert.equal(res.result.structuredContent.error.kind, "invalid-input");
  }
  assert.equal(calls, 0);
  const failing = { ...deps, getRiverFloodForecasts: async () => ({
    ok: false,
    error: { kind: "network", message: "offline in test" },
    source,
    disclaimer: DISCLAIMER,
  }) };
  const res = await handleMessage(
    req(62, "tools/call", { name: "get_river_flood_forecasts", arguments: {} }),
    failing,
  );
  assert.equal(res.result.isError, true);
  assert.equal(res.result.structuredContent.error.kind, "network");
  assert.equal(res.result.structuredContent.source.name, source.name);
  // No dependency injected: unavailable, never a fabricated all-clear.
  const missing = await handleMessage(
    req(63, "tools/call", { name: "get_river_flood_forecasts", arguments: {} }),
    deps,
  );
  assert.equal(missing.result.isError, true);
  assert.equal(missing.result.structuredContent.error.kind, "unavailable");
});

test("get_tsunami distinguishes an unresolved local result from an unavailable operational bulletin", async () => {
  const data = {
    state: "no-bulletin-in-feed",
    globalState: "no-bulletin-in-feed",
    filteredState: "unknown",
    areaFilter: {
      query: "宮城県", matchedAreas: [], state: "unknown",
      gradeCounts: {}, unresolved: true,
    },
    hasUnknownGrade: false,
    gradeCounts: {},
    skippedNonOperational: 1,
    feedCoverage: { entriesChecked: 2 },
  };
  const error = { kind: "parse", code: "tsunami-bulletin-unavailable", message: "Fixture bulletin unavailable" };
  const request = req(42, "tools/call", { name: "get_tsunami", arguments: { area: "宮城県", limit: 1 } });
  for (const result of [
    { ok: true, data, source, disclaimer: DISCLAIMER },
    { ok: false, error, source, disclaimer: DISCLAIMER },
  ]) {
    const { result: tool } = await handleMessage(
      request, {
        ...deps,
        getTsunami: async (options) => {
          assert.deepEqual(options, { area: "宮城県" });
          return structuredClone(result);
        },
      },
    );
    assert.equal(tool.isError, !result.ok);
    assert.deepEqual(tool.structuredContent, result);
    assert.deepEqual(JSON.parse(tool.content[0].text), result);
  }
});

test("tool call exception text is not echoed to the host (Q-09)", async () => {
  const secret = "https://hooks.example.invalid/SECRET";
  const res = await handleMessage(
    req(99, "tools/call", { name: "get_warnings", arguments: {} }),
    {
      ...deps,
      getWarnings: async () => {
        throw new Error(`fetch failed for ${secret}`);
      },
    },
  );
  assert.equal(res.result.isError, true);
  assert.equal(res.result.structuredContent.ok, false);
  assert.equal(res.result.structuredContent.error.kind, "io");
  assert.ok(!JSON.stringify(res).includes(secret));
  // A normal call through the same path still succeeds as before.
  const okRes = await handleMessage(
    req(100, "tools/call", { name: "get_warnings", arguments: {} }),
    deps,
  );
  assert.equal(okRes.result.isError, false);
});

test("stdio frame boundaries preserve the ID, silence notifications, and continue (Q-09)", async () => {
  const notification = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
  const dispatchFailure = async () => { throw new Error("fixture detail"); };
  const encodeFailure = async () => {
    const result = {};
    result.self = result;
    return { jsonrpc: "2.0", id: "second", result };
  };
  assert.equal(await encodeStdioReply(notification, dispatchFailure), null);
  for (const [id, dispatch] of [[0, dispatchFailure], ["second", encodeFailure]]) {
    const reply = await encodeStdioReply(JSON.stringify(req(id, "ping")), dispatch);
    assert.deepEqual(JSON.parse(reply), {
      jsonrpc: "2.0", id, error: { code: -32603, message: "internal error" },
    });
  }
  assert.deepEqual(
    JSON.parse(await encodeStdioReply("\uFEFF " + JSON.stringify(req("next", "ping")) + " ", handleMessage)),
    { jsonrpc: "2.0", id: "next", result: {} },
  );
});

test("stdio frames are size-capped while reading and the transport continues (Q-09)", async () => {
  const collect = async (chunks) => {
    const frames = [];
    for await (const frame of readStdioFrames(chunks)) frames.push(frame);
    return frames;
  };
  const ping = JSON.stringify(req("after", "ping"));

  // Normal frames survive chunk splits (including inside a multi-byte
  // character), CRLF endings, empty lines, and a missing final newline.
  const jp = Buffer.from(JSON.stringify(req("あ", "ping")) + "\r\n", "utf8");
  const frames = await collect([
    jp.subarray(0, jp.length - 4),
    jp.subarray(jp.length - 4),
    Buffer.from("\n" + ping, "utf8"),
  ]);
  assert.deepEqual(frames.map((f) => f.kind), ["line", "line", "line"]);
  assert.equal(JSON.parse(frames[0].line).id, "あ");
  assert.equal(frames[1].line, "");
  assert.equal(frames[2].line, ping);

  // A frame at exactly the cap is accepted; one byte over is refused
  // without dispatch, and the next frame is still processed.
  const atCap = await collect([Buffer.from(" ".repeat(MAX_STDIO_FRAME_BYTES) + "\n", "utf8")]);
  assert.deepEqual(atCap.map((f) => f.kind), ["line"]);
  const oversized = "x".repeat(MAX_STDIO_FRAME_BYTES + 1);
  const mixed = await collect([
    Buffer.from(oversized.slice(0, 100), "utf8"),
    Buffer.from(oversized.slice(100) + "\r", "utf8"),
    Buffer.from("\n" + ping + "\n", "utf8"),
  ]);
  assert.deepEqual(mixed.map((f) => f.kind), ["oversized", "line"]);
  assert.deepEqual(
    JSON.parse(await encodeStdioFrameReply(mixed[0], handleMessage)),
    { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request: frame too large" } },
  );
  assert.deepEqual(
    JSON.parse(await encodeStdioFrameReply(mixed[1], handleMessage)),
    { jsonrpc: "2.0", id: "after", result: {} },
  );

  // An oversized frame cut off by EOF is reported once, not dropped.
  const atEof = await collect([Buffer.from(oversized, "utf8")]);
  assert.deepEqual(atEof, [{ kind: "oversized" }]);

  // The single-line entry point enforces the same cap before parsing.
  const noDispatch = async () => { throw new Error("must not dispatch"); };
  assert.deepEqual(
    JSON.parse(await encodeStdioReply(oversized, noDispatch)),
    { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request: frame too large" } },
  );
});

test("stdio counts payload bytes and preserves CR across input boundaries", async () => {
  const ping = JSON.stringify(req("あ", "ping"));
  const payload = Buffer.from(ping + " ".repeat(MAX_STDIO_FRAME_BYTES - Buffer.byteLength(ping)));
  const second = JSON.stringify(req(0, "ping"));
  // Split CRLF over an empty chunk; a lone CR also terminates a frame.
  const chunks = [payload, Buffer.from("\r"), Buffer.alloc(0), Buffer.from("\n" + second + "\r\r")];
  const frames = [];
  for await (const frame of readStdioFrames(chunks)) frames.push(frame);
  assert.deepEqual(frames.map(({ kind }) => kind), ["line", "line", "line"]);
  assert.equal(Buffer.byteLength(frames[0].line), MAX_STDIO_FRAME_BYTES);
  assert.equal(frames[1].line, second);
  assert.equal(frames[2].line, "");
  const replies = await Promise.all(frames.map((frame) => encodeStdioFrameReply(frame, handleMessage)));
  assert.deepEqual(replies.map((reply) => reply === null ? null : JSON.parse(reply)), [
    { jsonrpc: "2.0", id: "あ", result: {} },
    { jsonrpc: "2.0", id: 0, result: {} },
    null,
  ]);
});

test("stdio owns retained bytes even when input reuses a typed array", async () => {
  async function* chunks() {
    const bytes = new Uint8Array(4);
    bytes.set([0x61, 0xe3, 0x81, 0]); // 'a' and the first two bytes of 'あ'
    yield bytes.subarray(0, 3);
    bytes.fill(0);
    bytes.set([0x82, 0x0d, 0x62, 0x0a]); // finish 'あ', then a separate frame
    yield bytes;
  }
  const frames = [];
  for await (const frame of readStdioFrames(chunks())) frames.push(frame);
  assert.deepEqual(frames, [{ kind: "line", line: "aあ" }, { kind: "line", line: "b" }]);
});

test("MCP CLI handles lone CR and CRLF framing with notification silence", () => {
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const input = JSON.stringify(req("first", "ping")) + "\r" +
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\r\n" +
    JSON.stringify(req("last", "ping"));
  const proc = spawnSync(process.execPath, [cli], { input, encoding: "utf8", timeout: 30000 });
  assert.ifError(proc.error);
  assert.equal(proc.status, 0);
  assert.equal(proc.stderr, "");
  assert.deepEqual(proc.stdout.trim().split("\n").map((line) => JSON.parse(line)), [
    { jsonrpc: "2.0", id: "first", result: {} },
    { jsonrpc: "2.0", id: "last", result: {} },
  ]);
});

test("stdio duplicate JSON keys are a parse error, never dispatched last-wins (Q-09)", async () => {
  let dispatched = 0;
  const counting = async (request) => {
    dispatched++;
    return handleMessage(request, deps);
  };
  for (const line of [
    '{"jsonrpc":"2.0","id":1,"method":"ping","method":"tools/call","params":{"name":"get_warnings","arguments":{}}}',
    '{"jsonrpc":"2.0","id":1,"id":2,"method":"ping"}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ping","name":"get_warnings","arguments":{}}}',
  ]) {
    const reply = JSON.parse(await encodeStdioReply(line, counting));
    assert.deepEqual(reply, {
      jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" },
    }, line);
  }
  assert.equal(dispatched, 0);
  // Caller after rejection: the next normal frame still dispatches,
  // and the same key in sibling objects is ordinary JSON.
  const after = JSON.parse(await encodeStdioReply(
    JSON.stringify({ ...req("after", "ping"), params: {
      _meta: { client: { capabilities: [{ kind: "offline", versions: ["v1", "v2"] }] } },
    } }), counting));
  assert.deepEqual(after, { jsonrpc: "2.0", id: "after", result: {} });
  const siblings = JSON.parse(await encodeStdioReply(
    '{"jsonrpc":"2.0","id":"sib","method":"ping","params":{"name":"a","arguments":{"name":"b"}}}',
    counting));
  assert.deepEqual(siblings, { jsonrpc: "2.0", id: "sib", result: {} });
  assert.equal(dispatched, 2);
});

test("stdio lone surrogates are a parse error, never dispatched (Q-09 slice 79)", async () => {
  let dispatched = 0;
  const counting = async (request) => {
    dispatched++;
    return handleMessage(request, deps);
  };
  for (const line of [
    '{"jsonrpc":"2.0","id":"\\ud800","method":"ping"}',
    '{"jsonrpc":"2.0","id":1,"method":"ping\\udc00"}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_warnings","arguments":{"area":"\\ud800"}}}',
    '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"\\ud800":1}}',
  ]) {
    const reply = JSON.parse(await encodeStdioReply(line, counting));
    assert.deepEqual(reply, {
      jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" },
    }, line);
  }
  assert.equal(dispatched, 0);
  // Caller after rejection: a valid astral character (paired
  // surrogates, raw or escaped) and the next normal frame dispatch
  // exactly as before.
  for (const line of [
    '{"jsonrpc":"2.0","id":"\\ud842\\udfb7","method":"ping"}',
    JSON.stringify({ ...req("\u{20BB7}", "ping") }),
  ]) {
    const reply = JSON.parse(await encodeStdioReply(line, counting));
    assert.deepEqual(reply, { jsonrpc: "2.0", id: "\u{20BB7}", result: {} }, line);
  }
  assert.equal(dispatched, 2);
});

test("MCP CLI accepts valid wide metadata below the stdio frame cap", () => {
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const samples = Array.from({ length: 150_000 }, (_, i) => i % 1000);
  const wide = JSON.stringify(req("samples", "ping", { _meta: { samples } }));
  assert.ok(Buffer.byteLength(wide, "utf8") < MAX_STDIO_FRAME_BYTES);
  const input = [JSON.stringify(req("before", "ping")), wide,
    JSON.stringify(req("after", "ping"))].join("\n") + "\n";
  const proc = spawnSync(process.execPath, [cli], { input, encoding: "utf8", timeout: 30000 });
  assert.ifError(proc.error);
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(proc.stderr, "");
  assert.deepEqual(proc.stdout.trim().split("\n").map((line) => JSON.parse(line)), [
    { jsonrpc: "2.0", id: "before", result: {} },
    { jsonrpc: "2.0", id: "samples", result: {} },
    { jsonrpc: "2.0", id: "after", result: {} },
  ]);
});

test("get_quakes omits unsafe names from both MCP representations only", async () => {
  const common = { time: "2026/12/09 00:01:00", maxScale: 30, maxScaleLabel: "震度3", tsunami: "Watch" };
  const quakes = [
    { ...common, hypocenterName: "相模湾\n沖" },
    { ...common, hypocenterName: "𠮷野沖" },
  ];
  const res = await handleMessage(
    req(99, "tools/call", { name: "get_quakes", arguments: {} }),
    { ...deps, getQuakes: async () => ({ ok: true, data: quakes, source }) },
  );
  assert.equal(res.result.isError, false);
  assert.equal(Object.hasOwn(res.result.structuredContent.data[0], "hypocenterName"), false);
  assert.deepEqual(res.result.structuredContent.data, [common, quakes[1]]);
  assert.deepEqual(JSON.parse(res.result.content[0].text), res.result.structuredContent);
  assert.equal(res.result.structuredContent.disclaimer, DISCLAIMER);
  assert.deepEqual(res.result.structuredContent.source, source);
  assert.equal(quakes[0].hypocenterName, "相模湾\n沖");
});

// The subset of JSON Schema keywords used in the tools' outputSchema.
// Evaluate the schema returned via tools/list, not a test-side copy.
function matchesOutputSchema(schema, value) {
  const has = (key) => Object.hasOwn(schema, key);
  const isObject = value !== null && typeof value === "object" && !Array.isArray(value);
  const types = {
    object: isObject,
    string: typeof value === "string",
    boolean: typeof value === "boolean",
    integer: Number.isInteger(value),
    null: value === null,
  };
  if (has("type") && ![schema.type].flat().some((type) => types[type])) return false;
  if (has("const") && value !== schema.const) return false;
  if (has("enum") && !schema.enum.includes(value)) return false;
  if (typeof value === "number" && has("minimum") && value < schema.minimum) return false;
  if (isObject) {
    if (schema.required?.some((key) => !Object.hasOwn(value, key))) return false;
    for (const [key, item] of Object.entries(value)) {
      if (schema.properties && Object.hasOwn(schema.properties, key)) {
        if (!matchesOutputSchema(schema.properties[key], item)) return false;
      } else if (schema.additionalProperties === false) return false;
    }
  }
  if (schema.anyOf && !schema.anyOf.some((option) => matchesOutputSchema(option, value))) return false;
  return !schema.not || !matchesOutputSchema(schema.not, value);
}

test("get_quakes validates both MCP representations against the declared output schema (Q-05 slice 22)", async (t) => {
  const now = Date.parse("2026-12-08T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const listed = await handleMessage(req(100, "tools/list"), deps);
  const schema = listed.result.tools.find((tool) => tool.name === "get_quakes").outputSchema;
  const day = 24 * 60 * 60_000;
  const row = (ageMs, domesticTsunami) => ({
    code: 551,
    earthquake: {
      time: new Date(now - ageMs + 9 * 3600_000).toISOString().slice(0, 19)
        .replace("T", " ").replaceAll("-", "/"),
      maxScale: 45,
      ...(domesticTsunami === undefined ? {} : { domesticTsunami }),
    },
    issue: { type: "DetailScale", time: "2026/12/08 09:00:00" },
  });
  let calls = 0;
  async function run(response) {
    let fetched = 0;
    const injected = {
      ...deps,
      getQuakes: (options) => getQuakes({
        ...options,
        fetchFn: async (url) => {
          assert.match(String(url), /^https:\/\/api\.p2pquake\.net\/v2\/jma\/quake\?/);
          fetched++;
          return response;
        },
      }),
    };
    const wire = await encodeStdioReply(
      JSON.stringify(req(101 + calls++, "tools/call", { name: "get_quakes", arguments: {} })),
      (msg) => handleMessage(msg, injected),
    );
    assert.equal(typeof wire, "string");
    const res = JSON.parse(wire);
    assert.equal(fetched, 1);
    const out = res.result.structuredContent;
    const text = JSON.parse(res.result.content[0].text);
    assert.deepEqual(text, out);
    assert.equal(matchesOutputSchema(schema, out), true);
    assert.equal(matchesOutputSchema(schema, text), true);
    assert.equal(res.result.isError, !out.ok);
    return out;
  }
  const old = await run(new Response(JSON.stringify([row(50 * 3600_000), row(49 * 3600_000, "Unknown")])));
  const q = old.data.find((quake) => quake.time === old.quakesFreshness.newestQuakeTime);
  assert.equal(q.tsunami, "Unknown");
  assert.equal(q.issuedAt, "2026/12/08 09:00:00");
  assert.equal(Object.hasOwn(old.data.find((quake) => quake !== q), "tsunami"), false);
  assert.equal(old.quakesFreshness.ageAtRetrievalMinutes, 49 * 60);
  assert.equal(old.quakesFreshness.stale, true);
  assert.equal(old.disclaimer, DISCLAIMER);
  assert.equal(matchesOutputSchema(schema, {
    ...old, quakesFreshness: { ...old.quakesFreshness, stale: "true" },
  }), false);
  const { quakesFreshness, ...withoutFreshness } = old;
  assert.equal(matchesOutputSchema(schema, withoutFreshness), false);

  for (const [ageMs, stale] of [[day - 1000, false], [day, false], [day + 1000, true]]) {
    const result = await run(new Response(JSON.stringify([row(ageMs, "None")])));
    assert.equal(result.quakesFreshness.stale, stale);
    assert.equal(result.quakesFreshness.ageAtRetrievalMinutes, Math.floor(ageMs / 60_000));
  }
  for (const [rows, reason] of [[[], "no-quakes"], [[row(-1000)], "future-quake-time"]]) {
    const out = await run(new Response(JSON.stringify(rows)));
    assert.equal(out.quakesFreshness.freshness, "unknown");
    assert.equal(out.quakesFreshness.freshnessUnknownReason, reason);
    assert.equal(out.quakesFreshness.stale, null);
  }
  const failure = await run(new Response("", { status: 503 }));
  assert.equal(failure.ok, false);
  assert.equal(failure.error.kind, "http");
  assert.equal(Object.hasOwn(failure, "quakesFreshness"), false);
  assert.equal(matchesOutputSchema(schema, { ...failure, quakesFreshness }), false);
});

// Q-05 slice 4: exercise the public tool handling of a failed dependency
// Result, not the underlying HTTP client. The coordinate-based shelter
// tool uses local bundled data; only the other 14 tools have network
// dependencies.
test("Q-05 slice 4: every MCP tool propagates its own failed dependency Result", async () => {
  const outage = {
    ok: false,
    error: { kind: "http", message: "upstream returned HTTP 503" },
    source,
    disclaimer: DISCLAIMER,
  };
  const missingBundle = {
    ok: false,
    error: { kind: "not-found", message: "bundled shelter data not found at /fixture/manifest.json" },
    source: { ...source, name: "国土地理院 指定緊急避難場所・指定避難所データ", url: "/fixture/manifest.json" },
    disclaimer: DISCLAIMER,
  };
  const calls = [];
  const fail = (key) => async () => {
    calls.push(key);
    return outage;
  };
  const outageDeps = {
    searchShelters: () => {
      calls.push("searchShelters");
      return missingBundle;
    },
    getWarnings: fail("getWarnings"),
    getQuakes: fail("getQuakes"),
    getTsunami: fail("getTsunami"),
    getTornadoBulletins: fail("getTornadoBulletins"),
    getShortHeavyRainBulletins: fail("getShortHeavyRainBulletins"),
    getVolcanoObservations: fail("getVolcanoObservations"),
    getTyphoons: fail("getTyphoons"),
    getRiverFloodForecasts: fail("getRiverFloodForecasts"),
    fetchWbgtObservationMonth: fail("fetchWbgtObservationMonth"),
    fetchHeatAlertArchive: fail("fetchHeatAlertArchive"),
    getHazardAt: fail("getHazardAt"),
    geocodeAddress: fail("geocodeAddress"),
    getElevation: fail("getElevation"),
    getSeismicHazard: fail("getSeismicHazard"),
  };
  const point = { lat: 35.4657, lon: 139.6223 };
  const cases = [
    ["search_shelters", "searchShelters", point, missingBundle],
    ["get_warnings", "getWarnings", {}],
    ["get_quakes", "getQuakes", {}],
    ["get_tsunami", "getTsunami", {}],
    ["get_tornado_bulletins", "getTornadoBulletins", {}],
    ["get_short_heavy_rain_bulletins", "getShortHeavyRainBulletins", {}],
    ["get_volcano_observations", "getVolcanoObservations", {}],
    ["get_typhoons", "getTyphoons", {}],
    ["get_river_flood_forecasts", "getRiverFloodForecasts", {}],
    ["get_wbgt_observations", "fetchWbgtObservationMonth", { stationCode: "43056", yearMonth: "202604" }],
    ["get_heat_alert_archive", "fetchHeatAlertArchive", { date: "2026/08/01", hour: "14" }],
    ["get_hazard", "getHazardAt", point],
    ["geocode_address", "geocodeAddress", { address: "横浜市港北区" }],
    ["get_elevation", "getElevation", point],
    ["get_seismic_hazard", "getSeismicHazard", point],
  ];
  assert.deepEqual(cases.map(([name]) => name), TOOLS.map((t) => t.name));
  for (const [name, dependency, args, expected = outage] of cases) {
    calls.length = 0;
    const res = await handleMessage(
      req(100, "tools/call", { name, arguments: args }),
      outageDeps,
    );
    assert.deepEqual(calls, [dependency], name);
    assert.equal(res.result.isError, true, name);
    const out = res.result.structuredContent;
    assert.deepEqual(out, expected, name);
    assert.deepEqual(JSON.parse(res.result.content[0].text), expected, name);
  }
});

test("get_river_flood_forecasts keeps stale and incomplete visible together (Q-05 slice 6)", async () => {
  // Use the real core result so matching/fetched counts and bulletin
  // details stay consistent. A mocked feed repeats the archived bulletin
  // at distinct URLs, so 33 matches leave one outside the fetch cap.
  const feedUrl = "https://www.data.jma.go.jp/developer/xml/feed/extra_l.xml";
  const links = Array.from({ length: 33 }, (_, i) =>
    `https://www.data.jma.go.jp/developer/xml/data/20261021091533_${i}_VXKO55_050000.xml`);
  const entries = links.map((href) =>
    `<entry><title>指定河川洪水予報</title><updated>2026-10-21T09:15:33Z</updated><link href="${href}"/></entry>`,
  ).join("");
  const feed = `<feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`;
  const xml = readFileSync(new URL(
    "../../core/test/fixtures/river-vxko55-20261021-level4.xml", import.meta.url,
  ), "utf8");
  const requests = [];
  const fetchFn = async (url) => {
    requests.push(url);
    if (url === feedUrl) return new Response(feed);
    assert.ok(links.includes(url), url);
    return new Response(xml);
  };
  const res = await handleMessage(
    req(63, "tools/call", { name: "get_river_flood_forecasts", arguments: {} }),
    { ...deps, getRiverFloodForecasts: (opts) => getRiverFloodForecasts({
      ...opts, fetchFn, nowMs: Date.parse("2026-10-23T18:15:00+09:00"),
    }) },
  );
  assert.deepEqual(requests, [feedUrl, ...links.slice(0, 32)]);
  assert.notEqual(res.result.isError, true);
  for (const out of [res.result.structuredContent, JSON.parse(res.result.content[0].text)]) {
    assert.equal(out.ok, true);
    assert.equal(out.data.incomplete, true);
    assert.equal(out.data.uncheckedEntries, 1);
    assert.equal(out.data.fetched, 32);
    assert.equal(out.data.matchingEntries, 33);
    assert.equal(out.data.staleOnly, true);
    assert.equal(out.data.currentStates[0].stale, true);
    assert.equal(out.data.currentStates[0].latest.issuedAt, "2026-10-21T18:15:00+09:00");
    assert.equal(out.data.currentStates[0].latest.level, 4);
    assert.match(out.data.interpretation, /古い電文しかないことは「氾濫警報なし」「安全」を意味しません/);
    assert.equal(out.source.url, feedUrl);
    assert.ok(out.disclaimer.includes("公式の緊急速報"));
  }
});

test("get_tsunami keeps stale and expired forecasts in both representations (Q-05 slice 8)", async (t) => {
  // Use the archived VTSE41 forecasting bulletin and the real core
  // decoder/expiry calculation. Only transport and the clock are mocked.
  const feedUrl = "https://www.data.jma.go.jp/developer/xml/feed/eqvol_l.xml";
  const url = "https://www.data.jma.go.jp/developer/xml/data/20261218130055_0_VTSE41_010000.xml";
  const xml = readFileSync(new URL(
    "../../core/test/fixtures/tsunami-vtse41-20261218-forecast.xml", import.meta.url,
  ), "utf8");
  const feed = '<feed xmlns="http://www.w3.org/2005/Atom"><entry>' +
    '<title>津波予報</title><updated>2026-12-18T13:00:55Z</updated>' +
    '<link href="' + url + '"/></entry></feed>';
  const requests = [];
  const fetchFn = async (requestUrl) => {
    requests.push(requestUrl);
    if (requestUrl === feedUrl) return new Response(feed);
    assert.equal(requestUrl, url);
    return new Response(xml);
  };
  t.mock.method(Date, "now", () => Date.parse("2026-12-20T00:00:00+09:00"));
  const res = await handleMessage(
    req(64, "tools/call", { name: "get_tsunami", arguments: {} }),
    { ...deps, getTsunami: (opts) => getTsunami({ ...opts, feedUrl, fetchFn }) },
  );
  assert.deepEqual(requests, [feedUrl, url]);
  assert.equal(res.result.isError, false);
  for (const out of [res.result.structuredContent, JSON.parse(res.result.content[0].text)]) {
    assert.equal(out.ok, true);
    assert.equal(out.data.state, "forecast-only");
    assert.equal(out.data.stale, true);
    assert.equal(out.data.expired, true);
    assert.equal(out.data.bulletin.reportDateTime, "2026-12-18T22:00:00+09:00");
    assert.equal(out.data.bulletin.validDateTime, "2026-12-19T11:00:00+09:00");
    assert.equal(out.source.url, url);
    assert.equal(out.disclaimer, DISCLAIMER);
  }
});

test("get_typhoons distinguishes stale-only from mixed results under limit (Q-05 slice 10)", async () => {
  // A core result is stale only when no newer bulletin is in typhoons.
  // Model both possible results at 09:30 JST: the stale list and the
  // unchecked slot must survive independently of the newer-list limit.
  const base = await deps.getTyphoons({});
  const sourceAtObservation = {
    ...base.source, retrievedAt: "2026-12-10T00:30:00.000Z",
  };
  const newer = base.data.typhoons.slice(0, 2).map((item) => ({ ...item, stale: false }));
  const cases = [
    { typhoons: [], stale: true, activeCount: 0, endedCount: 0, kept: [], truncated: false },
    { typhoons: newer, stale: false, activeCount: 1, endedCount: 1,
      kept: ["TC2602"], truncated: true },
  ];
  for (const { typhoons, stale, activeCount, endedCount, kept, truncated } of cases) {
    const result = {
      ...base,
      source: sourceAtObservation,
      data: { ...base.data, typhoons, stale, activeCount, endedCount },
    };
    const res = await handleMessage(
      req(65, "tools/call", { name: "get_typhoons", arguments: { limit: 1 } }),
      { ...deps, getTyphoons: async () => result },
    );
    assert.equal(res.result.isError, false);
    for (const out of [res.result.structuredContent, JSON.parse(res.result.content[0].text)]) {
      assert.equal(out.ok, true);
      assert.equal(out.data.state, "bulletins-in-feed");
      assert.equal(out.data.stale, stale);
      assert.deepEqual(out.data.typhoons.map(({ eventId }) => eventId), kept);
      assert.deepEqual(out.data.staleBulletins, [
        { eventId: "TC2604", reportDateTime: "2026-12-09T21:00:00+09:00", ended: false },
      ]);
      assert.deepEqual(out.data.feedCoverage.uncheckedSlots, ["VPTW62"]);
      assert.equal(out.data.totalCount, typhoons.length);
      assert.equal(out.data.truncated, truncated);
      assert.equal(out.data.truncatedCount, truncated ? 1 : 0);
      assert.deepEqual(out.source, sourceAtObservation);
      assert.ok(out.disclaimer.includes("公式の緊急速報"));
    }
  }
});

test("get_tornado_bulletins keeps expired-only and unchecked in both representations (Q-05 slice 12)", async () => {
  // Same counterexample as CLI slice 11 through the real core reader:
  // 9 feed entries exceed the 8-fetch cap and every fetched bulletin is
  // past its stated validity, so one stays unchecked. The feed is synthetic
  // and reuses the same test XML. The fixed clock is 20 minutes after expiry.
  const feedUrl = "https://www.data.jma.go.jp/developer/xml/feed/extra_l.xml";
  const links = Array.from({ length: 9 }, (_, i) =>
    `https://www.data.jma.go.jp/developer/xml/data/20261207202700_${i}_VPHW51_130000.xml`);
  const entries = links.map((href) =>
    `<entry><title>気象情報</title><updated>2026-12-08T05:26:00+09:00</updated><link href="${href}"/></entry>`,
  ).join("");
  const feed = `<feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`;
  const xml = `<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">` +
    `<Control><Title>竜巻注意情報（目撃情報付き）</Title><DateTime>2026-12-07T20:26:00Z</DateTime><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>` +
    `<Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/"><Title>東京都気象防災速報（竜巻注意）</Title><InfoKind>竜巻注意情報</InfoKind>` +
    `<InfoKindVersion>1.1_0</InfoKindVersion><ReportDateTime>2026-12-08T05:26:00+09:00</ReportDateTime>` +
    `<TargetDateTime>2026-12-08T05:26:00+09:00</TargetDateTime>` +
    `<ValidDateTime>2026-12-08T06:40:00+09:00</ValidDateTime><InfoType>発表</InfoType><EventID /><Serial>1</Serial>` +
    `<Headline><Information type="竜巻注意情報（発表細分）"><Item><Kind><Name>竜巻注意情報</Name><Code>1</Code><Condition>発表</Condition></Kind><Areas codeType="気象情報／府県予報区・細分区域等">` +
    `<Area><Name>伊豆諸島北部</Name><Code>130020</Code></Area></Areas></Item></Information></Headline></Head></Report>`;
  const requests = [];
  const fetchFn = async (url) => {
    requests.push(url);
    if (url === feedUrl) return new Response(feed);
    assert.ok(links.includes(url), url);
    return new Response(xml);
  };
  const res = await handleMessage(
    req(66, "tools/call", { name: "get_tornado_bulletins", arguments: {} }),
    { ...deps, getTornadoBulletins: () => getTornadoBulletins({
      fetchFn, nowMs: Date.parse("2026-12-08T07:00:00+09:00"),
    }) },
  );
  assert.deepEqual(requests, [feedUrl, ...links.slice(0, 8)]);
  assert.equal(res.result.isError, false);
  for (const out of [res.result.structuredContent, JSON.parse(res.result.content[0].text)]) {
    assert.equal(out.ok, true);
    assert.equal(out.data.state, "bulletins-in-feed");
    assert.equal(out.data.matchingEntries, 9);
    assert.equal(out.data.fetched, 8);
    assert.equal(out.data.uncheckedEntries, 1);
    assert.equal(out.data.bulletins.length, 8);
    assert.ok(out.data.bulletins.every((b) => b.disposition === "expired"));
    assert.equal(out.data.bulletins[0].validUntil, "2026-12-08T06:40:00+09:00");
    assert.match(out.data.interpretation, /未掲載・未取得・期限切れは危険がないことを意味しません/);
    assert.equal(out.source.url, feedUrl);
    assert.ok(out.disclaimer.includes("公式の緊急速報"));
  }
});

test("get_volcano_observations keeps truncated history in both representations (Q-05 slice 14)", async () => {
  // Same counterexample as CLI slice 13 through the real core reader:
  // 5 matching documents exceed the default 4-document sample. The feed is
  // synthetic and reuses the existing worked XML fixture.
  const feedUrl = "https://www.data.jma.go.jp/developer/xml/feed/eqvol_l.xml";
  const links = Array.from({ length: 5 }, (_, i) =>
    `https://www.data.jma.go.jp/developer/xml/data/20200522040325_${i}_VFVO50_010000.xml`);
  const entries = links.map((href) =>
    `<entry><title>噴火警報・予報</title><updated>2020-05-22T04:03:25Z</updated><link href="${href}"/></entry>`,
  ).join("");
  const feed = `<feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`;
  const xml = readFileSync(new URL(
    "../../core/test/fixtures/45_01_01_200522_VFVO50.xml", import.meta.url,
  ), "utf8");
  const requests = [];
  const fetchFn = async (url) => {
    requests.push(url);
    if (url === feedUrl) return new Response(feed);
    assert.ok(links.includes(url), url);
    return new Response(xml);
  };
  const res = await handleMessage(
    req(67, "tools/call", { name: "get_volcano_observations", arguments: {} }),
    { ...deps, getVolcanoObservations: () => getVolcanoObservations({ fetchFn }) },
  );
  assert.deepEqual(requests, [feedUrl, ...links.slice(0, 4)]);
  assert.equal(res.result.isError, false);
  for (const out of [res.result.structuredContent, JSON.parse(res.result.content[0].text)]) {
    assert.equal(out.ok, true);
    assert.equal(out.data.state, "bulletins-observed");
    assert.equal(out.data.matchingDocuments, 5);
    assert.equal(out.data.documentsFetched, 4);
    assert.equal(out.data.truncated, true);
    assert.equal(out.data.bulletins.length, 4);
    assert.equal(out.data.bulletins[0].bulletin.eventId, "306");
    assert.match(out.data.interpretation, /電文未掲載・未取得・市町村の記載なしは現在の警報の有無や安全を示しません/);
    assert.equal(out.source.url, feedUrl);
    assert.ok(out.disclaimer.includes("公式の緊急速報"));
  }
});

test("get_short_heavy_rain_bulletins keeps unchecked entries in both generations (Q-05 slice 16)", async () => {
  // Same counterexample as CLI slice 15 through the real core reader:
  // 5 modern and 5 legacy entries share one 8-document cap, so one entry
  // of each generation stays unfetched. The feed is synthetic and reuses
  // the real 2026-08-13 Chiba paired bulletins at distinct serial URLs;
  // the fixed clock is two minutes after the feed timestamps.
  const feedUrl = "https://www.data.jma.go.jp/developer/xml/feed/extra_l.xml";
  const links = Array.from({ length: 10 }, (_, i) =>
    `https://www.data.jma.go.jp/developer/xml/data/20260813092815_${i}_` +
    `${i % 2 ? "VPOA50" : "VPBS50"}_120000.xml`);
  const entries = links.map((href, i) =>
    `<entry><title>気象情報</title><updated>2026-08-13T09:28:${String(15 + i).padStart(2, "0")}Z</updated><link href="${href}"/></entry>`,
  ).join("");
  const feed = `<feed>${entries}</feed>`;
  const modernXml = readFileSync(new URL(
    "../../core/test/fixtures/record-rain-vpbs50-20260813-chiba.xml", import.meta.url,
  ), "utf8");
  const legacyXml = readFileSync(new URL(
    "../../core/test/fixtures/record-rain-vpoa50-20260813-chiba.xml", import.meta.url,
  ), "utf8");
  const requests = [];
  const fetchFn = async (url) => {
    requests.push(url);
    if (url === feedUrl) return new Response(feed);
    assert.ok(links.includes(url), url);
    return new Response(url.includes("VPBS50") ? modernXml : legacyXml);
  };
  const res = await handleMessage(
    req(68, "tools/call", { name: "get_short_heavy_rain_bulletins", arguments: {} }),
    { ...deps, getShortHeavyRainBulletins: () => getShortHeavyRainBulletins({
      fetchFn, nowMs: Date.parse("2026-08-13T09:30:00Z"),
    }) },
  );
  assert.deepEqual(requests, [feedUrl, ...links.slice(2).reverse()]);
  assert.equal(res.result.isError, false);
  for (const out of [res.result.structuredContent, JSON.parse(res.result.content[0].text)]) {
    assert.equal(out.ok, true);
    assert.equal(out.data.state, "bulletins-in-feed");
    assert.deepEqual(
      [out.data.matchingEntries, out.data.fetched, out.data.uncheckedEntries,
        out.data.legacyMatchingEntries, out.data.legacyFetched,
        out.data.uncheckedLegacyEntries],
      [5, 4, 1, 5, 4, 1],
    );
    assert.equal(out.data.bulletins.length, 4);
    assert.equal(out.data.legacyBulletins.length, 4);
    assert.equal(out.data.crossGenerationIdentity.state, "unresolved");
    assert.match(out.data.interpretation, /未掲載・取消は安全や降雨の終了を意味しません/);
    assert.equal(out.source.url, feedUrl);
    assert.ok(out.disclaimer.includes("公式の緊急速報"));
  }
});

test("get_wbgt_observations keeps empty due hour and stale reading together (Q-05 slice 18)", async (t) => {
  // Same counterexample as CLI slice 17 through the real core reader:
  // at 03:00 JST on 2026-07-01 the due hour is an empty slot and the
  // newest reported value (2026-06-29 23:00 JST) is stale. Only
  // transport and the clock are mocked.
  const csv = "Date,Time,43056\n2026/6/29,23:00,0.0\n2026/6/30,24:00,\n";
  const requests = [];
  const fetchFn = async (url, options) => {
    requests.push(String(url));
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    return new Response(csv);
  };
  t.mock.method(Date, "now", () => Date.parse("2026-07-01T03:00:00+09:00"));
  const res = await handleMessage(
    req(69, "tools/call", {
      name: "get_wbgt_observations",
      arguments: { stationCode: "43056", yearMonth: "202606" },
    }),
    { ...deps, fetchWbgtObservationMonth: (opts) =>
      fetchWbgtObservationMonth({ ...opts, fetchFn }) },
  );
  assert.deepEqual(requests,
    ["https://www.wbgt.env.go.jp/est15WG/dl/wbgt_43056_202606.csv"]);
  assert.equal(res.result.isError, false);
  for (const out of [res.result.structuredContent, JSON.parse(res.result.content[0].text)]) {
    assert.equal(out.ok, true);
    assert.deepEqual(out.data.latestExpectedHour,
      { status: "empty", observationTime: "2026-06-30T15:00:00.000Z" });
    assert.deepEqual(out.data.latestReading,
      { observationTime: "2026-06-29T14:00:00.000Z", wbgt: 0, freshness: "stale" });
    assert.equal(out.data.totalRows, 2);
    assert.equal(out.data.omittedRows, 0);
    assert.match(out.data.caveat, /数値や欠測は他地点の状況やアラート発表を示しません/);
    assert.match(out.data.caveat, /低い数値は熱中症リスクがないことを示しません/);
    assert.equal(out.source.url,
      "https://www.wbgt.env.go.jp/est15WG/dl/wbgt_43056_202606.csv");
    assert.ok(out.disclaimer.includes("公式の緊急速報"));
  }
});

test("get_warnings keeps old bulletin and municipality-unavailable together (Q-05 slice 20)", async (t) => {
  // Replay an old response intentionally: this is not a sample of the
  // live high-frequency feed. Use the same synthetic XML as the CLI and
  // let the real core reader produce the municipality-unavailable reason.
  const now = Date.parse("2026-12-11T10:30:00+09:00");
  t.mock.timers.enable({ apis: ["Date"], now });
  const feedUrl = "https://www.data.jma.go.jp/developer/xml/feed/regular.xml";
  const bulletinUrl = "https://www.data.jma.go.jp/developer/xml/data/test_VPWS50.xml";
  const requests = [];
  const fetchFn = async (url, options) => {
    requests.push(url);
    assert.equal(options.redirect, "error");
    if (url === feedUrl) return new Response(WARNING_FEED_XML);
    assert.equal(url, bulletinUrl);
    return new Response(warningBulletinFixture("warnings-no-municipality"));
  };
  const res = await handleMessage(
    req(70, "tools/call", { name: "get_warnings", arguments: {} }),
    { ...deps, getWarnings: (options) => getWarnings({ ...options, fetchFn }) },
  );
  assert.deepEqual(requests, [feedUrl, bulletinUrl]);
  assert.equal(res.result.isError, false);
  for (const out of [
    res.result.structuredContent,
    JSON.parse(res.result.content[0].text),
  ]) {
    assert.equal(out.ok, true);
    assert.equal(out.data.reportDateTime, "2026-12-09T08:30:00+09:00");
    assert.equal(out.source.retrievedAt, "2026-12-11T01:30:00.000Z");
    assert.equal(out.source.publishedAt, "2026-12-09T08:30:00+09:00");
    assert.equal(
      out.data.municipalityUnavailableReason,
      "集約通報に市町村等ブロックがありません",
    );
    assert.deepEqual(out.data.scope.municipalityWarnings, {
      kind: "unavailable",
    });
    assert.equal(out.data.municipalityWarnings, undefined);
    assert.equal(out.data.municipalityTotalCount, undefined);
    assert.equal(out.data.warnings.length, 4);
    assert.ok(out.data.warnings.every((warning) => warning.granularity === "forecast-area"));
    assert.ok(out.disclaimer.includes("公式の緊急速報"));
  }
});

test("search_shelters validates bundled-data freshness against the declared output schema (Q-05 slice 24)", async (t) => {
  const now = Date.parse("2026-12-21T00:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const wire = async (message, injected = deps) => JSON.parse(await encodeStdioReply(
    JSON.stringify(message), (msg) => handleMessage(msg, injected),
  ));
  const listed = await wire(req(70, "tools/list"));
  const tool = listed.result.tools.find((candidate) => candidate.name === "search_shelters");
  const schema = tool.outputSchema;
  const call = async (manifest, args = { lat: 35.4657, lon: 139.6223 }) => {
    const res = await wire(req(71, "tools/call", { name: "search_shelters", arguments: args }), {
      ...deps,
      searchShelters: () => ({
        ok: true,
        data: {
          hits: [{ name: "テスト避難場所" }],
          manifest,
          petCoverage: { records: 0, allowed: 0, notAllowed: 0 },
          petSource: null,
        },
        source: { ...source, retrievedAt: manifest?.retrievedAt ?? source.retrievedAt },
      }),
    });
    const out = res.result.structuredContent;
    const text = JSON.parse(res.result.content[0].text);
    assert.deepEqual(text, out);
    assert.equal(matchesOutputSchema(schema, out), true);
    assert.equal(matchesOutputSchema(schema, text), true);
    assert.equal(res.result.isError, !out.ok);
    return out;
  };
  const stale = await call({ retrievedAt: "2026-10-01T00:00:00.000Z" });
  assert.deepEqual(stale.dataFreshness, {
    freshness: "known", retrievedAt: "2026-10-01T00:00:00.000Z",
    ageDays: 81, stale: true, staleAfterDays: 30,
  });
  assert.equal(stale.data.hits[0].name, "テスト避難場所");
  assert.equal(stale.source.retrievedAt, "2026-10-01T00:00:00.000Z");
  assert.ok(stale.disclaimer.includes("公式の緊急速報"));
  const { dataFreshness, ...withoutFreshness } = stale;
  assert.equal(matchesOutputSchema(schema, withoutFreshness), false);
  assert.equal(matchesOutputSchema(schema, {
    ...stale, dataFreshness: { ...dataFreshness, stale: "true" },
  }), false);
  for (const [retrievedAt, ageDays, stale] of [
    ["2026-11-20T10:00:00+09:00", 30, false],
    ["2026-11-20T00:00:00.000Z", 31, true],
  ]) {
    const out = await call({ retrievedAt });
    assert.deepEqual(out.dataFreshness, {
      freshness: "known", retrievedAt, ageDays, stale, staleAfterDays: 30,
    });
  }
  for (const [manifest, reason] of [
    [null, "no-manifest"],
    [{ retrievedAt: "2026-11-31T00:00:00.000Z" }, "invalid-retrieved-at"],
  ]) {
    const out = await call(manifest);
    assert.equal(out.dataFreshness.freshness, "unknown");
    assert.equal(out.dataFreshness.freshnessUnknownReason, reason);
    assert.equal(out.dataFreshness.stale, null);
    assert.equal(out.dataFreshness.ageDays, null);
  }
  const rejected = await call(null, { lat: 35.4657 });
  assert.equal(rejected.error.kind, "invalid-input");
  assert.equal(Object.hasOwn(rejected, "dataFreshness"), false);
  assert.equal(matchesOutputSchema(schema, { ...rejected, dataFreshness }), false);
  assert.match(tool.description, /満31日以上/);
  assert.match(tool.description, /新鮮とは読んではならない/);
});

test("get_hazard keeps partial-unknown layers in both representations (Q-05 slice 26)", async (t) => {
  // The same synthetic PNGs and 404 used by the CLI. The real reader
  // must classify each layer and build the summary before MCP serializes it.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  const paths = [];
  const res = JSON.parse(await encodeStdioReply(
    JSON.stringify(req(72, "tools/call", {
      name: "get_hazard",
      arguments: { lat: 35.4657, lon: 139.6223 },
    })),
    (msg) => handleMessage(msg, {
      ...deps,
      getHazardAt: (options) => getHazardAt({
        ...options,
        tileCache: false,
        fetchFn: async (url, init) => {
          assert.equal(init.redirect, "error");
          paths.push(new URL(url).pathname);
          return hazardTileMockResponse(url);
        },
      }),
    }),
  ));
  assert.equal(paths.length, 3);
  assert.deepEqual(paths.map((path) => path.split("/")[2]).sort(), [
    "01_flood_l2_shinsuishin_data",
    "03_hightide_l2_shinsuishin_data",
    "04_tsunami_newlegend_data",
  ]);
  for (const path of paths) assert.match(path, /\/17\/\d+\/\d+\.png$/);
  assert.equal(res.result.isError, false);
  const out = res.result.structuredContent;
  assert.deepEqual(JSON.parse(res.result.content[0].text), out);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.deepEqual([...out.data.summary.judgedLayers].sort(), ["flood-l2", "tsunami"]);
  assert.deepEqual(
    Object.fromEntries(out.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored", "storm-surge-l2": "no-tile" },
  );
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.equal(out.source.retrievedAt, source.retrievedAt);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));
});

test("get_elevation/get_seismic_hazard fail closed on partial data in both representations (Q-05 slice 30)", async (t) => {
  // A valid timestamp containing "3.6" must not count as leaked elevation.
  const retrievedAt = "2026-12-21T00:00:13.678Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(retrievedAt) });
  const wire = async (message, injected = deps) => JSON.parse(await encodeStdioReply(
    JSON.stringify(message), (msg) => handleMessage(msg, injected),
  ));
  const listed = await wire(req(79, "tools/list"));
  const cases = [
    {
      name: "get_elevation", key: "getElevation",
      reader: (point, _options, fetchFn) => getElevation(point, { fetchFn }),
      message: "GSI elevation response had no hsrc",
      source: "国土地理院（標高API・試験公開）",
      url: "https://cyberjapandata2.gsi.go.jp/general/dem/scripts/getelevation.php",
      query: "?lon=139.6223&lat=35.4657&outtype=JSON",
      // Omit only the DEM provenance.
      body: { elevation: 3.6 },
    },
    {
      name: "get_seismic_hazard", key: "getSeismicHazard",
      reader: (point, options, fetchFn) => getSeismicHazard(point, { ...options, fetchFn }),
      message: "J-SHIS attribute T30_I60_PS was not a 0-1 fraction",
      source: "防災科学技術研究所 J-SHIS（地震ハザードステーション）",
      url: "https://www.j-shis.bosai.go.jp/map/api/pshm/Y2024/AVR/TTL_MTTL/meshinfo.geojson",
      query: "?position=139.6223,35.4657&epsg=4326",
      // Match the request identity and omit only the strongest band.
      body: {
        type: "FeatureCollection",
        status: "Success",
        features: [{
          type: "Feature",
          geometry: { type: "Polygon", coordinates: [] },
          properties: {
            meshcode: "5339145944",
            T30_I45_PS: "0.900000",
            T30_I50_PS: "0.800000",
            T30_I55_PS: "0.500000",
          },
        }],
        metaData: { meshcode: "5339145944", version: "Y2024", case: "AVR", eqcode: "TTL_MTTL" },
      },
    },
  ];
  for (const [i, c] of cases.entries()) {
    const requests = [];
    const body = { name: c.name, arguments: { lat: 35.4657, lon: 139.6223 } };
    const res = await wire(req(80 + i, "tools/call", body), {
      ...deps,
      [c.key]: (point, options) => c.reader(point, options, async (url, init) => {
        requests.push([String(url), init.method ?? "GET", init.redirect]);
        return Response.json(c.body);
      }),
    });
    assert.deepEqual(requests, [[c.url + c.query, "GET", "error"]], c.name);
    assert.equal(res.result.isError, true, c.name);
    const out = res.result.structuredContent;
    assert.deepEqual(JSON.parse(res.result.content[0].text), out, c.name);
    assert.deepEqual(out, {
      ok: false,
      error: { kind: "parse", message: c.message },
      source: { name: c.source, url: c.url, retrievedAt },
      disclaimer: DISCLAIMER,
    }, c.name);
    const schema = listed.result.tools.find((tool) => tool.name === c.name).outputSchema;
    assert.equal(matchesOutputSchema(schema, out), true, c.name);
  }
});

test("geocode_address keeps unusable same-title ambiguity in both representations (Q-05 slice 32)", async () => {
  // Slice 31 through the real core parser: an exact candidate plus
  // a same-title candidate with no usable coordinate must surface
  // as ambiguous with the caution, never as a picked exact match.
  const xml = "<results><query>q</query><geodetic>wgs1984</geodetic><iConf>5</iConf>" +
    "<candidate><address>神奈川県/横浜市/西区/高島</address><longitude>139.6223</longitude>" +
    "<latitude>35.4657</latitude><iLvl>5</iLvl></candidate>" +
    "<candidate><address>神奈川県/横浜市/西区/高島</address><longitude></longitude>" +
    "<latitude></latitude><iLvl>5</iLvl></candidate></results>";
  const res = JSON.parse(await encodeStdioReply(
    JSON.stringify(req(82, "tools/call", {
      name: "geocode_address",
      arguments: { address: "神奈川県横浜市西区高島" },
    })),
    (msg) => handleMessage(msg, {
      ...deps,
      geocodeAddress: (address) => geocodeAddress(address, {
        fetchFn: async () => new Response(xml, {
          status: 200, headers: { "content-type": "text/xml" },
        }),
      }),
    }),
  ));
  assert.equal(res.result.isError, false);
  const out = res.result.structuredContent;
  assert.deepEqual(JSON.parse(res.result.content[0].text), out);
  assert.equal(out.ok, true);
  assert.equal(out.data.candidates.length, 1);
  assert.equal(out.data.selection.kind, "ambiguous");
  assert.equal(out.data.selection.candidate, undefined);
  assert.match(out.data.caution, /自動採用せず/);
  assert.match(out.source.name, /CSISシンプルジオコーディング実験を利用/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));
});

test("geocode_address no candidate is a not-found tool error in both representations (Q-05 slice 36)", async () => {
  // Success means: an empty candidate list from the real core
  // parser is an explicit not-found tool error, never an empty
  // success a host could read as a resolved place, and the queried
  // address is not echoed back in the error message.
  const xml = "<results><query>q</query><geodetic>wgs1984</geodetic>" +
    "<iConf>3</iConf></results>";
  const res = JSON.parse(await encodeStdioReply(
    JSON.stringify(req(83, "tools/call", {
      name: "geocode_address",
      arguments: { address: "存在しない住所" },
    })),
    (msg) => handleMessage(msg, {
      ...deps,
      geocodeAddress: (address) => geocodeAddress(address, {
        fetchFn: async () => new Response(xml, {
          status: 200, headers: { "content-type": "text/xml" },
        }),
      }),
    }),
  ));
  assert.equal(res.result.isError, true);
  const out = res.result.structuredContent;
  assert.deepEqual(JSON.parse(res.result.content[0].text), out);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "not-found");
  assert.equal(out.error.message, "no geocoding candidate found for the queried address");
  assert.doesNotMatch(res.result.content[0].text, /iLvl=-1|存在しない住所/);
  assert.match(out.source.name, /CSISシンプルジオコーディング実験を利用/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));
});

test("geocode_address iLvl=-1 candidate is a distinct not-found tool error (Q-05 slice 38)", async () => {
  // Success means: the official coordinate-unknown candidate
  // (iLvl=-1, sentinel coordinates) surfaces through the real core
  // parser as a not-found tool error naming iLvl=-1 -- distinct
  // from no candidate (slice 36), never a parse error, and the
  // sentinel coordinate appears in neither representation.
  const xml = "<results><query>q</query><geodetic>wgs1984</geodetic>" +
    "<iConf>5</iConf><candidate><address>神奈川県/横浜市/西区/高島</address>" +
    "<longitude>-99999.9</longitude><latitude>-99999.9</latitude>" +
    "<iLvl>-1</iLvl></candidate></results>";
  const res = JSON.parse(await encodeStdioReply(
    JSON.stringify(req(84, "tools/call", {
      name: "geocode_address",
      arguments: { address: "神奈川県横浜市西区高島" },
    })),
    (msg) => handleMessage(msg, {
      ...deps,
      geocodeAddress: (address) => geocodeAddress(address, {
        fetchFn: async () => new Response(xml, {
          status: 200, headers: { "content-type": "text/xml" },
        }),
      }),
    }),
  ));
  assert.equal(res.result.isError, true);
  const out = res.result.structuredContent;
  assert.deepEqual(JSON.parse(res.result.content[0].text), out);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "not-found");
  assert.equal(out.error.message, "CSIS geocoding candidate exists but its coordinate is unknown (iLvl=-1)");
  assert.doesNotMatch(res.result.content[0].text, /-99999/);
  assert.match(out.source.name, /CSISシンプルジオコーディング実験を利用/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));
});

test("geocode_address truncated XML is a parse tool error in both representations (Q-05 slice 40)", async () => {
  // Success means: a geocode body cut off after a complete exact
  // candidate surfaces through the real core parser as a parse
  // tool error -- the complete-looking first candidate is never
  // adopted from a partial body, and its coordinate appears in
  // neither representation.
  const xml = "<results><query>q</query><geodetic>wgs1984</geodetic>" +
    "<iConf>5</iConf><candidate><address>神奈川県/横浜市/西区/高島二丁目/16番</address>" +
    "<longitude>139.6223</longitude><latitude>35.4657</latitude>" +
    "<iLvl>7</iLvl></candidate>" +
    "<candidate><address>神奈川県/横浜市/西区/高島二丁目/16番</address><longitude>139.6";
  const res = JSON.parse(await encodeStdioReply(
    JSON.stringify(req(85, "tools/call", {
      name: "geocode_address",
      arguments: { address: "神奈川県横浜市西区高島二丁目16番" },
    })),
    (msg) => handleMessage(msg, {
      ...deps,
      geocodeAddress: (address) => geocodeAddress(address, {
        fetchFn: async () => new Response(xml, {
          status: 200, headers: { "content-type": "text/xml" },
        }),
      }),
    }),
  ));
  assert.equal(res.result.isError, true);
  const out = res.result.structuredContent;
  assert.deepEqual(JSON.parse(res.result.content[0].text), out);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "parse");
  assert.doesNotMatch(res.result.content[0].text, /139\.6223|35\.4657/);
  assert.match(out.source.name, /CSISシンプルジオコーディング実験を利用/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));
});

test("geocode_address upstream outage keeps http/network kinds distinct (Q-05 slice 42)", async () => {
  // Success means: when the geocoding upstream itself is down,
  // the real core fetch path surfaces an http tool error for an
  // HTTP 503 and a network tool error for a connection failure
  // -- distinct from not-found and parse failures, with no data
  // and no invented coordinate in either representation.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const expectedUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const cases = [
    ["http", async () => new Response("upstream down", { status: 503 })],
    ["network", async () => { throw new Error("connection refused in test"); }],
  ];
  let id = 86;
  for (const [kind, respond] of cases) {
    const requests = [];
    const fetchFn = async (input, init) => {
      requests.push({ method: init?.method ?? "GET", url: String(input), redirect: init?.redirect });
      return respond();
    };
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "geocode_address",
        arguments: { address },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        geocodeAddress: (address) => geocodeAddress(address, { fetchFn }),
      }),
    ));
    // Assert outside the stub: a thrown assertion there could be
    // caught and reported as the expected network error.
    assert.deepEqual(requests, [{ method: "GET", url: expectedUrl, redirect: "error" }], kind);
    assert.equal(res.result.isError, true, kind);
    const out = res.result.structuredContent;
    assert.deepEqual(JSON.parse(res.result.content[0].text), out, kind);
    assert.equal(out.ok, false, kind);
    assert.equal(Object.hasOwn(out, "data"), false, kind);
    assert.equal(out.error.kind, kind, kind);
    assert.match(out.source.name, /CSISシンプルジオコーディング実験を利用/, kind);
    assert.ok(out.disclaimer.includes("公式の緊急速報"), kind);
  }
});

test("downstream lookup outage keeps http/network kinds distinct (Q-05 slice 44)", async () => {
  // Success means: when a downstream upstream (elevation /
  // seismic / hazard tiles) is down, the real core fetch path
  // surfaces an explicit tool error -- http for an HTTP 503
  // (hazard aggregates all-layer failure as network), network
  // for a connection failure -- never empty data or a safe
  // judgment, in both representations.
  const cases = [
    {
      name: "get_elevation", key: "getElevation", urls: downstreamOutageUrls.elevation,
      source: /国土地理院（標高API・試験公開）/, httpKind: "http",
      reader: (point, _options, fetchFn) => getElevation(point, { fetchFn }),
    },
    {
      name: "get_seismic_hazard", key: "getSeismicHazard", urls: downstreamOutageUrls.seismic,
      source: /防災科学技術研究所 J-SHIS/, httpKind: "http",
      reader: (point, options, fetchFn) => getSeismicHazard(point, { ...options, fetchFn }),
    },
    {
      name: "get_hazard", key: "getHazardAt", urls: downstreamOutageUrls.hazard,
      source: /ハザードマップポータルサイト/, httpKind: "network",
      reader: (options, _ignored, fetchFn) =>
        getHazardAt({ ...options, tileCache: false, fetchFn }),
    },
  ];
  let id = 88;
  for (const [outage, respond] of [
    ["http", async () => new Response("upstream down", { status: 503 })],
    ["network", async () => { throw new Error("connection refused in test"); }],
  ]) {
    for (const c of cases) {
      const kind = outage === "http" ? c.httpKind : "network";
      const label = `${c.name} (${outage})`;
      const requests = [];
      const points = [];
      const fetchFn = async (input, init) => {
        requests.push({ method: init?.method ?? "GET", url: String(input), redirect: init?.redirect });
        return respond();
      };
      const res = JSON.parse(await encodeStdioReply(
        JSON.stringify(req(id++, "tools/call", {
          name: c.name,
          arguments: downstreamOutagePoint,
        })),
        (msg) => handleMessage(msg, {
          ...deps,
          [c.key]: (point, options) => {
            points.push({ lat: point.lat, lon: point.lon });
            return c.reader(point, options, fetchFn);
          },
        }),
      ));
      // Assert outside the stub so a failed assertion cannot become a network error.
      assert.deepEqual(points, [downstreamOutagePoint], label);
      assert.deepEqual(requests, c.urls.map((url) => ({ method: "GET", url, redirect: "error" })), label);
      assert.equal(res.result.isError, true, label);
      const out = res.result.structuredContent;
      assert.deepEqual(JSON.parse(res.result.content[0].text), out, label);
      assert.equal(out.ok, false, label);
      assert.equal(Object.hasOwn(out, "data"), false, label);
      assert.equal(out.error.kind, kind, label);
      assert.match(out.source.name, c.source, label);
      assert.ok(out.disclaimer.includes("公式の緊急速報"), label);
    }
  }
});

test("downstream official no-data stays not-found unknown (Q-05 slice 46)", async () => {
  // Success means: official no-data from the real core readers
  // (elevation "-----", J-SHIS NOT_FOUND) is an explicit
  // not-found tool error stating unknown -- never 0m or 0%,
  // never an outage/parse error -- in both representations.
  const cases = [
    {
      name: "get_elevation", key: "getElevation",
      source: /国土地理院（標高API・試験公開）/,
      message: /elevation is unknown, not 0m/,
      reader: (point, _options, fetchFn) => getElevation(point, { fetchFn }),
      respond: async () => Response.json({ elevation: "-----", hsrc: "-----" }),
    },
    {
      name: "get_seismic_hazard", key: "getSeismicHazard",
      source: /防災科学技術研究所 J-SHIS/,
      message: /unknown, not 0%/,
      reader: (point, options, fetchFn) => getSeismicHazard(point, { ...options, fetchFn }),
      respond: async () => Response.json(
        {
          type: "FeatureCollection",
          status: "Error",
          error: { code: "NOT_FOUND", message: "No data is found for the query" },
          features: [{ geometry: { coordinates: [[]] } }],
        },
        { status: 404 },
      ),
    },
  ];
  let id = 94;
  for (const c of cases) {
    const requests = [];
    const fetchFn = async (input, init) => {
      requests.push({ method: init?.method ?? "GET", redirect: init?.redirect });
      return c.respond();
    };
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: c.name,
        arguments: { lat: 30, lon: 145 },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        [c.key]: (point, options) => c.reader(point, options, fetchFn),
      }),
    ));
    assert.deepEqual(requests, [{ method: "GET", redirect: "error" }], c.name);
    assert.equal(res.result.isError, true, c.name);
    const out = res.result.structuredContent;
    assert.deepEqual(JSON.parse(res.result.content[0].text), out, c.name);
    assert.equal(out.ok, false, c.name);
    assert.equal(Object.hasOwn(out, "data"), false, c.name);
    assert.equal(out.error.kind, "not-found", c.name);
    assert.match(out.error.message, c.message, c.name);
    assert.match(out.source.name, c.source, c.name);
    assert.ok(out.disclaimer.includes("公式の緊急速報"), c.name);
  }
});

test("truncated downstream body is a parse tool error (Q-05 slice 48)", async () => {
  // Success means: a downstream body cut off after a
  // complete-looking value is an explicit parse tool error
  // from the real core readers -- the partial value never
  // appears as data in either representation.
  const cases = [
    {
      name: "get_elevation", key: "getElevation",
      source: /国土地理院（標高API・試験公開）/,
      reader: (point, _options, fetchFn) => getElevation(point, { fetchFn }),
      body: '{"elevation":3.6,"hsrc":"1m',
    },
    {
      name: "get_seismic_hazard", key: "getSeismicHazard",
      source: /防災科学技術研究所 J-SHIS/,
      reader: (point, options, fetchFn) => getSeismicHazard(point, { ...options, fetchFn }),
      body: truncatedSeismicJson,
    },
  ];
  let id = 96;
  const call = async (c, body) => {
    const requests = [];
    const fetchFn = async (input, init) => {
      requests.push({ method: init?.method ?? "GET", redirect: init?.redirect });
      return new Response(body, {
        status: 200, headers: { "content-type": "application/json" },
      });
    };
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: c.name,
        arguments: { lat: 35.4657, lon: 139.6223 },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        [c.key]: (point, options) => c.reader(point, options, fetchFn),
      }),
    ));
    assert.deepEqual(requests, [{ method: "GET", redirect: "error" }], c.name);
    return res.result;
  };
  for (const c of cases) {
    const result = await call(c, c.body);
    assert.equal(result.isError, true, c.name);
    const out = result.structuredContent;
    assert.deepEqual(JSON.parse(result.content[0].text), out, c.name);
    assert.equal(out.ok, false, c.name);
    assert.equal(Object.hasOwn(out, "data"), false, c.name);
    assert.equal(out.error.kind, "parse", c.name);
    assert.equal(out.error.message, c.name === "get_seismic_hazard"
      ? "failed to parse J-SHIS meshinfo JSON" : "failed to parse GSI elevation JSON", c.name);
    assert.match(out.source.name, c.source, c.name);
    assert.ok(out.disclaimer.includes("公式の緊急速報"), c.name);
  }
  const repaired = await call(cases[1], completeSeismicJson);
  assert.equal(repaired.isError, false);
  assert.deepEqual(JSON.parse(repaired.content[0].text), repaired.structuredContent);
  assert.equal(repaired.structuredContent.ok, true);
  assert.deepEqual(repaired.structuredContent.data.probabilities.map(({ percent }) => percent), [90, 80, 50, 10]);
});

test("truncated hazard tile stays partial-unknown in both representations (Q-05 slice 50)", async (t) => {
  // Success means: a flood tile cut off after a complete-looking
  // start is that layer's explicit unknown (error) from the real
  // core reader -- never colored/not-colored in either MCP
  // representation -- while judged layers stay judged.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 100;
  const call = async (truncateFlood) => {
    const requests = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: { lat: 35.4657, lon: 139.6223 },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            return hazardTileMockResponse(url, { truncateFlood });
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    return res.result;
  };

  const result = await call(true);
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "PNG has no IEND chunk (truncated?)");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.source.retrievedAt, source.retrievedAt);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: the complete tile judges flood colored
  // again -- only the truncation broke the success condition above.
  const repaired = await call(false);
  assert.equal(repaired.isError, false);
  assert.deepEqual(JSON.parse(repaired.content[0].text), repaired.structuredContent);
  assert.deepEqual(repaired.structuredContent.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.equal(
    repaired.structuredContent.data.layers.find((l) => l.layer === "flood-l2").status,
    "colored",
  );
});

test("every requested hazard tile truncated is a tool error (Q-05 slice 52)", async (t) => {
  // Success means: when every requested layer's tile is truncated,
  // get_hazard is an explicit tool error from the real core reader
  // in both representations -- not partial-unknown success and
  // never an all-clear.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 110;
  const call = async (truncate) => {
    const requests = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: {
          lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"],
        },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            return hazardTileMockResponse(url, {
              truncateFlood: truncate,
              truncateTsunami: truncate,
            });
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard.slice(0, 2)
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    return res.result;
  };

  const result = await call(true);
  assert.equal(result.isError, true);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: PNG has no IEND chunk (truncated?); tsunami: PNG has no IEND chunk (truncated?)");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: complete tiles judge both layers again
  // -- only the truncation broke the success condition above.
  const repaired = await call(false);
  assert.equal(repaired.isError, false);
  assert.deepEqual(JSON.parse(repaired.content[0].text), repaired.structuredContent);
  assert.deepEqual(repaired.structuredContent.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repaired.structuredContent.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repaired.structuredContent.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
});

test("CRC-corrupted hazard tile stays partial-unknown in both representations (Q-05 slice 54)", async (t) => {
  // Success means: a flood tile with intact length and IEND but a
  // flipped IDAT byte is that layer's explicit unknown (error) from
  // the real core reader -- never colored/not-colored in either MCP
  // representation -- while judged layers stay judged.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 120;
  const call = async (corruptFlood) => {
    const requests = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: { lat: 35.4657, lon: 139.6223 },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            return hazardTileMockResponse(url, { corruptFlood });
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    return res.result;
  };

  const result = await call(true);
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "PNG chunk IDAT CRC mismatch");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.source.retrievedAt, source.retrievedAt);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: the intact tile judges flood colored
  // again -- only the flipped byte broke the success condition.
  const repaired = await call(false);
  assert.equal(repaired.isError, false);
  assert.deepEqual(JSON.parse(repaired.content[0].text), repaired.structuredContent);
  assert.deepEqual(repaired.structuredContent.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.equal(
    repaired.structuredContent.data.layers.find((l) => l.layer === "flood-l2").status,
    "colored",
  );
});

test("every requested hazard tile CRC-corrupted is a tool error (Q-05 slice 56)", async (t) => {
  // Success means: when every requested layer's tile is complete in
  // length but CRC-corrupted, get_hazard is an explicit tool error
  // from the real core reader in both representations -- not
  // partial-unknown success and never an all-clear.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 130;
  const call = async (corrupt) => {
    const requests = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: {
          lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"],
        },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            return hazardTileMockResponse(url, {
              corruptFlood: corrupt,
              corruptTsunami: corrupt,
            });
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard.slice(0, 2)
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    return res.result;
  };

  const result = await call(true);
  assert.equal(result.isError, true);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: PNG chunk IDAT CRC mismatch; tsunami: PNG chunk IDAT CRC mismatch");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: intact tiles judge both layers again
  // -- only the corruption broke the success condition above.
  const repaired = await call(false);
  assert.equal(repaired.isError, false);
  assert.deepEqual(JSON.parse(repaired.content[0].text), repaired.structuredContent);
  assert.deepEqual(repaired.structuredContent.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repaired.structuredContent.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repaired.structuredContent.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
});

test("HTML error page hazard tile stays partial-unknown in both representations (Q-05 slice 58)", async (t) => {
  // Success means: a flood tile served as HTTP 200 with an HTML
  // error-page body is that layer's explicit unknown (error) from
  // the real core reader -- never colored/not-colored in either MCP
  // representation -- while judged layers stay judged.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 140;
  const call = async (htmlFlood) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: { lat: 35.4657, lon: 139.6223 },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, { htmlFlood });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses, [htmlFlood ? "html" : 256, 256]);
    return res.result;
  };

  const result = await call(true);
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "not a PNG (bad signature)");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.source.retrievedAt, source.retrievedAt);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: the real PNG tile judges flood colored
  // again -- only the HTML body broke the success condition.
  const repaired = await call(false);
  assert.equal(repaired.isError, false);
  assert.deepEqual(JSON.parse(repaired.content[0].text), repaired.structuredContent);
  assert.deepEqual(repaired.structuredContent.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.equal(
    repaired.structuredContent.data.layers.find((l) => l.layer === "flood-l2").status,
    "colored",
  );
});

test("every requested hazard tile an HTML error page is a tool error (Q-05 slice 60)", async (t) => {
  // Success means: when every requested layer's tile is an HTTP 200
  // HTML error page, get_hazard is an explicit tool error from the
  // real core reader in both representations -- not partial-unknown
  // success and never an all-clear.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 150;
  const call = async (html) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: {
          lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"],
        },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, {
              htmlFlood: html,
              htmlTsunami: html,
            });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard.slice(0, 2)
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses, [html ? "html" : 256, html ? "html" : 256]);
    return res.result;
  };

  const result = await call(true);
  assert.equal(result.isError, true);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: not a PNG (bad signature); tsunami: not a PNG (bad signature)");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: real PNG tiles judge both layers again
  // -- only the HTML bodies broke the success condition above.
  const repaired = await call(false);
  assert.equal(repaired.isError, false);
  assert.deepEqual(JSON.parse(repaired.content[0].text), repaired.structuredContent);
  assert.deepEqual(repaired.structuredContent.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repaired.structuredContent.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repaired.structuredContent.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
});

test("empty-body hazard tile stays partial-unknown in both representations (Q-05 slice 62)", async (t) => {
  // Success means: a flood tile served as HTTP 200 with an empty
  // (zero-byte) body is that layer's explicit unknown (error) from
  // the real core reader -- never colored/not-colored in either MCP
  // representation -- while judged layers stay judged.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 160;
  const call = async (emptyFlood) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: { lat: 35.4657, lon: 139.6223 },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, { emptyFlood });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses, [emptyFlood ? "empty" : 256, 256]);
    return res.result;
  };

  const result = await call(true);
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "not a PNG (bad signature)");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.source.retrievedAt, source.retrievedAt);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: the real PNG tile judges flood colored
  // again -- only the empty body broke the success condition.
  const repaired = await call(false);
  assert.equal(repaired.isError, false);
  assert.deepEqual(JSON.parse(repaired.content[0].text), repaired.structuredContent);
  assert.deepEqual(repaired.structuredContent.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.equal(
    repaired.structuredContent.data.layers.find((l) => l.layer === "flood-l2").status,
    "colored",
  );
});

test("every requested hazard tile an empty body is a tool error (Q-05 slice 64)", async (t) => {
  // Success means: when every requested layer's tile is an HTTP 200
  // empty (zero-byte) body, get_hazard is an explicit tool error from the
  // real core reader in both representations -- not partial-unknown
  // success and never an all-clear.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 170;
  const call = async (empty) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: {
          lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"],
        },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, {
              emptyFlood: empty,
              emptyTsunami: empty,
            });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard.slice(0, 2)
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses, [empty ? "empty" : 256, empty ? "empty" : 256]);
    return res.result;
  };

  const result = await call(true);
  assert.equal(result.isError, true);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: not a PNG (bad signature); tsunami: not a PNG (bad signature)");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: real PNG tiles judge both layers again
  // -- only the empty bodies broke the success condition above.
  const repaired = await call(false);
  assert.equal(repaired.isError, false);
  assert.deepEqual(JSON.parse(repaired.content[0].text), repaired.structuredContent);
  assert.deepEqual(repaired.structuredContent.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repaired.structuredContent.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repaired.structuredContent.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
});

test("oversize hazard tile stays partial-unknown in both representations (Q-05 slice 66)", async (t) => {
  // Success means: a flood tile served as a valid but 512x512 PNG
  // (the portal contract is 256x256) is that layer's explicit unknown (error) from
  // the real core reader -- never colored/not-colored in either MCP
  // representation -- while judged layers stay judged.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 180;
  const call = async (oversizeFlood) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: { lat: 35.4657, lon: 139.6223 },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, { oversizeFlood });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses, [oversizeFlood ? 512 : 256, 256]);
    return res.result;
  };

  const result = await call(true);
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "unexpected hazard tile dimensions 512x512 (expected 256x256); refusing to read a pixel at 256-based coordinates");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.source.retrievedAt, source.retrievedAt);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: the real PNG tile judges flood colored
  // again -- only the oversize dimensions broke the success condition.
  const repaired = await call(false);
  assert.equal(repaired.isError, false);
  assert.deepEqual(JSON.parse(repaired.content[0].text), repaired.structuredContent);
  assert.deepEqual(repaired.structuredContent.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.equal(
    repaired.structuredContent.data.layers.find((l) => l.layer === "flood-l2").status,
    "colored",
  );
});

test("every requested hazard tile oversize is a tool error (Q-05 slice 68)", async (t) => {
  // Success means: when every requested layer's tile is a valid
  // but 512x512 PNG (the portal contract is 256x256), get_hazard is an explicit tool error from the
  // real core reader in both representations -- not partial-unknown
  // success and never an all-clear.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 190;
  const call = async (oversize) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: {
          lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"],
        },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, {
              oversizeFlood: oversize,
              oversizeTsunami: oversize,
            });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard.slice(0, 2)
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses, [oversize ? 512 : 256, oversize ? 512 : 256]);
    return res.result;
  };

  const result = await call(true);
  assert.equal(result.isError, true);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: unexpected hazard tile dimensions 512x512 (expected 256x256); refusing to read a pixel at 256-based coordinates; tsunami: unexpected hazard tile dimensions 512x512 (expected 256x256); refusing to read a pixel at 256-based coordinates");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: real PNG tiles judge both layers again
  // -- only the oversize dimensions broke the success condition above.
  const repaired = await call(false);
  assert.equal(repaired.isError, false);
  assert.deepEqual(JSON.parse(repaired.content[0].text), repaired.structuredContent);
  assert.deepEqual(repaired.structuredContent.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repaired.structuredContent.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repaired.structuredContent.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
});

test("interlaced hazard tile stays partial-unknown in both representations (Q-05 slice 70)", async (t) => {
  // Success means: a flood tile served as a valid 256x256 but
  // interlaced (Adam7) PNG is that layer's explicit unknown (error)
  // from the real core reader -- never misread as non-interlaced
  // scanlines and never colored/not-colored in either MCP
  // representation -- while judged layers stay judged.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 200;
  const call = async (interlacedFlood) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: { lat: 35.4657, lon: 139.6223 },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, { interlacedFlood });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses, [interlacedFlood ? "interlaced" : 256, 256]);
    return res.result;
  };

  const result = await call(true);
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "unsupported PNG encoding: bitDepth=8 interlace=1 compression=0 filter=0");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.source.retrievedAt, source.retrievedAt);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: the real non-interlaced PNG tile judges
  // flood colored again -- only the interlace method broke it.
  const repaired = await call(false);
  assert.equal(repaired.isError, false);
  assert.deepEqual(JSON.parse(repaired.content[0].text), repaired.structuredContent);
  assert.deepEqual(repaired.structuredContent.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.equal(
    repaired.structuredContent.data.layers.find((l) => l.layer === "flood-l2").status,
    "colored",
  );
});

test("unknown-critical-chunk hazard tile stays partial-unknown in both representations (Q-05 slice 84)", async (t) => {
  // Success means: a flood tile carrying an unknown critical PNG
  // chunk is that layer's explicit unknown (error) from the real
  // core reader -- never read as its unchanged pixel bytes and
  // never colored/not-colored in either MCP representation --
  // while judged layers stay judged.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 200;
  const call = async (kind) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: { lat: 35.4657, lon: 139.6223 },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, { privateChunkFlood: kind });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses, [kind ? "unknown-" + kind : 256, 256]);
    return { result: res.result, tileResponses };
  };

  const critical = await call("critical");
  const { result } = critical;
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "unknown PNG critical chunk: VpAB");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.source.retrievedAt, source.retrievedAt);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: the intact PNG tile judges flood
  // colored again -- only the unknown critical chunk broke it.
  const repaired = await call();
  assert.equal(repaired.result.isError, false);
  assert.deepEqual(JSON.parse(repaired.result.content[0].text), repaired.result.structuredContent);
  assertPrivateChunkSuccess(repaired.result.structuredContent, false);
  const ancillary = await call("ancillary");
  assert.equal(ancillary.result.isError, false);
  assert.deepEqual(JSON.parse(ancillary.result.content[0].text), ancillary.result.structuredContent);
  assertPrivateChunkSuccess(ancillary.result.structuredContent, false);
  assertPrivateChunkControls(repaired.tileResponses, critical.tileResponses, ancillary.tileResponses);
});

test("bad-plte hazard tile stays partial-unknown in both representations (Q-05 slice 89)", async (t) => {
  // Success means: a flood tile carrying a malformed PLTE chunk is
  // that layer's explicit unknown (error) from the real core reader
  // -- never read as its unchanged pixel bytes and never
  // colored/not-colored in either MCP representation -- while judged
  // layers stay judged.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 240;
  const call = async (badPlte) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: { lat: 35.4657, lon: 139.6223 },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, { badPlteFlood: badPlte });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses, [badPlte ? "bad-plte" : 256, 256]);
    return { result: res.result, tileResponses };
  };

  const bad = await call(true);
  const { result } = bad;
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "invalid PNG PLTE length: 4");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.source.retrievedAt, source.retrievedAt);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: the intact PNG tile judges flood colored
  // again -- only the malformed PLTE chunk broke it, and the received
  // bytes differ only by that chunk.
  const repaired = await call(false);
  assert.equal(repaired.result.isError, false);
  assert.deepEqual(JSON.parse(repaired.result.content[0].text), repaired.result.structuredContent);
  assertPrivateChunkSuccess(repaired.result.structuredContent, false);
  assertBadPlteControls(repaired.tileResponses, bad.tileResponses);
});

test("every requested hazard tile bad-plte is a tool error (Q-05 slice 91)", async (t) => {
  // Success means: when every requested layer's tile carries a
  // malformed PLTE chunk, get_hazard is an explicit tool error from
  // the real core reader in both representations -- not
  // partial-unknown success and never an all-clear.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 250;
  const call = async (badPlte) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: {
          lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"],
        },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, {
              badPlteFlood: badPlte,
              badPlteTsunami: badPlte,
            });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard.slice(0, 2)
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses,
      [badPlte ? "bad-plte" : 256, badPlte ? "bad-plte" : 256]);
    return { result: res.result, tileResponses };
  };

  const bad = await call(true);
  const { result } = bad;
  assert.equal(result.isError, true);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: invalid PNG PLTE length: 4; tsunami: invalid PNG PLTE length: 4");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: intact PNG tiles judge both layers again
  // -- only the malformed PLTE chunks broke the success condition
  // above, and the received bytes differ only by those chunks.
  const repaired = await call(false);
  assert.equal(repaired.result.isError, false);
  assert.deepEqual(JSON.parse(repaired.result.content[0].text), repaired.result.structuredContent);
  assert.deepEqual(repaired.result.structuredContent.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repaired.result.structuredContent.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repaired.result.structuredContent.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
  assertBadPlteControls(repaired.tileResponses, bad.tileResponses);
});

test("bad-filter hazard tile stays partial-unknown in both representations (Q-05 slice 94)", async (t) => {
  // Success means: a flood tile whose final scanline carries an
  // undefined filter byte (5) is that layer's explicit unknown
  // (error) from the real core reader -- never judged from its
  // intact earlier rows and never colored/not-colored in either MCP
  // representation -- while judged layers stay judged.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 260;
  const call = async (badFilter) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: { lat: 35.4657, lon: 139.6223 },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, { badFilterFlood: badFilter });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses, [badFilter ? "bad-filter" : 256, 256]);
    return { result: res.result, tileResponses };
  };

  const bad = await call(true);
  const { result } = bad;
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "unsupported PNG scanline filter: 5");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.source.retrievedAt, source.retrievedAt);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: the intact PNG tile judges flood colored
  // again -- only the undefined final filter byte broke it, and the
  // inflated bytes differ only there.
  const repaired = await call(false);
  assert.equal(repaired.result.isError, false);
  assert.deepEqual(JSON.parse(repaired.result.content[0].text), repaired.result.structuredContent);
  assertPrivateChunkSuccess(repaired.result.structuredContent, false);
  assertBadFilterControls(repaired.tileResponses, bad.tileResponses);
});

test("bad-palette-index hazard tile stays partial-unknown in both representations (Q-05 slice 99)", async (t) => {
  // Success means: a one-entry palette flood tile whose final pixel
  // carries index 1 (no PLTE entry) is that layer's explicit unknown
  // (error) from the real core reader -- never judged from its
  // intact earlier pixels and never colored/not-colored in either
  // MCP representation -- while judged layers stay judged.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 270;
  const call = async (badPaletteIndex) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: { lat: 35.4657, lon: 139.6223 },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, badPaletteIndex
              ? { badPaletteIndexFlood: true }
              : { paletteFlood: true });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses, [badPaletteIndex ? "bad-palette-index" : "palette", 256]);
    return { result: res.result, tileResponses };
  };

  const bad = await call(true);
  const { result } = bad;
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "palette index 1 out of range");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.source.retrievedAt, source.retrievedAt);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: the intact one-entry palette tile judges
  // flood colored again -- only the final pixel's index broke it,
  // and the inflated bytes differ only there.
  const repaired = await call(false);
  assert.equal(repaired.result.isError, false);
  assert.deepEqual(JSON.parse(repaired.result.content[0].text), repaired.result.structuredContent);
  assertPrivateChunkSuccess(repaired.result.structuredContent, false);
  assertBadPaletteIndexControls(repaired.tileResponses, bad.tileResponses);
});

test("every requested hazard tile bad-palette-index is a tool error (Q-05 slice 101)", async (t) => {
  // Success means: when every requested layer's one-entry palette
  // tile carries a final-pixel index with no PLTE entry, get_hazard
  // is an explicit tool error from the real core reader in both
  // representations -- not partial-unknown success and never an
  // all-clear.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 280;
  const call = async (badPaletteIndex) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: {
          lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"],
        },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, badPaletteIndex
              ? { badPaletteIndexFlood: true, badPaletteIndexTsunami: true }
              : { paletteFlood: true, paletteTsunami: true });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard.slice(0, 2)
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses,
      [badPaletteIndex ? "bad-palette-index" : "palette",
       badPaletteIndex ? "bad-palette-index" : "palette"]);
    return { result: res.result, tileResponses };
  };

  const bad = await call(true);
  const { result } = bad;
  assert.equal(result.isError, true);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: palette index 1 out of range; tsunami: palette index 1 out of range");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: intact one-entry palette tiles judge
  // both layers again -- only the final-pixel indices broke the
  // success condition above, and the inflated bytes differ only
  // there.
  const repaired = await call(false);
  assert.equal(repaired.result.isError, false);
  assert.deepEqual(JSON.parse(repaired.result.content[0].text), repaired.result.structuredContent);
  assert.deepEqual(repaired.result.structuredContent.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repaired.result.structuredContent.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repaired.result.structuredContent.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
  assertBadPaletteIndexControls(repaired.tileResponses, bad.tileResponses);
});

test("every requested hazard tile bad-filter is a tool error (Q-05 slice 96)", async (t) => {
  // Success means: when every requested layer's tile carries an
  // undefined final scanline filter byte (5), get_hazard is an
  // explicit tool error from the real core reader in both
  // representations -- not partial-unknown success and never an
  // all-clear.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 270;
  const call = async (badFilter) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: {
          lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"],
        },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, {
              badFilterFlood: badFilter,
              badFilterTsunami: badFilter,
            });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard.slice(0, 2)
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses,
      [badFilter ? "bad-filter" : 256, badFilter ? "bad-filter" : 256]);
    return { result: res.result, tileResponses };
  };

  const bad = await call(true);
  const { result } = bad;
  assert.equal(result.isError, true);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: unsupported PNG scanline filter: 5; tsunami: unsupported PNG scanline filter: 5");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: intact PNG tiles judge both layers again
  // -- only the undefined final filter bytes broke the success
  // condition above, and the inflated bytes differ only there.
  const repaired = await call(false);
  assert.equal(repaired.result.isError, false);
  assert.deepEqual(JSON.parse(repaired.result.content[0].text), repaired.result.structuredContent);
  assert.deepEqual(repaired.result.structuredContent.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repaired.result.structuredContent.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repaired.result.structuredContent.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
  assertBadFilterControls(repaired.tileResponses, bad.tileResponses);
});

test("every requested hazard tile interlaced is a tool error (Q-05 slice 72)", async (t) => {
  // Success means: when every requested layer's tile is a valid
  // 256x256 but interlaced (Adam7) PNG, get_hazard is an explicit
  // tool error from the real core reader in both representations --
  // not partial-unknown success and never an all-clear.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 210;
  const call = async (interlaced) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: {
          lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"],
        },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, {
              interlacedFlood: interlaced,
              interlacedTsunami: interlaced,
            });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard.slice(0, 2)
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses,
      [interlaced ? "interlaced" : 256, interlaced ? "interlaced" : 256]);
    return res.result;
  };

  const result = await call(true);
  assert.equal(result.isError, true);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: unsupported PNG encoding: bitDepth=8 interlace=1 compression=0 filter=0; tsunami: unsupported PNG encoding: bitDepth=8 interlace=1 compression=0 filter=0");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: real non-interlaced PNG tiles judge both
  // layers again -- only the interlace method broke the success
  // condition above.
  const repaired = await call(false);
  assert.equal(repaired.isError, false);
  assert.deepEqual(JSON.parse(repaired.content[0].text), repaired.structuredContent);
  assert.deepEqual(repaired.structuredContent.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repaired.structuredContent.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repaired.structuredContent.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
});

test("every requested hazard tile unknown-critical-chunk is a tool error (Q-05 slice 86)", async (t) => {
  // Success means: when every requested layer's tile carries an
  // unknown critical PNG chunk, get_hazard is an explicit tool
  // error from the real core reader in both representations -- not
  // partial-unknown success and never an all-clear.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 210;
  const call = async (kind) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: {
          lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"],
        },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, {
              privateChunkFlood: kind,
              privateChunkTsunami: kind,
            });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard.slice(0, 2)
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses,
      [kind ? "unknown-" + kind : 256, kind ? "unknown-" + kind : 256]);
    return { result: res.result, tileResponses };
  };

  const critical = await call("critical");
  const { result } = critical;
  assert.equal(result.isError, true);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: unknown PNG critical chunk: VpAB; tsunami: unknown PNG critical chunk: VpAB");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Counterexample control: intact PNG tiles judge both layers
  // again -- only the unknown critical chunk broke the success
  // condition above.
  const repaired = await call();
  assert.equal(repaired.result.isError, false);
  assert.deepEqual(JSON.parse(repaired.result.content[0].text), repaired.result.structuredContent);
  assertPrivateChunkSuccess(repaired.result.structuredContent, true);
  const ancillary = await call("ancillary");
  assert.equal(ancillary.result.isError, false);
  assert.deepEqual(JSON.parse(ancillary.result.content[0].text), ancillary.result.structuredContent);
  assertPrivateChunkSuccess(ancillary.result.structuredContent, true);
  assertPrivateChunkControls(repaired.tileResponses, critical.tileResponses, ancillary.tileResponses);
});

test("palette hazard tile still judges colored in both representations (Q-05 slice 74)", async (t) => {
  // Success means: a flood tile re-encoded as a palette PNG (color
  // type 3, PLTE + tRNS) carrying the same pixel judges exactly as
  // the RGBA tile does from the real core reader -- colored, with
  // the same rgba, in both MCP representations -- while the no-tile
  // layer stays the only unknown.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 220;
  const call = async (paletteFlood) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: { lat: 35.4657, lon: 139.6223 },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, { paletteFlood });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses, [paletteFlood ? "palette" : 256, 256]);
    return res.result;
  };

  const result = await call(true);
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.deepEqual([...out.data.summary.judgedLayers].sort(), ["flood-l2", "tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "colored");
  assert.deepEqual(byLayer["flood-l2"].rgba, { r: 255, g: 0, b: 0, a: 200 });
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.source.retrievedAt, source.retrievedAt);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Equivalence control: the RGBA tile with the same pixel judges
  // identically -- only the encoding differed above.
  const rgba = await call(false);
  assert.equal(rgba.isError, false);
  assert.deepEqual(JSON.parse(rgba.content[0].text), rgba.structuredContent);
  assert.deepEqual(rgba.structuredContent.data.summary.unknownLayers, ["storm-surge-l2"]);
  const rgbaFlood = rgba.structuredContent.data.layers.find((l) => l.layer === "flood-l2");
  assert.equal(rgbaFlood.status, "colored");
  assert.deepEqual(rgbaFlood.rgba, byLayer["flood-l2"].rgba);
});

test("every requested hazard tile palette still judges both (Q-05 slice 76)", async (t) => {
  // Success means: when every requested layer's tile is a palette
  // PNG carrying the same pixel as the RGBA tile (flood colored,
  // tsunami fully transparent via tRNS alpha 0), get_hazard judges
  // both layers exactly as with RGBA tiles from the real core
  // reader -- no unknown layers, no tool error -- in both MCP
  // representations.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 230;
  const call = async (palette) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: {
          lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"],
        },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, {
              paletteFlood: palette,
              paletteTsunami: palette,
            });
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard.slice(0, 2)
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses,
      [palette ? "palette" : 256, palette ? "palette" : 256]);
    return res.result;
  };

  const result = await call(true);
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, false);
  assert.deepEqual(out.data.summary.unknownLayers, []);
  assert.deepEqual([...out.data.summary.judgedLayers].sort(), ["flood-l2", "tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "colored");
  assert.deepEqual(byLayer["flood-l2"].rgba, { r: 255, g: 0, b: 0, a: 200 });
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.deepEqual(byLayer.tsunami.rgba, { r: 0, g: 0, b: 0, a: 0 });
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.source.retrievedAt, source.retrievedAt);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  // Equivalence control: RGBA tiles with the same pixels judge
  // identically -- only the encoding differed above.
  const rgba = await call(false);
  assert.equal(rgba.isError, false);
  assert.deepEqual(JSON.parse(rgba.content[0].text), rgba.structuredContent);
  assert.deepEqual(rgba.structuredContent.data.summary.unknownLayers, []);
  assert.deepEqual(
    Object.fromEntries(rgba.structuredContent.data.layers.map((l) => [l.layer, [l.status, l.rgba]])),
    Object.fromEntries(out.data.layers.map((l) => [l.layer, [l.status, l.rgba]])),
  );
});

for (const { scoped, modes, slice } of [
  { scoped: false, modes: ["low-match", "flood-high-match"], slice: 79 },
  { scoped: true, modes: ["low-match", "high-match", "high-mismatch"], slice: 81 },
]) {
  test(`synthetic tRNS keys distinguish judged and unknown in both representations (Q-05 slice ${slice})`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
    let id = 240;
    let baseline;
    for (const mode of modes) {
      const requests = [];
      const tileResponses = [];
      const receiptTypes = mode === "flood-high-match"
        ? ["trns-high-match", "trns-low-match"] : ["trns-" + mode, "trns-" + mode];
      const opaque = mode === "high-mismatch";
      const res = JSON.parse(await encodeStdioReply(
        JSON.stringify(req(id++, "tools/call", {
          name: "get_hazard",
          arguments: { lat: 35.4657, lon: 139.6223, ...(scoped ? { layers: ["flood-l2", "tsunami"] } : {}) },
        })),
        (msg) => handleMessage(msg, {
          ...deps,
          getHazardAt: (options) => getHazardAt({
            ...options,
            tileCache: false,
            fetchFn: async (url, init) => {
              requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
              const response = hazardTileMockResponse(url, { trnsMode: mode });
              const receipt = await hazardTileReceipt(url, response);
              if (receipt) tileResponses.push(receipt);
              return response;
            },
          }),
        }),
      ));
      assert.deepEqual(requests, downstreamOutageUrls.hazard.slice(0, scoped ? 2 : 3)
        .map((url) => ({ url, method: "GET", redirect: "error" })));
      assertHazardTileReceipts(tileResponses, receiptTypes);
      baseline ??= tileResponses;
      assertTrnsTileControls(baseline, tileResponses);
      assert.equal(res.result.isError, false);
      const out = res.result.structuredContent;
      assert.deepEqual(JSON.parse(res.result.content[0].text), out);
      assert.equal(out.ok, true);
      assert.equal(out.data.summary.partialUnknown, !scoped);
      assert.deepEqual(out.data.summary.unknownLayers, scoped ? [] : ["storm-surge-l2"]);
      assert.deepEqual(out.data.summary.judgedLayers, ["flood-l2", "tsunami"]);
      const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
      for (const layer of ["flood-l2", "tsunami"]) {
        assert.equal(byLayer[layer].status, opaque ? "colored" : "not-colored");
        assert.deepEqual(byLayer[layer].rgba, { r: 120, g: 90, b: 60, a: opaque ? 255 : 0 });
      }
      if (!scoped) {
        assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
        assert.equal(Object.hasOwn(byLayer["storm-surge-l2"], "rgba"), false);
      }
      assert.match(out.data.disclaimer, /安全を意味しません/);
      assert.match(out.source.name, /ハザードマップポータルサイト/);
      assert.equal(out.source.retrievedAt, source.retrievedAt);
      assert.match(out.disclaimer, /公式の緊急速報/);
    }
  });
}

for (const sample of heatAlertArchiveCases) {
  test("get_heat_alert_archive keeps historical flags and times in both representations for " + sample.hour + " JST (Q-05 slice 28)", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(archiveRetrievedAt) });
    const requests = [];
    const archive = syntheticHeatAlertArchive(sample);
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(73, "tools/call", {
        name: "get_heat_alert_archive",
        arguments: { date: sample.date, hour: sample.hour },
      })),
      msg => handleMessage(msg, {
        ...deps,
        fetchHeatAlertArchive: options => fetchHeatAlertArchive({
          ...options,
          fetchFn: async (url, init) => {
            requests.push([String(url), init.method, init.redirect]);
            return new Response(archive);
          },
        }),
      }),
    ));
    assert.deepEqual(requests, [[sample.url, "GET", "error"]]);
    assert.equal(res.result.isError, false);
    const out = res.result.structuredContent;
    assert.deepEqual(JSON.parse(res.result.content[0].text), out);
    assertHistoricalHeatAlertSnapshot(out, sample);
    assert.ok(out.disclaimer.includes("公式の緊急速報"));
    const listed = await handleMessage(req(74, "tools/list"), deps);
    const schema = listed.result.tools.find(tool => tool.name === "get_heat_alert_archive").outputSchema;
    assert.equal(matchesOutputSchema(schema, out), true);
  });
}

test("final IDAT padding preserves MCP classification in both representations (Q-05 slice 104)", async (t) => {
  // Exercise the actual core reader through stdio. Only the independent
  // storm-surge 404 remains unknown in both serializations.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 290;
  const call = async (idatTrailing) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: { lat: 35.4657, lon: 139.6223 },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, idatTrailing
              ? { idatTrailingFlood: true }
              : {});
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses, [idatTrailing ? "idat-trailing" : 256, 256]);
    return { result: res.result, tileResponses };
  };

  const padded = await call(true);
  const { result } = padded;
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assertPrivateChunkSuccess(out, false);
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.source.retrievedAt, source.retrievedAt);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  const control = await call(false);
  assert.deepEqual(result, control.result);
  assertIdatTrailingControls(control.tileResponses, padded.tileResponses);
});

test("final IDAT padding on every requested tile preserves MCP success (Q-05 slice 106)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(source.retrievedAt) });
  let id = 300;
  const call = async (idatTrailing) => {
    const requests = [];
    const tileResponses = [];
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: {
          lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"],
        },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: false,
          fetchFn: async (url, init) => {
            requests.push({ url: String(url), method: init?.method ?? "GET", redirect: init?.redirect });
            const response = hazardTileMockResponse(url, idatTrailing
              ? { idatTrailingFlood: true, idatTrailingTsunami: true }
              : {});
            const receipt = await hazardTileReceipt(url, response);
            if (receipt) tileResponses.push(receipt);
            return response;
          },
        }),
      }),
    ));
    assert.deepEqual(requests, downstreamOutageUrls.hazard.slice(0, 2)
      .map((url) => ({ url, method: "GET", redirect: "error" })));
    assertHazardTileReceipts(tileResponses,
      [idatTrailing ? "idat-trailing" : 256,
       idatTrailing ? "idat-trailing" : 256]);
    return { result: res.result, tileResponses };
  };

  const padded = await call(true);
  const { result } = padded;
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), out);
  assertPrivateChunkSuccess(out, true);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.ok(out.disclaimer.includes("公式の緊急速報"));

  const control = await call(false);
  assert.deepEqual(result, control.result);
  assertIdatTrailingControls(control.tileResponses, padded.tileResponses);
});

test("get_hazard tile freshness: cache hit keeps fetch time, TTL refetch failure is not stale success (Q-05 R1)", async (t) => {
  // Success means: in one MCP process sharing one tile cache, the
  // first call fetches (tileFromCache: false, tileFetchedAt = fetch
  // instant), a hit before TTL does not refetch and keeps the
  // original tileFetchedAt / source.retrievedAt in both
  // representations, and at TTL expiry a failing refetch is an
  // explicit tool error -- the stale judgment is never returned as
  // a fresh success. Counterexample: a hit restamped to call time,
  // or the expired entry replayed after the outage, breaks exactly
  // that condition.
  const t0 = Date.parse(source.retrievedAt);
  let now = t0;
  t.mock.timers.enable({ apis: ["Date"], now: t0 });
  const cache = new HazardTileCache({ ttlMs: 60_000, now: () => now });
  let fetches = 0;
  let outage = false;
  let id = 200;
  const call = async () => {
    const res = JSON.parse(await encodeStdioReply(
      JSON.stringify(req(id++, "tools/call", {
        name: "get_hazard",
        arguments: {
          lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"],
        },
      })),
      (msg) => handleMessage(msg, {
        ...deps,
        getHazardAt: (options) => getHazardAt({
          ...options,
          tileCache: cache,
          fetchFn: async (url, init) => {
            assert.equal(init.redirect, "error");
            fetches++;
            if (outage) return new Response("err", { status: 503 });
            return hazardTileMockResponse(url);
          },
        }),
      }),
    ));
    assert.deepEqual(
      JSON.parse(res.result.content[0].text),
      res.result.structuredContent,
    );
    return res.result;
  };

  const first = await call();
  assert.equal(first.isError, false);
  assert.equal(fetches, 2);
  for (const layer of first.structuredContent.data.layers) {
    assert.equal(layer.tileFromCache, false, layer.layer);
    assert.equal(layer.tileFetchedAt, source.retrievedAt, layer.layer);
  }
  assert.equal(first.structuredContent.source.retrievedAt, source.retrievedAt);

  now = t0 + 30_000;
  t.mock.timers.setTime(now);
  const hit = await call();
  assert.equal(hit.isError, false);
  assert.equal(fetches, 2);
  for (const layer of hit.structuredContent.data.layers) {
    assert.equal(layer.tileFromCache, true, layer.layer);
    assert.equal(layer.tileFetchedAt, source.retrievedAt, layer.layer);
  }
  assert.equal(hit.structuredContent.source.retrievedAt, source.retrievedAt);
  assert.deepEqual(
    Object.fromEntries(hit.structuredContent.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" },
  );

  now = t0 + 60_000;
  t.mock.timers.setTime(now);
  outage = true;
  const expired = await call();
  assert.equal(fetches, 4);
  assert.equal(expired.isError, true);
  const out = expired.structuredContent;
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.match(out.error.message, /^all hazard layers failed: /);
  assert.ok(!expired.content[0].text.includes("colored"));
});
