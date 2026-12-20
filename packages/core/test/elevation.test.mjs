import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getElevation } from "../dist/index.js";
// Internal helpers, not part of the public API (see public-api.test.mjs).
import {
  ELEVATION_HSRC_KNOWN,
  GSI_ELEVATION_URL,
  parseElevationResponse,
} from "../dist/elevation.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFileSync(join(here, "fixtures", name), "utf8");

// Fixtures: shape of real GSI elevation API responses verified
// 2026-12-09 (横浜駅付近 3.6m / 1m（レーザ）, 東京湾の海上は
// "-----" / "-----"). No live network in tests.

test("parseElevationResponse returns elevation, hsrc, and GSI attribution", () => {
  const res = parseElevationResponse(
    fixture("elevation.json"),
    35.4657,
    139.6223,
    GSI_ELEVATION_URL,
  );
  assert.equal(res.ok, true);
  assert.equal(res.data.lat, 35.4657);
  assert.equal(res.data.lon, 139.6223);
  assert.equal(res.data.elevationMeters, 3.6);
  assert.equal(res.data.hsrc, "1m（レーザ）");
  assert.ok(ELEVATION_HSRC_KNOWN.includes(res.data.hsrc));
  assert.match(res.source.name, /国土地理院/);
  assert.equal(res.source.url, GSI_ELEVATION_URL);
  assert.ok(res.source.retrievedAt);
});

test('parseElevationResponse: "-----" is explicit not-found, never 0m', () => {
  const res = parseElevationResponse(
    fixture("elevation-no-data.json"),
    35.4,
    139.8,
    GSI_ELEVATION_URL,
  );
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "not-found");
  assert.equal(res.error.message, 'no elevation data: GSI returned "-----" (sea or outside coverage); elevation is unknown, not 0m');
  assert.equal(res.data, undefined);
});

test("parseElevationResponse fails closed on malformed or inconsistent payloads", () => {
  const bad = [
    "not json",
    "[]",
    "{}",
    '{"elevation":"3.6","hsrc":"1m（レーザ）"}', // string elevation is not coerced
    '{"elevation":null,"hsrc":"1m（レーザ）"}',
    '{"elevation":3.6}', // hsrc missing: provenance unknown
    '{"elevation":3.6,"hsrc":""}',
    '{"elevation":"-----","hsrc":"1m（レーザ）"}', // inconsistent halves
    '{"elevation":3.6,"hsrc":"-----"}',
  ];
  for (const json of bad) {
    const res = parseElevationResponse(json, 35.4657, 139.6223, GSI_ELEVATION_URL);
    assert.equal(res.ok, false, json);
    assert.equal(res.error.kind, "parse", json);
  }
});

test("parseElevationResponse preserves negative elevation and unknown hsrc as-is", () => {
  const res = parseElevationResponse(
    '{"elevation":-2.5,"hsrc":"将来の新区分"}',
    35.7,
    139.8,
    GSI_ELEVATION_URL,
  );
  assert.equal(res.ok, true);
  assert.equal(res.data.elevationMeters, -2.5);
  assert.equal(res.data.hsrc, "将来の新区分");
});

test("parseElevationResponse rejects control characters in hsrc", () => {
  // hsrc is printed by the CLI; terminal controls in a provenance
  // label fail closed instead of reaching the terminal.
  for (const hsrc of ["1m\u001b[2K（レーザ）", "1m\n（レーザ）", "1m\u007f"]) {
    const res = parseElevationResponse(
      JSON.stringify({ elevation: 3.6, hsrc }),
      35.4657,
      139.6223,
      GSI_ELEVATION_URL,
    );
    assert.equal(res.ok, false, JSON.stringify(hsrc));
    assert.equal(res.error.kind, "parse");
    assert.equal(res.error.message, "GSI elevation response hsrc contained control characters");
  }
  // Surrounding whitespace is still trimmed and an unknown future
  // label still passes through, as before.
  const res = parseElevationResponse(
    '{"elevation":3.6,"hsrc":"  将来の新区分  "}',
    35.4657,
    139.6223,
    GSI_ELEVATION_URL,
  );
  assert.equal(res.ok, true);
  assert.equal(res.data.hsrc, "将来の新区分");
});

test("getElevation builds the official URL and returns source attribution", async () => {
  let seenUrl;
  let seenInit;
  const res = await getElevation(
    { lat: 35.4657, lon: 139.6223 },
    {
      fetchFn: async (url, init) => {
        seenUrl = url;
        seenInit = init;
        return new Response(fixture("elevation.json"), { status: 200 });
      },
    },
  );
  assert.equal(
    seenUrl,
    `${GSI_ELEVATION_URL}?lon=139.6223&lat=35.4657&outtype=JSON`,
  );
  assert.match(seenInit.headers["user-agent"], /safety-kit-jp/);
  assert.equal(res.ok, true);
  assert.equal(res.data.elevationMeters, 3.6);
  // Source URL must not echo the queried coordinate back.
  assert.equal(res.source.url, GSI_ELEVATION_URL);
});

