import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { getTsunami, parseTsunamiBulletin } from "../dist/tsunami.js";
import { parseTyphoonBulletin } from "../dist/typhoon.js";
import { readRiverFloodBulletin } from "../dist/river-flood.js";

// Real operational bulletins from the NII archive and the JMA feed
// (see fixtures/ARCHIVE.md for provenance and terms for each).
// These pin the parsers against real wire format,
// not only synthetic fixtures: VTSE41 warning / partial clear / full
// clear in one event series, VPTW60 active + dissipation, and VXKO55
// level 4 / level 5 inundation / level-2 cancellation.
const fixture = (name) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const JMA = "https://www.data.jma.go.jp/developer/xml/data/";

test("archive VTSE41: warning, partial clear and full clear parse", () => {
  const warning = parseTsunamiBulletin(
    fixture("tsunami-vtse41-20250730-warning.xml"), JMA + "x.xml");
  assert.equal(warning.ok, true);
  assert.equal(warning.data.infoType, "発表");
  assert.ok(warning.data.eventIds.includes("20250730082807"));
  assert.equal(warning.data.items.length, 66);
  const grades = new Set(warning.data.items.map((i) => i.grade));
  assert.ok(grades.has("warning") && grades.has("advisory"));

  const partial = parseTsunamiBulletin(
    fixture("tsunami-vtse41-20250731-partial-clear.xml"), JMA + "x.xml");
  assert.equal(partial.ok, true);
  const partialGrades = new Set(partial.data.items.map((i) => i.grade));
  assert.ok(partialGrades.has("advisory") && partialGrades.has("forecast"));
  assert.ok(!partialGrades.has("warning") && !partialGrades.has("major-warning"));

  const cleared = parseTsunamiBulletin(
    fixture("tsunami-vtse41-20250731-cleared.xml"), JMA + "x.xml");
  assert.equal(cleared.ok, true);
  assert.ok(cleared.data.items.length === 66);
  assert.ok(cleared.data.items.every((i) => i.grade === "forecast"));
});

test("live-feed VTSE41: forecast-only bulletin parses and retains freshness flags (B3)", async (t) => {
  // Retrieved 2026-12-20 from the operational eqvol_l feed; see
  // fixtures/ARCHIVE.md. A forecast-only (若干の海面変動) bulletin:
  // five areas, no warning/advisory grade anywhere.
  const xml = fixture("tsunami-vtse41-20261218-forecast.xml");
  const url = JMA + "20261218130055_0_VTSE41_010000.xml";
  const r = parseTsunamiBulletin(xml, url);
  assert.equal(r.ok, true);
  assert.equal(r.data.infoType, "発表");
  assert.equal(r.data.status, "通常");
  assert.deepEqual(r.data.eventIds, ["20261218215508"]);
  assert.equal(r.data.reportDateTime, "2026-12-18T22:00:00+09:00");
  assert.equal(r.data.validDateTime, "2026-12-19T11:00:00+09:00");
  assert.equal(r.data.items.length, 5);
  assert.ok(r.data.items.every(
    (i) => i.grade === "forecast" && i.kindCode === "71"));

  // Exercise feed selection and current-state flags without live requests.
  const feedUrl = "https://www.data.jma.go.jp/developer/xml/feed/eqvol_l.xml";
  const feed = '<feed xmlns="http://www.w3.org/2005/Atom"><entry>' +
    '<title>津波予報</title><updated>2026-12-18T13:00:55Z</updated>' +
    '<link href="' + url + '"/></entry></feed>';
  const fetchFn = async (requestUrl) => {
    if (requestUrl === feedUrl) return new Response(feed);
    assert.equal(requestUrl, url);
    return new Response(xml);
  };
  let now = Date.parse("2026-12-18T22:30:00+09:00");
  t.mock.method(Date, "now", () => now);
  const fresh = await getTsunami({ feedUrl, fetchFn });
  assert.equal(fresh.ok, true, JSON.stringify(fresh.error));
  assert.equal(fresh.data.state, "forecast-only");
  assert.equal(fresh.data.expired, false);
  assert.notEqual(fresh.data.stale, true);
  now = Date.parse("2026-12-20T11:01:00+09:00");
  const old = await getTsunami({ feedUrl, fetchFn });
  assert.equal(old.ok, true, JSON.stringify(old.error));
  assert.equal(old.data.state, "forecast-only");
  assert.equal(old.data.expired, true);
  assert.equal(old.data.stale, true);
});

test("archive VPTW60: active typhoon and dissipation parse", () => {
  for (const name of [
    "typhoon-vptw60-20261022-active.xml",
    "typhoon-vptw60-20261024-active.xml",
  ]) {
    const r = parseTyphoonBulletin(fixture(name), JMA + "x.xml");
    assert.equal(r.ok, true, name);
    assert.equal(r.data.eventId, "TC2636");
    assert.equal(r.data.ended, false);
    assert.ok(r.data.forecasts.length > 0);
    assert.ok(r.data.analysis.centralPressureHpa > 0);
  }
  const ended = parseTyphoonBulletin(
    fixture("typhoon-vptw60-20261025-dissipated.xml"), JMA + "x.xml");
  assert.equal(ended.ok, true);
  assert.equal(ended.data.ended, true);
  assert.equal(ended.data.name, "CHAMPI");
  assert.equal(ended.data.number, "2630");
  assert.match(ended.data.remark, /台風消滅/);
  assert.deepEqual(ended.data.forecasts, []);
});

test("archive VXKO55: level 4, level 5 inundation and clearing parse", () => {
  const now = Date.parse("2026-10-23T00:00:00+09:00");
  const read = (name, id) => readRiverFloodBulletin(
    fixture(name),
    { name: "気象庁防災情報XML（加工）", url: JMA + id + ".xml",
      retrievedAt: new Date(now).toISOString() },
    now);
  const l4 = read("river-vxko55-20261021-level4.xml",
    "20261021091533_0_VXKO55_050000");
  assert.equal(l4.ok, true);
  assert.equal(l4.data.level, 4);
  assert.equal(l4.data.kindStatus, "new");
  assert.equal(l4.data.forecastArea.code, "820210000100");

  const l5 = read("river-vxko55-20261021-level5.xml",
    "20261021111514_0_VXKO55_050000");
  assert.equal(l5.ok, true);
  assert.equal(l5.data.level, 5);
  assert.equal(l5.data.kindCode, "51");
  assert.match(l5.data.headlineText, /氾濫発生/);

  const cleared = read("river-vxko55-20261022-cleared.xml",
    "20261021212015_0_VXKO55_050000");
  assert.equal(cleared.ok, true);
  assert.equal(cleared.data.level, 2);
  assert.equal(cleared.data.kindStatus, "level2-cancelled");
});
