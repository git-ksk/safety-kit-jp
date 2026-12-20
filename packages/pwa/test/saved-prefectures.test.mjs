import assert from "node:assert/strict";
import { test } from "node:test";
import { DATA_CACHE, MAX_PREFECTURE_BYTES, PREFECTURES, readPrefectureStorage, selectSavedPrefecture, fetchValidatedPrefecture, saveRefreshedPrefecture, savedPrefectureBundlePath, assertRefreshNotRolledBack, assertV2OfferStillCurrent, refreshPlan } from "../public/logic.js";

const pref = PREFECTURES[0];
const v2Path = `data/v2/${pref.code}.json`;
const bundlePath = savedPrefectureBundlePath(pref.code);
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
      assert.ok(url === bundlePath || url === v2Path || url === legacyPath, `unexpected path ${url}`);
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
  assert.equal(entries.has(v2Path), true, "old shell keys remain untouched");
  assert.equal(entries.has(bundlePath), true);
  assert.equal(entries.has(otherV2), true);
});

test("server failure is not evidence of v2 withdrawal", async () => {
  await assert.rejects(fetchValidatedPrefecture(pref, async (url) => {
    assert.equal(url, "data/v2/manifest.json");
    return new Response("", { status: 503 });
  }), /503/);
});

const fixture = (file) => ({
  plan: refreshPlan(pref.code, "legacy"),
  manifest: { source: { attribution: "試験" },
    retrievedAt: file.retrievedAt, prefectureCounts: { [pref.name]: file.rows.length } },
  prefBytes: new TextEncoder().encode(JSON.stringify(file)),
});

test("failed atomic put cannot delete another tab's successful save or old-shell keys", async () => {
  const oldManifest = Response.json({ retrievedAt: savedLegacy.retrievedAt });
  const oldV2 = Response.json(savedV2);
  const entries = new Map([["data/manifest.json", oldManifest], [v2Path, oldV2]]);
  const match = async (path) => entries.get(path)?.clone();
  const cache = {
    match,
    put: async (path, res) => {
      assert.equal(path, bundlePath);
      entries.set(path, res);
    },
    delete: () => assert.fail("never deletes old cache entries"),
  };
  await saveRefreshedPrefecture(cache, pref, fixture(savedLegacy));
  const first = await entries.get(bundlePath).clone().text();
  const newer = { ...savedLegacy, retrievedAt: "2026-12-15T00:00:00Z" };
  await assert.rejects(saveRefreshedPrefecture({
    ...cache, put: async (path) => {
      assert.equal(path, bundlePath);
      assert.equal(await entries.get(path).clone().text(), first);
      throw new Error("quota");
    },
  }, pref, fixture(newer)), /quota/);
  assert.equal(await entries.get(bundlePath).clone().text(), first);
  assert.equal(entries.get("data/manifest.json"), oldManifest);
  assert.equal(entries.get(v2Path), oldV2);
  assert.deepEqual(await readPrefectureStorage(cacheWith(Object.fromEntries(entries)), pref),
    {state:"saved", retrievedAt:savedLegacy.retrievedAt, generation:"legacy"});
});
test("cached bundle is authoritative; invalid or unreadable never falls back to old bytes", async () => {
  for (const invalid of [Response.json({schema:0}), new Error("storage blocked")]) {
    const entries = {[bundlePath]:invalid, [v2Path]:Response.json(savedV2)};
    const match = async (path) => {
      assert.equal(path, bundlePath, "must not read old v2 behind a bundle");
      if (invalid instanceof Error) throw invalid;
      return invalid.clone();
    };
    assert.deepEqual(await selectSavedPrefecture(pref, match), {state:"unknown"});
    assert.deepEqual(await readPrefectureStorage(cacheWith(entries), pref), {state:"unknown"});
    const check = () => assertRefreshNotRolledBack(pref, {
      plan: refreshPlan(pref.code,"legacy"),
      data: { retrievedAt: savedLegacy.retrievedAt, records: [] },
    }, match);
    if (invalid instanceof Error) await assert.rejects(check, /更新を中止/);
    else await assert.doesNotReject(check);

  }
});
test("preparation failure never calls Cache.put", async () => {
  const candidate = fixture(savedLegacy);
  candidate.prefBytes = new TextEncoder().encode("bad");
  await assert.rejects(saveRefreshedPrefecture({
    put: () => assert.fail("must validate complete body before writing"),
  }, pref, candidate), SyntaxError);
});

