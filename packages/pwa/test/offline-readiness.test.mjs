import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  SHELL_CACHE,
  SHELL_FILES,
  describeAppShellStorage,
  readAppShellStorage,
  recoverMissingAppShell,
} from "../public/logic.js";

const ENTRY_HTML =
  '<!doctype html><button id="search"></button>' +
  '<script type="module" src="app.js"></script>';

function validShellBody(file) {
  if (file.endsWith(".webmanifest")) return '{"start_url":"./"}';
  if (file.endsWith(".js") || file.endsWith(".css")) return "/* shell */";
  if (file.endsWith(".svg") || file.endsWith(".png")) return "icon";
  return ENTRY_HTML;
}

// A real saved entry carries the Content-Type install validated.
function shellContentType(file) {
  return file.endsWith(".js") ? "text/javascript"
    : file.endsWith(".css") ? "text/css"
    : file.endsWith(".webmanifest") ? "application/manifest+json"
    : file.endsWith(".svg") ? "image/svg+xml"
    : file.endsWith(".png") ? "image/png"
    : "text/html";
}

function validShellResponse(file, body = validShellBody(file), init = {}) {
  return new Response(body, {
    ...init,
    headers: { "content-type": shellContentType(file), ...init.headers },
  });
}

function shellCache(present, { failAt = null, notOkAt = null, bodyAt = {} } = {}) {
  const calls = [];
  return {
    calls,
    async match(url, options) {
      calls.push([url, options]);
      assert.deepEqual(options, { cacheName: SHELL_CACHE });
      if (url === failAt) throw new Error("storage blocked");
      if (url === notOkAt) return new Response("broken", { status: 500 });
      if (!present.includes(url)) return undefined;
      return url in bodyAt ? bodyAt[url]() : validShellResponse(url);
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

test("shell wording is shared and never claims offline reopening (C2)", async () => {
  // Initial shell 0/9 with prefecture data saved: the note attached
  // to a data-save success must say the data alone is not enough.
  const empty = describeAppShellStorage(
    await readAppShellStorage(shellCache([])),
  );
  assert.equal(empty.state, "incomplete");
  assert.equal(empty.warn, true);
  assert.match(empty.panelText, /保存が不完全です（0\/9ファイル）/);
  assert.match(empty.savedDataNote, /保存が不完全です（0\/9ファイル）/);
  assert.match(
    empty.savedDataNote,
    /県データだけでは、通信なしで開き直して検索できるとは限りません/,
  );

  const saved = describeAppShellStorage({
    state: "saved",
    present: SHELL_FILES.length,
    total: SHELL_FILES.length,
  });
  assert.equal(saved.warn, false);
  assert.match(saved.panelText, /通信なしで開き直せることの保証ではありません/);
  assert.match(saved.savedDataNote, /保証ではありません/);

  const unknown = describeAppShellStorage(undefined);
  assert.equal(unknown.state, "unknown");
  assert.equal(unknown.warn, true);
  assert.match(unknown.panelText, /利用できるとは断定しません/);
  assert.match(unknown.savedDataNote, /県データだけでは/);

  // Inconsistent claims are unknown, never usable.
  for (const bogus of [
    { state: "saved", present: 0, total: 9 },
    { state: "saved", present: 8, total: 9 },
    { state: "saved", present: 8, total: 8 },
    { state: "saved", present: 9 },
    { state: "incomplete", present: 9, total: 9 },
    { state: "incomplete", present: -1, total: 9 },
    { state: "saved" },
    { state: "usable", present: 9, total: 9 },
  ]) {
    const described = describeAppShellStorage(bogus);
    assert.equal(described.state, "unknown", JSON.stringify(bogus));
    assert.equal(described.warn, true);
  }
  for (const described of [empty, saved, unknown]) {
    assert.doesNotMatch(described.panelText, /オフラインでも検索できます/);
    assert.doesNotMatch(described.savedDataNote, /オフラインでも検索できます/);
  }
});

test("offline readiness shows shell and prefecture data separately", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const logic = await readFile(new URL("../public/logic.js", import.meta.url), "utf8");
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
  assert.ok(logic.includes("オフラインで開けるかどうかは不明です（利用できるとは断定しません）"));
  assert.ok(app.includes("未保存・確認不能の県はオフラインで検索できるとは限りません"));
  // Panel, normal load and forced refresh share one shell wording.
  assert.ok(app.includes("describeAppShellStorage"));
  assert.ok(app.includes("appendShellNoteToRefreshStatus"));
});

test("contradictory shell entry metadata is unknown, not saved (Q-09 slice 36)", async () => {
  const cache = {
    async match(url) {
      if (url === "app.js") {
        return { ok: true, status: 500, redirected: false, type: "basic" };
      }
      return validShellResponse(url);
    },
  };
  assert.equal((await readAppShellStorage(cache)).state, "unknown");
});

test("shell readiness requires the same status and provenance as the worker", async () => {
  const file = "app.js";
  const cases = [
    ["partial creation response", 201, "default", false, "unknown"],
    ["CORS response", 200, "cors", false, "unknown"],
    ["redirected response", 200, "basic", true, "unknown"],
    ["same-origin response", 200, "basic", false, "saved"],
    ["worker-created response", 200, "default", false, "saved"],
  ];
  for (const [label, status, type, redirected, state] of cases) {
    const cache = shellCache(SHELL_FILES, {
      bodyAt: {
        [file]: () => {
          const response = validShellResponse(file, validShellBody(file), { status });
          Object.defineProperties(response, { type: { value: type }, redirected: { value: redirected } });
          return response;
        },
      },
    });
    const result = await readAppShellStorage(cache);
    assert.equal(result.state, state, label);
    assert.equal(describeAppShellStorage(result).warn, state === "unknown", label);
  }
});

test("emptied or replaced shell bodies are unknown, not saved (Q-03 slice 7)", async () => {
  // The worker would refuse to serve each of these and fall back to
  // the network, so the readiness check must not call them saved.
  for (const [file, body] of [
    ["app.js", ""],
    ["app.js", "<!doctype html><title>hosting error</title>"],
    ["style.css", ""],
    ["index.html", "<!doctype html><title>hosting error</title>"],
    ["./", ""],
    ["manifest.webmanifest", '{"start_url":42}'],
    ["manifest.webmanifest", "not json"],
    ["icons/icon-192.png", ""],
  ]) {
    const cache = shellCache(SHELL_FILES, { bodyAt: { [file]: () => validShellResponse(file, body) } });
    const result = await readAppShellStorage(cache);
    assert.equal(result.state, "unknown", `${file} body ${JSON.stringify(body)}`);
    assert.equal(describeAppShellStorage(result).warn, true);
  }
  // A declared size over the worker's shell bound is unknown too.
  const oversized = shellCache(SHELL_FILES, {
    bodyAt: {
      "logic.js": () => validShellResponse("logic.js", "/* shell */", {
        headers: { "content-length": String(4 * 1024 * 1024 + 1) },
      }),
    },
  });
  assert.equal((await readAppShellStorage(oversized)).state, "unknown");
});

test("a shell body that fails after one successful read is unknown (Q-03 slice 7)", async () => {
  const chunk = new TextEncoder().encode("/* par");
  const storageError = new Error("storage evicted mid-read");
  const observed = [];
  let pulls = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (pulls++ === 0) controller.enqueue(chunk);
      else controller.error(storageError);
    },
  }, { highWaterMark: 0 });
  const getReader = stream.getReader.bind(stream);
  stream.getReader = () => {
    const reader = getReader();
    const read = reader.read.bind(reader);
    reader.read = async () => {
      try {
        const result = await read();
        observed.push(["read fulfilled", result]);
        return result;
      } catch (error) {
        observed.push(["read rejected", error]);
        throw error;
      }
    };
    return reader;
  };
  const cache = shellCache(SHELL_FILES, {
    bodyAt: { "app.js": () => new Response(stream, { headers: { "content-type": "text/javascript" } }) },
  });
  const result = await readAppShellStorage(cache);
  assert.deepEqual(observed, [
    ["read fulfilled", { done: false, value: chunk }],
    ["read rejected", storageError],
  ]);
  assert.equal(result.state, "unknown");
  assert.equal(describeAppShellStorage(result).state, "unknown");
});

