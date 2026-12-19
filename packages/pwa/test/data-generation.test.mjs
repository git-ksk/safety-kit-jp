import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import {
  assertLegacyWithdrawalStillCurrent,
  fetchDataManifest,
  parseJsonStrict,
  readResponseMetadata,
  readBoundedResponseBytes,
  fetchValidatedPrefecture,
  refreshPlan,
  saveRefreshedPrefecture,
  selectSavedPrefecture,
  savedPrefecturePaths,
} from "../public/logic.js";

// A2 slice 4: the new shell prefers the data/v2/ generation and
// falls back to legacy data/ only when v2 is provably absent
// (HTTP 404 on data/v2/manifest.json). A present-but-broken v2
// generation must never silently downgrade or mix generations.

const pref = { name: "神奈川県", code: "14" };
const retrievedAt = "2026-12-14T00:00:00.000Z";
const v1Row = [1, "架空避難所", "横浜市西区1-1", 35.466, 139.623, 0, "横浜市", "S1"];
const v2Row = [...v1Row, "備考原文", "要配慮者", ""];

const manifest = (version) => ({
  source: { attribution: "fixture" },
  retrievedAt,
  prefectureCounts: { [pref.name]: 1 },
  ...(version === undefined ? {} : { rowFormatVersion: version }),
  ...(version === 2 ? { prefectureSha256: {
    [pref.code]: createHash("sha256").update(JSON.stringify(prefFile(2))).digest("hex"),
  } } : {}),
});
const prefFile = (version) => ({
  prefecture: pref.name,
  code: pref.code,
  retrievedAt,
  rowFormatVersion: version,
  rows: [version === 2 ? v2Row : v1Row],
});
const json = (body) => () => Response.json(body);
const status = (code) => () => new Response("nope", { status: code });

// routes: url -> () => Response, or an Error to throw. Any other URL
// is an unexpected fetch and fails the test.
function stubFetch(routes) {
  const urls = [];
  const fetchFn = async (url) => {
    urls.push(url);
    const route = routes[url];
    if (route === undefined) throw new Error(`unexpected fetch: ${url}`);
    if (route instanceof Error) throw route;
    return route();
  };
  return { fetchFn, urls };
}

test("control characters in manifest attribution fail closed (Q-09 slice 56)", async () => {
  const bad = manifest(2);
  bad.source = { attribution: "fixture\u001b[2K" };
  const { fetchFn, urls } = stubFetch({
    "data/v2/manifest.json": json(bad),
    "data/v2/14.json": json(prefFile(2)),
  });
  await assert.rejects(fetchValidatedPrefecture(pref, fetchFn), /制御文字/);
  assert.deepEqual(urls, ["data/v2/manifest.json"],
    "prefecture file is not fetched under a malformed manifest");
  const display = stubFetch({ "data/v2/manifest.json": json(bad) });
  await assert.rejects(fetchDataManifest(display.fetchFn), /制御文字/);
  // Tab/newline attribution stays valid, exactly as before.
  const okManifest = manifest(2);
  okManifest.source = { attribution: "fixture\t加工\r\n明記" };
  const okFetch = stubFetch({
    "data/v2/manifest.json": json(okManifest),
    "data/v2/14.json": json(prefFile(2)),
  });
  assert.equal((await fetchValidatedPrefecture(pref, okFetch.fetchFn)).plan.generation, "v2");
});

