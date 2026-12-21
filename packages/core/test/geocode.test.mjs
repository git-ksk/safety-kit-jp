import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { geocodeAddress } from "../dist/index.js";
// Internal helpers, not part of the public API (see public-api.test.mjs).
import {
  CSIS_GEOCODING_HOME_URL,
  CSIS_GEOCODING_URL,
  normalizeAddressForMatch,
  parseGeocodeResponse,
  selectGeocodeCandidate,
} from "../dist/geocode.js";

const here = dirname(fileURLToPath(import.meta.url));

// Fixture: shape of a CSIS Simple Geocoding XML response
// (iConf/iLvl, slash-separated address), plus a duplicate and a
// sentinel-coordinate candidate to pin dedupe / skip-invalid.
// No live network in tests.

const cand = (title, lat = 35.46, lon = 139.62) => ({ title, lat, lon });
const csisXml = (iConf, candidates) =>
  `<results><query>q</query><geodetic>wgs1984</geodetic><iConf>${iConf}</iConf>` +
  candidates.map((c) =>
    `<candidate><address>${c.address}</address><longitude>${c.lon}</longitude>` +
    `<latitude>${c.lat}</latitude>${c.iLvl ? `<iLvl>${c.iLvl}</iLvl>` : ""}</candidate>`,
  ).join("") + "</results>";

test("parseGeocodeResponse parses CSIS XML, strips slashes, dedupes, skips sentinel", () => {
  const xml = readFileSync(join(here, "fixtures", "geocode.xml"), "utf8");
  const res = parseGeocodeResponse(
    xml,
    "神奈川県横浜市西区高島2丁目16-1",
    CSIS_GEOCODING_HOME_URL,
  );
  assert.equal(res.ok, true);
  assert.equal(res.data.query, "神奈川県横浜市西区高島2丁目16-1");
  assert.equal(res.data.confidence, 5);
  assert.equal(res.data.caution, undefined);
  assert.equal(res.data.candidates.length, 2);
  const [first, second] = res.data.candidates;
  assert.equal(first.title, "神奈川県横浜市西区高島二丁目16番");
  assert.equal(first.lat, 35.465988);
  assert.equal(first.lon, 139.623001);
  assert.equal(first.level, 7);
  assert.equal(first.addressCode, undefined);
  assert.equal(second.title, "青森県上北郡横浜町");
  assert.equal(second.level, 3);
  assert.equal(res.data.selection.kind, "normalized-match");
  assert.equal(res.data.selection.candidate.title, first.title);
  assert.match(res.source.name, /CSISシンプルジオコーディング実験を利用/);
  assert.equal(res.source.url, "https://geocode.csis.u-tokyo.ac.jp/");
  assert.ok(res.source.retrievedAt);
});

test("parseGeocodeResponse: iConf=4 is ambiguous, iConf=3 is ambiguous with caution", () => {
  const candidates = [
    { address: "神奈川県/横浜市/西区/高島", lon: 139.6223, lat: 35.4657, iLvl: 5 },
    { address: "青森県/上北郡/横浜町", lon: 141.247498, lat: 41.083328, iLvl: 3 },
  ];
  const amb = parseGeocodeResponse(csisXml(4, candidates), "神奈川県横浜市西区高島", CSIS_GEOCODING_HOME_URL);
  assert.equal(amb.ok, true);
  assert.equal(amb.data.confidence, 4);
  assert.equal(amb.data.selection.kind, "ambiguous");
  assert.match(amb.data.caution, /同名/);
  // Even a lone exact-looking hit is not auto-adopted at iConf=3.
  const coarse = parseGeocodeResponse(csisXml(3, [candidates[0]]), "神奈川県横浜市西区高島", CSIS_GEOCODING_HOME_URL);
  assert.equal(coarse.ok, true);
  assert.equal(coarse.data.selection.kind, "ambiguous");
  assert.match(coarse.data.caution, /一致していない可能性/);
});

test("parseGeocodeResponse: no candidate is not-found, garbage is parse error", () => {
  const empty = parseGeocodeResponse(csisXml(3, []), "存在しない住所", CSIS_GEOCODING_HOME_URL);
  assert.equal(empty.ok, false);
  assert.equal(empty.error.kind, "not-found");
  for (const bad of [
    "not xml",
    "{}",
    "<results><geodetic>wgs1984</geodetic></results>",
    csisXml(9, [{ address: "住所", lon: 139, lat: 35 }]),
    csisXml(5, [{ address: "壊れた候補", lon: -99999.9, lat: -99999.9 }]),
    csisXml(5, [{ address: "住所", lon: 139, lat: 35, iLvl: 9 }]),
  ]) {
    const res = parseGeocodeResponse(bad, "住所", CSIS_GEOCODING_HOME_URL);
    assert.equal(res.ok, false, bad);
    assert.equal(res.error.kind, "parse", bad);
  }
});