test("saved shell under a wrong or missing Content-Type is unknown (Q-03 slice 9)", async () => {
  // Install only stores a shell file under its expected type, so a
  // plausible body under another type was not stored by install and
  // must not be confirmed as saved; the worker would not serve it.
  const wrongType = [
    ["app.js", "text/html"],
    ["style.css", "text/javascript"],
    ["index.html", "text/plain"],
    ["manifest.webmanifest", "text/plain"],
    ["icons/icon-192.png", "image/svg+xml"],
    ["icons/icon.svg", "image/png"],
  ];
  for (const [file, type] of wrongType) {
    const cache = shellCache(SHELL_FILES, {
      bodyAt: {
        [file]: () => new Response(validShellBody(file), {
          headers: { "content-type": type },
        }),
      },
    });
    const result = await readAppShellStorage(cache);
    assert.equal(result.state, "unknown", `${file} as ${type}`);
    assert.equal(describeAppShellStorage(result).warn, true);
  }
  // No Content-Type at all is unknown too.
  const missing = shellCache(SHELL_FILES, {
    bodyAt: {
      "app.js": () => new Response(new TextEncoder().encode("/* shell */")),
    },
  });
  assert.equal((await readAppShellStorage(missing)).state, "unknown");
  // Parameters and case do not change the type install accepted.
  const parameterised = shellCache(SHELL_FILES, {
    bodyAt: {
      "app.js": () => new Response(validShellBody("app.js"), {
        headers: { "content-type": "Text/JavaScript; charset=UTF-8" },
      }),
      "manifest.webmanifest": () => new Response(validShellBody("manifest.webmanifest"), {
        headers: { "content-type": "application/json" },
      }),
    },
  });
  assert.equal((await readAppShellStorage(parameterised)).state, "saved");
});

