import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { geocodeAddress } from "../dist/index.js";
// Internal helpers, not part of the public API (see public-api.test.mjs).
import {
  GSI_ADDRESS_SEARCH_URL,
  normalizeAddressForMatch,
  parseGeocodeResponse,
  selectGeocodeCandidate,
} from "../dist/geocode.js";

const here = dirname(fileURLToPath(import.meta.url));

// Fixture: shape of a real GSI address-search response verified
// 2026-12-09 (横浜市西区高島の候補、青森県横浜町の無関係候補),
// plus a duplicate and a broken feature added to pin the
// dedupe / skip-invalid behavior. No live network in tests.

const cand = (title, lat = 35.46, lon = 139.62) => ({ title, lat, lon });

test("parseGeocodeResponse maps [lon, lat], dedupes, skips broken features", () => {
  const json = readFileSync(join(here, "fixtures", "geocode.json"), "utf8");
  const res = parseGeocodeResponse(
    json,
    "神奈川県横浜市西区高島2丁目16-1",
    GSI_ADDRESS_SEARCH_URL,
  );
  assert.equal(res.ok, true);
  assert.equal(res.data.query, "神奈川県横浜市西区高島2丁目16-1");
  assert.equal(res.data.candidates.length, 2);
  const [first, second] = res.data.candidates;
  assert.equal(first.title, "神奈川県横浜市西区高島二丁目１６番");
  assert.equal(first.lat, 35.465988);
  assert.equal(first.lon, 139.623001);
  assert.equal(first.addressCode, undefined); // empty code is omitted
  assert.equal(second.addressCode, "02407");
  // Two candidates, neither an exact/normalized unique match for a
  // 番地-level query against a 番-level title plus an unrelated town:
  // the containment rule (query starts with the normalized title)
  // uniquely selects the Yokohama candidate.
  assert.equal(res.data.selection.kind, "normalized-match");
  assert.equal(res.data.selection.candidate.title, first.title);
  assert.match(res.source.name, /国土地理院/);
  assert.equal(res.source.url, GSI_ADDRESS_SEARCH_URL);
  assert.ok(res.source.retrievedAt);
});

test("parseGeocodeResponse: empty array is explicit not-found, garbage is parse error", () => {
  const empty = parseGeocodeResponse("[]", "存在しない住所", GSI_ADDRESS_SEARCH_URL);
  assert.equal(empty.ok, false);
  assert.equal(empty.error.kind, "not-found");
  for (const bad of ["not json", "{}", '[{"properties":{}}]']) {
    const res = parseGeocodeResponse(bad, "住所", GSI_ADDRESS_SEARCH_URL);
    assert.equal(res.ok, false, bad);
    assert.equal(res.error.kind, "parse", bad);
  }
});

test("normalizeAddressForMatch unifies width, spaces, and address numerals only", () => {
  assert.equal(
    normalizeAddressForMatch("神奈川県 横浜市西区高島二丁目１６番"),
    normalizeAddressForMatch("神奈川県横浜市西区高島2丁目16"),
  );
  assert.equal(normalizeAddressForMatch("十一丁目"), "11丁目");
  // Kanji numerals inside place names are not address numerals.
  assert.equal(normalizeAddressForMatch("東京都千代田区"), "東京都千代田区");
  // Hyphenated 番地-号 stays distinct from a merged number.
  assert.notEqual(
    normalizeAddressForMatch("高島16-1"),
    normalizeAddressForMatch("高島161番"),
  );
});

test("selectGeocodeCandidate picks only a unique exact match among many", () => {
  const candidates = [
    cand("青森県上北郡横浜町", 41.08, 141.24),
    cand("神奈川県横浜市西区高島"),
    cand("石川県津幡町横浜", 36.66, 136.73),
  ];
  const sel = selectGeocodeCandidate("神奈川県横浜市西区高島", candidates);
  assert.equal(sel.kind, "exact");
  assert.equal(sel.candidate.lat, 35.46);
});

test("selectGeocodeCandidate is ambiguous when no unique match (fuzzy hits)", () => {
  // Like querying 横浜駅: unrelated 横浜 candidates, none exact.
  const candidates = [
    cand("青森県横浜", 41.08, 141.24),
    cand("神奈川県横浜市", 35.45, 139.63),
    cand("福岡県福岡市西区横浜", 33.58, 130.26),
  ];
  const sel = selectGeocodeCandidate("横浜駅", candidates);
  assert.equal(sel.kind, "ambiguous");
  assert.equal(sel.candidates.length, 3);
});