test("normalizeAddressForMatch unifies width, spaces, and address numerals only", () => {
  assert.equal(
    normalizeAddressForMatch("神奈川県 横浜市西区高島二丁目１６番"),
    normalizeAddressForMatch("神奈川県横浜市西区高島2丁目16"),
  );
  assert.equal(normalizeAddressForMatch("十一丁目"), "11");
  // Kanji numerals inside place names are not address numerals.
  assert.equal(normalizeAddressForMatch("東京都千代田区"), "東京都千代田区");
  // Hyphenated 番地-号 stays distinct from a merged number.
  assert.notEqual(
    normalizeAddressForMatch("高島16-1"),
    normalizeAddressForMatch("高島161番"),
  );
});

test("normalizeAddressForMatch unifies hyphen and 丁目・番・号 notation", () => {
  // Regression (2026-12-10 live check): CSIS returned one iConf=5
  // candidate in 丁目・番・号 form for a hyphen-form query, and the
  // mismatch made selection "ambiguous" so the CLI stopped.
  assert.equal(
    normalizeAddressForMatch("横浜市港北区綱島西4-12-18"),
    normalizeAddressForMatch("横浜市港北区綱島西四丁目12番18号"),
  );
  assert.equal(
    normalizeAddressForMatch("横浜市港北区綱島西4丁目12番地18号"),
    normalizeAddressForMatch("横浜市港北区綱島西4-12-18"),
  );
  // Mixed notation on either side unifies the same way.
  assert.equal(
    normalizeAddressForMatch("綱島西4丁目12-18"),
    normalizeAddressForMatch("綱島西四丁目12番18号"),
  );
  // 番 inside a place name is not an address suffix: no hyphen form.
  assert.equal(
    normalizeAddressForMatch("東京都千代田区三番町"),
    "東京都千代田区3番町",
  );
  // A different 号 must stay different (no fuzzy adoption).
  assert.notEqual(
    normalizeAddressForMatch("綱島西4-12-19"),
    normalizeAddressForMatch("綱島西四丁目12番18号"),
  );
});

test("selectGeocodeCandidate matches hyphen query to 丁目・番・号 title", () => {
  const title = "神奈川県横浜市港北区綱島西四丁目12番18号";
  const exact = selectGeocodeCandidate(
    "神奈川県横浜市港北区綱島西4-12-18",
    [cand(title)],
  );
  assert.equal(exact.kind, "exact");
  assert.equal(exact.candidate.title, title);
  // Prefecture omitted in the query, hyphen form vs 丁目・番・号 title.
  const noPrefecture = selectGeocodeCandidate(
    "横浜市港北区綱島西4-12-18",
    [cand("青森県上北郡横浜町", 41.08, 141.24), cand(title)],
  );
  assert.equal(noPrefecture.kind, "normalized-match");
  assert.equal(noPrefecture.candidate.title, title);
  // 丁目 form query against a hyphen-form title also matches.
  const reverse = selectGeocodeCandidate(
    "神奈川県横浜市港北区綱島西四丁目12番18号",
    [cand("神奈川県横浜市港北区綱島西4-12-18")],
  );
  assert.equal(reverse.kind, "exact");
  // Fail-closed: a lone candidate with a different 号 is ambiguous.
  const different = selectGeocodeCandidate(
    "神奈川県横浜市港北区綱島西4-12-19",
    [cand(title)],
  );
  assert.equal(different.kind, "ambiguous");
});

test("selectGeocodeCandidate: digit-boundary and suffix-type guards", () => {
  // Regression (PR #13 review): suffix erasure leaves a coarse title
  // ending in a bare digit, and prefix containment then cuts through
  // a number — 綱島西一丁目 must not be adopted for 綱島西12-3-4,
  // nor 綱島西四丁目1番 for 綱島西4-12-18.
  for (const [query, title] of [
    ["神奈川県横浜市港北区綱島西12-3-4", "神奈川県横浜市港北区綱島西一丁目"],
    ["神奈川県横浜市港北区綱島西4-12-18", "神奈川県横浜市港北区綱島西四丁目1番"],
  ]) {
    assert.equal(selectGeocodeCandidate(query, [cand(title)]).kind, "ambiguous", query);
  }
  // Exact collision from the same erasure: 2丁目 and 2番 both
  // normalize to 高島2, but they are different addresses.
  assert.equal(
    selectGeocodeCandidate("神奈川県横浜市西区高島2丁目", [
      cand("神奈川県横浜市西区高島2番"),
    ]).kind,
    "ambiguous",
  );
  assert.equal(
    selectGeocodeCandidate("神奈川県横浜市西区高島2番", [
      cand("神奈川県横浜市西区高島二丁目"),
    ]).kind,
    "ambiguous",
  );
  // Suffix mismatch also blocks coarse containment adoption.
  assert.equal(
    selectGeocodeCandidate("神奈川県横浜市西区高島2番16号", [
      cand("神奈川県横浜市西区高島二丁目"),
    ]).kind,
    "ambiguous",
  );
  // Positive controls: same explicit suffix, bare form, and a
  // genuinely coarser 丁目 title (remainder starts with "-") adopt.
  assert.equal(
    selectGeocodeCandidate("神奈川県横浜市西区高島2丁目", [
      cand("神奈川県横浜市西区高島二丁目"),
    ]).kind,
    "exact",
  );
  assert.equal(
    selectGeocodeCandidate("神奈川県横浜市西区高島2丁目", [
      cand("神奈川県横浜市西区高島2"),
    ]).kind,
    "exact",
  );
  assert.equal(
    selectGeocodeCandidate("神奈川県横浜市港北区綱島西4-12-18", [
      cand("神奈川県横浜市港北区綱島西四丁目"),
    ]).kind,
    "single",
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
        csisXml(5, [{ address: "神奈川県/横浜市/西区/高島", lon: 139.625412, lat: 35.46199, iLvl: 5 }]),
        { status: 200 },
      );
    },
  });
  assert.equal(
    seenUrl,
    `${CSIS_GEOCODING_URL}?addr=${encodeURIComponent("神奈川県横浜市西区高島")}&charset=UTF8`,
  );
  assert.equal(res.ok, true);
  assert.equal(res.data.selection.kind, "exact");
  assert.equal(res.data.candidates[0].lat, 35.46199);
  assert.equal(res.data.candidates[0].level, 5);
  // Source URL is the CSIS home page and must not echo the address.
  assert.equal(res.source.url, CSIS_GEOCODING_HOME_URL);
});

