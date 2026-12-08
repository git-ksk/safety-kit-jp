import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchText,
  getHazardAt,
  getQuakes,
  getWarnings,
  parseQuakes,
  parseWarningBulletin,
  USER_AGENT,
} from "../dist/index.js";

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