test("a v2 response acquired before a legacy withdrawal cannot be committed late", async () => {
  const entries = new Map();
  const match = async (path) => entries.get(path)?.clone();
  await saveRefreshedPrefecture({put: async (path, res) => entries.set(path, res)}, pref, fixture(savedLegacy));
  const plan = refreshPlan(pref.code, "v2");
  const manifest = { rowFormatVersion: 2, retrievedAt: savedV2.retrievedAt,
    prefectureSha256: {[pref.code]: "a".repeat(64)} };
  const result = { plan, data: { rowFormatVersion: 2, retrievedAt: manifest.retrievedAt, records: [] } };
  await assert.rejects(assertRefreshNotRolledBack(pref, result, match), /更新を中止/);
  for (const reply of [new Response("", {status:404}),
    Response.json({...manifest, prefectureSha256:{[pref.code]:"b".repeat(64)}})]) {
    await assert.rejects(assertRefreshNotRolledBack(pref, result, match, null,
      () => assertV2OfferStillCurrent(pref, plan, manifest, async () => reply)), /更新を中止/);
    assert.equal((await selectSavedPrefecture(pref, match)).generation, "legacy");
  }
  await assert.doesNotReject(assertRefreshNotRolledBack(pref, result, match, null,
    () => assertV2OfferStillCurrent(pref, plan, manifest, async () => Response.json(manifest))));
});

test("an unreadable bundle body is distinct from a readable damaged bundle", async () => {
  const result = { plan: refreshPlan(pref.code,"legacy"),
    data: { retrievedAt: savedLegacy.retrievedAt, records: [] } };
  const unreadable = new Response(new ReadableStream({
    start(controller) { controller.error(new Error("body I/O")); },
  }));
  await assert.rejects(assertRefreshNotRolledBack(pref,result,async()=>unreadable), /更新を中止/);
  const entries = new Map([[bundlePath,new Response("truncated JSON")]]);
  const match = async (path)=>entries.get(path)?.clone();
  await assert.doesNotReject(assertRefreshNotRolledBack(pref,result,match));
  await saveRefreshedPrefecture({put:async (path,value)=>entries.set(path,value)},pref,fixture(savedLegacy));
  assert.equal((await selectSavedPrefecture(pref,match)).state,"saved");
});

test("a saved v2 county from the previous shell reopens without altering condition text", async () => {
  // v62 accepted these valid characters in free text. Construct its
  // persisted bundle without running the new shell's write validator.
  const remarks = "備考 \u1820\u180b\u2028別館\u20292階 a\u034f\u0301";
  const file = { ...savedV2, rows: [[...row, remarks, null, null]] };
  const body = JSON.stringify(file);
  const bytes = new TextEncoder().encode(body);
  const sha = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
  const manifest = { source: { attribution: "試験" }, rowFormatVersion: 2,
    retrievedAt: file.retrievedAt, prefectureCounts: { [pref.name]: 1 },
    prefectureSha256: { [pref.code]: sha } };
  const stored = { schema: 1, code: pref.code, generation: "v2", manifest, body };
  for (const [path, payload] of [[bundlePath, stored], [v2Path, file]]) {
    const reopened = await selectSavedPrefecture(pref, async (key) =>
      key === path ? Response.json(payload) : undefined);
    assert.equal(reopened.state, "saved", path);
    assert.equal(reopened.generation, "v2");
    assert.equal(reopened.data.skipped, 0);
    assert.deepEqual(reopened.data.records[0].conditions.remarks, { status: "stated", text: remarks });
  }
});