test("CSIS byte responses accept at most one UTF-8 BOM", async () => {
  const query = "神奈川県横浜市";
  const xml = csisXml(5, [{ address: "神奈川県/横浜市", lon: 139.62, lat: 35.46 }]);
  const read = (prefix) => geocodeAddress(query, {
    fetchFn: async () => new Response(new TextEncoder().encode(prefix + xml)),
  });
  const plain = await read("");
  assert.equal(plain.ok, true);
  const oneBom = await read("\ufeff");
  assert.equal(oneBom.ok, true);
  assert.deepEqual(oneBom.data, plain.data);
  const twoBoms = await read("\ufeff\ufeff");
  assert.equal(twoBoms.ok, false);
  assert.equal(twoBoms.error.kind, "parse");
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

test("parseGeocodeResponse rejects empty/hex/out-of-Japan coordinates", () => {
  // Number("") === 0 and Number("0x23") === 35 must never become a
  // real coordinate; explicit 0,0 and out-of-Japan points are
  // broken/sentinel responses for a Japanese-address geocoder.
  for (const bad of [
    { address: "神奈川県/横浜市", lon: 139.62, lat: "" },
    { address: "神奈川県/横浜市", lon: "  ", lat: 35.46 },
    { address: "神奈川県/横浜市", lon: "0x8b", lat: "0x23" },
    { address: "神奈川県/横浜市", lon: 0, lat: 0 },
    { address: "神奈川県/横浜市", lon: 139.62, lat: 51.5 },
    { address: "神奈川県/横浜市", lon: -0.12, lat: 35.46 },
    { address: "神奈川県/横浜市", lon: "139.62abc", lat: 35.46 },
  ]) {
    const res = parseGeocodeResponse(csisXml(5, [bad]), "神奈川県横浜市", CSIS_GEOCODING_HOME_URL);
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.equal(res.error.kind, "parse", JSON.stringify(bad));
  }
  // A bad candidate next to a good one is dropped, not adopted.
  const mixed = parseGeocodeResponse(
    csisXml(5, [
      { address: "神奈川県/横浜市", lon: "", lat: "" },
      { address: "神奈川県/横浜市/西区/高島", lon: 139.6223, lat: 35.4657 },
    ]),
    "神奈川県横浜市西区高島",
    CSIS_GEOCODING_HOME_URL,
  );
  assert.equal(mixed.ok, true);
  assert.equal(mixed.data.candidates.length, 1);
  assert.equal(mixed.data.selection.kind, "exact");
});

test("Q-05 slice 31: unusable same-title candidate blocks geocode auto-select", () => {
  // Success condition: an address is auto-adopted only when no
  // other candidate that could match it was dropped as unusable.
  // Counterexample breaking exactly that: one exact candidate plus
  // a same-title candidate whose coordinate/level cannot be used;
  // the survivor must not be reported as the unique exact match.
  const good = { address: "神奈川県/横浜市/西区/高島", lon: 139.6223, lat: 35.4657, iLvl: 5 };
  const query = "神奈川県横浜市西区高島";
  for (const broken of [
    { ...good, lon: "", lat: "" },
    { ...good, lon: -99999.9, lat: -99999.9, iLvl: 1 },
    { ...good, iLvl: 9 },
    // Official iLvl=-1 （座標不明） is kept as an exception, but a
    // same-title coordinate-unknown candidate still blocks adoption.
    { ...good, lon: -99999.9, lat: -99999.9, iLvl: -1 },
  ]) {
    for (const candidates of [[broken, good], [good, broken]]) {
      const res = parseGeocodeResponse(csisXml(5, candidates), query, CSIS_GEOCODING_HOME_URL);
      assert.equal(res.ok, true, JSON.stringify(broken));
      assert.equal(res.data.candidates.length, 1);
      assert.equal(res.data.selection.kind, "ambiguous", JSON.stringify(broken));
      assert.match(res.data.caution, /自動採用せず/);
    }
  }
  // An unrelated broken candidate is still dropped as before, and
  // the exact candidate auto-selects with no caution.
  const unrelated = parseGeocodeResponse(
    csisXml(5, [{ address: "壊れた候補", lon: -99999.9, lat: -99999.9, iLvl: 1 }, good]),
    query, CSIS_GEOCODING_HOME_URL);
  assert.equal(unrelated.ok, true);
  assert.equal(unrelated.data.selection.kind, "exact");
  assert.equal(unrelated.data.caution, undefined);
});

test("unusable containment-only geocode candidate blocks the exact survivor", () => {
  const query = "神奈川県横浜市西区高島二丁目16番1号";
  const good = { address: query, lon: 139.6223, lat: 35.4657, iLvl: 8 };
  const broken = { address: "神奈川県横浜市西区高島二丁目", lon: "", lat: "", iLvl: 6 };
  assert.notEqual(normalizeAddressForMatch(good.address), normalizeAddressForMatch(broken.address));

  for (const candidates of [[good, broken], [broken, good]]) {
    const res = parseGeocodeResponse(csisXml(5, candidates), query, CSIS_GEOCODING_HOME_URL);
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.candidates.map((c) => c.title), [good.address]);
    assert.equal(res.data.selection.kind, "ambiguous");
    assert.equal(Object.hasOwn(res.data.selection, "candidate"), false);
    assert.match(res.data.caution, /自動採用せず/);
  }

  const lone = parseGeocodeResponse(csisXml(5, [good]), query, CSIS_GEOCODING_HOME_URL);
  assert.equal(lone.ok, true);
  assert.equal(lone.data.selection.kind, "exact");
  assert.equal(lone.data.selection.candidate.title, good.address);
  assert.equal(lone.data.caution, undefined);
});

test("geocode errors never echo the queried address", async () => {
  const secret = "神奈川県横浜市西区高島2丁目16-1秘密住所";
  const net = await geocodeAddress(secret, {
    fetchFn: async (url) => {
      throw new Error(`fetch failed for ${url}`);
    },
  });
  assert.equal(net.ok, false);
  assert.ok(!net.error.message.includes(secret), net.error.message);
  assert.ok(!net.error.message.includes(encodeURIComponent(secret)), net.error.message);
  assert.ok(!JSON.stringify(net.source).includes(secret));
  const http = await geocodeAddress(secret, {
    fetchFn: async () => new Response("nope", { status: 503 }),
  });
  assert.equal(http.ok, false);
  assert.ok(!http.error.message.includes(secret), http.error.message);
  assert.ok(!http.error.message.includes(encodeURIComponent(secret)), http.error.message);
  const notFound = parseGeocodeResponse(csisXml(3, []), secret, CSIS_GEOCODING_HOME_URL);
  assert.equal(notFound.ok, false);
  assert.equal(notFound.error.kind, "not-found");
  assert.ok(!notFound.error.message.includes(secret), notFound.error.message);
});

test("numeric character references: out of range is parse error, no double decode", () => {
  for (const badRef of ["&#999999999;", "&#x110000;", "&#0;", "&#xD800;"]) {
    const xml = csisXml(5, [
      { address: `神奈川県/横浜市${badRef}`, lon: 139.62, lat: 35.46 },
    ]);
    const res = parseGeocodeResponse(xml, "神奈川県横浜市", CSIS_GEOCODING_HOME_URL);
    assert.equal(res.ok, false, badRef);
    assert.equal(res.error.kind, "parse", badRef);
  }
  // &#38;lt; and &amp;lt; decode once to the literal text &lt;, not <.
  for (const ref of ["&#38;lt;", "&amp;lt;"]) {
    const xml = csisXml(5, [
      { address: `神奈川県/横浜市${ref}`, lon: 139.62, lat: 35.46 },
    ]);
    const res = parseGeocodeResponse(xml, "神奈川県横浜市", CSIS_GEOCODING_HOME_URL);
    assert.equal(res.ok, true, ref);
    assert.equal(res.data.candidates[0].title, "神奈川県横浜市&lt;");
  }
  // Raw control characters (Q-09 slice 52) fail closed anywhere,
  // including CDATA; tab stays accepted as XML whitespace.
  for (const bad of [
    csisXml(5, [{ address: "神奈川県/横浜市\u001b[2K", lon: 139.62, lat: 35.46 }]),
    csisXml(5, [{ address: "<![CDATA[神奈川県/横浜市\u001b]]>", lon: 139.62, lat: 35.46 }]),
    csisXml(5, [{ address: "神奈川県/横浜市/西区", lon: 139.62, lat: 35.46 }])
      .replace("</results>", "<note>\u0000</note></results>"),
    // DEL and C1 controls (slice 61), raw, in CDATA, and as
    // character references, fail closed the same way.
    csisXml(5, [{ address: "神奈川県/横浜市\u007f", lon: 139.62, lat: 35.46 }]),
    csisXml(5, [{ address: "<![CDATA[神奈川県/横浜市\u0085]]>", lon: 139.62, lat: 35.46 }]),
    csisXml(5, [{ address: "神奈川県/横浜市&#x7f;", lon: 139.62, lat: 35.46 }]),
    csisXml(5, [{ address: "神奈川県/横浜市&#133;", lon: 139.62, lat: 35.46 }]),
    // Bidi controls (slice 65), raw and as references.
    csisXml(5, [{ address: "神奈川県/横浜市\u202e", lon: 139.62, lat: 35.46 }]),
    csisXml(5, [{ address: "神奈川県/横浜市&#x2066;", lon: 139.62, lat: 35.46 }]),
    // ALM (slice 67) completes the Bidi_Control set, raw and as a reference.
    csisXml(5, [{ address: "神奈川県/横浜市\u061c", lon: 139.62, lat: 35.46 }]),
    csisXml(5, [{ address: "神奈川県/横浜市&#x61c;", lon: 139.62, lat: 35.46 }]),
    // Invisible format characters (slice 68), raw and as references.
    csisXml(5, [{ address: "神奈川県/横浜市\u2060", lon: 139.62, lat: 35.46 }]),
    csisXml(5, [{ address: "神奈川県/横浜市&#xfeff;", lon: 139.62, lat: 35.46 }]),
  ]) {
    const res = parseGeocodeResponse(bad, "神奈川県横浜市", CSIS_GEOCODING_HOME_URL);
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "parse");
  }
  const tabRes = parseGeocodeResponse(
    csisXml(5, [{ address: "神奈川県/横浜市\t/西区", lon: 139.62, lat: 35.46 }]),
    "神奈川県横浜市西区",
    CSIS_GEOCODING_HOME_URL,
  );
  assert.equal(tabRes.ok, true);
  // A valid reference still decodes.
  const okRes = parseGeocodeResponse(
    csisXml(5, [{ address: "神奈川県/横浜市&#x897f;区", lon: 139.62, lat: 35.46 }]),
    "神奈川県横浜市西区",
    CSIS_GEOCODING_HOME_URL,
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.data.candidates[0].title, "神奈川県横浜市西区");
  // U+00A0 (just above the C1 range) is not a control and a
  // reference to it still parses after the rejections above.
  const nbspRes = parseGeocodeResponse(
    csisXml(5, [{ address: "神奈川県/横浜&#xa0;市/西区", lon: 139.62, lat: 35.46 }]),
    "神奈川県横浜市西区",
    CSIS_GEOCODING_HOME_URL,
  );
  assert.equal(nbspRes.ok, true);
  assert.equal(nbspRes.data.candidates[0].title, "神奈川県横浜\u00a0市西区");
  // Zero-width joiner is not a bidi control and still parses.
  const zwjRes = parseGeocodeResponse(
    csisXml(5, [{ address: "神奈川県/横浜市&#x200d;/西区", lon: 139.62, lat: 35.46 }]),
    "神奈川県横浜市西区",
    CSIS_GEOCODING_HOME_URL,
  );
  assert.equal(zwjRes.ok, true);
  assert.equal(zwjRes.data.candidates[0].title, "神奈川県横浜市\u200d西区");
  // Zero-width space also stays: official shelter condition text
  // (Ibaraki bundled data) contains it mid-sentence.
  const zwspRes = parseGeocodeResponse(
    csisXml(5, [{ address: "神奈川県/横浜市&#x200b;/西区", lon: 139.62, lat: 35.46 }]),
    "神奈川県横浜市西区",
    CSIS_GEOCODING_HOME_URL,
  );
  assert.equal(zwspRes.ok, true);
  assert.equal(zwspRes.data.candidates[0].title, "神奈川県横浜市\u200b西区");
});