test("getElevation validates input without fetching", async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return new Response(fixture("elevation.json"));
  };
  const badPoints = [
    { lat: 91, lon: 139 },
    { lat: -91, lon: 139 },
    { lat: 35, lon: 181 },
    { lat: 35, lon: -181 },
    { lat: NaN, lon: 139 },
    { lat: 35, lon: Infinity },
    { lat: "35.4657", lon: 139.6223 },
    {},
    undefined,
  ];
  for (const point of badPoints) {
    const res = await getElevation(point, { fetchFn });
    assert.equal(res.ok, false, JSON.stringify(point));
    assert.equal(res.error.kind, "invalid-input", JSON.stringify(point));
  }
  const badTimeout = await getElevation(
    { lat: 35.4657, lon: 139.6223 },
    { fetchFn, timeoutMs: 0 },
  );
  assert.equal(badTimeout.ok, false);
  assert.equal(badTimeout.error.kind, "invalid-input");
  assert.equal(calls, 0);
});

test("getElevation fails closed on network, HTTP, and no-data responses", async () => {
  const net = await getElevation(
    { lat: 35.4657, lon: 139.6223 },
    {
      fetchFn: async () => {
        throw new Error("offline");
      },
    },
  );
  assert.equal(net.ok, false);
  assert.equal(net.error.kind, "network");
  const http = await getElevation(
    { lat: 35.4657, lon: 139.6223 },
    { fetchFn: async () => new Response("nope", { status: 503 }) },
  );
  assert.equal(http.ok, false);
  assert.equal(http.error.kind, "http");
  const sea = await getElevation(
    { lat: 35.4, lon: 139.8 },
    {
      fetchFn: async () =>
        new Response(fixture("elevation-no-data.json"), { status: 200 }),
    },
  );
  assert.equal(sea.ok, false);
  assert.equal(sea.error.kind, "not-found");
});

test("getElevation rejects a non-function fetchFn as invalid-input", async () => {
  for (const fetchFn of ["fetch", 42, null, {}]) {
    const res = await getElevation({ lat: 35.4657, lon: 139.6223 }, { fetchFn });
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "invalid-input");
    assert.match(res.error.message, /fetchFn must be a function/);
  }
});

test("a padded GSI no-data label is never returned as a valid source", () => {
  const result = parseElevationResponse(
    '{"elevation":0,"hsrc":"  -----  "}', 35.4657, 139.6223, GSI_ELEVATION_URL,
  );
  assert.equal(result.ok, false);
  assert.equal(result.error.kind, "parse");
});

test("Q-01 slice 82: implausible elevation and spoofed hsrc fail closed", () => {
  const parse = (doc) => parseElevationResponse(
    JSON.stringify(doc), 35.4657, 139.6223, GSI_ELEVATION_URL);
  for (const doc of [
    { elevation: 99999, hsrc: "1m（レーザ）" },
    { elevation: -99999.9, hsrc: "1m（レーザ）" },
    { elevation: 3.6, hsrc: "1m\u202e（レーザ）" },
    { elevation: 3.6, hsrc: "1m\u061c（レーザ）" },
    { elevation: 3.6, hsrc: "1m\u2060（レーザ）" },
    { elevation: 3.6, hsrc: "1m\u206a（レーザ）" },
    { elevation: 3.6, hsrc: "1m\ufff9（レーザ）" },
    { elevation: 3.6, hsrc: "1m\u{E0041}（レーザ）" },
    { elevation: 3.6, hsrc: "1m\u3164（レーザ）" },
    { elevation: 3.6, hsrc: "1m\u{1D173}（レーザ）" },
    { elevation: 3.6, hsrc: "1m\u{13430}（レーザ）" },
    { elevation: 3.6, hsrc: "1m\u{E01F0}（レーザ）" },
    { elevation: 3.6, hsrc: "1m\u{10FFFF}（レーザ）" },
    { elevation: 3.6, hsrc: "1m\u2029（レーザ）" },
    { elevation: 3.6, hsrc: "1m\ufffc（レーザ）" },
    { elevation: 3.6, hsrc: "1m\ud800（レーザ）" },
    { elevation: 3.6, hsrc: "1m\udc00（レーザ）" },
    { elevation: 3.6, hsrc: "x".repeat(65) },
  ]) {
    const res = parse(doc);
    assert.equal(res.ok, false, JSON.stringify(doc));
    assert.equal(res.error.kind, "parse");
  }
  // Real extremes still pass: below-sea-level land and Mt. Fuji.
  assert.equal(parse({ elevation: -4, hsrc: "5m（レーザ）" }).ok, true);
  assert.equal(parse({ elevation: 3776, hsrc: "10m" }).ok, true);
  assert.equal(parse({ elevation: 0, hsrc: "1m（レーザ）" }).ok, true);
  // A valid astral character is not a lone surrogate.
  assert.equal(parse({ elevation: 3.6, hsrc: "1m\u{20BB7}（レーザ）" }).ok, true);
});