test("v2 stores and verifies the original bytes in the same bundle", async () => {
  const plan = refreshPlan(pref.code, "v2");
  const raw = "\uFEFF" + JSON.stringify(savedV2, null, 2);
  const bytes = new TextEncoder().encode(raw);
  const sha = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
  const manifest = { source: {attribution:"試験"}, rowFormatVersion:2,
    retrievedAt:savedV2.retrievedAt, prefectureCounts:{[pref.name]:1},
    prefectureSha256:{[pref.code]:sha} };
  const entries = new Map();
  const cache = {put:async(path,value)=>entries.set(path,value), match:async(path)=>entries.get(path)?.clone()};
  await saveRefreshedPrefecture(cache, pref, {plan, manifest, prefBytes:bytes});
  assert.equal(entries.size,1);
  const stored = await entries.get(bundlePath).clone().json();
  assert.equal(stored.body,raw);
  assert.equal((await selectSavedPrefecture(pref,cache.match)).generation,"v2");
  stored.body = stored.body.replace("備考原文","別の内容");
  entries.set(bundlePath, Response.json(stored));
  entries.set(legacyPath,Response.json(savedLegacy));
  assert.deepEqual(await selectSavedPrefecture(pref,cache.match),{state:"unknown"});
});

test("contradictory cached metadata is unknown, never a usable saved copy (Q-09 slice 36)", async () => {
  const fake = (meta, body) => ({
    ...meta,
    clone() { return this; },
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  // Bundle entry with ok=true on an error status: authoritative but
  // unusable -> unknown, and the legacy copy is not resurrected.
  const bundle = fake(
    { ok: true, status: 500, redirected: false, type: "basic" },
    { schema: 1, code: pref.code, generation: "legacy", manifest: {}, body: "{}" },
  );
  assert.deepEqual(
    await selectSavedPrefecture(pref, async (path) =>
      path === bundlePath ? bundle : Response.json(savedLegacy)),
    { state: "unknown" },
  );
  // Legacy entry with contradictory metadata: unusable, not saved.
  const legacy = fake(
    { ok: true, status: 404, redirected: false, type: "basic" },
    savedLegacy,
  );
  assert.deepEqual(
    await selectSavedPrefecture(pref, async (path) =>
      path === legacyPath ? legacy : undefined),
    { state: "unknown" },
  );
  // Genuine saved copies still read as before (covered above, and):
  assert.equal(
    (await selectSavedPrefecture(pref, async (path) =>
      path === legacyPath ? Response.json(savedLegacy) : undefined)).state,
    "saved",
  );
});

test("oversized cached bundle is unknown, not parsed unbounded (Q-09 slice 38)", async () => {
  const huge = new Response("{}", {
    headers: { "content-length": String(64 * 1024 * 1024) },
  });
  assert.deepEqual(
    await selectSavedPrefecture(pref, async (path) =>
      path === bundlePath ? huge : Response.json(savedLegacy)),
    { state: "unknown" },
  );
});

test("unreadable legacy cache metadata cannot be skipped during freshness comparison", async () => {
  const candidate = { plan: refreshPlan(pref.code, "legacy"),
    data: { retrievedAt: savedLegacy.retrievedAt, records: [] } };
  for (const entry of [
    { ok: true, status: 503 },
    { ok: true, status: 200, redirected: true },
    { status: 200, get ok() { throw new Error("unknown"); } },
  ]) {
    await assert.rejects(assertRefreshNotRolledBack(pref, candidate, async (path) =>
      path === legacyPath ? entry : undefined), /状態が不明.*更新を中止/);
  }
  await assert.doesNotReject(assertRefreshNotRolledBack(pref, candidate, async (path) =>
    path === legacyPath ? new Response(null, {status: 404}) : undefined));
});

test("serialized bundle beyond the read cap cannot overwrite the saved copy", async () => {
  const padding = "\\".repeat(MAX_PREFECTURE_BYTES / 2 - 256);
  const candidate = fixture({ ...savedLegacy, padding });
  assert.ok(candidate.prefBytes.byteLength < MAX_PREFECTURE_BYTES);
  candidate.manifest.padding = "x".repeat(2048);
  await assert.rejects(saveRefreshedPrefecture({
    put: () => assert.fail("over-limit bundle must not enter Cache Storage"),
  }, pref, candidate), /保存済み県データの上限/);
});