test("CSIS ignores legal comment and PI metadata, not displayed text", () => {
  const query = "神奈川県横浜市西区";
  const good = csisXml(5, [{ address: "神奈川県/横浜市/西区", lon: 139.62, lat: 35.46 }]);
  const parse = (xml) => parseGeocodeResponse(xml, query, CSIS_GEOCODING_HOME_URL);
  const expected = parse(good);
  assert.equal(expected.ok, true);
  // A single leading BOM still parses exactly as before.
  assert.deepEqual(parse("\ufeff" + good).data, expected.data);
  // Unicode StandardizedVariants.txt specifies this Mongolian sequence.
  for (const variant of ["\u1820\u180b", "&#x1820;&#x180B;"]) {
    const result = parse(good.replace("西区", "西区" + variant));
    assert.equal(result.ok, true);
    assert.equal(result.data.candidates[0].title, "神奈川県横浜市西区\u1820\u180b");
  }
  // A valid astral character in displayed text still parses.
  assert.equal(parse(good.replace("西区", "西区\u{20BB7}")).ok, true);
  for (const control of ["\u0085", "\u00ad", "\u034f", "\u115f", "\u1160", "\u17b4", "\u17b5", "\u180e", "\u200e", "\u2800", "\u3164", "\u061c", "\u2060", "\u206a", "\uffa0", "\ufff9", "\u{1BCA0}", "\u{1D173}", "\u{E0041}", "\ufeff", "\u0600", "\u06dd", "\u070f", "\u0890", "\u08e2", "\u{110BD}", "\u{13430}", "\u2065", "\ufff0", "\u{E0000}", "\u{E0080}", "\u{E01F0}", "\ufdd0", "\u{1FFFE}", "\u{10FFFF}", "\u2028", "\u2029", "\ufffc", "\ufffd"]) {
    const comment = "<!-- 注記" + control + " -->";
    const pi = "<?metadata note=\"注記" + control + "\"?>";
    for (const xml of [comment + good, pi + good, good.replace("<geodetic>", comment + pi + "<geodetic>")]) {
      const result = parse(xml);
      assert.equal(result.ok, true);
      assert.deepEqual(result.data, expected.data);
    }
    const literal = parse(good.replace("横浜市", "<![CDATA[横浜" + control + "市]]>"));
    assert.equal(literal.error?.kind, "parse");
  }
  const invalid = parse("<!-- 注記\u0000 -->" + good);
  assert.equal(invalid.error?.kind, "parse");
  // These raw characters are forbidden by XML even in inert metadata.
  for (const invalidChar of ["\ufffe", "\uffff", "\ud800", "\udc00"]) {
    assert.equal(parse("<!-- 注記" + invalidChar + " -->" + good).error?.kind, "parse");
    assert.equal(parse('<?metadata note="注記' + invalidChar + '"?>' + good).error?.kind, "parse");
    assert.equal(parse(good.replace("横浜市", "<![CDATA[横浜" + invalidChar + "市]]>")).error?.kind, "parse");
  }
  assert.deepEqual(parse("<!-- 注記\u{20BB7} &#xD800; -->" + good).data, expected.data);
  assert.deepEqual(parse('<?metadata note="注記\u{20BB7} &#xD800;"?>' + good).data, expected.data);
});