test("non-string manifest text cannot display or overwrite a valid saved copy", async () => {
  const goodManifest = manifest(2);
  goodManifest.source.attribution = "出典\t加工\r\n明記";
  const goodFetch = stubFetch({
    "data/v2/manifest.json": json(goodManifest),
    "data/v2/14.json": json(prefFile(2)),
  });
  const good = await fetchValidatedPrefecture(pref, goodFetch.fetchFn);
  const saved = new Map();
  const cache = { async put(path, response) { saved.set(path, response); } };
  await saveRefreshedPrefecture(cache, pref, good);
  const before = [...saved];
  for (const source of [
    { attribution: ["文字列ではない出典"] },
    { attribution: "正常な出典", licenseNote: null },
  ]) {
    const malformed = { ...goodManifest, source };
    const badFetch = stubFetch({ "data/v2/manifest.json": json(malformed) });
    await assert.rejects(fetchDataManifest(badFetch.fetchFn), /文字列が不正/);
    await assert.rejects(fetchValidatedPrefecture(pref, badFetch.fetchFn), /文字列が不正/);
    assert.deepEqual(badFetch.urls, ["data/v2/manifest.json", "data/v2/manifest.json"]);
    await assert.rejects(
      saveRefreshedPrefecture(cache, pref, { ...good, manifest: malformed }),
      /文字列が不正/,
    );
  }
  assert.deepEqual([...saved], before, "the invalid candidate never reached cache.put");
  const reopened = await selectSavedPrefecture(pref, async (path) => saved.get(path)?.clone());
  assert.equal(reopened.state, "saved");
  assert.equal(reopened.data.retrievedAt, retrievedAt);
  assert.equal(reopened.data.records[0].name, v2Row[1]);
});

test("v2 generation present: manifest and prefecture both come from data/v2/", async () => {
  const { fetchFn, urls } = stubFetch({
    "data/v2/manifest.json": json(manifest(2)),
    "data/v2/14.json": json(prefFile(2)),
  });
  const result = await fetchValidatedPrefecture(pref, fetchFn);
  assert.deepEqual(urls, ["data/v2/manifest.json", "data/v2/14.json"]);
  assert.equal(result.plan.generation, "v2");
  assert.equal(result.plan.pet, "data/pet-status.json");
  assert.equal(result.data.rowFormatVersion, 2);
  assert.equal(result.data.records[0].conditions.remarks.text, "備考原文");
});

test("v2 absent (404): legacy fallback, conditions not-collected, no v2 prefecture fetch", async () => {
  for (const legacyManifest of [manifest(undefined), manifest(1)]) {
    const { fetchFn, urls } = stubFetch({
      "data/v2/manifest.json": status(404),
      "data/manifest.json": json(legacyManifest),
      "data/14.json": json(prefFile(1)),
    });
    const result = await fetchValidatedPrefecture(pref, fetchFn);
    assert.deepEqual(urls, ["data/v2/manifest.json", "data/manifest.json", "data/14.json"]);
    assert.equal(result.plan.generation, "legacy");
    assert.equal(result.plan.pet, "data/pet-status.json");
    assert.equal(result.data.rowFormatVersion, 1);
    assert.equal(result.data.records[0].conditions.remarks.status, "not-collected");
  }
});

test("present-but-broken v2 never downgrades to legacy and never mixes generations", async () => {
  const cases = [
    // Other HTTP status: present but failing, not absent.
    { "data/v2/manifest.json": status(500) },
    // Unparseable manifest body (e.g. an HTML error page with 200).
    { "data/v2/manifest.json": () => new Response("<html>error</html>") },
    // Unknown / wrong version declared at the v2 path.
    { "data/v2/manifest.json": json(manifest(3)) },
    { "data/v2/manifest.json": json(manifest(1)) },
    { "data/v2/manifest.json": json(manifest(undefined)) },
    // Manifest fine but the v2 prefecture file is missing: broken
    // generation, not a reason to pair it with the legacy file.
    {
      "data/v2/manifest.json": json(manifest(2)),
      "data/v2/14.json": status(404),
    },
    // v1 rows under the v2 manifest: generation mismatch.
    {
      "data/v2/manifest.json": json(manifest(2)),
      "data/v2/14.json": json(prefFile(1)),
    },
    // Network failure cannot prove v2 is absent.
    { "data/v2/manifest.json": new Error("network down") },
  ];
  for (const routes of cases) {
    const { fetchFn, urls } = stubFetch(routes);
    await assert.rejects(fetchValidatedPrefecture(pref, fetchFn));
    assert.ok(
      !urls.includes("data/manifest.json") && !urls.includes("data/14.json"),
      `legacy paths must not be fetched for broken v2: ${urls}`,
    );
  }
});

