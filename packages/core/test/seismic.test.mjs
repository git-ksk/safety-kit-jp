import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getSeismicHazard } from "../dist/index.js";
// Internal helpers, not part of the public API (see public-api.test.mjs).
import {
  JSHIS_PSHM_API_BASE,
  SEISMIC_INTENSITY_BANDS,
  parseSeismicHazardResponse,
} from "../dist/seismic.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFileSync(join(here, "fixtures", name), "utf8");

// Fixtures: response SHAPE verified against the live J-SHIS API
// 2026-12-09 (Y2024/AVR/TTL_MTTL, Yokohama + offshore NOT_FOUND),
// but probability values are synthetic round numbers — J-SHIS data
// itself must not be bundled or redistributed, including in tests.
// No live network in tests.

const EXPECTED = { version: "Y2024", case: "AVR", eqcode: "TTL_MTTL" };
const SOURCE_URL = `${JSHIS_PSHM_API_BASE}/Y2024/AVR/TTL_MTTL/meshinfo.geojson`;
const parse = (json, httpStatus = 200) =>
  parseSeismicHazardResponse(
    json,
    35.4657,
    139.6223,
    EXPECTED,
    SOURCE_URL,
    httpStatus,
  );

test("parseSeismicHazardResponse returns 4 bands as fraction + percent with attribution", () => {
  const res = parse(fixture("seismic.json"));
  assert.equal(res.ok, true);
  assert.equal(res.data.lat, 35.4657);
  assert.equal(res.data.lon, 139.6223);
  assert.equal(res.data.meshcode, "5339145944");
  assert.equal(res.data.version, "Y2024");
  assert.equal(res.data.case, "AVR");
  assert.equal(res.data.eqcode, "TTL_MTTL");
  assert.equal(res.data.eqcodeLabelJa, "全ての地震");
  assert.equal(res.data.meshSizeMeters, 250);
  assert.deepEqual(
    res.data.probabilities.map((p) => [p.attr, p.labelJa, p.fraction, p.percent]),
    [
      ["T30_I45_PS", "震度5弱以上", 0.9, 90],
      ["T30_I50_PS", "震度5強以上", 0.8, 80],
      ["T30_I55_PS", "震度6弱以上", 0.5, 50],
      ["T30_I60_PS", "震度6強以上", 0.1, 10],
    ],
  );
  assert.deepEqual(
    SEISMIC_INTENSITY_BANDS.map((b) => b.attr),
    res.data.probabilities.map((p) => p.attr),
  );
  assert.match(res.data.disclaimer, /250mメッシュの代表値/);
  assert.match(res.data.disclaimer, /安全を意味しません/);
  assert.match(res.source.name, /防災科学技術研究所 J-SHIS/);
  assert.equal(res.source.url, SOURCE_URL);
  assert.ok(res.source.retrievedAt);
});

test("NOT_FOUND error body is explicit not-found, never 0%", () => {
  const res = parse(fixture("seismic-not-found.json"), 404);
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "not-found");
  assert.match(res.error.message, /unknown, not 0%/);
  assert.equal(res.data, undefined);
});

test("empty or missing features is explicit not-found, never 0%", () => {
  const variants = [
    fixture("seismic-empty.json"),
    JSON.stringify({ type: "FeatureCollection", status: "Success" }),
    JSON.stringify({
      type: "FeatureCollection",
      status: "Success",
      features: [{ geometry: { coordinates: [[]] } }], // no properties
      metaData: EXPECTED,
    }),
  ];
  for (const json of variants) {
    const res = parse(json);
    assert.equal(res.ok, false, json);
    assert.equal(res.error.kind, "not-found", json);
    assert.match(res.error.message, /not 0%/);
    assert.equal(res.data, undefined);
  }
});

test("other Error bodies are http errors carrying the upstream code", () => {
  const res = parse(
    JSON.stringify({
      type: "FeatureCollection",
      status: "Error",
      error: { code: "INVALID_REQUEST", message: "Option [ attr ] is invalid" },
      features: [{ geometry: { coordinates: [[]] } }],
    }),
    400,
  );
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "http");
  assert.match(res.error.message, /INVALID_REQUEST/);
  const unavailable = parse("Service Unavailable", 503);
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.kind, "http");
  assert.match(unavailable.error.message, /503/);
});