test("undeclared entities and invalid references fail closed anywhere; CDATA stays literal", async () => {
  const good = csisXml(5, [
    { address: "神奈川県/横浜市/西区", lon: 139.62, lat: 35.46 },
  ]);
  const rejected = {
    // In a read field: previously accepted as literal title text.
    address: csisXml(5, [
      { address: "神奈川県/横浜市&foo;区", lon: 139.62, lat: 35.46 },
    ]),
    // In fields/attributes this parser never reads.
    query: good.replace("<query>q</query>", "<query>&#0;</query>"),
    attributeEntity: good.replace("<candidate>", '<candidate x="&foo;">'),
    attributeNumeric: good.replace("<candidate>", '<candidate x="&#xD800;">'),
  };
  for (const [name, xml] of Object.entries(rejected)) {
    const res = parseGeocodeResponse(xml, "神奈川県横浜市西区", CSIS_GEOCODING_HOME_URL);
    assert.equal(res.ok, false, name);
    assert.equal(res.error.kind, "parse", name);
  }
  // Official literal forms still parse as before: CDATA and comment
  // content is not a reference, and a named reference still decodes.
  const cdata = parseGeocodeResponse(
    csisXml(5, [{ address: "<![CDATA[神奈川県/横浜市&foo;区]]>", lon: 139.62, lat: 35.46 }]),
    "神奈川県横浜市",
    CSIS_GEOCODING_HOME_URL,
  );
  assert.equal(cdata.ok, true);
  assert.equal(cdata.data.candidates[0].title, "神奈川県横浜市&foo;区");
  const comment = parseGeocodeResponse(
    good.replace("<geodetic>", "<!-- &foo; &#0; --><geodetic>"),
    "神奈川県横浜市西区",
    CSIS_GEOCODING_HOME_URL,
  );
  assert.equal(comment.ok, true);
  assert.equal(comment.data.candidates[0].title, "神奈川県横浜市西区");
  // Caller behavior after rejection: geocodeAddress reports the same
  // parse error (no candidate adopted), and a later normal response
  // through the same caller still succeeds.
  const bodies = [rejected.address, good];
  const fetchFn = async () => new Response(bodies.shift(), { status: 200 });
  const bad = await geocodeAddress("神奈川県横浜市西区", { fetchFn });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.kind, "parse");
  const after = await geocodeAddress("神奈川県横浜市西区", { fetchFn });
  assert.equal(after.ok, true);
  assert.equal(after.data.candidates[0].title, "神奈川県横浜市西区");
});