test("legacy generation is still validated as one generation after fallback", async () => {
  // A v2-declaring manifest at the legacy path is not guessed at.
  const wrongVersion = stubFetch({
    "data/v2/manifest.json": status(404),
    "data/manifest.json": json(manifest(2)),
  });
  await assert.rejects(fetchValidatedPrefecture(pref, wrongVersion.fetchFn));
  assert.deepEqual(wrongVersion.urls, ["data/v2/manifest.json", "data/manifest.json"]);

  // v2 rows under a legacy manifest are rejected, not mixed.
  const mixed = stubFetch({
    "data/v2/manifest.json": status(404),
    "data/manifest.json": json(manifest(1)),
    "data/14.json": json(prefFile(2)),
  });
  await assert.rejects(fetchValidatedPrefecture(pref, mixed.fetchFn), /行形式/);
});

test("saved prefecture paths prefer v2 and keep the legacy key readable", () => {
  assert.deepEqual(savedPrefecturePaths("14"), ["data/v2/14.json", "data/14.json"]);
  assert.throws(() => savedPrefecturePaths("99"));
  assert.equal(refreshPlan("14").manifest, "data/v2/manifest.json");
  assert.equal(refreshPlan("14", "legacy").manifest, "data/manifest.json");
});

test("display manifest: v2 preferred, 404 falls back, broken v2 does not", async () => {
  const v2 = stubFetch({ "data/v2/manifest.json": json(manifest(2)) });
  assert.equal((await fetchDataManifest(v2.fetchFn)).generation, "v2");
  assert.deepEqual(v2.urls, ["data/v2/manifest.json"]);

  const absent = stubFetch({
    "data/v2/manifest.json": status(404),
    "data/manifest.json": json(manifest(1)),
  });
  assert.equal((await fetchDataManifest(absent.fetchFn)).generation, "legacy");

  for (const routes of [
    { "data/v2/manifest.json": status(500) },
    { "data/v2/manifest.json": () => new Response("<html>error</html>") },
    { "data/v2/manifest.json": json(manifest(3)) },
  ]) {
    const broken = stubFetch(routes);
    await assert.rejects(fetchDataManifest(broken.fetchFn));
    assert.deepEqual(broken.urls, ["data/v2/manifest.json"]);
  }
});

test("display manifest offline: network failure may read the saved legacy manifest", async () => {
  // Read-only display path only: offline with a legacy manifest saved
  // (served from the data cache) must still show attribution/date.
  const offline = stubFetch({
    "data/v2/manifest.json": new Error("offline"),
    "data/manifest.json": json(manifest(undefined)),
  });
  assert.equal((await fetchDataManifest(offline.fetchFn)).generation, "legacy");

  const nothing = stubFetch({
    "data/v2/manifest.json": new Error("offline"),
    "data/manifest.json": new Error("offline"),
  });
  await assert.rejects(fetchDataManifest(nothing.fetchFn));
});

test("v2 rejects a different condition even if version, date and row counts match", async () => {
  const changed = { ...prefFile(2), rows: [[...v1Row, "別の備考", "要配慮者", ""]] };
  const { fetchFn, urls } = stubFetch({
    "data/v2/manifest.json": json(manifest(2)),
    "data/v2/14.json": json(changed),
  });
  await assert.rejects(fetchValidatedPrefecture(pref, fetchFn), /SHA-256が一致しません/);
  assert.deepEqual(urls, ["data/v2/manifest.json", "data/v2/14.json"]);
});

// Q-09 slice 34: contradictory response metadata (ok/status/type,
// redirected, unreadable getters) must fail closed. It must never
// prove v2 absent/withdrawn (silent legacy downgrade) nor pass an
// error body off as manifest/prefecture data. Genuine 404 fallback
// and normal 200 handling are covered by the tests above.
const fakeResponse = ({ ok, status, redirected = false, type = "basic", body = null, cancel }) => ({
  ok,
  status,
  redirected,
  type,
  body: { cancel: cancel ?? (async () => {}) },
  clone() { return this; },
  json: async () => body,
});