test("parseSeismicHazardResponse fails closed on malformed or mismatched payloads", () => {
  const good = JSON.parse(fixture("seismic.json"));
  const mutate = (fn) => {
    const doc = JSON.parse(JSON.stringify(good));
    fn(doc);
    return JSON.stringify(doc);
  };
  const bad = [
    "not json",
    "[]",
    "{}",
    mutate((d) => { d.status = "success"; }), // status is case-sensitive
    mutate((d) => { delete d.features[0].properties.meshcode; }),
    mutate((d) => { delete d.metaData; }),
    mutate((d) => { d.metaData.version = "Y2023"; }), // wrong edition
    mutate((d) => { d.metaData.case = "MAX"; }), // wrong case
    mutate((d) => { d.metaData.eqcode = "LND_MTTL"; }), // wrong eqcode
    mutate((d) => { d.metaData.meshcode = "0000000000"; }),
    mutate((d) => { delete d.features[0].properties.T30_I60_PS; }),
    mutate((d) => { d.features[0].properties.T30_I45_PS = "1.5"; }), // > 1
    mutate((d) => { d.features[0].properties.T30_I45_PS = "-0.1"; }),
    mutate((d) => { d.features[0].properties.T30_I45_PS = "abc"; }),
    mutate((d) => { d.features[0].properties.T30_I45_PS = ""; }),
    mutate((d) => { d.features[0].properties.T30_I45_PS = null; }),
    // Probability must not increase with intensity.
    mutate((d) => { d.features[0].properties.T30_I60_PS = "0.600000"; }),
  ];
  for (const json of bad) {
    const res = parse(json);
    assert.equal(res.ok, false, json);
    assert.equal(res.error.kind, "parse", json);
    assert.equal(res.data, undefined);
  }
});

test("Q-01 slice 80: envelope must prove the requested mesh and CRS", () => {
  const good = JSON.parse(fixture("seismic.json"));
  const mutate = (fn) => {
    const doc = JSON.parse(JSON.stringify(good));
    fn(doc);
    return JSON.stringify(doc);
  };
  const bad = [
    mutate((d) => { d.type = "Feature"; }),
    mutate((d) => { delete d.crs; }),
    mutate((d) => { d.crs.properties.name = "urn:ogc:def:crs:EPSG:4301"; }),
    mutate((d) => { d.features[0].type = "feature"; }),
    mutate((d) => { d.features[0].geometry.type = "Point"; }),
    // Another mesh's polygon (shifted east): probabilities are not ours.
    mutate((d) => {
      d.features[0].geometry.coordinates[0] =
        d.features[0].geometry.coordinates[0].map(([x, y]) => [x + 0.01, y]);
    }),
    // Open ring / wrong extent.
    mutate((d) => { d.features[0].geometry.coordinates[0].pop(); }),
    mutate((d) => { d.features[0].properties.meshcode = "533914594"; }),
    mutate((d) => { d.features[0].properties.meshcode = "5339145945"; d.metaData.meshcode = "5339145945"; }),
    mutate((d) => { delete d.metaData.meshcode; }),
    // Probability wire form is a "%.6f" string only.
    mutate((d) => { d.features[0].properties.T30_I45_PS = 0.9; }),
    mutate((d) => { d.features[0].properties.T30_I45_PS = "0.9"; }),
    mutate((d) => { d.features[0].properties.T30_I45_PS = " 0.900000"; }),
    mutate((d) => { d.features[0].properties.T30_I45_PS = "9.000000e-1"; }),
    mutate((d) => { d.features[0].properties.T30_I45_PS = "1.000001"; }),
  ];
  for (const json of bad) {
    const res = parse(json);
    assert.equal(res.ok, false, json);
    assert.equal(res.error.kind, "parse", json);
  }
  // Official exceptions still pass: old-datum "N" meshcode suffix,
  // exact 0 / 1 probabilities, unknown extra attributes, and a
  // boundary point on the mesh edge (rounding slack).
  const nSuffix = JSON.parse(JSON.stringify(good));
  nSuffix.features[0].properties.meshcode = "5339145944N";
  nSuffix.metaData.meshcode = "5339145944N";
  assert.equal(parse(JSON.stringify(nSuffix)).ok, true);
  const extremes = JSON.parse(JSON.stringify(good));
  extremes.features[0].properties.T30_I45_PS = "1.000000";
  extremes.features[0].properties.T30_I60_PS = "0.000000";
  extremes.features[0].properties.EXTRA_ATTR = "anything";
  assert.equal(parse(JSON.stringify(extremes)).ok, true);
  const boundary = parseSeismicHazardResponse(
    fixture("seismic.json"), 35.46458, 139.625, EXPECTED, SOURCE_URL,
  );
  assert.equal(boundary.ok, true);
});

test("multiple features for a point query fail closed, never first-wins", () => {
  const good = JSON.parse(fixture("seismic.json"));
  // The single-feature response still parses as before.
  assert.equal(parse(JSON.stringify(good)).ok, true);
  // A second feature (another mesh, lower probabilities) must not be
  // silently dropped in favor of the first, nor vice versa.
  const other = JSON.parse(JSON.stringify(good.features[0]));
  other.properties.meshcode = "5339145945";
  other.properties.T30_I45_PS = "0.100000";
  for (const features of [
    [good.features[0], other],
    [other, good.features[0]],
    [good.features[0], good.features[0]],
  ]) {
    const doc = { ...good, features };
    const res = parse(JSON.stringify(doc));
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "parse");
    assert.match(res.error.message, /refusing to guess which mesh/);
    assert.equal(res.data, undefined);
  }
});