test("missing shell cache is reinstalled without touching saved data (Q-03 slice 15)", async () => {
  const present = [];
  const deleted = [];
  const storage = {
    async match(url, options) {
      assert.deepEqual(options, { cacheName: SHELL_CACHE });
      return present.includes(url) ? validShellResponse(url) : undefined;
    },
    async has(name) { return name === "safety-kit-jp-data-v1"; },
    async open() { throw new Error("absent shell cache must not be opened"); },
    async delete(name) { deleted.push(name); return true; },
  };
  let unregistered = 0;
  let registered = 0;
  const registration = {
    active: { state: "activated", scriptURL: "https://example.test/service-worker.js" },
    installing: null,
    waiting: null,
    async unregister() { unregistered += 1; return true; },
  };
  const serviceWorker = {
    async getRegistration() { return registration; },
    async register(scriptUrl) {
      assert.equal(scriptUrl, "service-worker.js");
      registered += 1;
      present.push(...SHELL_FILES);
      return { active: { state: "activated" }, installing: null, waiting: null };
    },
  };
  assert.deepEqual(
    await recoverMissingAppShell({ cacheStorage: storage, serviceWorker, online: true }),
    { state: "recovered", reason: "reinstalled" },
  );
  assert.equal(unregistered, 1);
  assert.equal(registered, 1);
  assert.deepEqual(deleted, [], "saved data and other caches must not be deleted");
});

