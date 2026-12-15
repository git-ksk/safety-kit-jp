import assert from "node:assert/strict";
import { test } from "node:test";
import { DATA_CACHE, PREFECTURES, readPrefectureStorage, selectSavedPrefecture, fetchValidatedPrefecture, saveRefreshedPrefecture } from "../public/logic.js";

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
      return result?.clone();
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

test("the inventory and search select the same complete generation", async () => {
  for (const bad of [
    Response.json({ ...savedV2, rows: [v2Row, [0]] }),
    Response.json(savedLegacy), // well-formed content at the wrong version path
    new Response("service unavailable", { status: 503 }),
  ]) {
    const entries = { [v2Path]: bad, [legacyPath]: Response.json(savedLegacy) };
    const inventory = await readPrefectureStorage(cacheWith(entries), pref);
    const search = await selectSavedPrefecture(pref, async (path) => entries[path]?.clone());
    assert.equal(inventory.generation, "legacy");
    assert.equal(search.generation, inventory.generation);
    assert.equal(search.data.retrievedAt, inventory.retrievedAt);
  }
});

test("verified 404 rollback with an explicit refresh cannot resurrect the saved v2 on restart", async () => {
  const otherV2 = "data/v2/02.json";
  const entries = new Map([[v2Path, Response.json(savedV2)], [otherV2, new Response("other prefecture")]]);
  const cache = {
    match: async (path) => entries.get(path)?.clone(),
    put: async (path, value) => entries.set(path, value.clone()),
    delete: async (path) => entries.delete(path),
  };
  const oldManifest = { source: { attribution: "試験" }, retrievedAt: savedLegacy.retrievedAt,
    prefectureCounts: { [pref.name]: 1 } };
  const get = async (url) => {
    if (url === "data/v2/manifest.json") return new Response("", { status: 404 });
    if (url === "data/manifest.json") return Response.json(oldManifest);
    if (url === legacyPath) return Response.json(savedLegacy);
    throw new Error("unexpected request");
  };
  assert.equal((await selectSavedPrefecture(pref, cache.match)).generation, "v2");
  const rollback = await fetchValidatedPrefecture(pref, get);
  await assert.rejects(saveRefreshedPrefecture({
    ...cache, put: async () => { throw new Error("quota"); },
  }, pref, rollback), /quota/);
  assert.equal((await selectSavedPrefecture(pref, cache.match)).generation, "v2");
  await saveRefreshedPrefecture(cache, pref, rollback);
  assert.equal((await selectSavedPrefecture(pref, cache.match)).generation, "legacy");
  assert.equal(entries.has(v2Path), false);
  assert.equal(entries.has(otherV2), true);
});

test("server failure is not evidence of v2 withdrawal", async () => {
  await assert.rejects(fetchValidatedPrefecture(pref, async (url) => {
    assert.equal(url, "data/v2/manifest.json");
    return new Response("", { status: 503 });
  }), /503/);
});

test("either Cache Storage put failing preserves the previous searchable copy", async () => {
  const newerV2 = { ...savedV2, retrievedAt: "2026-12-15T00:00:00Z" };
  const manifestPath = "data/v2/manifest.json";
  for (const failPath of [manifestPath, v2Path]) {
    const entries = new Map([[v2Path, Response.json(savedV2)]]);
    const cache = {
      match: async (path) => entries.get(path)?.clone(),
      put: async (path, response) => {
        if (path === failPath) throw new Error("quota");
        entries.set(path, response.clone());
      },
      delete: async (path) => entries.delete(path),
    };
    await assert.rejects(saveRefreshedPrefecture(cache, pref, {
      plan: { generation: "v2", manifest: manifestPath, prefecture: v2Path },
      manifestRes: Response.json({ retrievedAt: newerV2.retrievedAt }),
      prefRes: Response.json(newerV2),
    }), /quota/);
    const saved = await selectSavedPrefecture(pref, cache.match);
    assert.equal(saved.data.retrievedAt, savedV2.retrievedAt);
    // The new manifest must not remain beside the old prefecture file.
    assert.equal(entries.has(manifestPath), false);
  }
});

