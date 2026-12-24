import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { dataUpdateCheck, dataUpdateCheckLabel } from "../public/logic.js";

// Q-04 slice 4: PWA display of the manifest update-check record,
// mirroring @safety-kit-jp/data. Absence/malformation must read as
// unknown, never as success or never-run; the official record forms
// must keep parsing exactly as before.
const now = new Date("2026-12-20T13:00:00.000Z");
const succeeded = {
  status: "succeeded",
  attemptedAt: "2026-12-15T18:17:00.000Z",
  checkedAt: "2026-12-15T18:20:00.000Z",
  changed: false,
};
const failed = {
  status: "failed",
  attemptedAt: "2026-12-15T18:17:00.000Z",
  lastSucceededAt: "2026-12-07T18:20:00.000Z",
};

test("official record forms still parse and label as before", () => {
  assert.deepEqual(dataUpdateCheck({ updateCheck: succeeded }, now), succeeded);
  assert.match(dataUpdateCheckLabel(succeeded), /最終照合成功: 2026-12-15T18:20:00\.000Z（差分なし）/);
  assert.deepEqual(
    dataUpdateCheck({ updateCheck: { ...succeeded, changed: true } }, now),
    { ...succeeded, changed: true },
  );
  assert.match(
    dataUpdateCheckLabel({ ...succeeded, changed: true }),
    /差分あり/,
  );
  assert.deepEqual(dataUpdateCheck({ updateCheck: failed }, now), failed);
  assert.match(dataUpdateCheckLabel(failed), /に失敗（最終照合成功: 2026-12-07/);
  assert.deepEqual(
    dataUpdateCheck({ updateCheck: { ...failed, lastSucceededAt: null } }, now),
    { ...failed, lastSucceededAt: null },
  );
  assert.match(
    dataUpdateCheckLabel({ ...failed, lastSucceededAt: null }),
    /記録なし/,
  );
  assert.deepEqual(
    dataUpdateCheck({ updateCheck: { status: "never-run" } }, now),
    { status: "never-run" },
  );
  assert.equal(dataUpdateCheckLabel({ status: "never-run" }), "未実行");
});

test("absent or malformed records fail closed to unknown", () => {
  const bad = [
    null, undefined, {}, { updateCheck: null }, { updateCheck: "ok" },
    { updateCheck: [] },
    { updateCheck: { status: "never-run", attemptedAt: succeeded.attemptedAt } },
    { updateCheck: { ...succeeded, extra: "x" } },
    { updateCheck: { ...succeeded, changed: "false" } },
    // Non-canonical / control-carrying / impossible / future times.
    { updateCheck: { ...succeeded, checkedAt: "2026-12-15T18:20:00Z" } },
    { updateCheck: { ...succeeded, checkedAt: "2026-12-15T18:20:00.000Z\u0007" } },
    { updateCheck: { ...succeeded, checkedAt: "2026-02-30T18:20:00.000Z" } },
    { updateCheck: { ...succeeded, attemptedAt: "2027-01-01T00:00:00.000Z", checkedAt: "2027-01-01T00:01:00.000Z" } },
    // Inconsistent ordering.
    { updateCheck: { ...succeeded, checkedAt: "2026-12-15T18:16:00.000Z" } },
    { updateCheck: { ...failed, lastSucceededAt: "2026-12-16T00:00:00.000Z" } },
    { updateCheck: { status: "unknown" } },
  ];
  for (const manifest of bad) {
    assert.deepEqual(dataUpdateCheck(manifest, now), { status: "unknown" });
  }
  assert.match(
    dataUpdateCheckLabel({ status: "unknown" }),
    /照合記録なし（未実行か旧記録か判定不能）/,
  );
  assert.deepEqual(dataUpdateCheck({ updateCheck: succeeded }, new Date("bad")), {
    status: "unknown",
  });
});

// Downstream: a malformed record must not break the manifest date
// display or erase the loaded prefecture's stale warning, and a
// valid record is shown as this manifest's record only.
class Element {
  value = "";
  textContent = "";
  hidden = true;
  childElementCount = 0;
  children = [];
  events = new Map();
  classList = { toggle() {} };
  focus() {}
  append(...nodes) { this.children.push(...nodes); this.childElementCount = this.children.length; }
  replaceChildren(...nodes) { this.children = [...nodes]; this.childElementCount = this.children.length; }
  addEventListener(type, handler) { this.events.set(type, handler); }
  async emit(type) { return this.events.get(type)?.(); }
}

