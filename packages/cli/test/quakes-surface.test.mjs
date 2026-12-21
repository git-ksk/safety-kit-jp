import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../dist/index.js";

// Q-05 slice 21: time is the occurrence, not report issue time. Keep
// both CLI formats on the same fixed retrieval clock and HTTP mock.
const NOW = Date.parse("2026-12-08T00:00:00Z");
const DAY = 24 * 60 * 60_000;
function jstTime(ms) {
  return new Date(ms + 9 * 3600_000).toISOString().slice(0, 19)
    .replace("T", " ").replaceAll("-", "/");
}
function quake(time, domesticTsunami) {
  return {
    code: 551,
    earthquake: {
      domesticTsunami,
      hypocenter: { depth: 30, latitude: 35.4, longitude: 139.6, magnitude: 4.2, name: "神奈川県東部" },
      maxScale: 45,
      time,
    },
    issue: { type: "DetailScale" },
  };
}
async function runQuakes(t, rows, args) {
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    assert.match(String(url), /^https:\/\/api\.p2pquake\.net\/v2\/jma\/quake\?/);
    return new Response(JSON.stringify(rows));
  });
  const logs = [], errors = [];
  const log = t.mock.method(console, "log", (...v) => logs.push(v.join(" ")));
  const error = t.mock.method(console, "error", (...v) => errors.push(v.join(" ")));
  try {
    assert.equal(await main(["quakes", ...args]), 0, errors.join("\n"));
    return logs.join("\n");
  } finally {
    fetch.mock.restore(); log.mock.restore(); error.mock.restore();
  }
}

test("quakes CLI keeps stale list and unknown tsunami together (Q-05 slice 21)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const now = NOW;
  const newest = jstTime(now - 49 * 3600_000);
  const rows = [quake(jstTime(now - 50 * 3600_000), "None"), quake(newest, "Unknown")];
  const human = await runQuakes(t, rows, ["--quiet"]);
  assert.match(human, /最近の地震情報: 2報/);
  assert.match(human, /この一覧で最も新しい地震も発生から24時間を超えています（鮮度注意）/);
  assert.match(human, /最近地震がないことや現在の状況を示すものではありません/);
  assert.match(human, /報告時点の国内津波区分: 不明（津波なしではありません）/);
  const parsed = JSON.parse(await runQuakes(t, rows, ["--json"]));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.length, 2);
  assert.equal(parsed.quakesFreshness.newestQuakeTime, newest);
  assert.equal(parsed.quakesFreshness.freshness, "known");
  assert.equal(parsed.quakesFreshness.stale, true);
  assert.equal(parsed.quakesFreshness.ageAtRetrievalMinutes, 49 * 60);
  assert.equal(parsed.data.find((q) => q.time === newest).tsunami, "Unknown");
  assert.ok(parsed.source && parsed.disclaimer);
});

test("quakes CLI applies the strict 24-hour occurrence threshold in both formats", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  for (const [ageMs, stale] of [[DAY - 1000, false], [DAY, false], [DAY + 1000, true]]) {
    const rows = [quake(jstTime(NOW - ageMs), "None")];
    const human = await runQuakes(t, rows, ["--quiet"]);
    assert.equal(human.includes("鮮度注意"), stale);
    assert.doesNotMatch(human, /鮮度を判定できません/);
    const parsed = JSON.parse(await runQuakes(t, rows, ["--json"]));
    assert.equal(parsed.quakesFreshness.stale, stale);
    assert.equal(parsed.quakesFreshness.freshness, "known");
    assert.equal(parsed.quakesFreshness.ageAtRetrievalMinutes, Math.floor(ageMs / 60_000));
  }
});

test("quakes CLI does not turn an empty list or a future occurrence into fresh data", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  for (const [rows, reason, notice] of [
    [[], "no-quakes", /取得・絞り込み範囲では0件です。最新状況は未確認です/],
    [[quake(jstTime(NOW + 1000), "Unknown")], "future-quake-time", /鮮度を判定できません/],
  ]) {
    assert.match(await runQuakes(t, rows, ["--quiet"]), notice);
    const parsed = JSON.parse(await runQuakes(t, rows, ["--json"]));
    assert.equal(parsed.quakesFreshness.freshness, "unknown");
    assert.equal(parsed.quakesFreshness.freshnessUnknownReason, reason);
    assert.equal(parsed.quakesFreshness.stale, null);
  }
});
