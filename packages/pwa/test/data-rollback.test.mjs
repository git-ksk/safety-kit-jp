import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  PREFECTURES,
  assertRefreshNotRolledBack,
  assertLegacyWithdrawalStillCurrent,
  withPrefectureCacheWrite,
  parsePrefectureData,
} from "../public/logic.js";

// C2 slice 2: a forced refresh must not replace the on-device copy
// with an older generation (stale CDN / old worker / rolled-back
// deployment), nor with a same-date generation whose count or
// content differs. A newer generation may legitimately have fewer
// records, and a verified v2 withdrawal (legacy plan after a 404)
// may retire a saved v2 copy.

const pref = PREFECTURES[0];
const v2Path = `data/v2/${pref.code}.json`;
const legacyPath = `data/${pref.code}.json`;
const row = [0, "架空施設", "架空住所", 43, 141, 1, "", ""];
const row2 = [1, "架空避難所", "架空住所2", 43.1, 141.1, 0, "", ""];
const v2Row = [...row, "津波災害は３階以上", null, null];
const v2Row2 = [...row2, "", "要配慮者", ""];

function file(rows, retrievedAt, version) {
  return {
    code: pref.code,
    prefecture: pref.name,
    rows,
    retrievedAt,
    ...(version === 2 ? { rowFormatVersion: 2 } : {}),
  };
}
const candidate = (rows, retrievedAt, generation) => ({
  plan: { generation },
  data: parsePrefectureData(
    file(rows, retrievedAt, generation === "v2" ? 2 : 1),
  ),
});
const matchWith = (entries) => async (path) => {
  const result = entries[path];
  if (result instanceof Error) throw result;
  return result?.clone();
};
const savedV2 = (retrievedAt, rows = [v2Row, v2Row2]) =>
  Response.json(file(rows, retrievedAt, 2));
const savedLegacy = (retrievedAt, rows = [row, row2]) =>
  Response.json(file(rows, retrievedAt, 1));

test("an older v2 candidate cannot replace current saved data with nested metadata", async () => {
  const saved = file([v2Row, v2Row2], "2026-12-14T00:00:00Z", 2);
  const current = Response.json({
    ...saved,
    metadata: { origin: [{ name: "fixture", details: { name: "generation v2" } }] },
  });
  await assert.rejects(
    assertRefreshNotRolledBack(
      pref,
      candidate([v2Row], "2026-12-10T00:00:00Z", "v2"),
      matchWith({ [v2Path]: current }),
    ),
    /巻戻り/,
  );
  // Also against a newer saved legacy copy: the v2 path serving an
  // old generation must not overwrite it either.
  await assert.rejects(
    assertRefreshNotRolledBack(
      pref,
      candidate([v2Row], "2026-12-10T00:00:00Z", "v2"),
      matchWith({ [legacyPath]: savedLegacy("2026-12-14T00:00:00Z") }),
    ),
    /巻戻り/,
  );
});

test("a newer candidate is allowed even when the count decreased", async () => {
  await assertRefreshNotRolledBack(
    pref,
    candidate([v2Row], "2026-12-15T00:00:00Z", "v2"),
    matchWith({ [v2Path]: savedV2("2026-12-14T00:00:00Z") }),
  );
});

test("same date and identical content is an idempotent refresh", async () => {
  await assertRefreshNotRolledBack(
    pref,
    candidate([v2Row, v2Row2], "2026-12-14T00:00:00Z", "v2"),
    matchWith({ [v2Path]: savedV2("2026-12-14T00:00:00Z") }),
  );
  // v1 projection -> v2 of the same generation: counts match, the
  // condition columns are the designed difference.
  await assertRefreshNotRolledBack(
    pref,
    candidate([v2Row, v2Row2], "2026-12-14T00:00:00Z", "v2"),
    matchWith({ [legacyPath]: savedLegacy("2026-12-14T00:00:00Z") }),
  );
});

test("same date with a different count or different conditions is rejected", async () => {
  await assert.rejects(
    assertRefreshNotRolledBack(
      pref,
      candidate([v2Row], "2026-12-14T00:00:00Z", "v2"),
      matchWith({ [v2Path]: savedV2("2026-12-14T00:00:00Z") }),
    ),
    /件数が異なります/,
  );
  const altered = [...row, "洪水時：２階以上に避難", null, null];
  await assert.rejects(
    assertRefreshNotRolledBack(
      pref,
      candidate([altered, v2Row2], "2026-12-14T00:00:00Z", "v2"),
      matchWith({ [v2Path]: savedV2("2026-12-14T00:00:00Z") }),
    ),
    /内容が異なります/,
  );
  // Same date across generations but different counts: the v1
  // projection and v2 counts are identical by design, so this is a
  // mixed generation.
  await assert.rejects(
    assertRefreshNotRolledBack(
      pref,
      candidate([v2Row], "2026-12-14T00:00:00Z", "v2"),
      matchWith({ [legacyPath]: savedLegacy("2026-12-14T00:00:00Z") }),
    ),
    /件数が異なります/,
  );
});