function setup(manifest, { online = true, cachedManifest } = {}) {
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const storage = new Map([["safety-kit-shelters:prefecture", "14"]]);
  globalThis.document = {
    documentElement: { dataset: { profile: "shelters-only" } },
    getElementById: el,
    createElement: () => new Element(),
    createTextNode: (text) => ({ textContent: text }),
  };
  const staleSaved = {
    prefecture: "神奈川県", code: "14", retrievedAt: "2005-01-01T00:00:00Z",
    rowFormatVersion: 2,
    rows: [[1, "試験避難所", "試験住所", 35.46, 139.62, 0, "試験市", "fixture", "", "", ""]],
  };
  const fakeCache = {
    match: async (path) =>
      path === "data/v2/14.json" ? Response.json(staleSaved) :
        path === "data/v2/manifest.json" && cachedManifest ? Response.json(cachedManifest) : undefined,
    put: async () => {},
    delete: async () => false,
  };
  const fakeCaches = {
    open: async () => fakeCache,
    match: async (path) => fakeCache.match(path),
  };
  globalThis.window = { addEventListener() {}, caches: fakeCaches };
  globalThis.caches = fakeCaches;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true, value: { onLine: online },
  });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: storage.get.bind(storage),
    setItem: storage.set.bind(storage),
    removeItem: storage.delete.bind(storage),
  } });
  globalThis.fetch = async (url) => {
    assert.match(String(url), /manifest\.json/);
    return Response.json(manifest);
  };
  return el;
}

const baseManifest = {
  source: { attribution: "試験" }, retrievedAt: "2026-12-15T00:00:00Z",
  rowFormatVersion: 2, counts: { emergency: 1, shelter: 1 },
};