test("contradictory v2 manifest metadata never downgrades to legacy", async () => {
  const cases = [
    // ok=true with 404: not proof of absence.
    () => fakeResponse({ ok: true, status: 404, body: manifest(2) }),
    // ok=true with 500: error body is not a manifest.
    () => fakeResponse({ ok: true, status: 500, body: manifest(2) }),
    // Redirected 200: another path's body is not this generation.
    () => fakeResponse({ ok: true, status: 200, redirected: true, body: manifest(2) }),
    // Opaque type cannot carry a readable 200.
    () => fakeResponse({ ok: true, status: 200, type: "opaque", body: manifest(2) }),
    // Metadata getter that throws.
    () => Object.defineProperty({}, "ok", { get() { throw new Error("boom"); } }),
    // Cleanup that never settles must not mask the refusal.
    () => fakeResponse({
      ok: true, status: 404, body: manifest(2),
      cancel: () => new Promise(() => {}),
    }),
  ];
  for (const route of cases) {
    const { fetchFn, urls } = stubFetch({ "data/v2/manifest.json": route });
    await assert.rejects(fetchValidatedPrefecture(pref, fetchFn), /不正/);
    assert.deepEqual(urls, ["data/v2/manifest.json"]);
  }
});

test("contradictory prefecture metadata is rejected, not parsed", async () => {
  const { fetchFn, urls } = stubFetch({
    "data/v2/manifest.json": json(manifest(2)),
    "data/v2/14.json": () => fakeResponse({ ok: true, status: 500, body: prefFile(2) }),
  });
  await assert.rejects(fetchValidatedPrefecture(pref, fetchFn), /不正/);
  assert.deepEqual(urls, ["data/v2/manifest.json", "data/v2/14.json"]);
});

test("display manifest: contradictory 404 does not fall back to legacy", async () => {
  const { fetchFn, urls } = stubFetch({
    "data/v2/manifest.json": () => fakeResponse({ ok: true, status: 404, body: manifest(2) }),
  });
  await assert.rejects(fetchDataManifest(fetchFn), /不正/);
  assert.deepEqual(urls, ["data/v2/manifest.json"]);
});

test("withdrawal recheck: only a genuine unredirected 404 retires v2", async () => {
  const legacy = { generation: "legacy" };
  for (const response of [
    fakeResponse({ ok: true, status: 404 }),
    fakeResponse({ ok: false, status: 404, redirected: true }),
    fakeResponse({ ok: false, status: 404, type: "opaque" }),
  ]) {
    await assert.rejects(
      assertLegacyWithdrawalStillCurrent(pref, legacy, async () => response),
      /取り下げを確認できない/,
    );
  }
  await assertLegacyWithdrawalStillCurrent(
    pref, legacy, async () => new Response(null, { status: 404 }),
  );
});

test("readResponseMetadata: genuine metadata passes, contradictions do not", () => {
  assert.deepEqual(
    readResponseMetadata({ ok: true, status: 200, redirected: false, type: "basic" }),
    { ok: true, status: 200, redirected: false },
  );
  // Genuine 404 and the opaque status-0 form stay readable as such.
  assert.equal(readResponseMetadata(new Response(null, { status: 404 })).status, 404);
  assert.deepEqual(
    readResponseMetadata({ ok: false, status: 0, type: "opaque" }),
    { ok: false, status: 0, redirected: false },
  );
  for (const bad of [
    { ok: true, status: 404 },
    { ok: true, status: 500 },
    { ok: false, status: 200 },
    { ok: true, status: 200.5 },
    { ok: true, status: 200, type: "opaque" },
    { ok: false, status: 0, type: "basic" },
    { ok: true, status: 200, redirected: "yes" },
    null,
    "ok",
  ]) {
    assert.equal(readResponseMetadata(bad), undefined, JSON.stringify(bad));
  }
});