test("shell recovery defers partial, unknown, offline and nonempty states", async () => {
  const makeServiceWorker = () => {
    const calls = { unregister: 0, register: 0 };
    return {
      calls,
      async getRegistration() {
        return {
          active: { state: "activated" },
          installing: null,
          waiting: null,
          async unregister() { calls.unregister += 1; return true; },
        };
      },
      async register() { calls.register += 1; return { active: { state: "activated" } }; },
    };
  };

  const partialWorker = makeServiceWorker();
  assert.deepEqual(
    await recoverMissingAppShell({
      cacheStorage: shellCache(SHELL_FILES.slice(1)),
      serviceWorker: partialWorker,
      online: true,
    }),
    { state: "deferred", reason: "incomplete" },
  );
  assert.deepEqual(partialWorker.calls, { unregister: 0, register: 0 });

  const unknownWorker = makeServiceWorker();
  assert.deepEqual(
    await recoverMissingAppShell({
      cacheStorage: shellCache(SHELL_FILES, { failAt: "logic.js" }),
      serviceWorker: unknownWorker,
      online: true,
    }),
    { state: "deferred", reason: "unknown" },
  );
  assert.deepEqual(unknownWorker.calls, { unregister: 0, register: 0 });

  const offlineWorker = makeServiceWorker();
  assert.deepEqual(
    await recoverMissingAppShell({
      cacheStorage: shellCache([]),
      serviceWorker: offlineWorker,
      online: false,
    }),
    { state: "deferred", reason: "offline" },
  );
  assert.deepEqual(offlineWorker.calls, { unregister: 0, register: 0 });

  const nonemptyWorker = makeServiceWorker();
  const nonemptyStorage = {
    ...shellCache([]),
    async has(name) { return name === SHELL_CACHE; },
    async open() { return { async keys() { return [new Request("https://example.test/other")]; } }; },
    async delete() { throw new Error("nonempty shell cache must not be deleted"); },
  };
  assert.deepEqual(
    await recoverMissingAppShell({
      cacheStorage: nonemptyStorage,
      serviceWorker: nonemptyWorker,
      online: true,
    }),
    { state: "deferred", reason: "shell-cache-not-empty" },
  );
  assert.deepEqual(nonemptyWorker.calls, { unregister: 0, register: 0 });
});

test("empty same-name shell cache is removed before reinstall", async () => {
  const present = [];
  const deleted = [];
  const storage = {
    async match(url) {
      return present.includes(url) ? validShellResponse(url) : undefined;
    },
    async has(name) { return name === SHELL_CACHE; },
    async open() { return { async keys() { return []; } }; },
    async delete(name) { deleted.push(name); return true; },
  };
  const serviceWorker = {
    async getRegistration() {
      return {
        active: { state: "activated" },
        installing: null,
        waiting: null,
        async unregister() { return true; },
      };
    },
    async register() {
      present.push(...SHELL_FILES);
      return { active: { state: "activated" }, installing: null, waiting: null };
    },
  };
  assert.equal(
    (await recoverMissingAppShell({ cacheStorage: storage, serviceWorker, online: true })).state,
    "recovered",
  );
  assert.deepEqual(deleted, [SHELL_CACHE]);
});

test("shell recovery does not interrupt a first install and reloads once to reinstall", async () => {
  const noActiveWorker = {
    calls: { unregister: 0, register: 0 },
    async getRegistration() {
      return {
        active: null,
        installing: null,
        waiting: null,
        async unregister() { this.calls.unregister += 1; return true; },
      };
    },
    async register() { this.calls.register += 1; return { active: { state: "activated" } }; },
  };
  assert.deepEqual(
    await recoverMissingAppShell({
      cacheStorage: shellCache([]),
      serviceWorker: noActiveWorker,
      online: true,
    }),
    { state: "deferred", reason: "no-active-worker" },
  );

  let reloads = 0;
  let registers = 0;
  const activeWorker = {
    async getRegistration() {
      return {
        active: { state: "activated" },
        installing: null,
        waiting: null,
        async unregister() { return true; },
      };
    },
    async register() { registers += 1; return { active: { state: "activated" } }; },
  };
  assert.deepEqual(
    await recoverMissingAppShell({
      cacheStorage: shellCache([]),
      serviceWorker: activeWorker,
      online: true,
      reload: () => { reloads += 1; return true; },
    }),
    { state: "reloading", reason: "reinstall-after-reload" },
  );
  assert.equal(reloads, 1);
  assert.equal(registers, 0, "reinstall happens through normal registration after reload");
});