test("geocodeAddress rejects a non-function fetchFn as invalid-input", async () => {
  for (const fetchFn of ["fetch", 42, null, {}]) {
    const res = await geocodeAddress("神奈川県横浜市西区高島2丁目16-1", { fetchFn });
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "invalid-input");
    assert.match(res.error.message, /fetchFn must be a function/);
  }
});

test("duplicate singleton elements fail closed, never first-wins", () => {
  const candidate =
    "<candidate><address>神奈川県/横浜市/西区/高島</address>" +
    "<longitude>139.6223</longitude><latitude>35.4657</latitude>" +
    "<iLvl>5</iLvl></candidate>";
  const wrap = (head, body = candidate) =>
    `<results><geodetic>wgs1984</geodetic>${head}${body}</results>`;
  // The single-occurrence form still parses and auto-selects as before.
  const good = parseGeocodeResponse(
    wrap("<iConf>5</iConf>"),
    "神奈川県横浜市西区高島",
    CSIS_GEOCODING_HOME_URL,
  );
  assert.equal(good.ok, true);
  assert.equal(good.data.selection.kind, "exact");
  const bad = [
    // iConf 5 then 4: first-wins would auto-adopt an ambiguous hit.
    wrap("<iConf>5</iConf><iConf>4</iConf>"),
    wrap("<iConf>4</iConf><iConf>5</iConf>"),
    // Duplicated datum declaration.
    "<results><geodetic>wgs1984</geodetic><geodetic>tokyo</geodetic>" +
      `<iConf>5</iConf>${candidate}</results>`,
    // Duplicated candidate fields: two coordinates / titles / levels.
    wrap(
      "<iConf>5</iConf>",
      candidate.replace(
        "<latitude>35.4657</latitude>",
        "<latitude>35.4657</latitude><latitude>41.083328</latitude>",
      ),
    ),
    wrap(
      "<iConf>5</iConf>",
      candidate.replace(
        "</address>",
        "</address><address>青森県/上北郡/横浜町</address>",
      ),
    ),
    wrap(
      "<iConf>5</iConf>",
      candidate.replace("<iLvl>5</iLvl>", "<iLvl>5</iLvl><iLvl>3</iLvl>"),
    ),
  ];
  for (const xml of bad) {
    const res = parseGeocodeResponse(
      xml,
      "神奈川県横浜市西区高島",
      CSIS_GEOCODING_HOME_URL,
    );
    assert.equal(res.ok, false, xml);
    assert.equal(res.error.kind, "parse", xml);
    assert.match(res.error.message, /duplicate </, xml);
  }
});

