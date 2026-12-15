import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { SHELL_CACHE, SHELL_FILES, readAppShellStorage } from "../public/logic.js";

function shellCache(present, { failAt = null, notOkAt = null } = {}) {
  const calls = [];
  return {
    calls,
    async match(url, options) {
      calls.push([url, options]);
      assert.deepEqual(options, { cacheName: SHELL_CACHE });
      if (url === failAt) throw new Error("storage blocked");
      if (url === notOkAt) return new Response("broken", { status: 500 });
      return present.includes(url) ? new Response("ok") : undefined;
    },
  };
}

test("app shell storage is saved only when every shell file is present", async () => {
  const cache = shellCache(SHELL_FILES);
  assert.deepEqual(await readAppShellStorage(cache), {
    state: "saved",
    present: SHELL_FILES.length,
    total: SHELL_FILES.length,
    missing: [],
  });
  assert.deepEqual(cache.calls.map(([url]) => url), SHELL_FILES);
});

test("a partially saved app shell is incomplete, not usable", async () => {
  const missing = ["app.js", "icons/icon-512.png"];
  const cache = shellCache(SHELL_FILES.filter((f) => !missing.includes(f)));
  const result = await readAppShellStorage(cache);
  assert.equal(result.state, "incomplete");
  assert.equal(result.present, SHELL_FILES.length - missing.length);
  assert.deepEqual(result.missing, missing);
});

test("storage failure, a broken entry and no Cache Storage are unknown", async () => {
  assert.equal(
    (await readAppShellStorage(shellCache(SHELL_FILES, { failAt: "logic.js" }))).state,
    "unknown",
  );
  assert.equal(
    (await readAppShellStorage(shellCache(SHELL_FILES, { notOkAt: "index.html" }))).state,
    "unknown",
  );
  assert.deepEqual(await readAppShellStorage(undefined), {
    state: "unknown",
    present: 0,
    total: SHELL_FILES.length,
    missing: [],
  });
});

test("offline readiness shows shell and prefecture data separately", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  // Initial state is unconfirmed for both, never presented as usable.
  assert.ok(html.includes('id="offline-shell-status"'));
  assert.ok(html.includes("アプリ本体：未確認です（利用できるとは断定しません）"));
  assert.ok(html.includes('id="offline-data-status"'));
  assert.ok(html.includes("県データ：未確認です（利用できるとは断定しません）"));
  // Pre-save and forced refresh are grouped under オフライン準備,
  // before the disaster-type / search controls (normal search flow).
  const group = html.indexOf("オフライン準備");
  assert.ok(group >= 0);
  for (const id of ["offline-shell-status", "offline-data-status", "saved-prefectures", "load-data", "refresh-data"]) {
    assert.ok(html.indexOf(`id="${id}"`) > group, `${id} is grouped under offline readiness`);
  }
  assert.ok(html.indexOf('id="refresh-data"') < html.indexOf('id="disaster-type"'));
  assert.ok(html.includes("機内モードで開き直して"));
  // The check is read-only and re-run after load / refresh / selection.
  assert.ok(app.includes("readAppShellStorage"));
  assert.ok(app.includes("updateOfflineReadiness"));
  assert.ok(app.includes("オフラインで開けるかどうかは不明です（利用できるとは断定しません）"));
  assert.ok(app.includes("未保存・確認不能の県はオフラインで検索できるとは限りません"));
  // C2 slice 3: a successful prefecture save with the shell unsaved
  // (e.g. 0/9 files) or unconfirmed is never presented as
  // offline-ready, and the online/offline hints do not promise
  // offline search from prefecture data alone.
  assert.ok(app.includes("県データだけでは、通信なしで開き直して検索できるとは限りません"));
  assert.ok(app.includes("アプリ本体の保存が不完全です（${shell.present}/${shell.total}ファイル）"));
  assert.ok(app.includes("アプリ本体の保存状態を確認できませんでした"));
  assert.ok(!app.includes("読み込んでおくと、オフラインでも検索できます"));
  assert.ok(!app.includes("保存済みの都道府県データで検索できます"));
});