test("oversized manifest/prefecture bodies fail closed, never truncated (Q-09 slice 37)", async () => {
  // Streamed body over the manifest cap: broken v2, no legacy downgrade.
  const padded = { ...manifest(2), padding: "x".repeat(1024 * 1024) };
  const bigManifest = stubFetch({
    "data/v2/manifest.json": () => Response.json(padded),
  });
  await assert.rejects(fetchValidatedPrefecture(pref, bigManifest.fetchFn), /読み取れません/);
  assert.deepEqual(bigManifest.urls, ["data/v2/manifest.json"]);

  // Declared Content-Length over the prefecture cap: refused up front.
  const bigPref = stubFetch({
    "data/v2/manifest.json": json(manifest(2)),
    "data/v2/14.json": () => new Response(JSON.stringify(prefFile(2)), {
      headers: { "content-length": String(64 * 1024 * 1024) },
    }),
  });
  await assert.rejects(fetchValidatedPrefecture(pref, bigPref.fetchFn), /上限/);

  // Normal-sized manifest and prefecture still pass (also covered above).
  const normal = stubFetch({
    "data/v2/manifest.json": json(manifest(2)),
    "data/v2/14.json": json(prefFile(2)),
  });
  assert.equal((await fetchValidatedPrefecture(pref, normal.fetchFn)).plan.generation, "v2");
});

test("data manifest trusts one metadata snapshot and only fetch rejection means offline", async () => {
  for (const value of [null, undefined, false]) {
    const { fetchFn, urls } = stubFetch({ "data/v2/manifest.json": () => value });
    await assert.rejects(fetchDataManifest(fetchFn), /不正/);
    assert.deepEqual(urls, ["data/v2/manifest.json"]);
  }
  for (const load of [
    (fetchFn) => fetchValidatedPrefecture(pref, fetchFn),
    fetchDataManifest,
  ]) {
    for (const initialOK of [false, true]) {
      const response = Response.json(manifest(2));
      let reads = 0;
      Object.defineProperty(response, "ok", { get() {
        reads++;
        if (reads === 1) return initialOK;
        throw new Error("metadata must not be read twice");
      } });
      const { fetchFn, urls } = stubFetch({
        "data/v2/manifest.json": () => response,
        "data/v2/14.json": json(prefFile(2)),
      });
      if (initialOK) await assert.doesNotReject(load(fetchFn));
      else {
        await assert.rejects(load(fetchFn), /不正/);
        assert.deepEqual(urls, ["data/v2/manifest.json"]);
      }
      assert.equal(reads, 1);
    }
  }
  const offline = stubFetch({
    "data/v2/manifest.json": new Error("offline"),
    "data/manifest.json": json(manifest(1)),
  });
  assert.equal((await fetchDataManifest(offline.fetchFn)).generation, "legacy");
});

test("bounded reader consumes one stream, cancels excess and never buffers adapters", async () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  let cancelled = 0;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(bytes); },
    cancel() { cancelled++; return new Promise(() => {}); },
  });
  const response = new Response(body);
  response.clone = () => assert.fail("must not tee");
  await assert.rejects(readBoundedResponseBytes(response, 3), /上限/);
  assert.equal(cancelled, 1);
  assert.equal(body.locked, false);
  const good = new Response(bytes);
  good.clone = response.clone;
  assert.deepEqual(await readBoundedResponseBytes(good, 4), bytes);
  assert.equal(good.bodyUsed, true);
  assert.deepEqual(await readBoundedResponseBytes(new Response(null), 4), new Uint8Array());
  await assert.rejects(readBoundedResponseBytes({
    arrayBuffer: () => assert.fail("must not allocate an unbounded body"),
  }, 4), /ストリーム/);
});

test("duplicate JSON keys fail closed; normal manifest still loads after", async () => {
  assert.throws(() => parseJsonStrict('{"a":1,"a":2}'), /duplicate/);
  assert.deepEqual(parseJsonStrict(JSON.stringify({ a: { a: 1 }, b: '{"a":2}' })),
    { a: { a: 1 }, b: '{"a":2}' });
  // A second rowFormatVersion must not conceal an unknown first
  // one: broken v2, no legacy downgrade, saved data untouched.
  const dup = stubFetch({
    "data/v2/manifest.json": () => new Response(
      '{"rowFormatVersion":3,"rowFormatVersion":2,"retrievedAt":"' +
      retrievedAt + '","prefectureCounts":{"' + pref.name + '":1}}'),
  });
  await assert.rejects(fetchDataManifest(dup.fetchFn));
  assert.deepEqual(dup.urls, ["data/v2/manifest.json"]);
  const normal = stubFetch({ "data/v2/manifest.json": json(manifest(2)) });
  assert.equal((await fetchDataManifest(normal.fetchFn)).generation, "v2");
});