test("parseGeocodeResponse rejects a non-wgs1984 geodetic datum", () => {
  const xml =
    "<results><query>q</query><geodetic>tokyo</geodetic><iConf>5</iConf>" +
    "<candidate><address>神奈川県/横浜市</address><longitude>139.62</longitude>" +
    "<latitude>35.46</latitude></candidate></results>";
  const res = parseGeocodeResponse(xml, "q", CSIS_GEOCODING_HOME_URL);
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "parse");
  assert.match(res.error.message, /geodetic is not wgs1984/);
});

test("CSIS counts singleton nodes without counting XML comments", () => {
  const query = "東京都目黒区駒場";
  const candidate = (address, latitude) =>
    `<candidate><address>${address}</address><longitude>139.68</longitude>` +
    `<latitude>${latitude}</latitude><iLvl>7</iLvl></candidate>`;
  const first = candidate("東京都/目黒区/駒場", "35.66");
  const second = candidate("東京都/町田市/駒場", "35.55");
  const parse = (xml) => parseGeocodeResponse(xml, query, CSIS_GEOCODING_HOME_URL);
  const result = parse(
    "<results><geodetic>wgs1984</geodetic><!-- <iConf>5</iConf> -->" +
    "<iConf>4</iConf>" + first + second + "</results>",
  );
  assert.equal(result.ok, true);
  assert.equal(result.data.selection.kind, "ambiguous");
  assert.equal(result.data.candidates.length, 2);
  const duplicate = parse("<results><geodetic>wgs1984</geodetic><iConf>5</iConf><iConf />" + first + "</results>");
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.error.message, /duplicate <iConf>/);
});