test("getSeismicHazard builds the official URL in one request and returns attribution", async () => {
  let calls = 0;
  let seenUrl;
  let seenInit;
  const res = await getSeismicHazard(
    { lat: 35.4657, lon: 139.6223 },
    {
      fetchFn: async (url, init) => {
        calls++;
        seenUrl = url;
        seenInit = init;
        return new Response(fixture("seismic.json"), { status: 200 });
      },
    },
  );
  assert.equal(calls, 1);
  // position is {lon},{lat}; no attr (single-attribute only upstream,
  // omitting it returns all attributes in one request).
  assert.equal(
    seenUrl,
    `${SOURCE_URL}?position=139.6223,35.4657&epsg=4326`,
  );
  assert.match(seenInit.headers["user-agent"], /safety-kit-jp/);
  assert.equal(res.ok, true);
  assert.equal(res.data.probabilities[3].percent, 10);
  // Source URL must not echo the queried coordinate back.
  assert.equal(res.source.url, SOURCE_URL);
  assert.ok(!res.source.url.includes("139.6223"));
});

test("getSeismicHazard honors case/version options in the URL", async () => {
  let seenUrl;
  const doc = JSON.parse(fixture("seismic.json"));
  doc.metaData.case = "MAX";
  const res = await getSeismicHazard(
    { lat: 35.4657, lon: 139.6223 },
    {
      case: "MAX",
      fetchFn: async (url) => {
        seenUrl = url;
        return new Response(JSON.stringify(doc), { status: 200 });
      },
    },
  );
  assert.match(seenUrl, /\/Y2024\/MAX\/TTL_MTTL\/meshinfo\.geojson\?/);
  assert.equal(res.ok, true);
  assert.equal(res.data.case, "MAX");
});

test("getSeismicHazard validates input without fetching", async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return new Response(fixture("seismic.json"));
  };
  const badCalls = [
    [{ lat: 19.9, lon: 139 }, {}], // below J-SHIS lat range
    [{ lat: 47.1, lon: 139 }, {}],
    [{ lat: 35, lon: 121.9 }, {}], // below J-SHIS lon range
    [{ lat: 35, lon: 154.1 }, {}],
    [{ lat: NaN, lon: 139 }, {}],
    [{ lat: 35, lon: Infinity }, {}],
    [{ lat: "35.4657", lon: 139.6223 }, {}],
    [{}, {}],
    [undefined, {}],
    [{ lat: 35.4657, lon: 139.6223 }, { case: "MIN" }],
    [{ lat: 35.4657, lon: 139.6223 }, { version: "Y2025" }],
    [{ lat: 35.4657, lon: 139.6223 }, { eqcode: "ttl_mttl" }],
    [{ lat: 35.4657, lon: 139.6223 }, { eqcode: "../TTL_MTTL" }],
    [{ lat: 35.4657, lon: 139.6223 }, { timeoutMs: 0 }],
    // Q-01 slice 77: null is not "omitted" for version/case/eqcode;
    // it must not silently fall back to the defaults.
    [{ lat: 35.4657, lon: 139.6223 }, { version: null }],
    [{ lat: 35.4657, lon: 139.6223 }, { case: null }],
    [{ lat: 35.4657, lon: 139.6223 }, { eqcode: null }],
    [{ lat: 35.4657, lon: 139.6223 }, { version: Symbol("invalid") }],
    [{ lat: 35.4657, lon: 139.6223 }, { case: { toString: null } }],
    [{ lat: 35.4657, lon: 139.6223 }, { eqcode: { toString: null } }],
  ];
  for (const [point, options] of badCalls) {
    const res = await getSeismicHazard(point, { ...options, fetchFn });
    assert.equal(res.ok, false, JSON.stringify([point, options]));
    assert.equal(res.error.kind, "invalid-input", JSON.stringify([point, options]));
  }
  assert.equal(calls, 0);
});

test("getSeismicHazard fails closed on network, HTTP, and no-data responses", async () => {
  const net = await getSeismicHazard(
    { lat: 35.4657, lon: 139.6223 },
    {
      fetchFn: async () => {
        throw new Error("offline");
      },
    },
  );
  assert.equal(net.ok, false);
  assert.equal(net.error.kind, "network");
  const http = await getSeismicHazard(
    { lat: 35.4657, lon: 139.6223 },
    { fetchFn: async () => new Response("nope", { status: 503 }) },
  );
  assert.equal(http.ok, false);
  assert.equal(http.error.kind, "http");
  // Offshore point inside the position range: 404 NOT_FOUND body.
  const sea = await getSeismicHazard(
    { lat: 30.0, lon: 145.0 },
    {
      fetchFn: async () =>
        new Response(fixture("seismic-not-found.json"), { status: 404 }),
    },
  );
  assert.equal(sea.ok, false);
  assert.equal(sea.error.kind, "not-found");
  assert.match(sea.error.message, /not 0%/);
});

test("getSeismicHazard rejects a non-function fetchFn as invalid-input", async () => {
  for (const fetchFn of ["fetch", 42, null, {}]) {
    const res = await getSeismicHazard({ lat: 35.4657, lon: 139.6223 }, { fetchFn });
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "invalid-input");
    assert.match(res.error.message, /fetchFn must be a function/);
  }
});