test("valid record shows beside the manifest date; stale warning intact", async () => {
  const el = setup({ ...baseManifest, updateCheck: succeeded });
  await import("../public/app.js?update-check-valid=1");
  await el("load-data").emit("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(el("manifest-date").textContent, /manifest の取得日: 2026-12-15/);
  assert.match(el("manifest-date").textContent, /更新照合（このmanifestの記録）: 最終照合成功: 2026-12-15T18:20:00\.000Z（差分なし）/);
  assert.match(el("manifest-date").textContent, /以降の照合結果はこの記録からは不明/);
  assert.match(el("prefecture-data-date").textContent, /30日より前のデータです/);
});

test("malformed record reads unknown and breaks nothing around it", async () => {
  const el = setup({
    ...baseManifest,
    updateCheck: { ...succeeded, checkedAt: "2026-12-15T18:20:00.000Z\u0007" },
  });
  await import("../public/app.js?update-check-malformed=1");
  await el("load-data").emit("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(el("manifest-date").textContent, /manifest の取得日: 2026-12-15/);
  assert.match(el("manifest-date").textContent, /照合記録なし（未実行か旧記録か判定不能）/);
  assert.doesNotMatch(el("manifest-date").textContent, /最終照合成功|未実行（|差分なし/);
  assert.match(el("prefecture-data-date").textContent, /30日より前のデータです/);
});

test("a success must describe the displayed generation", () => {
  const changed = { ...succeeded, changed: true };
  assert.deepEqual(dataUpdateCheck({ ...baseManifest, updateCheck: succeeded }, now), succeeded);
  assert.deepEqual(dataUpdateCheck({
    retrievedAt: "2026-12-15T18:18:00.000Z", updateCheck: changed,
  }, now), changed);
  assert.deepEqual(dataUpdateCheck({
    retrievedAt: "2026-12-15T09:00:00-09:00", updateCheck: succeeded,
  }, now), succeeded);
  for (const bad of [
    { ...baseManifest, updateCheck: changed },
    { retrievedAt: "2026-12-15T18:18:00Z", updateCheck: changed },
    { ...baseManifest, retrievedAt: "2026-12-16T00:00:00Z", updateCheck: succeeded },
    { ...baseManifest, retrievedAt: "invalid", updateCheck: succeeded },
    { ...baseManifest, retrievedAt: undefined, updateCheck: succeeded },
  ]) assert.deepEqual(dataUpdateCheck(bad, now), { status: "unknown" });
});

test("calendar rollover cannot show a successful bundle check", async () => {
  const check = {
    status: "succeeded", attemptedAt: "2026-12-01T03:17:00.000Z",
    checkedAt: "2026-12-01T03:18:00.000Z",
  };
  for (const changed of [true, false]) {
    const retrievedAt = changed ? "2026-11-31T03:17:30.000Z" : "2026-11-31T03:17:30Z";
    const fixture = { ...baseManifest, retrievedAt, updateCheck: { ...check, changed } };
    assert.deepEqual(dataUpdateCheck(fixture, now), { status: "unknown" });
    const el = setup(fixture);
    await import("../public/app.js?update-check-rollover=" + changed);
    await el("load-data").emit("click");
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(el("manifest-date").textContent, /照合記録なし/);
    assert.doesNotMatch(el("manifest-date").textContent, /照合成功/);
    assert.match(el("prefecture-data-date").textContent, /30日より前のデータです/);
  }
});

test("offline startup distinguishes a saved manifest from only saved prefecture data", async () => {
  const cachedManifest = { ...baseManifest, updateCheck: succeeded };
  for (const [suffix, manifest] of [["present", cachedManifest], ["missing", undefined]]) {
    const el = setup(null, { online: false, cachedManifest: manifest });
    await import("../public/app.js?update-check-offline=" + suffix);
    await el("load-data").emit("click");
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(el("prefecture-data-date").textContent, /30日より前のデータです/);
    if (manifest) {
      assert.match(el("manifest-date").textContent, /端末に保存済みの情報です。配信中の最新状態は未確認/);
      assert.match(el("manifest-date").textContent, /最終照合成功: 2026-12-15T18:20:00/);
    } else {
      assert.match(el("manifest-date").textContent, /更新照合: 不明/);
      assert.doesNotMatch(el("manifest-date").textContent, /照合成功/);
    }
  }
});

test("only a successful manual refresh supersedes either late startup outcome", async () => {
  const startup = { ...baseManifest, updateCheck: succeeded };
  const refreshedAt = "2026-12-16T03:18:00.000Z";
  const updateCheck = {
    status: "succeeded", attemptedAt: "2026-12-16T03:17:00.000Z",
    checkedAt: "2026-12-16T03:19:00.000Z", changed: true,
  };
  const rows = [[1, "更新後避難所", "試験住所", 35.46, 139.62, 0, "試験市", "fixture", "", "", ""]];
  const body = JSON.stringify({
    code: "14", prefecture: "神奈川県", retrievedAt: refreshedAt, rowFormatVersion: 2, rows,
  });
  const refreshed = {
    ...baseManifest, source: { attribution: "更新版の出典" }, retrievedAt: refreshedAt,
    prefectureCounts: { "神奈川県": 1 }, updateCheck,
    prefectureSha256: { "14": createHash("sha256").update(body).digest("hex") },
  };
  for (const [suffix, failRefresh, failStartup] of [
    ["older", false, false], ["startup-failure", false, true], ["refresh-failure", true, false],
  ]) {
    const el = setup(null);
    let finishStartup;
    const startupResponse = new Promise((resolve) => { finishStartup = resolve; });
    globalThis.fetch = async (url, options) => {
      if (options.cache === "no-store") return startupResponse;
      assert.equal(options.cache, "reload");
      if (failRefresh) return new Response(null, { status: 503 });
      if (String(url).startsWith("data/v2/manifest.json")) return Response.json(refreshed);
      assert.match(String(url), /^data\/v2\/14\.json/);
      return new Response(body);
    };
    await import("../public/app.js?update-check-race=" + suffix);
    await el("refresh-data").emit("click");
    finishStartup(failStartup ? new Response(null, { status: 503 }) : Response.json(startup));
    await new Promise((resolve) => setImmediate(resolve));
    if (failRefresh) {
      assert.match(el("refresh-status").textContent, /更新できませんでした/);
      assert.match(el("manifest-date").textContent, /最終照合成功: 2026-12-15T18:20:00/);
      assert.equal(el("attribution").textContent, "試験");
    } else {
      assert.match(el("refresh-status").textContent, /最新データを取得しました/);
      assert.match(el("manifest-date").textContent, /最終照合成功: 2026-12-16T03:19:00.+差分あり/);
      assert.equal(el("attribution").textContent, "更新版の出典");
      assert.match(el("prefecture-data-date").textContent, /2026-12-16/);
    }
  }
});

// Q-04 slice 9: folding the separate update-check record file into
// the distributed PWA manifest, mirroring the data loader. A valid
// sidecar bound to this generation is adopted; a foreign-generation,
// malformed, tied, or older one must not invent a success or erase
// the bundled record, and retrievedAt is never rewritten.
import { mergeSeparateUpdateCheck } from "../scripts/update-check-merge.mjs";

test("separate record file folds into the PWA manifest like the data loader", () => {
  const retrievedAt = "2026-12-08T00:00:00.000Z";
  const envelope = (record, bound = retrievedAt) =>
    ({ version: 1, bundledRetrievedAt: bound, record });
  // No-diff success with no bundled record: adopted, label shows it,
  // and the manifest object itself is not mutated by the merge.
  const bare = { retrievedAt };
  assert.deepEqual(mergeSeparateUpdateCheck(bare, envelope(succeeded), now), succeeded);
  assert.deepEqual(bare, { retrievedAt });
  assert.match(
    dataUpdateCheckLabel(mergeSeparateUpdateCheck(bare, envelope(succeeded), now)),
    /最終照合成功: 2026-12-15T18:20:00\.000Z（差分なし）/,
  );
  // Counterexample: a success bound to another generation, a
  // malformed envelope, and a malformed record are never adopted.
  assert.equal(
    mergeSeparateUpdateCheck(bare, envelope(succeeded, "2026-12-01T00:00:00.000Z"), now),
    null,
  );
  assert.equal(mergeSeparateUpdateCheck(bare, { version: 2, bundledRetrievedAt: retrievedAt, record: succeeded }, now), null);
  assert.equal(mergeSeparateUpdateCheck(bare, envelope({ ...succeeded, extra: 1 }), now), null);
  assert.equal(mergeSeparateUpdateCheck(bare, null, now), null);
  // A newer failure keeps the bundled success of this generation.
  const laterFailure = {
    status: "failed",
    attemptedAt: "2026-12-18T18:17:00.000Z",
    lastSucceededAt: null,
  };
  assert.deepEqual(
    mergeSeparateUpdateCheck({ retrievedAt, updateCheck: succeeded }, envelope(laterFailure), now),
    { ...laterFailure, lastSucceededAt: succeeded.checkedAt },
  );
  // Tied or older attempts never replace the bundled record.
  assert.equal(
    mergeSeparateUpdateCheck({ retrievedAt, updateCheck: succeeded }, envelope(succeeded), now),
    null,
  );
  assert.equal(
    mergeSeparateUpdateCheck(
      { retrievedAt, updateCheck: laterFailure },
      envelope(succeeded),
      now,
    ),
    null,
  );
  // A failure predating the bundle is not bound to this generation.
  assert.equal(
    mergeSeparateUpdateCheck(bare, envelope({
      status: "failed",
      attemptedAt: "2026-12-07T18:17:00.000Z",
      lastSucceededAt: null,
    }), now),
    null,
  );
  // never-run yields to a real result, never the reverse; a malformed
  // bundled record does not block a valid sidecar.
  assert.deepEqual(
    mergeSeparateUpdateCheck({ retrievedAt, updateCheck: { status: "never-run" } }, envelope(succeeded), now),
    succeeded,
  );
  assert.equal(
    mergeSeparateUpdateCheck({ retrievedAt, updateCheck: succeeded }, envelope({ status: "never-run" }), now),
    null,
  );
  assert.deepEqual(
    mergeSeparateUpdateCheck({ retrievedAt, updateCheck: { status: "ok" } }, envelope(succeeded), now),
    succeeded,
  );
});
