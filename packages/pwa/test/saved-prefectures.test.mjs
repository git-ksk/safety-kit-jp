import assert from "node:assert/strict";
import { test } from "node:test";
import { DATA_CACHE, PREFECTURES, readPrefectureStorage } from "../public/logic.js";

const pref = PREFECTURES[0];
const row = [0, "架空施設", "架空住所", 43, 141, 1, "", ""];
const saved = { code: pref.code, prefecture: pref.name, rows: [row], retrievedAt: "2026-12-08T00:00:00Z" };
function cacheWith(result) {
  return {
    async match(url, options) {
      assert.equal(url, `data/${pref.code}.json`);
      assert.deepEqual(options, { cacheName: DATA_CACHE });
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

test("inventory checks only the current cache, with no open or write requirement", async () => {
  assert.deepEqual(await readPrefectureStorage(cacheWith(Response.json(saved)), pref), {
    state: "saved", retrievedAt: saved.retrievedAt,
  });
  assert.deepEqual(await readPrefectureStorage(cacheWith(Response.json({
    prefecture: pref.name, rows: [row],
  })), pref), { state: "saved", retrievedAt: null });
  assert.deepEqual(await readPrefectureStorage(cacheWith(undefined), pref), { state: "missing" });
});

test("wrong region, damaged data and storage errors are unknown, not unsaved", async () => {
  for (const response of [
    Response.json({ ...saved, code: "02" }),
    Response.json({ ...saved, prefecture: "別の地域" }),
    Response.json({ ...saved, rows: [row, [0]] }),
    Response.json({ ...saved, rows: [] }),
    new Response("malformed JSON"),
    new Response("not available", { status: 404 }),
    new Error("storage blocked"),
  ]) {
    assert.deepEqual(await readPrefectureStorage(cacheWith(response), pref), { state: "unknown" });
  }
  assert.deepEqual(await readPrefectureStorage(undefined, pref), { state: "unknown" });
});
