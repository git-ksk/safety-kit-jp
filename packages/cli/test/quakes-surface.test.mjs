import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../dist/index.js";

// Q-05 slice 21: an old quake list must not read as "recent". The
// newest report being >24h old caveats in both CLI representations,
// together with the unknown-tsunami disclosure; a fresh list (the
// counterexample) shows no caveat. Times are relative to the real
// retrieval instant because retrievedAt is stamped by core.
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
  const now = Date.now();
  const newest = jstTime(now - 49 * 3600_000);
  const rows = [quake(newest, "Unknown"), quake(jstTime(now - 50 * 3600_000), "None")];
  const human = await runQuakes(t, rows, ["--quiet"]);
  assert.match(human, /最近の地震情報: 2報/);
  assert.match(human, /最新の地震報告でも発生から24時間以上過ぎています（鮮度注意）/);
  assert.match(human, /最近地震がないことや現在の状況を示すものではありません/);
  assert.match(human, /報告時点の国内津波区分: 不明（津波なしではありません）/);
  const parsed = JSON.parse(await runQuakes(t, rows, ["--json"]));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.length, 2);
  assert.equal(parsed.quakesFreshness.newestQuakeTime, newest);
  assert.equal(parsed.quakesFreshness.freshness, "known");
  assert.equal(parsed.quakesFreshness.stale, true);
  assert.ok(parsed.quakesFreshness.ageAtRetrievalMinutes >= 49 * 60 - 2);
  assert.ok(parsed.source && parsed.disclaimer);
});

test("quakes CLI shows no freshness caveat for a fresh list (Q-05 slice 21)", async (t) => {
  const rows = [quake(jstTime(Date.now() - 3600_000), "None")];
  const human = await runQuakes(t, rows, ["--quiet"]);
  assert.doesNotMatch(human, /鮮度注意|鮮度を判定できません/);
  const parsed = JSON.parse(await runQuakes(t, rows, ["--json"]));
  assert.equal(parsed.quakesFreshness.stale, false);
  assert.equal(parsed.quakesFreshness.freshness, "known");
});