// C2 slice 3: Cache Storage has no multi-entry transaction, so a
// write failure part-way (quota) must restore the previous
// generation whole, never mix a new manifest with old data or leave
// a withdrawn v2 copy to resurrect after a legacy save.
function entryCache(entries, { failPutOnce = null, failDelete = false, failMatch = null } = {}) {
  let putFailed = false;
  return {
    match: async (path) => {
      if (path === failMatch) throw new Error("storage blocked");
      return entries.get(path)?.clone();
    },
    put: async (path, response) => {
      if (path === failPutOnce && !putFailed) {
        putFailed = true;
        throw new Error("quota");
      }
      entries.set(path, response.clone());
    },
    delete: async (path) => {
      if (failDelete) throw new Error("quota");
      return entries.delete(path);
    },
  };
}

test("quota on the prefecture write restores the previous manifest too", async () => {
  const manifestPath = "data/v2/manifest.json";
  const entries = new Map([
    [manifestPath, Response.json({ retrievedAt: savedV2.retrievedAt })],
    [v2Path, Response.json(savedV2)],
  ]);
  const cache = entryCache(entries, { failPutOnce: v2Path });
  await assert.rejects(saveRefreshedPrefecture(cache, pref, {
    plan: { generation: "v2", manifest: manifestPath, prefecture: v2Path },
    manifestRes: Response.json({ retrievedAt: "2026-12-15T00:00:00Z" }),
    prefRes: Response.json({ ...savedV2, retrievedAt: "2026-12-15T00:00:00Z" }),
  }), /quota/);
  assert.equal((await entries.get(manifestPath).clone().json()).retrievedAt, savedV2.retrievedAt);
  assert.equal((await selectSavedPrefecture(pref, cache.match)).data.retrievedAt, savedV2.retrievedAt);
});

test("a failed v2 retirement restores the legacy generation whole", async () => {
  const manifestPath = "data/manifest.json";
  const entries = new Map([
    [manifestPath, Response.json({ retrievedAt: savedLegacy.retrievedAt })],
    [legacyPath, Response.json(savedLegacy)],
    [v2Path, Response.json(savedV2)],
  ]);
  const cache = entryCache(entries, { failDelete: true });
  await assert.rejects(saveRefreshedPrefecture(cache, pref, {
    plan: { generation: "legacy", manifest: manifestPath, prefecture: legacyPath },
    manifestRes: Response.json({ retrievedAt: "2026-12-15T00:00:00Z" }),
    prefRes: Response.json({ ...savedLegacy, retrievedAt: "2026-12-15T00:00:00Z" }),
  }), /quota/);
  assert.equal((await entries.get(manifestPath).clone().json()).retrievedAt, savedLegacy.retrievedAt);
  assert.equal((await entries.get(legacyPath).clone().json()).retrievedAt, savedLegacy.retrievedAt);
  assert.equal(entries.has(v2Path), true);
});

test("an unreadable snapshot aborts the save before any write", async () => {
  const entries = new Map([[v2Path, Response.json(savedV2)]]);
  const cache = entryCache(entries, { failMatch: "data/v2/manifest.json" });
  cache.put = async () => assert.fail("no write when the snapshot cannot be read");
  cache.delete = async () => assert.fail("no delete when the snapshot cannot be read");
  await assert.rejects(saveRefreshedPrefecture(cache, pref, {
    plan: { generation: "v2", manifest: "data/v2/manifest.json", prefecture: v2Path },
    manifestRes: Response.json({ retrievedAt: "2026-12-15T00:00:00Z" }),
    prefRes: Response.json({ ...savedV2, retrievedAt: "2026-12-15T00:00:00Z" }),
  }), /storage blocked/);
});

test("quota with no prior copy removes the just-written manifest", async () => {
  const entries = new Map();
  const cache = entryCache(entries, { failPutOnce: v2Path });
  await assert.rejects(saveRefreshedPrefecture(cache, pref, {
    plan: { generation: "v2", manifest: "data/v2/manifest.json", prefecture: v2Path },
    manifestRes: Response.json({ retrievedAt: "2026-12-15T00:00:00Z" }),
    prefRes: Response.json(savedV2),
  }), /quota/);
  assert.equal(entries.size, 0);
});