test("verified v2 withdrawal may retire saved v2 but not roll back saved legacy", async () => {
  // Legacy candidate older than the saved v2 copy: the designed
  // withdrawal path (v2 manifest 404) stays allowed.
  await assertRefreshNotRolledBack(
    pref,
    candidate([row], "2026-12-08T00:00:00Z", "legacy"),
    matchWith({ [v2Path]: savedV2("2026-12-14T00:00:00Z") }),
  );
  // But if a newer legacy copy is also saved, the candidate must
  // not roll that back.
  await assert.rejects(
    assertRefreshNotRolledBack(
      pref,
      candidate([row], "2026-12-08T00:00:00Z", "legacy"),
      matchWith({
        [v2Path]: savedV2("2026-12-14T00:00:00Z"),
        [legacyPath]: savedLegacy("2026-12-12T00:00:00Z"),
      }),
    ),
    /巻戻り/,
  );
});

test("broken saved entries and unknown dates do not block; storage failure aborts", async () => {
  await assertRefreshNotRolledBack(
    pref,
    candidate([v2Row], "2026-12-10T00:00:00Z", "v2"),
    matchWith({ [v2Path]: new Response("malformed JSON") }),
  );
  await assertRefreshNotRolledBack(
    pref,
    candidate([v2Row], "2026-12-10T00:00:00Z", "v2"),
    matchWith({
      [legacyPath]: Response.json({ prefecture: pref.name, rows: [row] }),
    }),
  );
  await assert.rejects(
    assertRefreshNotRolledBack(
      pref,
      candidate([v2Row], "2026-12-15T00:00:00Z", "v2"),
      matchWith({ [v2Path]: new Error("storage blocked") }),
    ),
    /比較できない/,
  );
});

test("the in-memory loaded copy is compared even without Cache Storage", async () => {
  const loaded = {
    ...parsePrefectureData(file([v2Row], "2026-12-14T00:00:00Z", 2)),
    code: pref.code,
  };
  await assert.rejects(
    assertRefreshNotRolledBack(
      pref,
      candidate([v2Row], "2026-12-10T00:00:00Z", "v2"),
      null,
      loaded,
    ),
    /巻戻り/,
  );
  // A loaded copy for another prefecture is not a current copy here.
  await assertRefreshNotRolledBack(
    pref,
    candidate([v2Row], "2026-12-10T00:00:00Z", "v2"),
    null,
    { ...loaded, code: "02" },
  );
});

test("force refresh runs the rollback guard before any cache write", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const refresh = app.slice(app.indexOf("async function onForceRefresh"));
  const validated = refresh.indexOf("fetchValidatedPrefecture(");
  const guard = refresh.indexOf("assertRefreshNotRolledBack(");
  const write = refresh.indexOf("saveRefreshedPrefecture(");
  assert.ok(validated >= 0 && guard > validated, "guard after validation");
  assert.ok(write > guard, "guard before cache write");
});

test("a transient cached response body read failure prevents rollback", async () => {
  for (const path of [v2Path, legacyPath]) {
    await assert.rejects(
      assertRefreshNotRolledBack(
        pref,
        candidate([v2Row], "2026-12-10T00:00:00Z", "v2"),
        async (key) => key === path ? new Response(new ReadableStream({
          start(controller) { controller.error(new TypeError("read failed")); },
        })) : undefined,
      ),
      /データ本文を読み取れず/,
    );
  }
});

test("a waiting writer rechecks the stored generation after a newer save", async () => {
  for (const useWebLock of [false, true]) {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let stored;
    let lockRequests = 0;
    const locks = useWebLock ? { request(name, fn) {
      assert.equal(name, "safety-kit-jp-prefecture-cache-write");
      lockRequests++;
      return fn();
    } } : undefined;
    const newer = withPrefectureCacheWrite(locks, async () => {
      await gate;
      stored = savedV2("2026-12-14T00:00:00Z");
    });
    const older = withPrefectureCacheWrite(locks, async () => {
      await assertRefreshNotRolledBack(
        pref,
        candidate([v2Row], "2026-12-10T00:00:00Z", "v2"),
        matchWith({ [v2Path]: stored }),
      );
      assert.fail("must not write the older data");
    });
    release();
    await newer;
    await assert.rejects(older, /巻戻り/);
    assert.equal((await stored.json()).retrievedAt, "2026-12-14T00:00:00Z");
    assert.equal(lockRequests, useWebLock ? 2 : 0);
  }
});

test("an earlier 404 cannot retire v2 that is available at the final write", async () => {
  const legacy = { generation: "legacy" };
  const path = "data/v2/manifest.json";
  for (const status of [200, 500]) {
    await assert.rejects(
      assertLegacyWithdrawalStillCurrent(pref, legacy, async (url) => {
        assert.equal(url, path);
        return new Response(null, { status });
      }),
      /取り下げを確認できない/,
    );
  }
  await assertLegacyWithdrawalStillCurrent(pref, legacy, async (url) => {
    assert.equal(url, path);
    return new Response(null, { status: 404 });
  });
  await assertLegacyWithdrawalStillCurrent(pref, { generation: "v2" }, async () => {
    assert.fail("v2 candidates do not recheck a withdrawal");
  });
});

test("both cache writers recheck legacy withdrawal in the write window", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const normal = app.slice(
    app.indexOf("async function fetchAndCachePrefecture"),
    app.indexOf("async function loadPrefectureData"),
  );
  const force = app.slice(app.indexOf("async function onForceRefresh"));
  for (const writer of [normal, force]) {
    const lock = writer.indexOf("withPrefectureCacheWrite(");
    const recheck = writer.indexOf("await reconfirmLegacyWithdrawal(");
    const write = writer.indexOf("await saveRefreshedPrefecture(");
    assert.ok(lock >= 0 && recheck > lock && write > recheck);
  }
});
