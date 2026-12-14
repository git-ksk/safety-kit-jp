import assert from "node:assert/strict";
import { test } from "node:test";
import { DATA_CACHE, PREFECTURES, readPrefectureStorage } from "../public/logic.js";

const pref = PREFECTURES[0];
const v2Path = `data/v2/${pref.code}.json`;
const legacyPath = `data/${pref.code}.json`;
const row = [0, "架空施設", "架空住所", 43, 141, 1, "", ""];
const v2Row = [...row, "備考原文", null, null];
const savedLegacy = { code: pref.code, prefecture: pref.name, rows: [row], retrievedAt: "2026-12-08T00:00:00Z" };
const savedV2 = {
  code: pref.code, prefecture: pref.name, rows: [v2Row],
  retrievedAt: "2026-12-14T00:00:00Z", rowFormatVersion: 2,
};
// entries: path -> Response | Error | undefined (absent)
function cacheWith(entries) {
  return {
    async match(url, options) {
      assert.ok(url === v2Path || url === legacyPath, `unexpected path ${url}`);
      assert.deepEqual(options, { cacheName: DATA_CACHE });
      const result = entries[url];
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

test("inventory checks only the current cache, with no open or write requirement", async () => {
  assert.deepEqual(
    await readPrefectureStorage(cacheWith({ [legacyPath]: Response.json(savedLegacy) }), pref),
    { state: "saved", retrievedAt: savedLegacy.retrievedAt, generation: "legacy" },
  );
  assert.deepEqual(
    await readPrefectureStorage(cacheWith({
      [legacyPath]: Response.json({ prefecture: pref.name, rows: [row] }),
    }), pref),
    { state: "saved", retrievedAt: null, generation: "legacy" },
  );
  assert.deepEqual(await readPrefectureStorage(cacheWith({}), pref), { state: "missing" });
});

test("saved v1-only data stays usable after the shell update; v2 is preferred when both exist", async () => {
  // Only the legacy key an older shell saved: still saved (offline
  // usable, conditions not-collected), never reported missing.
  assert.deepEqual(
    await readPrefectureStorage(cacheWith({ [legacyPath]: Response.json(savedLegacy) }), pref),
    { state: "saved", retrievedAt: savedLegacy.retrievedAt, generation: "legacy" },
  );
  assert.deepEqual(
    await readPrefectureStorage(cacheWith({ [v2Path]: Response.json(savedV2) }), pref),
    { state: "saved", retrievedAt: savedV2.retrievedAt, generation: "v2" },
  );
  assert.deepEqual(
    await readPrefectureStorage(cacheWith({
      [v2Path]: Response.json(savedV2),
      [legacyPath]: Response.json(savedLegacy),
    }), pref),
    { state: "saved", retrievedAt: savedV2.retrievedAt, generation: "v2" },
  );
  // A broken v2 entry does not hide a usable legacy copy.
  assert.deepEqual(
    await readPrefectureStorage(cacheWith({
      [v2Path]: new Response("malformed JSON"),
      [legacyPath]: Response.json(savedLegacy),
    }), pref),
    { state: "saved", retrievedAt: savedLegacy.retrievedAt, generation: "legacy" },
  );
});

test("wrong region, damaged data and storage errors are unknown, not unsaved", async () => {
  for (const response of [
    Response.json({ ...savedLegacy, code: "02" }),
    Response.json({ ...savedLegacy, prefecture: "別の地域" }),
    Response.json({ ...savedLegacy, rows: [row, [0]] }),
    Response.json({ ...savedLegacy, rows: [] }),
    new Response("malformed JSON"),
    new Response("not available", { status: 404 }),
    new Error("storage blocked"),
  ]) {
    assert.deepEqual(
      await readPrefectureStorage(cacheWith({ [legacyPath]: response }), pref),
      { state: "unknown" },
    );
    assert.deepEqual(
      await readPrefectureStorage(cacheWith({ [v2Path]: response }), pref),
      { state: "unknown" },
    );
  }
  assert.deepEqual(await readPrefectureStorage(undefined, pref), { state: "unknown" });
});