test("Q-01 slice 81: iLvl 0 kept but never auto-selected; -1 is coordinate-unknown", () => {
  const xml = (iLvl, lon = "139.6223", lat = "35.4657") =>
    "<results><query>q</query><geodetic>wgs1984</geodetic><iConf>5</iConf>" +
    "<converted>横浜市西区高島</converted>" +
    `<candidate><address>神奈川県/横浜市/西区/高島</address><longitude>${lon}</longitude>` +
    `<latitude>${lat}</latitude><iLvl>${iLvl}</iLvl></candidate></results>`;
  const query = "神奈川県横浜市西区高島";
  // Official iLvl=0 （レベル不明）: candidate kept with level 0,
  // selection ambiguous with caution, never exact/single.
  const zero = parseGeocodeResponse(xml(0), query, CSIS_GEOCODING_HOME_URL);
  assert.equal(zero.ok, true);
  assert.equal(zero.data.candidates[0].level, 0);
  assert.equal(zero.data.selection.kind, "ambiguous");
  assert.match(zero.data.caution, /iLvl=0/);
  // Official iLvl=-1 （座標不明） with sentinel coordinates:
  // explicit not-found, not a parse error and not a coordinate.
  const unknown = parseGeocodeResponse(
    xml(-1, "-99999.9", "-99999.9"), query, CSIS_GEOCODING_HOME_URL);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.kind, "not-found");
  assert.match(unknown.error.message, /iLvl=-1/);
  const mixed = xml(-1, "-99999.9", "-99999.9").replace(
    "</results>", "<candidate><address>別候補</address><iLvl>9</iLvl></candidate></results>");
  const invalidOrUnknown = parseGeocodeResponse(mixed, query, CSIS_GEOCODING_HOME_URL);
  assert.equal(invalidOrUnknown.ok, false);
  assert.equal(invalidOrUnknown.error.kind, "parse");
  // Normal level still auto-selects exactly as before.
  const normal = parseGeocodeResponse(xml(5), query, CSIS_GEOCODING_HOME_URL);
  assert.equal(normal.ok, true);
  assert.equal(normal.data.selection.kind, "exact");
  assert.equal(normal.data.caution, undefined);
  const fragment = (wire) => wire.match(/<candidate>.*?<\/candidate>/)[0];
  for (const reverse of [false, true]) {
    const omitted = fragment(xml(5)).replace("<iLvl>5</iLvl>", "");
    const duplicateUnknown = [fragment(xml(0)), omitted];
    if (reverse) duplicateUnknown.reverse();
    const unknownWithOmission = parseGeocodeResponse(
      xml(5).replace(fragment(xml(5)), duplicateUnknown.join("")), query, CSIS_GEOCODING_HOME_URL);
    assert.equal(unknownWithOmission.ok, true);
    assert.equal(unknownWithOmission.data.selection.kind, "ambiguous");
    assert.equal(unknownWithOmission.data.candidates[0].level, 0);
    for (const differentCoordinates of [false, true]) {
      const candidates = [fragment(xml(5)), fragment(xml(0, differentCoordinates ? "139.63" : "139.6223"))];
      if (reverse) candidates.reverse();
      const body = xml(5).replace(fragment(xml(5)), candidates.join(""));
      const pair = parseGeocodeResponse(body, query, CSIS_GEOCODING_HOME_URL);
      assert.equal(pair.ok, true);
      assert.equal(pair.data.selection.kind, differentCoordinates ? "ambiguous" : "exact");
      if (!differentCoordinates) assert.equal(pair.data.selection.candidate.level, 5);
    }
  }
  // Non-integer iConf/iLvl spellings and missing geodetic refuse.
  for (const bad of [
    xml(5).replace("<iConf>5</iConf>", "<iConf>5.0</iConf>"),
    xml(5).replace("<iConf>5</iConf>", "<iConf>+5</iConf>"),
    xml("5.0"),
    xml(9),
    xml(5).replace("<geodetic>wgs1984</geodetic>", ""),
  ]) {
    const res = parseGeocodeResponse(bad, query, CSIS_GEOCODING_HOME_URL);
    assert.equal(res.ok, false, bad);
    assert.equal(res.error.kind, "parse", bad);
  }
});

test("parseGeocodeResponse drops candidates whose title carries controls", () => {
  const good = { address: "神奈川県/横浜市/西区/高島", lon: 139.6223, lat: 35.4657, iLvl: 5 };
  for (const badAddress of [
    "神奈川県/横浜市\n- 偽候補 (35.0, 139.0)",
    "神奈川県/横浜\t市",
    "神奈川県/横浜市&#x9;西区",
    "神奈川県/横浜市&#xa;西区",
  ]) {
    const res = parseGeocodeResponse(
      csisXml(5, [{ ...good, address: badAddress }, good]),
      "神奈川県横浜市西区高島",
      CSIS_GEOCODING_HOME_URL,
    );
    assert.equal(res.ok, true, JSON.stringify(badAddress));
    assert.deepEqual(res.data.candidates.map((c) => c.title), ["神奈川県横浜市西区高島"]);
  }
  // Every candidate unusable stays a parse error, never a
  // fabricated or control-carrying title.
  const allBad = parseGeocodeResponse(
    csisXml(5, [{ ...good, address: "横浜\n市" }]),
    "横浜市",
    CSIS_GEOCODING_HOME_URL,
  );
  assert.equal(allBad.ok, false);
  assert.equal(allBad.error.kind, "parse");
});

test("display-omitted CSIS titles do not make an ambiguous address adoptable", () => {
  const good = { address: "横浜市/西区", lon: 139.6223, lat: 35.4657, iLvl: 5 };
  const query = "横浜市西区";
  for (const iLvl of [0, 5]) {
    const hidden = { ...good, lon: 139.7, address: "横浜市&#x9;西区", iLvl };
    const res = parseGeocodeResponse(csisXml(5, [good, hidden]), query, CSIS_GEOCODING_HOME_URL);
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.selection, { kind: "ambiguous", candidates: res.data.candidates });
    assert.deepEqual(res.data.candidates.map((c) => c.title), [query]);
    assert.match(res.data.caution, /自動採用せず/);
    assert.doesNotMatch(JSON.stringify(res.data), /横浜市\\t西区/);
  }

  const unrelated = { ...good, address: "川崎市&#x9;中原区" };
  const exact = parseGeocodeResponse(csisXml(5, [good, unrelated]), query, CSIS_GEOCODING_HOME_URL);
  assert.equal(exact.ok, true);
  assert.equal(exact.data.selection.kind, "exact");
  assert.equal(exact.data.selection.candidate.lon, good.lon);
  const filteredWinner = parseGeocodeResponse(csisXml(5, [
    { ...good, address: "横浜市&#x9;西区" }, { ...good, address: "川崎市中原区" },
  ]), query, CSIS_GEOCODING_HOME_URL);
  assert.equal(filteredWinner.ok, true);
  assert.equal(filteredWinner.data.selection.kind, "ambiguous");
});