test("getElevation errors never carry the exact coordinates", async () => {
  const point = { lat: 35.4657123, lon: 139.6223456 };
  const net = await getElevation(point, {
    fetchFn: async (url) => {
      throw new Error(`request to ${url} failed`);
    },
  });
  assert.equal(net.ok, false);
  assert.ok(!net.error.message.includes("35.4657123"), net.error.message);
  assert.ok(!net.error.message.includes("139.6223456"), net.error.message);
  assert.equal(net.source.url, GSI_ELEVATION_URL);
  const http = await getElevation(point, {
    fetchFn: async () => new Response("nope", { status: 503 }),
  });
  assert.equal(http.ok, false);
  assert.match(http.error.message, /HTTP 503/);
  assert.ok(!http.error.message.includes("35.4657123"), http.error.message);
  assert.ok(!http.error.message.includes("139.6223456"), http.error.message);
});

test("getElevation reports request failure categories without opaque diagnostic details", async () => {
  const point = { lat: 35.5, lon: 139.5 };
  const options = { timeoutMs: 25 };
  const endpoint = GSI_ELEVATION_URL;
  const cases = [
    [async () => { throw new Error("transport diagnostic"); },
      "network", `failed to fetch ${endpoint}`],
    [async () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error("body read diagnostic")); },
    })), "network", `failed to read body of ${endpoint}`],
    [async () => { throw new DOMException("transport diagnostic", "TimeoutError"); },
      "network", `timed out after 25ms fetching ${endpoint}`],
    [async () => new Response("nope", { status: 503 }), "http", `HTTP 503 fetching ${endpoint}`],
    [async () => new Response("oversized", { headers: { "content-length": "20000000" } }),
      "network", `failed to read body of ${endpoint}: response body exceeded 16777216 bytes (declared content-length 20000000)`],
  ];
  for (const [fetchFn, kind, message] of cases) {
    const res = await getElevation(point, { ...options, fetchFn });
    assert.equal(res.ok, false);
    assert.deepEqual(res.error, { kind, message });
    assert.equal(res.source.url, endpoint);
    assert.ok(Number.isFinite(Date.parse(res.source.retrievedAt)));
  }
});

test("duplicate JSON keys fail closed; sibling keys and string braces stay valid", async () => {
  // A duplicated key must not let the last value conceal the
  // explicit no-data marker (or an inconsistent hsrc).
  for (const body of [
    '{"elevation":"-----","elevation":10,"hsrc":"x"}',
    '{"elevation":10,"hsrc":"-----","hsrc":"x"}',
    // Escape-decoded keys collide too.
    '{"elevation":10,"\\u0065levation":20,"hsrc":"x"}',
  ]) {
    const res = parseElevationResponse(body, 35, 139, GSI_ELEVATION_URL);
    assert.equal(res.ok, false, body);
    assert.equal(res.error.kind, "parse", body);
  }
  // Ordinary forms still parse: the no-data pair is not-found, and
  // braces/quotes inside a string value are not structure.
  const sea = parseElevationResponse(
    '{"elevation":"-----","hsrc":"-----"}', 35, 139, GSI_ELEVATION_URL);
  assert.equal(sea.ok, false);
  assert.equal(sea.error.kind, "not-found");
  const braces = parseElevationResponse(
    '{"elevation":10,"hsrc":"a{b}\\"c"}', 35, 139, GSI_ELEVATION_URL);
  assert.equal(braces.ok, true);
  assert.equal(braces.data.elevationMeters, 10);
  // Caller behavior after rejection: getElevation reports parse,
  // and a later normal response through the same caller succeeds.
  const bodies = [
    '{"elevation":"-----","elevation":10,"hsrc":"x"}',
    '{"elevation":10,"hsrc":"x"}',
  ];
  const fetchFn = async () => new Response(bodies.shift(), { status: 200 });
  const bad = await getElevation({ lat: 35, lon: 139 }, { fetchFn });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.kind, "parse");
  const after = await getElevation({ lat: 35, lon: 139 }, { fetchFn });
  assert.equal(after.ok, true);
  assert.equal(after.data.elevationMeters, 10);
});