test("selectGeocodeCandidate: single candidate and unique suffix match", () => {
  const single = selectGeocodeCandidate("神奈川県横浜市西区高島2丁目16-1", [
    cand("神奈川県横浜市西区高島二丁目１６番"),
  ]);
  assert.equal(single.kind, "single");
  const suffix = selectGeocodeCandidate("横浜市西区高島", [
    cand("青森県上北郡横浜町", 41.08, 141.24),
    cand("神奈川県横浜市西区高島"),
  ]);
  assert.equal(suffix.kind, "normalized-match");
  assert.equal(suffix.candidate.title, "神奈川県横浜市西区高島");
});

test("selectGeocodeCandidate: coarse title inside detailed query is ambiguous", () => {
  // City-level title contained in a detailed query: auto-adopting it
  // would run hazard checks kilometers from the intended address.
  const cityOnly = selectGeocodeCandidate("神奈川県横浜市西区高島2丁目16-1", [
    cand("神奈川県横浜市", 35.45, 139.63),
    cand("青森県上北郡横浜町", 41.08, 141.24),
  ]);
  assert.equal(cityOnly.kind, "ambiguous");
  // Same when it is the only candidate returned.
  const loneCity = selectGeocodeCandidate("神奈川県横浜市西区高島2丁目16-1", [
    cand("神奈川県横浜市", 35.45, 139.63),
  ]);
  assert.equal(loneCity.kind, "ambiguous");
});

test("selectGeocodeCandidate: lone unrelated candidate is ambiguous", () => {
  const sel = selectGeocodeCandidate("神奈川県横浜市西区高島2丁目16-1", [
    cand("青森県上北郡横浜町", 41.08, 141.24),
  ]);
  assert.equal(sel.kind, "ambiguous");
  assert.equal(sel.candidates.length, 1);
});

test("selectGeocodeCandidate: duplicate exact titles at different coords are ambiguous", () => {
  const sel = selectGeocodeCandidate("横浜", [
    cand("横浜", 35.45, 139.63),
    cand("横浜", 41.08, 141.24),
  ]);
  assert.equal(sel.kind, "ambiguous");
});

test("geocodeAddress validates input without fetching", async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return new Response("[]");
  };
  for (const bad of ["", "   ", "あ".repeat(201)]) {
    const res = await geocodeAddress(bad, { fetchFn });
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "invalid-input");
  }
  const badTimeout = await geocodeAddress("横浜市", { fetchFn, timeoutMs: 0 });
  assert.equal(badTimeout.ok, false);
  assert.equal(badTimeout.error.kind, "invalid-input");
  assert.equal(calls, 0);
});

test("geocodeAddress URL-encodes the query and returns candidates with source", async () => {
  let seenUrl;
  const res = await geocodeAddress(" 神奈川県横浜市西区高島 ", {
    fetchFn: async (url) => {
      seenUrl = url;
      return new Response(
        JSON.stringify([
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [139.625412, 35.46199] },
            properties: { addressCode: "", title: "神奈川県横浜市西区高島" },
          },
        ]),
        { status: 200 },
      );
    },
  });
  assert.equal(
    seenUrl,
    `${GSI_ADDRESS_SEARCH_URL}?q=${encodeURIComponent("神奈川県横浜市西区高島")}`,
  );
  assert.equal(res.ok, true);
  assert.equal(res.data.selection.kind, "exact");
  assert.equal(res.data.candidates[0].lat, 35.46199);
  // Source URL must not echo the queried address back.
  assert.equal(res.source.url, GSI_ADDRESS_SEARCH_URL);
});

test("geocodeAddress fails closed on network and HTTP errors", async () => {
  const net = await geocodeAddress("横浜市", {
    fetchFn: async () => {
      throw new Error("offline");
    },
  });
  assert.equal(net.ok, false);
  assert.equal(net.error.kind, "network");
  const http = await geocodeAddress("横浜市", {
    fetchFn: async () => new Response("nope", { status: 503 }),
  });
  assert.equal(http.ok, false);
  assert.equal(http.error.kind, "http");
});
