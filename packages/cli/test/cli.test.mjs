// CLI tests: argument validation, output content, and exit codes
import { downstreamOutagePoint, downstreamOutageUrls } from "../../core/test/fixtures/downstream-lookup-contract.mjs";
// across every subcommand. Run against the built dist (npm test
// builds first).
//
// Exit-code convention under test (from packages/cli/src/index.ts):
//   0  success (including "no results" and --help)
//   1  runtime failure: upstream fetch/parse error, explicit
//      no-data (not-found), corrupt watch state, undelivered watch
//      notifications
//   2  usage error: unknown subcommand/flag, invalid values,
//      ambiguous --address candidates
//
// Everything runs OFFLINE. shelters uses the bundled data directly.
// Network subcommands (warnings / quakes / hazard / elevation /
// seismic / watch / --address geocoding) run with
// fixtures/mock-fetch.mjs preloaded via `node --import`, which
// replaces globalThis.fetch — the seam every core/watcher client
// already defaults to — with synthetic responses and throws on any
// unrecognized URL, so no test can reach the real network. The stub
// can also log requests, which lets validation tests prove invalid
// input is rejected before any fetch happens.
//
// Deliberate exclusions (documented, not silently skipped):
//   - `update-data` success path: it spawns the data package script,
//     which fetches the real GSI CSVs and rewrites the bundled
//     dataset, so a successful run is not covered. Its resolution /
//     spawn path is covered offline below: NODE_OPTIONS propagates
//     the fetch stub into the spawned script, whose first download
//     then fails closed before any bundled data is rewritten.
//   - `watch` without --once: the polling loop runs until SIGINT;
//     --once exercises the same poll/diff/notify path for one cycle.
//   - `watch --macos`: would post a real macOS notification via
//     osascript; sink behavior itself is covered in watcher tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assertBadFilterControls, assertBadPaletteIndexControls, assertBadPlteControls, assertHazardTileReceipts, assertIdatTrailingControls, assertPrivateChunkControls, assertPrivateChunkSuccess, assertTrnsTileControls } from "../../core/test/fixtures/hazard-tiles-synthetic.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "dist", "cli.js");
const mockFetch = join(here, "fixtures", "mock-fetch.mjs");

const YOKOHAMA = ["--lat", "35.4657", "--lon", "139.6223"];
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

const QUERY_COMMANDS = [
  "shelters",
  "warnings",
  "quakes",
  "tsunami",
  "typhoon",
  "tornado",
  "short-heavy-rain",
  "volcano",
  "river-flood",
  "wbgt",
  "heat-alert-archive",
  "hazard",
  "elevation",
  "seismic",
];

/**
 * Run the CLI in a child process.
 * options.scenario: when set, preload the offline fetch stub with
 *   that SKJ_CLI_TEST_SCENARIO (see fixtures/mock-fetch.mjs).
 * options.env: extra environment (sink URL env vars are cleared by
 *   default so a developer's shell cannot leak real notification
 *   targets into tests).
 * Returns {status, stdout, stderr, requests} where requests is the
 * stub's request log ([{method, url}]; empty without a scenario).
 */
function run(args, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "skj-cli-test-"));
  const requestLog = join(dir, "requests.jsonl");
  const tileResponseLog = join(dir, "tile-responses.jsonl");
  const env = {
    ...process.env,
    SAFETY_KIT_JP_NTFY_URL: "",
    SAFETY_KIT_JP_DISCORD_WEBHOOK_URL: "",
    SAFETY_KIT_JP_SLACK_WEBHOOK_URL: "",
    ...options.env,
  };
  const nodeArgs = (options.preloads ?? []).flatMap((path) => ["--import", path]);
  if (options.scenario) {
    nodeArgs.push("--import", mockFetch);
    env.SKJ_CLI_TEST_SCENARIO = options.scenario;
    env.SKJ_CLI_TEST_REQUEST_LOG = requestLog;
    if (options.inspectTiles) env.SKJ_CLI_TEST_TILE_RESPONSE_LOG = tileResponseLog;
  }
  try {
    const r = spawnSync(process.execPath, [...nodeArgs, cli, ...args], {
      encoding: "utf8",
      timeout: 30_000,
      env,
    });
    assert.equal(r.error, undefined, `spawn failed: ${r.error}`);
    const requests = existsSync(requestLog)
      ? readFileSync(requestLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
    return {
      status: r.status,
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      requests,
      tileResponses: existsSync(tileResponseLog)
        ? readFileSync(tileResponseLog, "utf8").trim().split("\n").map(JSON.parse)
        : [],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Temp dir for watch state files, removed after the test. */
function stateDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "skj-cli-watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "watch-state.json");
}

// ------------------------------------------------------------------
// Argument validation (pre-existing coverage)
// ------------------------------------------------------------------

test("unknown flag is rejected", () => {
  const r = run(["shelters", "--lat", "35.4", "--lon", "139.6", "--bogus", "1"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--bogus/);
});

test("flag valid for another subcommand is rejected", () => {
  const r = run(["quakes", "--lat", "35.4"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /quakes では使えないフラグです: --lat/);
});

test("missing flag value is rejected instead of consuming the next flag", () => {
  const r = run(["shelters", "--lat", "--lon", "139.6"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--lat には値が必要です/);
});

test("boolean flag with a value is rejected", () => {
  const r = run(["shelters", "--lat", "35.4", "--lon", "139.6", "--pet=true"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--pet は値を取りません/);
});

test("extra positional argument is rejected", () => {
  const r = run(["quakes", "extra"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /不明な引数: extra/);
});

test("non-numeric and empty numeric values are rejected, not NaN/0", () => {
  for (const args of [
    ["shelters", "--lat", "abc", "--lon", "139.6"],
    ["shelters", "--lat=", "--lon", "139.6"],
    ["warnings", "--limit", "abc"],
    ["quakes", "--min-scale", "abc"],
    ["quakes", "--limit", "0"],
    ["shelters", "--lat", "35.4", "--lon", "139.6", "--radius", "-1"],
    ["hazard", "--lat", "35.4", "--lon", "139.6", "--zoom", "99"],
    ["hazard", "--lat", "35.4", "--lon", "139.6", "--zoom", "14.5"],
    ["watch", "--once", "--interval", "abc"],
  ]) {
    const r = run(args);
    assert.equal(r.status, 2, `${args.join(" ")} -> ${r.status} ${r.stderr}`);
    assert.match(r.stderr, /不明な数値/);
  }
});

test("out-of-range coordinates are rejected", () => {
  const r = run(["elevation", "--lat", "91", "--lon", "139.6"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--lat 91/);
});

test("--flag=value form works for offline shelters search", () => {
  const r = run(["shelters", "--lat=35.4657", "--lon=139.6223", "--limit=1"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /近くの避難場所・避難所/);
  assert.match(r.stdout, /出典:/);
});

test("--help prints usage and exits 0", () => {
  const r = run(["--help"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /使い方:/);
});

// ------------------------------------------------------------------
// Usage / help / unknown subcommand
// ------------------------------------------------------------------

test("no subcommand prints usage to stdout and exits 0", () => {
  const r = run([]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /使い方:/);
  assert.equal(r.stderr, "");
});

test("unknown subcommand prints usage and exits 2", () => {
  const r = run(["bogus-command"]);
  assert.equal(r.status, 2);
  assert.match(r.stdout, /使い方:/);
});

test("watch help does not promise rain or volcano monitoring", () => {
  const r = run(["watch", "--help"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /記録的短時間大雨と噴火警報・予報は watch の対象外/);
  assert.match(r.stdout, /取得・通知・再送は\s*しません/);
  assert.match(r.stdout, /short-heavy-rain \/ volcano\s*の個別照会/);
  assert.doesNotMatch(r.stdout, /watch は記録的短時間大雨|毎サイクル取得します/);
});

test("-h and per-subcommand --help exit 0 and list every subcommand", () => {
  for (const args of [["-h"], ["shelters", "--help"], ["watch", "--help"]]) {
    const r = run(args);
    assert.equal(r.status, 0, args.join(" "));
    const commands = [...r.stdout.matchAll(/^  safety-kit-jp ([a-z][a-z0-9-]*)(?=[ \t]|$)/gm)]
      .map((m) => m[1]);
    assert.deepEqual(commands.sort(), [...QUERY_COMMANDS, "watch", "update-data"].sort());
    // The general disclaimer is part of the help surface.
    assert.match(r.stdout, /公式の緊急速報.*代替ではありません/);
  }
});

test("flag without a subcommand is a usage error, even with --help", () => {
  for (const args of [["--lat", "35.4"], ["--help", "--bogus", "1"], ["--"]]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.notEqual(r.stderr, "");
  }
});

// ------------------------------------------------------------------
// Validation across subcommands: exit 2 before any fetch
// ------------------------------------------------------------------

test("invalid inputs for every subcommand exit 2 with zero fetches", () => {
  const cases = [
    // shelters
    [["shelters", ...YOKOHAMA, "--type", "bogus"], /不明な災害種別: bogus/],
    [["shelters", "--lat", "35.4657"], /--lat と --lon、または --address が必要です/],
    [["shelters", ...YOKOHAMA, "--address", "横浜市"], /併用できません/],
    [["shelters", "--address="], /--address には住所が必要です/],
    [["shelters", ...YOKOHAMA, "--limit", "1.5"], /不明な数値: --limit 1\.5/],
    [["shelters", ...YOKOHAMA, "--radius", "0"], /不明な数値: --radius 0/],
    // warnings
    [["warnings", "--lang", "xx"], /不明な言語: xx/],
    [["warnings", "--limit", "-3"], /不明な数値: --limit -3/],
    // quakes
    [["quakes", "--min-scale", "0"], /不明な数値: --min-scale 0/],
    [["quakes", "--min-scale=-1"], /不明な数値: --min-scale -1/],
    // 5/6 are ambiguous （弱/強）: never silently 震度5強/6強.
    [["quakes", "--min-scale", "5"], /震度5弱は45/],
    [["quakes", "--min-scale", "6"], /6弱は55/],
    [["quakes", "--min-scale", "8"], /不明な数値: --min-scale 8/],
    [["quakes", "--min-scale", "4.5"], /不明な数値: --min-scale 4\.5/],
    [["quakes", "--min-scale", "46"], /不明な数値: --min-scale 46/],
    [["quakes", "--min-scale", "999"], /不明な数値: --min-scale 999/],
    // hazard
    [["hazard", ...YOKOHAMA, "--layers", "bogus"], /不明なハザードレイヤー: bogus/],
    [["hazard", ...YOKOHAMA, "--layers="], /不明なハザードレイヤー: \(空\)/],
    [["hazard", ...YOKOHAMA, "--layers", "flood-l2,bogus"], /不明なハザードレイヤー: bogus/],
    [["hazard", "--zoom", "1", ...YOKOHAMA], /不明な数値: --zoom 1/],
    // elevation / seismic coordinate and case validation
    [["elevation"], /--lat と --lon、または --address が必要です/],
    [["elevation", "--lat", "35.4", "--lon", "181"], /--lon 181/],
    [["seismic", ...YOKOHAMA, "--case", "avr"], /不明な確率ケース: avr/],
    [["seismic", ...YOKOHAMA, "--case", "BOGUS"], /不明な確率ケース: BOGUS/],
    // watch: interval bounds, lang, sink URLs
    [["watch", "--once", "--interval", "30"], /interval must be at least 60/],
    [["watch", "--once", "--interval", "86401"], /interval must be at most 86400/],
    [["watch", "--once", "--lang", "xx"], /不明な言語: xx/],
    [["watch", "--once", "--ntfy", "secret-topic"], /ntfy topic URL is not a valid URL/],
    [
      ["watch", "--once", "--discord", "ftp://example.invalid/hook"],
      /Discord webhook URL must be an http\(s\) URL/,
    ],
    // watch: --min-urgency strict parsing (unknown tier / sink not
    // enabled / duplicate / malformed are usage errors, no fetch)
    [["watch", "--once", "--min-urgency", "stdout=loud"], /不明な --min-urgency 指定: stdout=loud/],
    [["watch", "--once", "--min-urgency", "discord=normal"], /通知先が有効化されていません: discord/],
    [["watch", "--once", "--min-urgency", "stdout=normal,stdout=critical"], /通知先が重複しています: stdout/],
    [["watch", "--once", "--min-urgency", "normal"], /不明な --min-urgency 指定: normal/],
    [["watch", "--once", "--min-urgency", ""], /不明な --min-urgency 指定:/],
    // update-data takes no flags or positionals (success path excluded,
    // see file header)
    [["update-data", "--bogus=1"], /update-data では使えないフラグです: --bogus/],
    [["update-data", "extra"], /不明な引数: extra/],
  ];
  for (const [args, pattern] of cases) {
    const r = run(args, { scenario: "ok" });
    assert.equal(r.status, 2, `${args.join(" ")} -> ${r.status} ${r.stderr}`);
    assert.match(r.stderr, pattern, args.join(" "));
    assert.deepEqual(r.requests, [], `fetch before validation: ${args.join(" ")}`);
  }
});

test("watch sink URL from the environment is validated and never echoed", () => {
  const r = run(["watch", "--once", "--dry-run"], {
    scenario: "ok",
    env: { SAFETY_KIT_JP_NTFY_URL: "secret-topic" },
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /ntfy topic URL is not a valid URL/);
  assert.doesNotMatch(r.stdout + r.stderr, /secret-topic/);
  assert.deepEqual(r.requests, []);
});

// ------------------------------------------------------------------
// shelters (offline, bundled data)
// ------------------------------------------------------------------

test("shelters prints nearest hits in distance order with attribution", () => {
  const r = run(["shelters", ...YOKOHAMA, "--limit", "3"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /近くの避難場所・避難所 \(35\.4657, 139\.6223\): 3件/);
  const hits = r.stdout.split("\n").filter((l) => l.startsWith("- "));
  assert.equal(hits.length, 3);
  const distances = hits.map((l) => Number(l.match(/^- ([\d.]+)km /)[1]));
  assert.deepEqual(distances, [...distances].sort((a, b) => a - b));
  const json = run(["shelters", ...YOKOHAMA, "--limit", "3", "--json"], {
    scenario: "network-error",
  });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, [], "coordinate shelter lookup is offline");
  const report = JSON.parse(json.stdout);
  const manifest = JSON.parse(readFileSync(
    join(here, "../../data/data/manifest.json"), "utf8",
  ));
  const version = manifest.rowFormatVersion ?? 1;
  assert.ok(version === 1 || version === 2);
  assert.equal(report.data.hits.length, hits.length);
  for (const [i, hit] of hits.entries()) {
    assert.match(hit, /\[(指定緊急避難場所|指定避難所)\]/);
    // Unknown pet status is labeled unknown, never implied not-allowed.
    assert.match(hit, /ペット同行: (不明（未確認）|可|不可)/);
    const { remarks } = report.data.hits[i].conditions;
    if (version === 1) {
      assert.equal(remarks.status, "not-collected");
      assert.match(hit, /備考: 未収録/);
      assert.doesNotMatch(hit, /備考: 記載なし/);
    } else {
      assert.ok(remarks.status === "not-stated" || remarks.status === "stated");
      assert.ok(r.stdout.includes(
        remarks.status === "stated" ? "備考: " + remarks.text : "備考: 記載なし",
      ));
      assert.doesNotMatch(hit, /備考: 未収録/);
    }
  }
  assert.match(r.stdout, /記載なし・未収録は条件がないことや開設中を意味しません/);
  assert.match(r.stdout, /出典: .*国土地理院/);
  assert.match(r.stdout, new RegExp(`データ取得日: ${ISO_TIME.source}`));
  assert.match(r.stdout, /避難所データの更新照合: /);
  assert.match(r.stdout, /不明・未表示は同行不可を意味しません/);
  assert.match(r.stdout, /各市町村にご確認ください/);
});

test("shelters qualifies a persisted check as belonging to the bundled version", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "skj-cli-check-snapshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(here, "../../data/data/manifest.json");
  const preload = join(dir, "manifest.mjs");
  const fixture = join(dir, "manifest.json");
  const originalManifest = JSON.parse(readFileSync(path, "utf8"));
  // Derive the check record from the bundled generation: the weekly
  // data update moves retrievedAt, and a changed=true record only
  // qualifies when attemptedAt <= retrievedAt <= checkedAt, so fixed
  // calendar dates would turn unknown after the next data update.
  const retrievedMs = Date.parse(originalManifest.retrievedAt);
  assert.ok(Number.isFinite(retrievedMs));
  const updateCheck = {
    status: "succeeded",
    attemptedAt: new Date(retrievedMs - 60_000).toISOString(),
    checkedAt: new Date(retrievedMs).toISOString(), changed: true,
  };
  writeFileSync(fixture, JSON.stringify({ ...originalManifest, updateCheck }));
  writeFileSync(preload, [
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'const open = fs.openSync;',
    'fs.openSync = (path, ...args) => open(path === ' + JSON.stringify(path) +
      ' ? ' + JSON.stringify(fixture) + ' : path, ...args);',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const opts = { preloads: [preload] };
  const args = ["shelters", ...YOKOHAMA, "--limit", "1"];
  const text = run(args, opts);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, new RegExp(`避難所データの更新照合: 同梱版の照合成功: ${updateCheck.checkedAt.slice(0, 19)}`));
  assert.match(text.stdout, /以降の照合結果は同梱版からは不明/);
  assert.doesNotMatch(text.stdout, /最終照合成功|最終更新試行/);
  const json = run([...args, "--json"], opts);
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.deepEqual(report.data.manifest.updateCheck, updateCheck);
  // Q-04 slice 6: the same record is explicit at top level, apart
  // from dataFreshness (bundled retrieval date judgement).
  assert.deepEqual(report.dataUpdateCheck, updateCheck);
});

test("shelters JSON keeps bundled-data stale judgment explicit (Q-05 slice 23)", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "skj-cli-freshness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(here, "../../data/data/manifest.json");
  const originalManifest = JSON.parse(readFileSync(path, "utf8"));
  const runWithRetrievedAt = (retrievedAt) => {
    const preload = join(dir, "manifest.mjs");
    // Prefecture files embed the manifest retrievedAt as their
    // generation, so rewrite it everywhere under the data dir;
    // the manifest also drops updateCheck (its timestamps would
    // no longer relate to the fixture retrievedAt).
    writeFileSync(preload, [
      'import fs from "node:fs";',
      'import { basename, dirname, join } from "node:path";',
      'import { syncBuiltinESMExports } from "node:module";',
      'const open = fs.openSync;',
      'const dataDir = ' + JSON.stringify(join(here, "../../data/data")) + ';',
      'const from = ' + JSON.stringify(originalManifest.retrievedAt) + ';',
      'const to = ' + JSON.stringify(retrievedAt) + ';',
      'const outDir = ' + JSON.stringify(dir) + ';',
      'fs.openSync = (path, ...args) => {',
      '  if (typeof path === "string" && dirname(path) === dataDir && path.endsWith(".json")) {',
      '    let text = fs.readFileSync(path, "utf8").split(from).join(to);',
      '    if (basename(path) === "manifest.json") {',
      '      const manifest = JSON.parse(text);',
      '      delete manifest.updateCheck;',
      '      text = JSON.stringify(manifest);',
      '    }',
      '    const fixture = join(outDir, basename(path));',
      '    fs.writeFileSync(fixture, text);',
      '    return open(fixture, ...args);',
      '  }',
      '  return open(path, ...args);',
      '};',
      'syncBuiltinESMExports();',
    ].join("\n"));
    const args = ["shelters", ...YOKOHAMA, "--limit", "1"];
    const opts = { scenario: "ok", preloads: [preload], env: { SKJ_CLI_TEST_NOW: "2026-12-21T00:00:00.000Z" } };
    const json = run([...args, "--json"], opts);
    assert.equal(json.status, 0, json.stderr);
    const text = run(args, opts);
    assert.equal(text.status, 0, text.stderr);
    return { report: JSON.parse(json.stdout), text: text.stdout };
  };
  // Stale bundled data: JSON carries the same judgment the human
  // warning shows; hits/source/disclaimer stay as before.
  const stale = runWithRetrievedAt("2020-01-01T00:00:00.000Z");
  assert.equal(stale.report.dataFreshness.freshness, "known");
  assert.equal(stale.report.dataFreshness.retrievedAt, "2020-01-01T00:00:00.000Z");
  assert.equal(stale.report.dataFreshness.stale, true);
  assert.ok(stale.report.dataFreshness.ageDays > 30);
  assert.equal(stale.report.dataFreshness.staleAfterDays, 30);
  assert.equal(stale.report.data.hits.length, 1);
  assert.equal(stale.report.source.retrievedAt, "2020-01-01T00:00:00.000Z");
  assert.match(stale.text, /同梱データは満31日以上前のものです/);
  // Before the existing whole-day threshold: stale=false and no human warning.
  const fresh = runWithRetrievedAt("2026-11-20T10:00:00+09:00");
  assert.equal(fresh.report.dataFreshness.freshness, "known");
  assert.equal(fresh.report.dataFreshness.stale, false);
  assert.equal(fresh.report.dataFreshness.ageDays, 30);
  assert.doesNotMatch(fresh.text, /同梱データは満31日以上前のものです/);
  const atBoundary = runWithRetrievedAt("2026-11-20T00:00:00.000Z");
  assert.equal(atBoundary.report.dataFreshness.ageDays, 31);
  assert.equal(atBoundary.report.dataFreshness.stale, true);
  assert.match(atBoundary.text, /同梱データは満31日以上前のものです/);
  const malformed = runWithRetrievedAt("2026-11-31T00:00:00.000Z");
  assert.equal(malformed.report.dataFreshness.freshness, "unknown");
  assert.equal(malformed.report.dataFreshness.freshnessUnknownReason, "invalid-retrieved-at");
  assert.equal(malformed.report.dataFreshness.stale, null);
  // The fixture manifest carries no update-check record: explicit
  // unknown, never succeeded or never-run (Q-04 slice 6).
  assert.deepEqual(malformed.report.dataUpdateCheck, { status: "unknown" });
  assert.equal(Object.hasOwn(malformed.report.data.manifest, "updateCheck"), false);
  assert.match(malformed.text, /データ取得日: 不明（経過日数不明）/);
  assert.doesNotMatch(malformed.text, /同梱データは満31日以上前のものです/);
});

test("shelters --type filters to emergency sites for that disaster", () => {
  const r = run(["shelters", ...YOKOHAMA, "--type", "tsunami", "--limit", "2"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\/ 津波対応: 2件/);
  const hits = r.stdout.split("\n").filter((l) => l.startsWith("- "));
  assert.equal(hits.length, 2);
  for (const hit of hits) {
    assert.match(hit, /\[指定緊急避難場所\]/);
    assert.match(hit, /\(対応: [^)]*津波/);
  }
});

test("shelters --type accepts Japanese disaster names", () => {
  // Short Japanese name -> label printed in the result header.
  const cases = [
    ["洪水", "洪水"],
    ["土砂災害", "崖崩れ・土石流・地滑り"],
    ["高潮", "高潮"],
    ["地震", "地震"],
    ["津波", "津波"],
    ["火災", "大規模な火事"],
    ["内水氾濫", "内水氾濫"],
    ["火山", "火山現象"],
    // Full designation labels are accepted too.
    ["崖崩れ・土石流・地滑り", "崖崩れ・土石流・地滑り"],
    ["大規模な火事", "大規模な火事"],
    ["火山現象", "火山現象"],
  ];
  for (const [name, label] of cases) {
    const r = run(["shelters", ...YOKOHAMA, "--type", name, "--limit", "1"]);
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.match(r.stdout, new RegExp(`/ ${label}対応: \\d+件`), name);
  }
  // Japanese and English spellings select the same sites.
  const ja = run(["shelters", ...YOKOHAMA, "--type", "津波", "--limit", "2"]);
  const en = run(["shelters", ...YOKOHAMA, "--type", "tsunami", "--limit", "2"]);
  assert.equal(ja.status, 0, ja.stderr);
  assert.equal(en.status, 0, en.stderr);
  const hits = (out) => out.split("\n").filter((l) => l.startsWith("- "));
  assert.deepEqual(hits(ja.stdout), hits(en.stdout));
});

test("shelters --type rejects unknown Japanese names as a usage error", () => {
  const r = run(["shelters", ...YOKOHAMA, "--type", "暴風"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /不明な災害種別: 暴風/);
  // The error lists the Japanese choices as well as the English ids.
  assert.match(r.stderr, /洪水 \| 土砂災害/);
  assert.match(r.stderr, /flood \| landslide/);
});

test("help lists the Japanese --type names", () => {
  const r = run(["--help"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /日本語でも指定できます: 洪水 \| 土砂災害 \| 高潮 \| 地震 \| 津波 \| 火災 \| 内水氾濫 \| 火山/);
});

test("shelters --pet shows only sourced pet-allowed sites", () => {
  const r = run(["shelters", ...YOKOHAMA, "--pet", "--limit", "5"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ペット同行可（出典あり）: \d+件/);
  const hits = r.stdout.split("\n").filter((l) => l.startsWith("- "));
  assert.ok(hits.length >= 1, "seed pet-allowed records should be found");
  for (const hit of hits) {
    assert.match(hit, /ペット同行: 可（[^）]+）（出典: .+ https:\/\/\S+、確認日: \d{4}-\d{2}-\d{2}）/);
    assert.doesNotMatch(hit, /不明（未確認）/);
  }
  assert.match(r.stdout, /公式出典のある\d+行（可\d+行・不可\d+行）のみ/);
});

test("shelters with a tiny radius reports 0 hits, still exit 0 with source", () => {
  const r = run(["shelters", ...YOKOHAMA, "--radius", "0.001"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /: 0件/);
  assert.doesNotMatch(r.stdout, /^- /m);
  assert.match(r.stdout, /出典: .*国土地理院/);
});

// ------------------------------------------------------------------
// --address geocoding (mocked CSIS geocoding)
// ------------------------------------------------------------------

test("--address exact match prints the matched title, source, and time", () => {
  const address = "神奈川県横浜市西区高島二丁目16番";
  const r = run(["shelters", "--address", address, "--limit", "1"], {
    scenario: "ok",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`住所「${address}」→「${address}」`));
  assert.match(r.stdout, /判定: exact/);
  assert.match(r.stdout, /出典: CSISシンプルジオコーディング実験を利用/);
  assert.match(r.stdout, new RegExp(`取得時刻: ${ISO_TIME.source}`));
  assert.match(r.stdout, /近くの避難場所・避難所 \(35\.4657, 139\.6223\): 1件/);
  assert.equal(r.requests.length, 1);
  assert.match(r.requests[0].url, /geocode\.csis\.u-tokyo\.ac\.jp/);
  assert.equal(new URL(r.requests[0].url).searchParams.get("addr"), address);
  assert.equal(new URL(r.requests[0].url).searchParams.get("charset"), "UTF8");
});

test("ambiguous --address exits 2 listing candidates, never picks one", () => {
  const r = run(["shelters", "--address", "曖昧な横浜"], { scenario: "ok" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /候補が一意に決まりません/);
  assert.match(r.stderr, /同名の候補があり曖昧です/);
  assert.match(r.stderr, /勝手に選ばないため終了します/);
  assert.match(r.stderr, /神奈川県横浜市西区高島二丁目16番/);
  assert.match(r.stderr, /青森県上北郡横浜町/);
  assert.match(r.stderr, /出典: CSISシンプルジオコーディング実験を利用/);
  assert.match(r.stderr, new RegExp(`取得時刻: ${ISO_TIME.source}`));
  assert.doesNotMatch(r.stdout, /近くの避難場所/);
});

test("--address with no candidate exits 1 (not-found), no fabricated coords", () => {
  const r = run(["elevation", "--address", "存在しない住所"], {
    scenario: "ok",
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /エラー \(not-found\)/);
  assert.doesNotMatch(r.stdout, /標高:/);
});

// ------------------------------------------------------------------
// warnings (mocked JMA feed + bulletin)
// ------------------------------------------------------------------

test("warnings prints bulletin items with source and retrieval time", () => {
  const r = run(["warnings"], { scenario: "ok" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /気象警報・注意報（Ｒ０６）（集約通報） \(発表: 2026-12-09T08:30:00\+09:00\)/);
  assert.match(r.stdout, /- 神奈川県: 大雨警報 \(発表\)/);
  assert.match(r.stdout, /- 神奈川県: 強風注意報 \(継続\)/);
  assert.match(r.stdout, /- 東京都: 洪水警報 \(継続\)/);
  // "発表警報・注意報はなし" areas are not listed as warnings.
  assert.doesNotMatch(r.stdout, /上川地方/);
  assert.match(r.stdout, /出典: 気象庁 https:\/\/www\.data\.jma\.go\.jp\//);
  assert.match(r.stdout, new RegExp(`取得時刻: ${ISO_TIME.source}`));
  // Exactly one feed fetch + one bulletin fetch.
  assert.equal(r.requests.length, 2);
  assert.match(r.requests[0].url, /regular\.xml$/);
  assert.match(r.requests[1].url, /VPWS50/);
});

test("warnings --area filters by name and by area-code prefix; --limit truncates", () => {
  const byName = run(["warnings", "--area", "神奈川"], { scenario: "ok" });
  assert.equal(byName.status, 0, byName.stderr);
  assert.match(byName.stdout, /神奈川県: 大雨警報/);
  assert.doesNotMatch(byName.stdout, /東京都:/);

  const byCode = run(["warnings", "--area", "14"], { scenario: "ok" });
  assert.equal(byCode.status, 0, byCode.stderr);
  assert.match(byCode.stdout, /神奈川県: 強風注意報/);
  assert.doesNotMatch(byCode.stdout, /東京都:/);

  const limited = run(["warnings", "--limit", "2"], { scenario: "ok" });
  assert.equal(limited.status, 0, limited.stderr);
  assert.equal(limited.stdout.split("\n").filter((l) => l.startsWith("- ")).length, 2);
  // Severity-first retention: both shown 警報 stay; a third 警報 and the 注意報 are the
  // omitted ones (source order would have hidden 洪水警報 behind 強風注意報).
  assert.match(limited.stdout, /- 神奈川県: 大雨警報/);
  assert.match(limited.stdout, /- 東京都: 洪水警報/);
  assert.doesNotMatch(limited.stdout, /強風注意報/);
  assert.match(
    limited.stdout,
    /…ほか 2件（警報1件・注意報1件、--limit で表示件数を変更）/,
  );
});

test("warnings with no matching items reports none, exit 0, source kept", () => {
  for (const [args, scenario] of [
    [["warnings"], "warnings-empty"],
    // 上川地方 is in the mock bulletin as 発表警報・注意報はなし:
    // a known area with no warnings, distinct from an unknown area.
    [["warnings", "--area", "上川"], "ok"],
  ]) {
    const r = run(args, { scenario });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /該当する警報・注意報はありません。/);
    assert.match(r.stdout, /出典: 気象庁/);
    assert.match(r.stdout, /公式の緊急速報.*代替ではありません/);
  }
  const known = run(["warnings", "--area", "上川"], { scenario: "ok" });
  assert.match(known.stdout, /対象地域: 上川地方/);
  assert.match(
    known.stdout,
    /対象地域（上川地方（コード 012010））に該当する警報・注意報はありません。/,
  );
});

test("warnings --area typo is an error, never an all-clear", () => {
  for (const area of ["神奈川県x", "沖縄県", "999999"]) {
    const r = run(["warnings", "--area", area], { scenario: "ok" });
    assert.equal(r.status, 1, `${area}: ${r.stdout} ${r.stderr}`);
    assert.match(r.stderr, /unknown warning area/);
    assert.match(r.stderr, /警報がないことを意味しません/);
    assert.match(r.stderr, /出典: 気象庁 https:\/\/www\.data\.jma\.go\.jp\//);
    assert.match(r.stderr, new RegExp(`取得試行時刻: ${ISO_TIME.source}`));
    assert.match(r.stderr, /公式の緊急速報.*代替ではありません/);
    assert.doesNotMatch(r.stdout, /該当する警報・注意報はありません/);
  }
  // Localized error footer: English source/attempt/disclaimer.
  const en = run(["warnings", "--area", "神奈川県x", "--lang", "en"], {
    scenario: "ok",
  });
  assert.equal(en.status, 1);
  assert.match(en.stderr, /Source: 気象庁/);
  assert.match(en.stderr, new RegExp(`Attempted: ${ISO_TIME.source}`));
  assert.match(en.stderr, /not a substitute for official emergency alerts/);

  // Empty --area is a usage error before any fetch, not "nationwide".
  const empty = run(["warnings", "--area", "  "], { scenario: "ok" });
  assert.equal(empty.status, 2);
  assert.deepEqual(empty.requests, []);
});

test("warnings --municipality shows municipality-level section only", () => {
  const r = run(["warnings", "--municipality", "横浜市"], { scenario: "ok" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /市町村単位（対象市町村: 横浜市（コード 1410030））:/);
  assert.match(r.stdout, /- 横浜市（コード 1410030）: 大雨警報 \(発表\)/);
  // Forecast-area items are not mixed into a municipality-only view.
  assert.doesNotMatch(r.stdout, /神奈川県:/);
  assert.doesNotMatch(r.stdout, /川崎市:/);
  assert.match(r.stdout, /出典: 気象庁/);
  assert.match(r.stdout, /公式の緊急速報.*代替ではありません/);

  const byCode = run(["warnings", "--municipality", "1413050"], {
    scenario: "ok",
  });
  assert.equal(byCode.status, 0, byCode.stderr);
  assert.match(byCode.stdout, /- 川崎市（コード 1413050）: 強風注意報 \(継続\)/);

  // Known municipality with no warnings: named all-clear, exit 0.
  const allClear = run(["warnings", "--municipality", "相模原市"], {
    scenario: "ok",
  });
  assert.equal(allClear.status, 0, allClear.stderr);
  assert.match(
    allClear.stdout,
    /対象市町村（相模原市（コード 1415020））に該当する警報・注意報はありません。/,
  );

  // Combined with --area: both granularities, separately labeled.
  const both = run(
    ["warnings", "--area", "神奈川", "--municipality", "横浜市"],
    { scenario: "ok" },
  );
  assert.equal(both.status, 0, both.stderr);
  assert.match(both.stdout, /予報区単位（対象地域: 神奈川県（コード 140000））:/);
  assert.match(both.stdout, /- 神奈川県: 大雨警報/);
  assert.match(both.stdout, /市町村単位（対象市町村: 横浜市（コード 1410030））:/);
  assert.match(both.stdout, /- 横浜市（コード 1410030）: 大雨警報/);
  // Both filters: prefecture-code scoping is disclosed; forecast
  // area membership is not asserted (B4 final confirmation).
  assert.match(
    both.stdout,
    /市町村単位の絞り込みは予報区の都道府県コード一致までで、指定予報区への所属は確認していません/,
  );
  // Municipality-only: no area constraint, no such note.
  assert.doesNotMatch(r.stdout, /指定予報区への所属は確認していません/);
  const bothEn = run(
    ["warnings", "--area", "神奈川", "--municipality", "横浜市", "--lang", "en"],
    { scenario: "ok" },
  );
  assert.equal(bothEn.status, 0, bothEn.stderr);
  assert.match(
    bothEn.stdout,
    /membership in the named forecast area is not confirmed/,
  );

  const bothEasy = run(
    ["warnings", "--area", "神奈川", "--municipality", "横浜市", "--lang", "easy"],
    { scenario: "ok" },
  );
  assert.equal(bothEasy.status, 0, bothEasy.stderr);
  assert.match(bothEasy.stdout, /指定した予報区に入っているかは確かめていません/);

  // Localized municipality section.
  const en = run(["warnings", "--municipality", "横浜市", "--lang", "en"], {
    scenario: "ok",
  });
  assert.equal(en.status, 0, en.stderr);
  assert.match(en.stdout, /Municipality level \(municipality: 横浜市（コード 1410030）\):/);
});

test("warnings --municipality typo is an error, never an all-clear", () => {
  const r = run(["warnings", "--municipality", "横浜市x"], { scenario: "ok" });
  assert.equal(r.status, 1, `${r.stdout} ${r.stderr}`);
  assert.match(r.stderr, /unknown municipality/);
  assert.match(r.stderr, /警報がないことを意味しません/);
  assert.doesNotMatch(r.stdout, /該当する警報・注意報はありません/);
  // Empty value is a usage error before any fetch.
  const empty = run(["warnings", "--municipality", "  "], { scenario: "ok" });
  assert.equal(empty.status, 2);
  assert.deepEqual(empty.requests, []);
});

test("warnings shows bulletin age and municipality-unknown partial failure", () => {
  const old = {
    scenario: "ok",
    env: { SKJ_CLI_TEST_NOW: "2026-12-11T10:30:00+09:00" },
  };
  const ja = run(["warnings"], old);
  assert.equal(ja.status, 0, ja.stderr);
  assert.match(ja.stdout, /電文の古さ: 発表から取得まで約2日2時間/);
  assert.match(ja.stdout, /有効期限は判定していません/);
  assert.doesNotMatch(ja.stdout, /市町村単位の警報・注意報は不明/);

  const en = run(["warnings", "--lang", "en"], old);
  assert.equal(en.status, 0, en.stderr);
  assert.match(en.stdout, /Bulletin age at retrieval: about 2d 2h/);
  assert.doesNotMatch(en.stdout, /municipality-level warnings\/advisories are unknown/);

  const easy = run(["warnings", "--lang", "easy"], old);
  assert.equal(easy.status, 0, easy.stderr);
  assert.match(easy.stdout, /発表から取得まで約2日2時間/);
  assert.match(easy.stdout, /いつまで有効かは判定しません/);
  // A future aggregate is not current data in any output language.
  for (const lang of ["ja", "easy", "en"]) {
    const future = run(["warnings", "--lang", lang], {
      scenario: "ok",
      env: { SKJ_CLI_TEST_NOW: "2026-12-09T08:29:59+09:00" },
    });
    assert.equal(future.status, 1, future.stderr);
    assert.match(future.stderr, /invalid or future Head\/ReportDateTime/);
    assert.equal(future.stdout.trim(), "");
  }

  for (const [clock, expected] of [
    ["08:30:59", /発表から取得まで1分未満/],
    ["09:31:00", /発表から取得まで約1時間1分/],
  ]) {
    const result = run(["warnings"], {
      scenario: "ok",
      env: { SKJ_CLI_TEST_NOW: `2026-12-09T${clock}+09:00` },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, expected);
  }

  // No municipality block: forecast-area results still print, but
  // municipality-level status is named unknown, never an all-clear
  // and never substituted by the forecast-area section.
  const noMuni = run(["warnings"], { scenario: "warnings-no-municipality" });
  assert.equal(noMuni.status, 0, noMuni.stderr);
  assert.match(noMuni.stdout, /- 神奈川県: 大雨警報/);
  assert.match(
    noMuni.stdout,
    /市町村単位の警報・注意報は不明です（集約通報に市町村等ブロックがありません）/,
  );
  assert.match(noMuni.stdout, /予報区単位の結果で代用していません/);
  assert.match(noMuni.stdout, /市町村単位で警報・注意報がないことを意味しません/);
  assert.doesNotMatch(noMuni.stdout, /市町村単位（対象市町村/);

  // Duplicate municipality blocks degrade the same way, with the
  // core-provided reason shown.
  const dupMuni = run(["warnings"], { scenario: "warnings-dup-municipality" });
  assert.equal(dupMuni.status, 0, dupMuni.stderr);
  assert.match(dupMuni.stdout, /市町村単位の警報・注意報は不明です（[^）]*複数/);

  // Localized partial-failure note.
  const enNoMuni = run(["warnings", "--lang", "en"], {
    scenario: "warnings-no-municipality",
  });
  assert.equal(enNoMuni.status, 0, enNoMuni.stderr);
  assert.match(
    enNoMuni.stdout,
    /municipality-level warnings\/advisories are unknown/,
  );
  assert.match(enNoMuni.stdout, /does not mean there are no municipality-level warnings/);

  for (const [lang, expected] of [
    ["ja", /この電文の予報区単位では、該当する警報・注意報はありません/],
    ["easy", /広い地域（予報区）の結果で代わりにはしません/],
    ["en", /No matching warnings or advisories at forecast-area level in this bulletin/],
  ]) {
    const result = run(["warnings", "--area", "上川", "--lang", lang], {
      scenario: "warnings-no-municipality",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /上川地方/);
    assert.match(result.stdout, expected);
    assert.doesNotMatch(result.stdout, /県ごとの結果/);
  }

  // Asking for municipality data that is unavailable stays an
  // error (exit 1), distinct from the partial success above.
  const asked = run(["warnings", "--municipality", "横浜市"], {
    scenario: "warnings-no-municipality",
  });
  assert.equal(asked.status, 1);
  assert.match(asked.stderr, /市町村単位の警報・注意報は不明/);
  assert.doesNotMatch(asked.stdout, /該当する警報・注意報はありません/);
});

test("warnings keeps old bulletin and municipality-unknown together (Q-05 slice 19)", () => {
  // Intentionally replay an old synthetic response; not a live high-frequency feed sample.
  // Counterexample to "structured output shows what human output
  // shows": the bulletin is about 2d2h old at retrieval (expiry not
  // determined) AND carries no municipality block. Human output
  // named both facts; JSON used to drop the municipality-unknown
  // reason, leaving consumers to infer unknown from a missing
  // field. Neither representation may read as a municipality-level
  // all-clear or as current data.
  const opts = {
    scenario: "warnings-no-municipality",
    env: { SKJ_CLI_TEST_NOW: "2026-12-11T10:30:00+09:00" },
  };
  const human = run(["warnings"], opts);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /電文の古さ: 発表から取得まで約2日2時間/);
  assert.match(human.stdout, /有効期限は判定していません/);
  assert.match(
    human.stdout,
    /市町村単位の警報・注意報は不明です（集約通報に市町村等ブロックがありません）/,
  );
  assert.match(human.stdout, /市町村単位で警報・注意報がないことを意味しません/);

  const json = run(["warnings", "--json"], opts);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.municipalityWarnings, undefined);
  assert.equal(
    parsed.data.municipalityUnavailableReason,
    "集約通報に市町村等ブロックがありません",
  );
  assert.deepEqual(parsed.bulletinFreshness, {
    reportDateTime: "2026-12-09T08:30:00+09:00",
    retrievedAt: "2026-12-11T01:30:00.000Z",
    expiryDetermined: false,
    freshness: "known",
    ageAtRetrievalMinutes: 3000,
  });
  assert.ok(parsed.source && parsed.disclaimer);
});

test("success paths carry the general disclaimer (shelters/warnings/quakes)", () => {
  const shelters = run(["shelters", ...YOKOHAMA, "--limit", "1"]);
  assert.equal(shelters.status, 0, shelters.stderr);
  assert.match(shelters.stdout, /公式の緊急速報.*代替ではありません/);
  assert.match(shelters.stdout, /出典: .*国土地理院/);
  assert.match(shelters.stdout, new RegExp(`データ取得日: ${ISO_TIME.source}`));

  const warnings = run(["warnings", "--area", "神奈川"], { scenario: "ok" });
  assert.equal(warnings.status, 0, warnings.stderr);
  assert.match(warnings.stdout, /対象地域: 神奈川県/);
  assert.match(warnings.stdout, /公式の緊急速報.*代替ではありません/);

  const quakes = run(["quakes"], { scenario: "ok" });
  assert.equal(quakes.status, 0, quakes.stderr);
  assert.match(quakes.stdout, /公式の緊急速報.*代替ではありません/);
  assert.match(quakes.stdout, /出典: P2P地震情報/);
});

test("error paths carry source, attempt time, and disclaimer", () => {
  const cases = [
    // [args, scenario, source pattern]
    [["warnings"], "http-error", /出典: 気象庁/],
    [["quakes"], "network-error", /出典: P2P地震情報/],
    [["hazard", ...YOKOHAMA], "hazard-all-error", /出典: ハザードマップポータルサイト/],
    [["elevation", ...YOKOHAMA], "http-error", /出典: 国土地理院（標高API・試験公開）/],
    [["elevation", "--lat", "30", "--lon", "145"], "ok", /出典: 国土地理院（標高API・試験公開）/],
    [["seismic", "--lat", "30", "--lon", "145"], "ok", /出典: 防災科学技術研究所 J-SHIS/],
    [["seismic", ...YOKOHAMA], "http-error", /出典: 防災科学技術研究所 J-SHIS/],
    [["elevation", "--address", "存在しない住所"], "ok", /出典: CSISシンプルジオコーディング実験を利用/],
  ];
  for (const [args, scenario, sourcePattern] of cases) {
    const r = run(args, { scenario });
    assert.equal(r.status, 1, `${args.join(" ")}: ${r.stdout} ${r.stderr}`);
    assert.match(r.stderr, sourcePattern, args.join(" "));
    assert.match(
      r.stderr,
      new RegExp(`取得試行時刻: ${ISO_TIME.source}`),
      args.join(" "),
    );
    assert.match(
      r.stderr,
      /公式の緊急速報.*代替ではありません/,
      args.join(" "),
    );
  }
});

test("warnings --lang en localizes, orders by severity, marks untranslated", () => {
  const r = run(["warnings", "--lang", "en"], { scenario: "ok" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /JMA warnings\/advisories \(reported: 2026-12-09T08:30:00\+09:00\)/);
  assert.match(r.stdout, /Heavy rain warning \(大雨警報\) in 神奈川県 \(issued\)/);
  assert.match(r.stdout, /General guidance \(not an official instruction\):/);
  // Unknown phenomenon: original Japanese + marker, never guessed.
  assert.match(r.stdout, /謎現象警報 \[untranslated — original Japanese shown\]/);
  // Severity order: warnings, then advisories, then unknown last.
  const order = ["大雨警報", "洪水警報", "強風注意報", "謎現象警報"].map((s) =>
    r.stdout.indexOf(s),
  );
  assert.ok(order.every((i) => i >= 0));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.match(r.stdout, /not a substitute for official emergency alerts/);
  assert.match(r.stdout, /Source: 気象庁/);
  assert.match(r.stdout, new RegExp(`Retrieved: ${ISO_TIME.source}`));
});

test("warnings --lang easy localizes with easy-Japanese disclaimer", () => {
  const r = run(["warnings", "--lang", "easy", "--limit", "1"], {
    scenario: "ok",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /気象庁のお知らせ（発表: /);
  assert.match(r.stdout, /とても強い雨/);
  assert.match(r.stdout, /…ほか 3件/);
  assert.match(r.stdout, /公式の知らせの代わりではありません/);
  assert.match(r.stdout, /出典: 気象庁/);
});

test("warnings upstream failure exits 1 with the error kind", () => {
  const http = run(["warnings"], { scenario: "http-error" });
  assert.equal(http.status, 1);
  assert.match(http.stderr, /エラー \(http\): HTTP 503/);

  const network = run(["warnings"], { scenario: "network-error" });
  assert.equal(network.status, 1);
  assert.match(network.stderr, /エラー \(network\)/);
});

// ------------------------------------------------------------------
// quakes (mocked P2P地震情報)
// ------------------------------------------------------------------

test("quakes prints scale labels, magnitude, depth, source, and time", () => {
  const r = run(["quakes"], { scenario: "ok" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /最近の地震情報: 3報/);
  assert.match(r.stdout, /- 2026\/12\/09 07:50:00 震度5弱 神奈川県東部 M4\.2 深さ30km/);
  assert.match(r.stdout, /震度1 茨城県南部/);
  assert.match(r.stdout, /出典: P2P地震情報 https:\/\/api\.p2pquake\.net\//);
  assert.match(r.stdout, new RegExp(`取得時刻: ${ISO_TIME.source}`));
  assert.equal(r.requests.length, 1);
  assert.equal(new URL(r.requests[0].url).searchParams.get("limit"), "10");
});

test("quakes always shows the tsunami assessment, unknown included", () => {
  const r = run(["quakes"], { scenario: "quakes-tsunami" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /岩手県沖.*報告時点の国内津波区分: 津波予報あり（種類・対象沿岸不明）/);
  assert.match(r.stdout, /宮城県沖.*報告時点の国内津波区分: 津波注意報/);
  assert.match(r.stdout, /福島県沖.*報告時点の国内津波区分: 確認中/);
  assert.match(r.stdout, /茨城県沖.*若干の海面変動の見込み/);
  assert.match(r.stdout, /千葉県沖.*不明（津波なしではありません）/);
  assert.match(r.stdout, /神奈川県沖.*不明（津波なしではありません）/);
  assert.match(r.stdout, /静岡県沖.*ごく浅い.*遠地地震.*報告時点の国内津波区分: 津波の心配なしとされた報告/);
  // Domestic "no concern" must not hide the overseas assessment,
  // and an unrecognized overseas value reads as unknown, not raw.
  assert.match(r.stdout, /静岡県沖.*報告時点の海外津波区分: 太平洋の広域で津波の可能性/);
  assert.match(r.stdout, /神奈川県沖.*報告時点の海外津波区分: 不明（津波なしではありません）/);
  assert.match(r.stdout, /岩手県沖.*報告時点の海外津波区分: 不明（津波なしではありません）/);
  assert.match(r.stdout, /01:00:00.*不明（津波なしではありません）/);
  assert.match(r.stdout, /現在の国内津波情報は「tsunami」/);
  assert.doesNotMatch(r.stdout, /MajorWarning|WarningPacific(?!Wide)|発表されています|深さ0km|制御|文字/);
  const json = run(["quakes", "--json"], { scenario: "quakes-tsunami" });
  assert.equal(json.status, 0, json.stderr);
  const rows = JSON.parse(json.stdout).data;
  assert.equal(rows[0].tsunami, "Warning");
  assert.equal(rows[6].depthKm, 0);
  // A hypocenter name carrying display controls is omitted from CLI JSON.
  assert.equal(Object.hasOwn(rows[7], "hypocenterName"), false);
  assert.equal(Object.hasOwn(rows[7], "tsunami"), false);
  assert.equal(rows[6].foreignTsunami, "WarningPacificWide");
  assert.equal(Object.hasOwn(rows[0], "foreignTsunami"), false);
  assert.equal(Object.hasOwn(rows[5], "foreignTsunami"), false);
});

test("quakes --min-scale accepts 震度 and P2P scale values; --limit reaches the API", () => {
  // --min-scale 4 means 震度4 (scale 40): only the 震度5弱 quake remains.
  const byShindo = run(["quakes", "--min-scale", "4"], { scenario: "ok" });
  assert.equal(byShindo.status, 0, byShindo.stderr);
  assert.match(byShindo.stdout, /最近の地震情報: 1報/);
  assert.match(byShindo.stdout, /震度5弱/);

  // --min-scale 45 is already a P2P scale value (震度5弱).
  const byScale = run(["quakes", "--min-scale", "45"], { scenario: "ok" });
  assert.match(byScale.stdout, /最近の地震情報: 1報/);

  // --min-scale 50 （震度5強） is above every fixture quake: a
  // legitimate empty result, still with source attribution.
  const none = run(["quakes", "--min-scale", "50"], { scenario: "ok" });
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /最近の地震情報: 0報/);
  assert.match(none.stdout, /出典: P2P地震情報/);

  const limited = run(["quakes", "--limit", "2"], { scenario: "ok" });
  assert.match(limited.stdout, /最近の地震情報: 2報/);
  assert.equal(new URL(limited.requests[0].url).searchParams.get("limit"), "2");
});

test("quakes upstream failure exits 1", () => {
  const r = run(["quakes"], { scenario: "network-error" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /エラー \(network\)/);
  assert.doesNotMatch(r.stdout, /最近の地震/);
});

// ------------------------------------------------------------------
// hazard (mocked GSI hazard tiles)
// ------------------------------------------------------------------

test("hazard reports colored / not-colored / no-tile per layer, never 'safe'", () => {
  const r = run(["hazard", ...YOKOHAMA], { scenario: "ok" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /座標 \(35\.4657, 139\.6223\) のハザード判定/);
  const layers = r.stdout.split("\n").filter((l) => l.startsWith("- "));
  // Landslide layers are opt-in: default judges 3, 未判定 is disclosed.
  assert.equal(layers.length, 3);
  assert.match(r.stdout, /土砂災害3レイヤーは未判定です（不明。安全を意味しません）/);
  // Inland-flood is explicit-only too: unjudged by default, disclosed.
  assert.match(r.stdout, /内水（雨水出水）浸水想定レイヤーは未判定です（不明。安全を意味しません）/);
  assert.ok(!r.stdout.includes("内水（雨水出水）浸水想定区域:"));
  assert.ok(r.requests.every((req) => !req.url.includes("02_naisui")));
  assert.match(r.stdout, /神奈川・京都・和歌山・広島・長崎・鳥取/);
  assert.match(r.stdout, /洪水浸水想定区域（想定最大規模）: 着色あり/);
  assert.match(r.stdout, /RGBA\(255,0,0,200\)/);
  assert.match(r.stdout, /\[タイル取得: \d{4}-\d{2}-\d{2}T/);
  assert.match(r.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.match(r.stdout, /タイルなし（不明・安全を意味しません）/);
  assert.match(r.stdout, /着色なし・タイルなしは安全を意味しません/);
  assert.match(r.stdout, /出典: ハザードマップポータルサイト（国土地理院）/);
  assert.match(r.stdout, new RegExp(`取得時刻: ${ISO_TIME.source}`));
  assert.equal(r.requests.length, 3);
  for (const req of r.requests) assert.match(req.url, /\/17\/\d+\/\d+\.png$/);
});

test("hazard with one unjudged layer reports all layers unknown", () => {
  const r = run(["hazard", ...YOKOHAMA, "--layers", "storm-surge-l2"], { scenario: "ok" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /全レイヤーは判定できませんでした/);
  assert.doesNotMatch(r.stdout, /一部レイヤーは判定できませんでした/);
});

test("hazard CLI keeps partial-unknown layers visible in human and JSON (Q-05 slice 25)", () => {
  // Default scenario: flood colored, tsunami not-colored, and
  // storm-surge has no tile (unknown) at the same time. The judged
  // layers must not turn the unknown one into an all-clear.
  const text = run(["hazard", ...YOKOHAMA], { scenario: "ok" });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /一部レイヤーは判定できませんでした（不明であり、安全を意味しません）: 高潮浸水想定区域/);
  assert.match(text.stdout, /洪水浸水想定区域（想定最大規模）: 着色あり/);
  assert.match(text.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  const json = run(["hazard", ...YOKOHAMA, "--json"], { scenario: "ok" });
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.data.summary.partialUnknown, true);
  assert.deepEqual(report.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.deepEqual(
    [...report.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  const byLayer = Object.fromEntries(
    report.data.layers.map((l) => [l.layer, l.status]),
  );
  assert.deepEqual(byLayer, {
    "flood-l2": "colored",
    tsunami: "not-colored",
    "storm-surge-l2": "no-tile",
  });
  assert.match(report.data.disclaimer, /安全を意味しません/);
  assert.ok(report.source.retrievedAt);
});

test("hazard CLI shows actual tile fetch time and uncached mark (Q-05 R1)", () => {
  const fixture = join(here, "fixtures", "hazard-timed-fetch.mjs");
  // Input schedule is fixed by URL by the mock, not inferred from the
  // resulting rows, wall clock or JSON's claimed source time.
  const expected = [
    { layer: "flood-l2", label: "洪水浸水想定区域（想定最大規模）", stamp: "2026-12-11T01:30:00.123Z" },
    { layer: "tsunami", label: "津波浸水想定", stamp: "2026-12-11T01:30:01.456Z" },
    { layer: "storm-surge-l2", label: "高潮浸水想定区域", stamp: "2026-12-11T01:30:02.789Z" },
  ];
  const text = run(["hazard", ...YOKOHAMA], { preloads: [fixture] });
  assert.equal(text.status, 0, text.stderr);
  const rows = text.stdout.split("\n").filter((line) => line.includes("[タイル取得: "));
  assert.equal(rows.length, 3);
  for (const { label, stamp } of expected) {
    const row = rows.find((line) => line.startsWith("- " + label + ": "));
    assert.ok(row, label);
    assert.ok(row.endsWith(" [タイル取得: " + stamp + "]"), label + " fetch stamp: " + row);
  }
  assert.ok(!text.stdout.includes("（キャッシュ）"));
  assert.ok(!text.stdout.includes("2026-12-11T01:30:03.999Z"), "display clock is not fetch time");

  const json = run(["hazard", ...YOKOHAMA, "--json"], { preloads: [fixture] });
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.data.layers.length, 3);
  for (const { layer, stamp } of expected) {
    const actual = report.data.layers.find((item) => item.layer === layer);
    assert.ok(actual, layer);
    assert.equal(actual.tileFetchedAt, stamp, layer + " fetch stamp");
    assert.equal(actual.tileFromCache, false, layer);
  }
  assert.equal(report.source.retrievedAt, "2026-12-11T01:30:00.123Z");
});

test("hazard --layers/--zoom fetch only the requested tiles, deduplicated", () => {
  const r = run(
    ["hazard", ...YOKOHAMA, "--layers", "flood-l2, tsunami, flood-l2", "--zoom", "14"],
    { scenario: "ok" },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split("\n").filter((l) => l.startsWith("- ")).length, 2);
  assert.equal(r.requests.length, 2);
  for (const req of r.requests) assert.match(req.url, /\/14\/\d+\/\d+\.png$/);
});

test("hazard --include-landslide judges all 6 layers with terms notice", () => {
  const r = run(["hazard", ...YOKOHAMA, "--include-landslide"], { scenario: "ok" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split("\n").filter((l) => l.startsWith("- ")).length, 6);
  assert.equal(r.requests.length, 6);
  assert.match(r.stdout, /土砂災害3レイヤーを含みます/);
  assert.match(r.stdout, /条件付公開/);
  // --include-landslide does not silently add inland-flood.
  assert.ok(r.requests.every((req) => !req.url.includes("02_naisui")));
  assert.match(r.stdout, /内水（雨水出水）浸水想定レイヤーは未判定です/);
});

test("hazard --layers inland-flood judges it explicitly with coverage notice", () => {
  const r = run(
    ["hazard", ...YOKOHAMA, "--layers", "inland-flood"],
    { scenario: "ok" },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split("\n").filter((l) => l.startsWith("- ")).length, 1);
  assert.equal(r.requests.length, 1);
  assert.match(r.requests[0].url, /02_naisui_data\/17\/\d+\/\d+\.png$/);
  // Legend color 247,245,169 is 0.1-0.5m on the inland legend, not
  // the flood legend's 0.5m未満.
  assert.match(r.stdout, /内水（雨水出水）浸水想定区域: 着色あり（公表レイヤー上の該当区域） 想定浸水深の目安: 0\.1m以上0\.5m未満/);
  assert.match(r.stdout, /内水（雨水出水）浸水想定レイヤーを含みます。掲載は65市町村のみ/);
  assert.match(r.stdout, /浸水深0m〜0\.1mの範囲は表示されず/);
  assert.match(r.stdout, /河川の氾濫・高潮等による浸水は考慮されていません/);
});

test("hazard landslide layer without --include-landslide exits 2, no fetch", () => {
  const r = run(
    ["hazard", ...YOKOHAMA, "--layers", "landslide-debris-flow"],
    { scenario: "ok" },
  );
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--include-landslide が必要です/);
  assert.match(r.stderr, /未判定は不明であり、安全を意味しません/);
  assert.equal(r.requests.length, 0);
});

test("hazard with every tile failing exits 1 instead of reporting unknown as safe", () => {
  const r = run(["hazard", ...YOKOHAMA, "--layers", "flood-l2,tsunami"], {
    scenario: "hazard-all-error",
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /エラー \(network\): all hazard layers failed/);
  assert.doesNotMatch(r.stdout, /着色なし/);
});

// ------------------------------------------------------------------
// elevation (mocked GSI elevation API)
// ------------------------------------------------------------------

test("elevation prints meters, hsrc, disclaimer, source, and time", () => {
  const r = run(["elevation", ...YOKOHAMA], { scenario: "ok" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /座標 \(35\.4657, 139\.6223\) の標高: 3\.6m（海抜）/);
  assert.match(r.stdout, /データ源（hsrc）: 1m（レーザ）/);
  assert.match(r.stdout, /安全を保証するものではありません/);
  assert.match(r.stdout, /出典: 国土地理院（標高API・試験公開）/);
  assert.match(r.stdout, new RegExp(`取得時刻: ${ISO_TIME.source}`));
  assert.equal(r.requests.length, 1);
  const url = new URL(r.requests[0].url);
  assert.equal(url.searchParams.get("lat"), "35.4657");
  assert.equal(url.searchParams.get("lon"), "139.6223");
});

test("elevation no-data (sea) exits 1 as unknown, never 0m, with source", () => {
  const r = run(["elevation", "--lat", "30", "--lon", "145"], {
    scenario: "ok",
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /指定地点の標高データがありません/);
  assert.doesNotMatch(r.stderr, /\(30, 145\)/);
  assert.match(r.stderr, /標高は不明であり、0mではありません/);
  assert.match(r.stderr, /出典: 国土地理院（標高API・試験公開）/);
  assert.doesNotMatch(r.stdout, /標高: 0/);
});

test("elevation upstream failure exits 1", () => {
  const r = run(["elevation", ...YOKOHAMA], { scenario: "http-error" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /エラー \(http\): HTTP 503/);
});

// ------------------------------------------------------------------
// seismic (mocked J-SHIS)
// ------------------------------------------------------------------

test("seismic prints 30-year probabilities with disclaimer, source, and time", () => {
  const r = run(["seismic", ...YOKOHAMA], { scenario: "ok" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /地震ハザード確率（今後30年間、250mメッシュ 5339145944 の代表値）/);
  assert.match(r.stdout, /地図版: Y2024 \/ 確率ケース: AVR（平均ケース） \/ 対象地震: TTL_MTTL（全ての地震）/);
  assert.match(r.stdout, /- 震度5弱以上となる確率: 90%/);
  assert.match(r.stdout, /- 震度5強以上となる確率: 80%/);
  assert.match(r.stdout, /- 震度6弱以上となる確率: 50%/);
  assert.match(r.stdout, /- 震度6強以上となる確率: 10%/);
  assert.match(r.stdout, /確率が低いことは安全を意味しません/);
  assert.match(r.stdout, /出典: 防災科学技術研究所 J-SHIS/);
  assert.match(r.stdout, new RegExp(`取得時刻: ${ISO_TIME.source}`));
  assert.equal(r.requests.length, 1);
  assert.match(
    r.requests[0].url,
    /\/pshm\/Y2024\/AVR\/TTL_MTTL\/meshinfo\.geojson\?position=139\.6223,35\.4657/,
  );
});

test("seismic --case MAX reaches the API and is labeled 最大ケース", () => {
  const r = run(["seismic", ...YOKOHAMA, "--case", "MAX"], { scenario: "ok" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /確率ケース: MAX（最大ケース）/);
  assert.match(r.requests[0].url, /\/pshm\/Y2024\/MAX\/TTL_MTTL\//);
});

test("seismic no-data exits 1 as unknown, never 0%, with source", () => {
  const r = run(["seismic", "--lat", "30", "--lon", "145"], {
    scenario: "ok",
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /指定地点の地震ハザードデータがありません/);
  assert.doesNotMatch(r.stderr, /\(30, 145\)/);
  assert.match(r.stderr, /確率は不明であり、0%ではありません/);
  assert.match(r.stderr, /出典: 防災科学技術研究所 J-SHIS/);
  assert.doesNotMatch(r.stdout, /となる確率: 0%/);
});

test("partial elevation/seismic data fails closed in text and JSON (Q-05 slice 29)", () => {
  // A numeric elevation without provenance and three bands without the
  // fourth must not appear as complete answers.
  const cases = [
    {
      command: "elevation",
      message: "GSI elevation response had no hsrc",
      source: "国土地理院（標高API・試験公開）",
      url: "https://cyberjapandata2.gsi.go.jp/general/dem/scripts/getelevation.php",
      query: "?lon=139.6223&lat=35.4657&outtype=JSON",
      partial: /3\.6\s*m/,
    },
    {
      command: "seismic",
      message: "J-SHIS attribute T30_I60_PS was not a 0-1 fraction",
      source: "防災科学技術研究所 J-SHIS（地震ハザードステーション）",
      url: "https://www.j-shis.bosai.go.jp/map/api/pshm/Y2024/AVR/TTL_MTTL/meshinfo.geojson",
      query: "?position=139.6223,35.4657&epsg=4326",
      partial: /となる確率: (?:90|80|50)%/,
    },
  ];
  for (const c of cases) {
    const args = [c.command, ...YOKOHAMA];
    const expectedRequests = [{ method: "GET", url: c.url + c.query }];
    const human = run(args, { scenario: "lookup-partial" });
    assert.deepEqual(human.requests, expectedRequests);
    assert.equal(human.status, 1, human.stderr);
    assert.equal(human.stdout, "");
    const lines = human.stderr.trimEnd().split("\n");
    assert.equal(lines[0], "エラー (parse): " + c.message);
    assert.ok(lines.includes("出典: " + c.source + " " + c.url));
    assert.match(human.stderr, /公式の緊急速報/);
    assert.doesNotMatch(human.stdout + human.stderr, c.partial);

    const json = run([...args, "--json"], { scenario: "lookup-partial" });
    assert.deepEqual(json.requests, expectedRequests);
    assert.equal(json.status, 1, json.stdout);
    const out = parseJsonRun(json);
    assert.deepEqual(Object.keys(out).sort(), ["disclaimer", "error", "ok", "source"]);
    assert.equal(out.ok, false);
    assert.deepEqual(out.error, { kind: "parse", message: c.message });
    assert.deepEqual(out.source, {
      name: c.source, url: c.url, retrievedAt: out.source.retrievedAt,
    });
    assert.match(out.source.retrievedAt, ISO_TIME);
    assert.match(out.disclaimer, /公式の緊急速報/);
  }
});

test("elevation and seismic --address JSON retain successful geocode separately from no-data", () => {
  for (const command of ["elevation", "seismic"]) {
    const r = run([command, "--address", "試験用住所", "--json"], {
      scenario: "lookup-no-data",
    });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stderr, "");
    const result = parseJsonRun(r);
    assert.equal(result.error.kind, "not-found");
    assert.equal(result.data, undefined);
    assert.equal(result.geocode.ok, true);
    assert.equal(result.geocode.data.selection.candidate.lat, 30);
    assert.equal(result.geocode.data.selection.candidate.lon, 145);
    assert.doesNotMatch(result.error.message, /\(30, 145\)/);
  }
});

test("seismic outside the J-SHIS range fails closed before any fetch", () => {
  // Coordinate range is enforced by core (invalid-input), which the
  // CLI surfaces as a runtime error (1), not a usage error (2).
  const r = run(["seismic", "--lat", "50", "--lon", "139.6"], {
    scenario: "ok",
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /エラー \(invalid-input\)/);
  assert.deepEqual(r.requests, []);
});

// ------------------------------------------------------------------
// watch --once (mocked warnings/quakes, temp state file)
// ------------------------------------------------------------------

test("watch --once --dry-run baselines without writing state or notifying", (t) => {
  const state = stateDir(t);
  const r = run(["watch", "--once", "--dry-run", "--state", state], {
    scenario: "ok", env: { SKJ_CLI_TEST_NOW: "2026-12-15T18:30:00+09:00" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    r.stdout,
    /\[watch\] 警報・注意報 4件 \/ 地震 3件 \/ 津波 active \/ 台風 電文あり（活動中2件） \/ 通知イベント 0件（初回ベースライン）（dry-run: 送信・状態更新なし）/,
  );
  assert.match(r.stdout, /記録的短時間大雨・噴火警報・予報は監視対象外（未取得・通知と再送なし）/);
  assert.match(r.stdout, new RegExp(`状態ファイル: ${state.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  // Warnings source line carries report time next to retrieval time,
  // so bulletin age is visible in watch --once summaries too.
  assert.match(
    r.stdout,
    /出典: 気象庁 https:\/\/www\.data\.jma\.go\.jp\/[^\n]*取得時刻: [^\n]*発表時刻: 2026-12-09T08:30:00\+09:00/,
  );
  // B4 slice 7: bulletin age is printed, not just both times;
  // the ok bulletin carries a municipality block, so no
  // municipality-unknown note.
  assert.match(r.stdout, /電文の古さ: 発表から取得まで約6日10時間/);
  assert.doesNotMatch(r.stdout, /市町村単位の警報・注意報は不明/);
  assert.equal(existsSync(state), false);
  // Warnings feed + bulletin, quake window (limit=100), tsunami
  // feed + VTSE41 bulletin, typhoon extra_l feed + 2 VPTW
  // bulletins. No extra requests for record rain or volcano,
  // even though their feeds share URLs with operational sources.
  assert.equal(r.requests.length, 8);
  assert.equal(r.requests.filter((q) => q.url.includes("extra_l.xml")).length, 1);
  assert.equal(r.requests.filter((q) => q.url.includes("eqvol_l.xml")).length, 1);
  assert.ok(!r.requests.some((q) => /_(VPBS50|VPOA50|VFVO50)_/.test(q.url)));
  assert.doesNotMatch(r.stdout, /一部取得失敗/);
  assert.ok(r.requests.some((q) => q.url.includes("VTSE41")));
  const quakeReq = r.requests.find((q) => q.url.includes("p2pquake"));
  assert.equal(new URL(quakeReq.url).searchParams.get("limit"), "100");
});

test("watch --once names municipality-unknown on a partial bulletin (B4 slice 7)", (t) => {
  const state = stateDir(t);
  const r = run(
    ["watch", "--once", "--dry-run", "--notify-initial", "--state", state],
    { scenario: "warnings-no-municipality", env: { SKJ_CLI_TEST_NOW: "2026-12-15T18:30:00+09:00" } },
  );
  assert.equal(r.status, 0, r.stderr);
  // Forecast-area notices and the summary both say municipality
  // level is unknown -- never an all-clear.
  assert.match(r.stdout, /電文の古さ: 発表から取得まで約6日10時間/);
  assert.match(
    r.stdout,
    /市町村単位の警報・注意報は不明です（集約通報に市町村等ブロックがありません）/,
  );
  assert.match(r.stdout, /警報・注意報がないことを意味しません/);

  // B4 slice 9: a municipality watch the partial bulletin cannot
  // verify degrades (no sources.warnings line), but the summary
  // still names the fetched bulletin's source and times.
  const degradedState = stateDir(t);
  const degraded = run(
    ["watch", "--once", "--dry-run", "--municipality", "横浜市", "--state", degradedState],
    { scenario: "warnings-no-municipality", env: { SKJ_CLI_TEST_NOW: "2026-12-15T18:30:00+09:00" } },
  );
  assert.equal(degraded.status, 1, degraded.stderr);
  assert.match(
    degraded.stdout,
    /出典: 気象庁 https:\/\/www\.data\.jma\.go\.jp\/[^\n]*取得時刻: [^\n]*電文の発表時刻: 2026-12-09T08:30:00\+09:00/,
  );
  assert.match(degraded.stdout, /電文の古さ: 発表から取得まで約6日10時間/);
  assert.match(
    degraded.stdout,
    /市町村単位の警報・注意報は不明です（集約通報に市町村等ブロックがありません）/,
  );
});

test("watch --once: an unusable cycle still attributes a fetched incomplete bulletin", (t) => {
  const state = stateDir(t);
  const result = run(
    ["watch", "--once", "--dry-run", "--municipality", "横浜市", "--state", state],
    { scenario: "warnings-partial-all-unusable", env: { SKJ_CLI_TEST_NOW: "2026-12-09T11:00:00+09:00" } },
  );
  assert.equal(result.status, 1);
  assert.match(result.stdout, /出典: 気象庁 .*電文の発表時刻: 2026-12-09T08:30:00\+09:00/);
  assert.match(result.stdout, /約2時間30分/);
  assert.match(result.stdout, /警報・注意報がないことを意味しません/);
  assert.doesNotMatch(result.stdout, /警報・注意報 0件/);
  assert.equal(existsSync(state), false);
});

test("watch --once does not present an empty older bulletin as an all-clear", (t) => {
  const state = stateDir(t);
  const args = ["watch", "--once", "--state", state];
  const fixture = { scenario: "warnings-empty", env: { SKJ_CLI_TEST_NOW: "2026-12-09T12:00:00+09:00" } };
  const baseline = run(args, fixture);
  assert.equal(baseline.status, 0, baseline.stderr);
  const saved = JSON.parse(readFileSync(state, "utf8"));
  assert.equal(Object.keys(saved.warnings).length, 0);
  assert.ok(Date.parse(saved.warningsBulletin.reportDateTime) < Date.parse("2026-12-09T11:00:00+09:00"));
  saved.warningsUnknownOrderObservedAt = "2026-12-09T02:00:00.000Z";
  writeFileSync(state, JSON.stringify(saved));
  const held = run([...args, "--dry-run"], fixture);
  assert.equal(held.status, 0, held.stderr);
  assert.match(held.stdout, /警報・注意報 不明（解除未確認・観測分 0件）/);
  assert.doesNotMatch(held.stdout, /警報・注意報 0件/);
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")), saved);
});

test("watch --once persists baseline, then diffs new/cleared/quake events", (t) => {
  const state = stateDir(t);
  const args = ["watch", "--once", "--state", state];

  const first = run(args, { scenario: "ok" });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /通知イベント 0件（初回ベースライン）/);
  assert.doesNotMatch(first.stdout, /警報・注意報: 神奈川県/);
  const saved = JSON.parse(readFileSync(state, "utf8"));
  assert.equal(saved.version, 1);
  assert.equal(Object.keys(saved.warnings).length, 4);
  assert.equal(saved.quakes.length, 3);
  assert.equal(saved.tsunami.state, "active");
  assert.equal(Object.keys(saved.typhoons).length, 2);
  // Not attempted: an empty snapshot would mean the feed was checked.
  assert.equal(saved.shortHeavyRain, undefined);
  assert.equal(saved.volcano, undefined);
  assert.match(saved.typhoonsCheckedAt, ISO_TIME);

  const second = run(args, { scenario: "ok" });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /通知イベント 0件/);
  assert.doesNotMatch(second.stdout, /初回ベースライン/);
  // Typhoon checks are throttled to once per 30 minutes: the
  // immediate second cycle says so (never "no typhoon").
  // With typhoons throttled, no source needs the extra_l feed.
  assert.match(second.stdout, /台風 前回確認から30分未満のため未取得/);
  assert.equal(
    second.requests.filter((q) => q.url.includes("extra_l.xml")).length,
    0,
  );

  // ok-v2: 千葉県 波浪警報 issued, 東京都 洪水警報 cleared, new 震度5強 quake.
  const third = run(args, { scenario: "ok-v2" });
  assert.equal(third.status, 0, third.stderr);
  assert.match(third.stdout, /警報・注意報 4件 \/ 地震 4件 \/ 津波 active \/ 台風 前回確認から30分未満のため未取得 \/ 通知イベント 3件/);
  assert.match(third.stdout, /警報・注意報: 千葉県: 波浪警報/);
  assert.match(third.stdout, /解除: 東京都: 洪水警報/);
  assert.match(third.stdout, /地震: 震度5強 東京湾/);
  // Every relayed notification carries source, retrieval time, disclaimer.
  assert.match(third.stdout, /出典: 気象庁/);
  assert.match(third.stdout, /出典: P2P地震情報/);
  assert.match(third.stdout, new RegExp(`取得時刻: ${ISO_TIME.source}`));
  assert.match(third.stdout, /公式の緊急速報.*代替ではありません/);
});

test("watch --once --dry-run --notify-initial shows events, sends nothing", (t) => {
  const state = stateDir(t);
  const r = run(
    [
      "watch",
      "--once",
      "--dry-run",
      "--notify-initial",
      "--ntfy",
      "https://example.invalid/secret-topic",
      "--state",
      state,
    ],
    { scenario: "ok" },
  );
  assert.equal(r.status, 0, r.stderr);
  // 4 warnings + 3 quakes + 1 tsunami bulletin (active fixture)
  // + 2 typhoon bulletins.
  assert.match(r.stdout, /通知イベント 10件/);
  assert.match(r.stdout, /\(dry-run\) would notify:/);
  assert.match(r.stdout, /警報・注意報: 神奈川県: 大雨警報/);
  assert.match(r.stdout, /【重大】大津波警報: 宮城県/);
  assert.match(r.stdout, /予想高さ: 巨大（公式表現）/);
  assert.equal(existsSync(state), false);
  // Dry-run must not POST to the sink, and the sink URL is never logged.
  assert.deepEqual(
    r.requests.filter((q) => q.method === "POST"),
    [],
  );
  assert.doesNotMatch(r.stdout + r.stderr, /secret-topic/);
});

test("watch --once --area/--min-scale filters counts and events", (t) => {
  const state = stateDir(t);
  const r = run(
    [
      "watch",
      "--once",
      "--dry-run",
      "--notify-initial",
      "--area",
      "神奈川",
      "--min-scale",
      "4",
      "--state",
      state,
    ],
    { scenario: "ok" },
  );
  assert.equal(r.status, 0, r.stderr);
  // 2 神奈川県 warnings; only the 震度5弱 quake is >= 震度4. The
  // tsunami and typhoon bulletins are nationwide and NOT filtered
  // by --area (1 tsunami + 2 typhoons).
  assert.match(r.stdout, /警報・注意報 2件 \/ 地震 1件（最小震度: 震度4（scale 40）以上） \/ 津波 active \/ 台風 電文あり（活動中2件） \/ 通知イベント 6件/);
  assert.match(r.stdout, /大津波警報: 宮城県/);
});

test("watch preserves the legacy --min-scale 5 threshold", (t) => {
  const r = run(
    ["watch", "--once", "--dry-run", "--notify-initial", "--min-scale", "5", "--state", stateDir(t)],
    { scenario: "ok" },
  );
  assert.equal(r.status, 0, r.stderr);
  // Bare 5 keeps its legacy meaning (震度5強 / scale 50, above the
  // 震度5弱 fixture quake) and the summary states that effective
  // threshold instead of leaving the ambiguity silent (B4).
  assert.match(r.stdout, /地震 0件（最小震度: 震度5強（scale 50）以上）/);
});

test("watch --min-scale rejects thresholds no quake can reach, before any fetch", (t) => {
  for (const value of ["8", "9", "70.01", "80", "999", "0", "-1", "abc"]) {
    const state = stateDir(t);
    const r = run(
      ["watch", "--once", "--dry-run", "--min-scale", value, "--state", state],
      { scenario: "ok" },
    );
    assert.equal(r.status, 2, `--min-scale ${value} -> ${r.status} ${r.stderr}`);
    assert.match(r.stderr, /不明な数値: --min-scale/);
    assert.deepEqual(r.requests, [], `--min-scale ${value} must not fetch`);
    assert.equal(existsSync(state), false, `--min-scale ${value} must not write state`);
  }
});

test("watch --min-scale keeps legacy 4.5/6 and scale values, showing the effective threshold", (t) => {
  // 4.5 was scale 45 (震度5弱) under the legacy x10 rule: the
  // fixture quake still counts.
  const byLegacy = run(
    ["watch", "--once", "--dry-run", "--notify-initial", "--min-scale", "4.5", "--state", stateDir(t)],
    { scenario: "ok" },
  );
  assert.equal(byLegacy.status, 0, byLegacy.stderr);
  assert.match(byLegacy.stdout, /地震 1件（最小震度: 震度5弱（scale 45）以上）/);
  // Bare 6 stays 震度6強 (scale 60); the scale form 45 is 震度5弱.
  const bySix = run(
    ["watch", "--once", "--dry-run", "--notify-initial", "--min-scale", "6", "--state", stateDir(t)],
    { scenario: "ok" },
  );
  assert.equal(bySix.status, 0, bySix.stderr);
  assert.match(bySix.stdout, /地震 0件（最小震度: 震度6強（scale 60）以上）/);
  const byScale = run(
    ["watch", "--once", "--dry-run", "--notify-initial", "--min-scale", "45", "--state", stateDir(t)],
    { scenario: "ok" },
  );
  assert.equal(byScale.status, 0, byScale.stderr);
  assert.match(byScale.stdout, /地震 1件（最小震度: 震度5弱（scale 45）以上）/);
});

test("watch --min-scale preserves intermediate thresholds and the inclusive upper bound", (t) => {
  for (const [value, summary] of [
    ["0.5", "地震 3件（最小震度: 震度1以上（指定閾値: scale 5））"],
    ["46", "地震 0件（最小震度: 震度5強以上（指定閾値: scale 46））"],
    ["65", "地震 0件（最小震度: 震度7以上（指定閾値: scale 65））"],
    ["70", "地震 0件（最小震度: 震度7（scale 70）以上）"],
  ]) {
    const r = run(
      ["watch", "--once", "--dry-run", "--min-scale", value, "--state", stateDir(t)],
      { scenario: "ok" },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(summary), r.stdout);
  }
});

test("watch rejects an out-of-range threshold in daemon mode before side effects", (t) => {
  const state = stateDir(t);
  const r = run(["watch", "--min-scale", "8", "--state", state], { scenario: "ok" });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /不明な数値: --min-scale/);
  assert.deepEqual(r.requests, []);
  assert.equal(existsSync(state), false);
});

test("watch --once --municipality watches municipality level only", (t) => {
  const state = stateDir(t);
  const args = ["watch", "--once", "--municipality", "横浜市", "--state", state];
  const first = run(args, { scenario: "ok" });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /警報・注意報 1件/);
  const saved = JSON.parse(readFileSync(state, "utf8"));
  assert.deepEqual(Object.keys(saved.warnings), ["municipality|1410030|03"]);
  assert.equal(saved.config.municipality, "横浜市");
  // ok-v2: 横浜市 cleared at municipality level; the forecast-area
  // changes and 藤沢市 must not notify this watcher.
  const second = run(args, { scenario: "ok-v2" });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /解除: 横浜市（コード 1410030）: 大雨警報/);
  assert.doesNotMatch(second.stdout, /藤沢市|千葉県/);
  // Unknown municipality: warnings/quakes suppressed (exit 1,
  // partial), their snapshots kept; tsunami still advances.
  const typo = run(
    ["watch", "--once", "--municipality", "横浜市x", "--state", state],
    { scenario: "ok" },
  );
  assert.equal(typo.status, 1);
  const afterTypo = JSON.parse(readFileSync(state, "utf8"));
  assert.deepEqual(afterTypo.warnings, {}); // cleared snapshot kept, not rebaselined
  assert.ok(afterTypo.tsunami);
  // Conflicts are usage errors before any fetch.
  for (const conflict of [
    ["watch", "--once", "--area", "神奈川", "--municipality", "横浜市"],
    [
      "watch",
      "--once",
      "--municipality",
      "横浜市",
      "--place",
      "自宅,35.4657,139.6223,神奈川,50",
    ],
  ]) {
    const r = run(conflict, { scenario: "ok" });
    assert.equal(r.status, 2, conflict.join(" "));
    assert.deepEqual(r.requests, []);
  }
});

test("watch --once --place with municipality matches that municipality only", (t) => {
  const state = stateDir(t);
  const args = [
    "watch",
    "--once",
    "--place",
    "自宅,35.4657,139.6223,神奈川,50,横浜市",
    "--state",
    state,
  ];
  const first = run(args, { scenario: "ok" });
  assert.equal(first.status, 0, first.stderr);
  const second = run(args, { scenario: "ok-v2" });
  assert.equal(second.status, 0, second.stderr);
  // 横浜市 municipality warning cleared -> notified to 自宅. The
  // forecast-area 千葉県/東京都 changes do not match this place.
  assert.match(second.stdout, /\[自宅\] 解除: 横浜市（コード 1410030）: 大雨警報/);
  assert.doesNotMatch(second.stdout, /千葉県: 波浪警報|東京都: 洪水警報/);
});

test("watch --once fetch failure exits 1 and leaves state untouched", (t) => {
  const state = stateDir(t);
  const missing = run(["watch", "--once", "--state", state], {
    scenario: "http-error",
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /warnings fetch failed \(http\)/);
  assert.match(missing.stdout, /skipping cycle, state unchanged/);
  assert.equal(existsSync(state), false);

  // With an existing baseline, a failed cycle must not overwrite it.
  const ok = run(["watch", "--once", "--state", state], { scenario: "ok" });
  assert.equal(ok.status, 0, ok.stderr);
  const before = readFileSync(state, "utf8");
  const failed = run(["watch", "--once", "--state", state], {
    scenario: "network-error",
  });
  assert.equal(failed.status, 1);
  assert.equal(readFileSync(state, "utf8"), before);
});

test("watch --once with a corrupt state file exits 1 before fetching", (t) => {
  const state = stateDir(t);
  writeFileSync(state, "not json\n");
  const r = run(["watch", "--once", "--state", state], { scenario: "ok" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /エラー \(parse\): state file is not valid JSON/);
  // Corrupt state is never silently reset to a fresh baseline.
  assert.equal(readFileSync(state, "utf8"), "not json\n");
  assert.deepEqual(r.requests, []);
});

test("watch sink failure exits 1, queues pending without leaking the URL, then retries", (t) => {
  const state = stateDir(t);
  const args = [
    "watch",
    "--once",
    "--notify-initial",
    "--ntfy",
    "https://example.invalid/secret-topic",
    "--state",
    state,
  ];
  const failed = run(args, { scenario: "sink-error" });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /通知イベント 10件 \/ 未達通知 10件（次回再送）/);
  assert.doesNotMatch(failed.stdout + failed.stderr, /secret-topic|example\.invalid/);
  const saved = JSON.parse(readFileSync(state, "utf8"));
  assert.equal(saved.pending.length, 10);
  assert.ok(saved.pending.every((p) => p.sink === "ntfy"));
  assert.doesNotMatch(JSON.stringify(saved), /secret-topic|example\.invalid/);

  // Next cycle with a healthy sink: pending notifications are
  // redelivered (10 POSTs), the queue drains, exit returns to 0.
  const retryArgs = [
    "watch",
    "--once",
    "--ntfy",
    "https://example.invalid/secret-topic",
    "--state",
    state,
  ];
  const retried = run(retryArgs, { scenario: "ok" });
  assert.equal(retried.status, 0, retried.stderr);
  assert.match(retried.stdout, /通知イベント 0件/);
  assert.doesNotMatch(retried.stdout, /未達通知/);
  assert.equal(
    retried.requests.filter((q) => q.method === "POST").length,
    10,
  );
  const after = JSON.parse(readFileSync(state, "utf8"));
  assert.equal(after.pending, undefined);
});

test("watch --once --area typo suppresses warnings/quakes, tsunami advances, source shown", (t) => {
  const state = stateDir(t);
  const r = run(
    ["watch", "--once", "--area", "神奈川県x", "--state", state],
    { scenario: "ok" },
  );
  assert.equal(r.status, 1);
  assert.match(r.stdout, /warnings fetch failed \(not-found\): unknown warning area/);
  assert.match(r.stdout, /出典: 気象庁/);
  assert.match(r.stdout, new RegExp(`取得試行時刻: ${ISO_TIME.source}`));
  assert.match(r.stdout, /公式の緊急速報.*代替ではありません/);
  assert.match(r.stdout, /一部取得失敗: warnings/);
  const savedTypo = JSON.parse(readFileSync(state, "utf8"));
  assert.deepEqual(savedTypo.warnings, {});
  assert.equal(savedTypo.baselined.warnings, false);
  assert.ok(savedTypo.tsunami);
});

// ------------------------------------------------------------------
// update-data: package resolution regression
// ------------------------------------------------------------------

test("update-data resolves the data package script and spawns it (offline failure)", () => {
  // Regression: the CLI locates the updater via
  // require.resolve("@safety-kit-jp/data/package.json"), but the data
  // package's exports map did not expose ./package.json, so the
  // command died with ERR_PACKAGE_PATH_NOT_EXPORTED before spawning
  // anything. NODE_OPTIONS (inherited by the spawned script, unlike
  // the --import flag run() passes to the CLI itself) preloads the
  // offline fetch stub into that child too; with the network-error
  // scenario its first GSI download throws, so the script fails
  // closed with attribution and never rewrites the bundled data.
  const manifest = join(here, "..", "..", "data", "data", "manifest.json");
  const before = readFileSync(manifest, "utf8");
  const r = run(["update-data"], {
    scenario: "network-error",
    env: { NODE_OPTIONS: `--import ${mockFetch}` },
  });
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.doesNotMatch(r.stdout + r.stderr, /ERR_PACKAGE_PATH_NOT_EXPORTED/);
  // The updater script actually started: it announced the download
  // and the stub intercepted exactly that one request.
  assert.match(
    r.stdout,
    /downloading https:\/\/hinanmap\.gsi\.go\.jp\/hinanjocp\/defaultFtpData\/csv\/mergeFromCity_2\.csv/,
  );
  assert.deepEqual(r.requests, [
    {
      method: "GET",
      url: "https://hinanmap.gsi.go.jp/hinanjocp/defaultFtpData/csv/mergeFromCity_2.csv",
    },
  ]);
  assert.match(r.stderr, /update-data failed: offline \(CLI test stub\)/);
  assert.match(
    r.stderr,
    /出典: 国土地理院 指定緊急避難場所・指定避難所データ https:\/\/hinanmap\.gsi\.go\.jp\//,
  );
  assert.match(r.stderr, new RegExp(`取得試行時刻: ${ISO_TIME.source}`));
  assert.match(r.stderr, /公式の緊急速報.*代替ではありません/);
  // Fail-closed: bundled data untouched by the failed run.
  assert.equal(readFileSync(manifest, "utf8"), before);
});

test("importing the cli library entry does not run the CLI or exit", async () => {
  // Regression: the package entry used to be the bin itself, so
  // `import "@safety-kit-jp/cli"` printed usage and process.exit()ed
  // the host. The library entry now only exports main(argv).
  const lib = await import("../dist/index.js");
  assert.deepEqual(Object.keys(lib).sort(), ["main"]);
  assert.equal(typeof lib.main, "function");
  // main returns an exit code instead of exiting: --help is 0,
  // an unknown subcommand is a usage error (2).
  assert.equal(await lib.main(["--help"]), 0);
  assert.equal(await lib.main(["no-such-command"]), 2);
});

test("watch --test-notification sends to stdout sink without polling or state", (t) => {
  const state = stateDir(t);
  const r = run(["watch", "--test-notification"], { scenario: "ok" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /【テスト通知】safety-kit-jp watcher/);
  assert.match(r.stdout, /実際の警報・地震ではありません/);
  assert.match(r.stdout, /\[watch\] テスト通知を送信しました: stdout/);
  assert.equal(r.requests.length, 0);
  assert.equal(existsSync(state), false);
});

test("watch --test-notification with --min-urgency above quiet reports skipped, exit 1", () => {
  const r = run(
    ["watch", "--test-notification", "--min-urgency", "stdout=normal"],
    { scenario: "ok" },
  );
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /最小緊急度フィルタで送信されませんでした: stdout/);
  assert.doesNotMatch(r.stdout, /テスト通知を送信しました/);
  assert.equal(r.requests.length, 0);
});

test("watch --test-notification rejects polling/dry-run combinations", () => {
  for (const extra of [["--once"], ["--dry-run"], ["--interval", "300"], ["--state", "/tmp/x.json"]]) {
    const r = run(["watch", "--test-notification", ...extra], { scenario: "ok" });
    assert.equal(r.status, 2, extra.join(" "));
    assert.match(r.stderr, /--test-notification は .* と併用できません/);
    assert.equal(r.requests.length, 0);
  }
});

test("watch --place: malformed specs, duplicates and --area combination are usage errors", () => {
  const cases = [
    [["watch", "--once", "--place", "自宅,35.4657,139.6223"], /不明な --place 指定/],
    [["watch", "--once", "--place", "自宅,abc,139.6223,神奈川"], /不明な --place 指定/],
    [["watch", "--once", "--place", "自宅,139.6223,35.4657,神奈川"], /不明な --place 指定/],
    [["watch", "--once", "--place", "自宅,35.4657,139.6223,神奈川,0"], /不明な --place 指定/],
    [["watch", "--once", "--place", ""], /不明な --place 指定/],
    [
      [
        "watch", "--once",
        "--place", "自宅,35.4657,139.6223,神奈川",
        "--place", "自宅,35.68,139.69,東京",
      ],
      /地点名が重複しています: 自宅/,
    ],
    [
      ["watch", "--once", "--area", "神奈川", "--place", "自宅,35.4657,139.6223,神奈川"],
      /--place と --area は併用できません/,
    ],
    [
      ["watch", "--test-notification", "--place", "自宅,35.4657,139.6223,神奈川"],
      /--test-notification は .*--place.* と併用できません/,
    ],
    [["quakes", "--place", "自宅,35.4657,139.6223,神奈川"], /quakes では使えないフラグです: --place/],
  ];
  for (const [args, pattern] of cases) {
    const r = run(args, { scenario: "ok" });
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, pattern, args.join(" "));
    // --place errors never echo the spec (it contains coordinates).
    assert.doesNotMatch(r.stderr, /35\.4657|139\.6223/);
    assert.deepEqual(r.requests, [], args.join(" "));
  }
});

test("watch --once --place notifies only related events, tagged by place name", (t) => {
  const state = stateDir(t);
  const r = run(
    [
      "watch", "--once", "--dry-run", "--notify-initial",
      "--place", "自宅,35.4657,139.6223,神奈川,50",
      "--place=実家,35.68,139.69,東京,10",
      "--state", state,
    ],
    { scenario: "ok" },
  );
  assert.equal(r.status, 0, r.stderr);
  // Fixture: 神奈川県 warnings x2 (自宅), 東京都 warning x1 (実家),
  // 千葉県 warning matches no place; 3 quakes at 35.4,139.6 are
  // within 自宅's 50km but outside 実家's 10km. The tsunami and
  // typhoon bulletins are not place-filtered: tsunami notifies for
  // both places with a caveat, typhoons notify with centre distance.
  assert.match(r.stdout, /通知イベント 9件/);
  assert.match(r.stdout, /\[自宅・実家\] 大津波警報: 宮城県/);
  assert.match(r.stdout, /登録地点で絞り込まず通知しています/);
  assert.match(r.stdout, /\[自宅\] 警報・注意報: 神奈川県: 大雨警報/);
  assert.match(r.stdout, /\[実家\] 警報・注意報: 東京都: 洪水警報/);
  assert.match(r.stdout, /\[自宅\] 地震: /);
  assert.match(r.stdout, /登録地点: 自宅/);
  assert.doesNotMatch(r.stdout, /千葉県: 謎現象警報/);
  // Coordinates are never printed.
  assert.doesNotMatch(r.stdout + r.stderr, /35\.4657|139\.6223/);
  assert.equal(existsSync(state), false);
});

test("watch --once --place persists hash-only config, unknown area errors", (t) => {
  const state = stateDir(t);
  const args = [
    "watch", "--once",
    "--place", "自宅,35.4657,139.6223,神奈川,50",
    "--state", state,
  ];
  const first = run(args, { scenario: "ok" });
  assert.equal(first.status, 0, first.stderr);
  const savedText = readFileSync(state, "utf8");
  const saved = JSON.parse(savedText);
  assert.match(saved.config.placesHash, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(savedText, /35\.4657|139\.6223|自宅/);

  const typo = run(
    [
      "watch", "--once",
      "--place", "自宅,35.4657,139.6223,神奈県,50",
      "--state", state,
    ],
    { scenario: "ok" },
  );
  assert.equal(typo.status, 1);
  assert.match(typo.stdout, /matches no forecast area/);
  const afterPlaceTypo = JSON.parse(readFileSync(state, "utf8"));
  assert.deepEqual(afterPlaceTypo.warnings, saved.warnings);
  assert.ok(afterPlaceTypo.tsunami);
});

// ------------------------------------------------------------------
// tsunami (mocked JMA eqvol long feed + VTSE41 bulletin)
// ------------------------------------------------------------------

test("tsunami prints grades, qualitative height verbatim, source, disclaimer", () => {
  const r = run(["tsunami"], { scenario: "ok" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /宮城県: 大津波警報：発表/);
  assert.match(r.stdout, /予想高さ: 巨大（定性表現・数値未発表）/);
  assert.match(r.stdout, /ただちに津波来襲と予測/);
  assert.match(r.stdout, /岩手県: 津波警報/);
  assert.match(r.stdout, /予想高さ: ３ｍ（区分の上限表現/);
  assert.match(r.stdout, /予報区内で最も早い第一波/);
  assert.match(r.stdout, /電文に載っていない沿岸については不明/);
  assert.match(r.stdout, /出典: 気象庁/);
  assert.match(r.stdout, /公式の緊急速報.*代替ではありません/);
});

test("tsunami stale bulletin keeps its freshness caveat in text and JSON (Q-05 slice 7)", () => {
  // The fixture bulletin was reported 2026-12-09T09:00+09:00. Two
  // days later it is stale: the grades may still be shown, but never
  // as the current state without the freshness caveat.
  const stale = run(["tsunami"], {
    scenario: "ok",
    env: { SKJ_CLI_TEST_NOW: "2026-12-11T09:00:01+09:00" },
  });
  assert.equal(stale.status, 0, stale.stderr);
  assert.match(stale.stdout, /宮城県: 大津波警報：発表/);
  assert.match(stale.stdout, /この電文の発表時刻は24時間以上前です（鮮度注意）/);
  assert.match(stale.stdout, /現在の状態とは限らない/);

  const json = run(["tsunami", "--json"], {
    scenario: "ok",
    env: { SKJ_CLI_TEST_NOW: "2026-12-11T09:00:01+09:00" },
  });
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.state, "active");
  assert.equal(parsed.data.stale, true);
  assert.ok(parsed.source.url);
  assert.ok(parsed.disclaimer);

  // Contrast: one hour after the report there is no stale caveat.
  const fresh = run(["tsunami"], {
    scenario: "ok",
    env: { SKJ_CLI_TEST_NOW: "2026-12-09T10:00:00+09:00" },
  });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.doesNotMatch(fresh.stdout, /鮮度注意/);
});

test("tsunami: 10m, over 10m and an unlabeled 10 must not share an upper bound", () => {
  const show = (scenario) => {
    const r = run(["tsunami", "--area", "宮城県"], { scenario });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  assert.match(show("tsunami-10"), /予想高さ: １０ｍ（区分の上限表現/);
  const over = show("tsunami-over-10");
  assert.match(over, /予想高さ: １０ｍ超（公式表現。点予測ではありません）/);
  assert.doesNotMatch(over, /上限/);
  const missing = show("tsunami-no-band");
  assert.match(missing, /予想高さ: 不明（公式表現の記載なし）/);
  assert.doesNotMatch(missing, /上限|10m|１０ｍ/);
});

test("tsunami --area filters to a named forecast area; unknown area errors", () => {
  const hit = run(["tsunami", "--area", "宮城"], { scenario: "ok" });
  assert.equal(hit.status, 0, hit.stderr);
  assert.match(hit.stdout, /対象津波予報区: 宮城県（コード 220）/);
  assert.doesNotMatch(hit.stdout, /岩手県: 津波警報/);
  const miss = run(["tsunami", "--area", "神奈川県"], { scenario: "ok" });
  assert.equal(miss.status, 1);
  assert.match(miss.stderr, /津波警報・注意報がないことを意味しません/);
});

test("tsunami with no bulletin in feed does not claim an all-clear", () => {
  const r = run(["tsunami"], { scenario: "tsunami-none" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /長期フィード内に電文がありません/);
  assert.match(r.stdout, /発表されていないことの証明ではありません/);
  assert.doesNotMatch(r.stdout, /警報・注意報はありません/);
});

test("tsunami rejects empty --area and bad --limit before fetching", () => {
  const empty = run(["tsunami", "--area", " "], { scenario: "ok" });
  assert.equal(empty.status, 2);
  assert.equal(empty.requests.length, 0);
  const badLimit = run(["tsunami", "--limit", "0"], { scenario: "ok" });
  assert.equal(badLimit.status, 2);
  assert.equal(badLimit.requests.length, 0);
});

test("tsunami shows feed coverage, global/filtered state, severity-order truncation", () => {
  const all = run(["tsunami"], { scenario: "ok" });
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /状態（全体）: active/);
  assert.match(all.stdout, /大津波警報 1件/);
  assert.match(all.stdout, /フィード確認: エントリ \d+件、期間 /);
  const limited = run(["tsunami", "--limit", "1"], { scenario: "ok" });
  assert.match(limited.stdout, /宮城県: 大津波警報：発表/);
  assert.match(limited.stdout, /ほか 2件を省略（省略区分: /);
  const filtered = run(["tsunami", "--area", "青森県太平洋沿岸"], { scenario: "ok" });
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.match(filtered.stdout, /状態（全体）: active/);
  assert.match(filtered.stdout, /絞り込み後の状態: forecast-only/);
  const none = run(["tsunami", "--area", "宮城県"], { scenario: "tsunami-none" });
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /判定できません/);
  assert.match(none.stdout, /フィード確認: エントリ/);
});


// ------------------------------------------------------------------
// typhoon (mocked JMA extra long feed + VPTW60/61 bulletins)
// ------------------------------------------------------------------

test("typhoon prints analysis, forecast circle caveat, source, disclaimer", () => {
  const r = run(["typhoon"], { scenario: "ok" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /状態 bulletins-in-feed（電文 2件/);
  assert.match(r.stdout, /フィード確認: エントリ \d+件、期間 /);
  assert.match(r.stdout, /台風第2608号 MORAKOT（モーラコット） \[TC2608\]/);
  assert.match(r.stdout, /実況 .*台風\(TY\) 大型 非常に強い/);
  assert.match(r.stdout, /中心 北緯27\.4度東経127\.7度（正確） 与論島の西北西約80km/);
  assert.match(r.stdout, /移動 北へ 25km\/h/);
  assert.match(r.stdout, /中心気圧 940hPa 最大風速 45m\/s（中心付近） 最大瞬間風速 65m\/s/);
  assert.match(r.stdout, /暴風域: 南東側 350km、北西側 190km/);
  assert.match(r.stdout, /強風域: 南東側 650km/);
  assert.match(r.stdout, /予報24時間後 .*予報円中心 北緯31\.7度東経130\.5度 予報円半径 190km/);
  assert.match(r.stdout, /予報円は中心が入る確率70%の円で、台風の大きさではありません/);
  assert.match(r.stdout, /暴風警戒域: 南東側 540km/);
  // Second bulletin: absent 暴風警戒域 must not read as no storm risk.
  assert.match(r.stdout, /台風第2609号 SAMPLE/);
  assert.match(r.stdout, /暴風警戒域: 電文に記載なし（暴風の危険がないことを意味しません）/);
  assert.match(r.stdout, /出典: 気象庁/);
  assert.match(r.stdout, /取得時刻: /);
  assert.match(r.stdout, /公式の緊急速報.*代替ではありません/);
  const limited = run(["typhoon", "--limit", "1"], { scenario: "ok" });
  assert.equal(limited.status, 0, limited.stderr);
  assert.match(limited.stdout, /ほか 1件の電文を省略/);
});

test("typhoon with no bulletin in feed does not claim no typhoon", () => {
  const r = run(["typhoon"], { scenario: "typhoon-none" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /状態 no-bulletin-in-feed/);
  assert.match(r.stdout, /長期フィード内に台風解析・予報情報（VPTW60〜65）の電文がありません/);
  assert.match(r.stdout, /台風が存在しない・接近していないことの証明ではありません/);
  assert.match(r.stdout, /フィード確認: エントリ/);
  assert.doesNotMatch(r.stdout, /台風はありません/);
  assert.doesNotMatch(r.stdout, /接近していません。/);
});

test("typhoon lists old final bulletins separately without old forecasts", () => {
  const r = run(["typhoon"], { scenario: "typhoon-ended" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /消滅等フラグなし 0件/);
  assert.match(r.stdout, /最新状況は未確認（鮮度注意/);
  assert.match(r.stdout, /最終発表: .*（最終電文では消滅等）/);
  assert.doesNotMatch(r.stdout, /予報24時間後|実況 .*中心/);
});

test("typhoon cancelled bulletin is not dissipation or all-clear", () => {
  const r = run(["typhoon"], { scenario: "typhoon-cancelled" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /状態 cancelled/);
  assert.match(r.stdout, /最新の電文は取消/);
  assert.match(r.stdout, /台風の消滅や接近なしの証明ではありません/);
  assert.doesNotMatch(r.stdout, /台風第2608号/);
});

test("typhoon rejects bad --limit before fetching; fetch failure is an error", () => {
  for (const bad of ["0", "1.5", "abc"]) {
    const r = run(["typhoon", "--limit", bad], { scenario: "ok" });
    assert.equal(r.status, 2, bad);
    assert.equal(r.requests.length, 0, bad);
  }
  const failed = run(["typhoon"], { scenario: "network-error" });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /エラー \(/);
  assert.doesNotMatch(failed.stdout, /no-bulletin-in-feed/);
  const failedJson = run(["typhoon", "--json"], { scenario: "network-error" });
  assert.equal(failedJson.status, 1);
  assert.equal(parseJsonRun(failedJson).ok, false);
});

test("typhoon --json emits data with source and disclaimer", () => {
  const r = run(["typhoon", "--json"], { scenario: "ok" });
  assert.equal(r.status, 0, r.stderr);
  const out = parseJsonRun(r);
  assert.equal(out.ok, true);
  assert.equal(out.data.state, "bulletins-in-feed");
  assert.equal(out.data.typhoons.length, 2);
  assert.equal(out.data.activeCount, 2);
  assert.equal(out.data.typhoons[0].analysis.centralPressureHpa, 940);
  assert.equal(out.data.typhoons[0].forecasts[0].forecastCircleRadiusKm, 190);
  assert.ok(out.data.feedCoverage.entriesChecked > 0);
  assert.match(out.source.name, /気象庁/);
  assert.match(out.source.retrievedAt, ISO_TIME);
  assert.match(out.disclaimer, /公式の緊急速報/);
});

// ------------------------------------------------------------------
// --json output (Result as-is; source/disclaimer never dropped)
// ------------------------------------------------------------------

function parseJsonRun(r) {
  assert.equal(r.stderr, "", `stderr must stay empty in --json mode: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

test("--json shelters emits the Result with hits, source, disclaimer", () => {
  const r = run(["shelters", ...YOKOHAMA, "--limit", "2", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const out = parseJsonRun(r);
  assert.equal(out.ok, true);
  assert.equal(out.data.hits.length, 2);
  assert.ok(out.data.hits[0].distanceKm >= 0);
  assert.match(out.source.name, /国土地理院/);
  assert.match(out.source.retrievedAt, ISO_TIME);
  assert.match(out.disclaimer, /公式の緊急速報/);
  assert.equal(out.geocode, undefined);
});

test("--json warnings/quakes/tsunami emit data with source and disclaimer", () => {
  const warnings = run(["warnings", "--area", "神奈川", "--json"], { scenario: "ok" });
  assert.equal(warnings.status, 0, warnings.stderr);
  const w = parseJsonRun(warnings);
  assert.equal(w.ok, true);
  assert.ok(w.data.warnings.some((x) => x.areaName === "神奈川県" && x.kindName === "大雨警報"));
  assert.match(w.source.name, /気象庁/);
  assert.match(w.disclaimer, /公式の緊急速報/);

  const quakes = run(["quakes", "--limit", "2", "--json"], { scenario: "ok" });
  assert.equal(quakes.status, 0, quakes.stderr);
  const q = parseJsonRun(quakes);
  assert.equal(q.ok, true);
  assert.equal(q.data.length, 2);
  assert.match(q.source.name, /P2P地震情報/);

  const tsunami = run(["tsunami", "--json"], { scenario: "ok" });
  assert.equal(tsunami.status, 0, tsunami.stderr);
  const t = parseJsonRun(tsunami);
  assert.equal(t.ok, true);
  assert.equal(t.data.state, "active");
  assert.ok(t.data.feedCoverage.entriesChecked > 0);
  assert.match(t.disclaimer, /公式の緊急速報/);
});

test("--json hazard/elevation/seismic keep domain disclaimers in data", () => {
  const hazard = run(["hazard", ...YOKOHAMA, "--json"], { scenario: "ok" });
  assert.equal(hazard.status, 0, hazard.stderr);
  const h = parseJsonRun(hazard);
  assert.equal(h.ok, true);
  assert.ok(h.data.layers.length > 0);
  assert.match(h.data.disclaimer, /安全を意味しません/);

  const elevation = run(["elevation", ...YOKOHAMA, "--json"], { scenario: "ok" });
  assert.equal(elevation.status, 0, elevation.stderr);
  assert.equal(parseJsonRun(elevation).data.elevationMeters, 3.6);

  const seismic = run(["seismic", ...YOKOHAMA, "--json"], { scenario: "ok" });
  assert.equal(seismic.status, 0, seismic.stderr);
  const s = parseJsonRun(seismic);
  assert.equal(s.data.meshcode, "5339145944");
  assert.match(s.data.disclaimer, /安全を意味しません/);
});

test("--json fetch failure exits 1 with error Result on stdout", () => {
  const r = run(["quakes", "--json"], { scenario: "network-error" });
  assert.equal(r.status, 1);
  const out = parseJsonRun(r);
  assert.equal(out.ok, false);
  assert.ok(out.error.kind);
  assert.match(out.disclaimer, /公式の緊急速報/);
});

test("--json usage error exits 2 with JSON error and disclaimer", () => {
  const r = run(["shelters", ...YOKOHAMA, "--type", "bogus", "--json"]);
  assert.equal(r.status, 2);
  const out = parseJsonRun(r);
  assert.equal(out.ok, false);
  assert.equal(out.error.kind, "invalid-input");
  assert.match(out.error.message, /不明な災害種別/);
  assert.match(out.disclaimer, /公式の緊急速報/);
});

test("--json usage errors stay structured even when parsing fails before --json", () => {
  // Unknown subcommand, an extra positional before --json, a flag
  // whose missing value is --json itself, and --json with a value:
  // none of these may fall back to human text on stdout/stderr.
  const cases = [
    [["bogus-command", "--json"], /不明なサブコマンド: bogus-command/],
    [["toString", "--json"], /不明なサブコマンド: toString/],
    [["", "--json"], /不明なサブコマンド: （空文字）/],
    [["shelters", "extra", "--json"], /不明な引数: extra/],
    [["shelters", "--type", "--json"], /--type には値が必要です/],
    [["--json=true", "shelters"], /--json は値を取りません/],
  ];
  for (const [args, message] of cases) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(" "));
    const out = parseJsonRun(r);
    assert.equal(out.ok, false, args.join(" "));
    assert.equal(out.error.kind, "invalid-input", args.join(" "));
    assert.match(out.error.message, message, args.join(" "));
    assert.match(out.disclaimer, /公式の緊急速報/, args.join(" "));
  }
});

test("--json display-only options are rejected, never silently ignored", () => {
  for (const args of [
    ["warnings", "--limit", "2", "--json"],
    ["warnings", "--lang", "en", "--json"],
    ["tsunami", "--limit", "1", "--json"],
    ["typhoon", "--limit", "1", "--json"],
  ]) {
    const r = run(args, { scenario: "ok" });
    assert.equal(r.status, 2, args.join(" "));
    const out = parseJsonRun(r);
    assert.equal(out.ok, false);
    assert.match(out.error.message, /--json では/);
    // Rejected before any fetch.
    assert.equal(r.requests.length, 0, args.join(" "));
  }
});

test("--json --address attaches the geocode Result; ambiguous stays exit 2", () => {
  const address = "神奈川県横浜市西区高島二丁目16番";
  const okRun = run(["shelters", "--address", address, "--limit", "1", "--json"], {
    scenario: "ok",
  });
  assert.equal(okRun.status, 0, okRun.stderr);
  const out = parseJsonRun(okRun);
  assert.equal(out.ok, true);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.kind, "exact");
  assert.match(out.geocode.source.name, /CSISシンプルジオコーディング実験を利用/);

  const amb = run(["shelters", "--address", "曖昧な横浜", "--json"], { scenario: "ok" });
  assert.equal(amb.status, 2);
  const ambOut = parseJsonRun(amb);
  assert.equal(ambOut.ok, false);
  assert.equal(ambOut.error.code, "ambiguous-address");
  assert.ok(ambOut.geocode.data.candidates.length >= 2);
  assert.match(ambOut.disclaimer, /公式の緊急速報/);
});

test("unusable same-title geocode candidate stops --address before downstream fetch (Q-05 slice 33)", () => {
  // Slice 31 downstream: the surviving exact candidate must not be
  // used for the elevation lookup; only the geocode request is made.
  const address = "神奈川県横浜市西区高島";
  const human = run(["elevation", "--address", address], { scenario: "geocode-partial" });
  assert.equal(human.status, 2, human.stderr);
  assert.equal(human.requests.length, 1);
  assert.match(human.requests[0].url, /geocode\.csis\.u-tokyo\.ac\.jp/);
  assert.match(human.stderr, /候補が一意に決まりません/);
  assert.match(human.stderr, /自動採用せず/);
  assert.doesNotMatch(human.stdout + human.stderr, /3\.6\s*m/);

  const json = run(["elevation", "--address", address, "--json"], {
    scenario: "geocode-partial",
  });
  assert.equal(json.status, 2, json.stdout);
  assert.equal(json.requests.length, 1);
  const out = parseJsonRun(json);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, "ambiguous-address");
  assert.equal(out.geocode.data.candidates.length, 1);
  assert.equal(out.geocode.data.selection.kind, "ambiguous");
  assert.match(out.geocode.data.caution, /自動採用せず/);
  assert.match(out.disclaimer, /公式の緊急速報/);
});

test("unusable same-title geocode candidate stops every other --address command (Q-05 slice 34)", () => {
  // Success means: with an exact candidate plus a same-title
  // unusable one, no --address command uses the survivor. Slice 33
  // covered elevation; shelters/hazard/seismic share the resolver
  // and must stop the same way: exit 2, caution kept, and no
  // downstream lookup (shelters is offline, so no list either).
  const address = "神奈川県横浜市西区高島";
  for (const cmd of ["shelters", "hazard", "seismic"]) {
    const human = run([cmd, "--address", address], { scenario: "geocode-partial" });
    assert.equal(human.status, 2, `${cmd}: ${human.stderr}`);
    assert.equal(human.requests.length, 1, cmd);
    assert.match(human.requests[0].url, /geocode\.csis\.u-tokyo\.ac\.jp/, cmd);
    assert.match(human.stderr, /自動採用せず/, cmd);
    assert.doesNotMatch(human.stdout, /近くの避難場所|ハザード判定|地震ハザード/, cmd);

    const json = run([cmd, "--address", address, "--json"], {
      scenario: "geocode-partial",
    });
    assert.equal(json.status, 2, `${cmd}: ${json.stdout}`);
    assert.equal(json.requests.length, 1, cmd);
    const out = parseJsonRun(json);
    assert.equal(out.ok, false, cmd);
    assert.equal(out.error.code, "ambiguous-address", cmd);
    assert.equal(out.geocode.data.candidates.length, 1, cmd);
    assert.equal(out.geocode.data.selection.kind, "ambiguous", cmd);
    assert.match(out.geocode.data.caution, /自動採用せず/, cmd);
    assert.match(out.disclaimer, /公式の緊急速報/, cmd);
  }

  // Counterexample contrast: a lone exact candidate still proceeds
  // to the downstream seismic lookup, so the assertions above
  // would catch an auto-select regression.
  const okRun = run(["seismic", "--address", address, "--json"], { scenario: "ok" });
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.ok(okRun.requests.length >= 2);
  assert.equal(parseJsonRun(okRun).ok, true);
});

test("no geocode candidate stops every --address command as not-found (Q-05 slice 35)", () => {
  // Success means: an address with no candidate is an explicit
  // not-found failure on every --address command, never a
  // fabricated coordinate or an empty success. Only the geocode
  // request is made; shelters prints no list.
  for (const cmd of ["shelters", "hazard", "elevation", "seismic"]) {
    const human = run([cmd, "--address", "存在しない住所"], { scenario: "ok" });
    assert.equal(human.status, 1, `${cmd}: ${human.stderr}`);
    assert.equal(human.requests.length, 1, cmd);
    assert.match(human.requests[0].url, /geocode\.csis\.u-tokyo\.ac\.jp/, cmd);
    assert.match(human.stderr, /エラー \(not-found\): no geocoding candidate found for the queried address/m, cmd);
    assert.doesNotMatch(human.stderr, /iLvl=-1|存在しない住所/, cmd);
    assert.match(human.stderr, /出典: CSISシンプルジオコーディング実験を利用/, cmd);
    assert.doesNotMatch(human.stdout, /近くの避難場所|ハザード判定|標高:|地震ハザード/, cmd);

    const json = run([cmd, "--address", "存在しない住所", "--json"], {
      scenario: "ok",
    });
    assert.equal(json.status, 1, `${cmd}: ${json.stdout}`);
    assert.equal(json.requests.length, 1, cmd);
    const out = parseJsonRun(json);
    assert.equal(out.ok, false, cmd);
    assert.equal(Object.hasOwn(out, "data"), false, cmd);
    assert.equal(out.error.kind, "not-found", cmd);
    assert.equal(out.error.message, "no geocoding candidate found for the queried address", cmd);
    assert.match(out.source.name, /CSISシンプルジオコーディング実験を利用/, cmd);
    assert.match(out.disclaimer, /公式の緊急速報/, cmd);
  }
});

test("official iLvl=-1 geocode candidate stops every --address command (Q-05 slice 37)", () => {
  // Success means: a candidate whose coordinate is officially
  // unknown (iLvl=-1, sentinel coordinates) is an explicit
  // not-found on every --address command -- distinct from the
  // no-candidate case (slice 35), never a parse error, and the
  // sentinel coordinate is never used downstream.
  const address = "神奈川県横浜市西区高島";
  for (const cmd of ["shelters", "hazard", "elevation", "seismic"]) {
    const human = run([cmd, "--address", address], { scenario: "geocode-unknown" });
    assert.equal(human.status, 1, `${cmd}: ${human.stderr}`);
    assert.equal(human.requests.length, 1, cmd);
    assert.match(human.stderr, /エラー \(not-found\)/, cmd);
    assert.match(human.stderr, /CSIS geocoding candidate exists but its coordinate is unknown \(iLvl=-1\)/, cmd);
    assert.doesNotMatch(human.stdout + human.stderr, /-99999/, cmd);
    assert.doesNotMatch(human.stdout, /近くの避難場所|ハザード判定|標高:|地震ハザード/, cmd);

    const json = run([cmd, "--address", address, "--json"], {
      scenario: "geocode-unknown",
    });
    assert.equal(json.status, 1, `${cmd}: ${json.stdout}`);
    assert.equal(json.requests.length, 1, cmd);
    const out = parseJsonRun(json);
    assert.equal(out.ok, false, cmd);
    assert.equal(Object.hasOwn(out, "data"), false, cmd);
    assert.equal(out.error.kind, "not-found", cmd);
    assert.equal(out.error.message, "CSIS geocoding candidate exists but its coordinate is unknown (iLvl=-1)", cmd);
    assert.match(out.source.name, /CSISシンプルジオコーディング実験を利用/, cmd);
    assert.match(out.disclaimer, /公式の緊急速報/, cmd);
  }
});

test("truncated geocode XML stops every --address command as parse error (Q-05 slice 39)", () => {
  // Success means: a geocode body cut off after a complete exact
  // candidate is an explicit parse failure on every --address
  // command -- the complete-looking first candidate is never
  // adopted from a partial body, and no downstream lookup runs.
  const address = "神奈川県横浜市西区高島二丁目16番";
  for (const cmd of ["shelters", "hazard", "elevation", "seismic"]) {
    const human = run([cmd, "--address", address], { scenario: "geocode-truncated" });
    assert.equal(human.status, 1, `${cmd}: ${human.stderr}`);
    assert.equal(human.requests.length, 1, cmd);
    assert.match(human.stderr, /エラー \(parse\)/, cmd);
    assert.doesNotMatch(human.stdout + human.stderr, /139\.6223|35\.4657/, cmd);
    assert.doesNotMatch(human.stdout, /近くの避難場所|ハザード判定|標高:|地震ハザード/, cmd);

    const json = run([cmd, "--address", address, "--json"], {
      scenario: "geocode-truncated",
    });
    assert.equal(json.status, 1, `${cmd}: ${json.stdout}`);
    assert.equal(json.requests.length, 1, cmd);
    const out = parseJsonRun(json);
    assert.equal(out.ok, false, cmd);
    assert.equal(Object.hasOwn(out, "data"), false, cmd);
    assert.equal(out.error.kind, "parse", cmd);
    assert.doesNotMatch(json.stdout, /139\.6223|35\.4657/, cmd);
    assert.match(out.source.name, /CSISシンプルジオコーディング実験を利用/, cmd);
    assert.match(out.disclaimer, /公式の緊急速報/, cmd);
  }
});

test("geocode upstream outage stops every --address command (Q-05 slice 41)", () => {
  // Success means: when the geocoding upstream itself is down,
  // every --address command stops at that first request with an
  // explicit http/network error -- distinct from not-found and
  // parse failures, with no coordinate invented and no
  // downstream lookup attempted.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const expectedUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const expectedRequests = [{ method: "GET", url: expectedUrl }];
  for (const [scenario, kind] of [["http-error", "http"], ["network-error", "network"]]) {
    for (const cmd of ["shelters", "hazard", "elevation", "seismic"]) {
      const label = `${cmd} (${scenario})`;
      const human = run([cmd, "--address", address], { scenario });
      assert.equal(human.status, 1, `${label}: ${human.stderr}`);
      assert.deepEqual(human.requests, expectedRequests, label);
      assert.match(human.stderr, new RegExp(`エラー \\(${kind}\\)`), label);
      assert.doesNotMatch(human.stdout, /近くの避難場所|ハザード判定|標高:|地震ハザード/, label);

      const json = run([cmd, "--address", address, "--json"], { scenario });
      assert.equal(json.status, 1, `${label}: ${json.stdout}`);
      assert.deepEqual(json.requests, expectedRequests, label);
      const out = parseJsonRun(json);
      assert.equal(out.ok, false, label);
      assert.equal(Object.hasOwn(out, "data"), false, label);
      assert.equal(out.error.kind, kind, label);
      assert.match(out.source.name, /CSISシンプルジオコーディング実験を利用/, label);
      assert.match(out.disclaimer, /公式の緊急速報/, label);
    }
  }
});

test("downstream outage after successful geocode stays a downstream error (Q-05 slice 43)", () => {
  // Success means: when geocoding succeeds but the downstream
  // lookup (elevation / seismic / hazard tiles) is down, the
  // command fails as that downstream error -- never as a
  // geocoding failure, never as empty/no-data, and the
  // successful geocode Result stays attached separately in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const cases = [
    { cmd: "elevation", source: /国土地理院（標高API・試験公開）/, httpKind: "http" },
    { cmd: "seismic", source: /防災科学技術研究所 J-SHIS/, httpKind: "http" },
    // Hazard aggregates per-layer failures into one network error.
    { cmd: "hazard", source: /ハザードマップポータルサイト/, httpKind: "network" },
  ];
  for (const [scenario, outage] of [
    ["lookup-outage-http", "http"],
    ["lookup-outage-network", "network"],
  ]) {
    for (const c of cases) {
      const kind = outage === "http" ? c.httpKind : "network";
      const label = `${c.cmd} (${scenario})`;
      const expectedRequests = [geocodeUrl, ...downstreamOutageUrls[c.cmd]]
        .map((url) => ({ method: "GET", url }));
      const human = run([c.cmd, "--address", address], { scenario });
      assert.equal(human.status, 1, `${label}: ${human.stderr}`);
      assert.deepEqual(human.requests, expectedRequests, label);
      assert.match(human.stderr, new RegExp(`エラー \\(${kind}\\)`), label);
      assert.match(human.stderr, c.source, label);
      assert.doesNotMatch(human.stdout, /ハザード判定|標高:|地震ハザード|着色なし/, label);

      const json = run([c.cmd, "--address", address, "--json"], { scenario });
      assert.equal(json.status, 1, `${label}: ${json.stdout}`);
      assert.deepEqual(json.requests, expectedRequests, label);
      const out = parseJsonRun(json);
      assert.equal(out.ok, false, label);
      assert.equal(Object.hasOwn(out, "data"), false, label);
      assert.equal(out.error.kind, kind, label);
      assert.match(out.source.name, c.source, label);
      assert.equal(out.geocode.ok, true, label);
      assert.equal(out.geocode.data.selection.candidate.lat, downstreamOutagePoint.lat, label);
      assert.equal(out.geocode.data.selection.candidate.lon, downstreamOutagePoint.lon, label);
      assert.match(out.disclaimer, /公式の緊急速報/, label);
    }
  }
});

test("downstream no-data after successful geocode stays explicit unknown (Q-05 slice 45)", () => {
  // Success means: official no-data downstream (elevation
  // "-----", J-SHIS NOT_FOUND) after a successful geocode is an
  // explicit not-found / unknown -- never 0m or 0%, never an
  // outage or parse error -- with the geocode Result kept
  // separately in JSON.
  const cases = [
    {
      cmd: "elevation", source: /国土地理院（標高API・試験公開）/,
      human: /標高は不明であり、0mではありません/, zero: /標高: 0/,
    },
    {
      cmd: "seismic", source: /防災科学技術研究所 J-SHIS/,
      human: /確率は不明であり、0%ではありません/, zero: /となる確率: 0%/,
    },
  ];
  for (const c of cases) {
    const human = run([c.cmd, "--address", "試験用住所"], {
      scenario: "lookup-no-data",
    });
    assert.equal(human.status, 1, `${c.cmd}: ${human.stderr}`);
    assert.equal(human.requests.length, 2, c.cmd);
    assert.match(human.requests[0].url, /geocode\.csis\.u-tokyo\.ac\.jp/, c.cmd);
    assert.doesNotMatch(human.stderr, /エラー \((?:http|network|parse)\)/, c.cmd);
    assert.match(human.stderr, c.human, c.cmd);
    assert.match(human.stderr, c.source, c.cmd);
    assert.doesNotMatch(human.stdout + human.stderr, c.zero, c.cmd);
    assert.doesNotMatch(human.stderr, /\(30, 145\)/, c.cmd);

    const json = run([c.cmd, "--address", "試験用住所", "--json"], {
      scenario: "lookup-no-data",
    });
    assert.equal(json.status, 1, `${c.cmd}: ${json.stdout}`);
    assert.equal(json.requests.length, 2, c.cmd);
    const out = parseJsonRun(json);
    assert.equal(out.ok, false, c.cmd);
    assert.equal(Object.hasOwn(out, "data"), false, c.cmd);
    assert.equal(out.error.kind, "not-found", c.cmd);
    assert.match(out.source.name, c.source, c.cmd);
    assert.equal(out.geocode.ok, true, c.cmd);
    assert.equal(out.geocode.data.selection.candidate.lat, 30, c.cmd);
    assert.equal(out.geocode.data.selection.candidate.lon, 145, c.cmd);
    assert.match(out.disclaimer, /公式の緊急速報/, c.cmd);
  }
});

test("truncated downstream body after geocode is a parse error (Q-05 slice 47)", () => {
  // Success means: a downstream body cut off after a
  // complete-looking value is an explicit parse failure --
  // the partial value is never adopted, and the successful
  // geocode Result stays attached separately in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const cases = [
    { cmd: "elevation", source: /国土地理院（標高API・試験公開）/, partial: /3\.6\s*m/ },
    { cmd: "seismic", source: /防災科学技術研究所 J-SHIS/, partial: /となる確率: 90%/ },
  ];
  for (const c of cases) {
    const human = run([c.cmd, "--address", address], {
      scenario: "lookup-truncated",
    });
    assert.equal(human.status, 1, `${c.cmd}: ${human.stderr}`);
    assert.equal(human.requests.length, 2, c.cmd);
    assert.match(human.requests[0].url, /geocode\.csis\.u-tokyo\.ac\.jp/, c.cmd);
    const message = c.cmd === "seismic"
      ? "failed to parse J-SHIS meshinfo JSON" : "failed to parse GSI elevation JSON";
    assert.equal(human.stderr.split("\n")[0], `エラー (parse): ${message}`, c.cmd);
    assert.match(human.stderr, c.source, c.cmd);
    assert.doesNotMatch(human.stdout + human.stderr, c.partial, c.cmd);

    const json = run([c.cmd, "--address", address, "--json"], {
      scenario: "lookup-truncated",
    });
    assert.equal(json.status, 1, `${c.cmd}: ${json.stdout}`);
    assert.equal(json.requests.length, 2, c.cmd);
    const out = parseJsonRun(json);
    assert.equal(out.ok, false, c.cmd);
    assert.equal(Object.hasOwn(out, "data"), false, c.cmd);
    assert.equal(out.error.kind, "parse", c.cmd);
    assert.equal(out.error.message, message, c.cmd);
    assert.match(out.source.name, c.source, c.cmd);
    assert.equal(out.geocode.ok, true, c.cmd);
    assert.equal(out.geocode.data.selection.candidate.lat, 35.4657, c.cmd);
    assert.equal(out.geocode.data.selection.candidate.lon, 139.6223, c.cmd);
    assert.match(out.disclaimer, /公式の緊急速報/, c.cmd);
  }
  const repaired = run(["seismic", "--address", address, "--json"], { scenario: "lookup-truncated-repaired" });
  assert.equal(repaired.status, 0, repaired.stderr);
  const repairedOut = parseJsonRun(repaired);
  assert.equal(repairedOut.ok, true);
  assert.deepEqual(repairedOut.data.probabilities.map(({ percent }) => percent), [90, 80, 50, 10]);
});

test("truncated hazard tile after geocode stays partial-unknown (Q-05 slice 49)", () => {
  // Success means: a flood tile cut off after a complete-looking
  // start is that layer's explicit unknown (error), never colored
  // or not-colored, while judged layers stay judged and the
  // successful geocode Result stays attached separately in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(["hazard", "--address", address], {
    scenario: "hazard-tile-truncated",
  });
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.requests, expectedRequests);
  assert.match(
    human.stdout,
    /一部レイヤーは判定できませんでした（不明であり、安全を意味しません）: 洪水浸水想定区域（想定最大規模）、高潮浸水想定区域/,
  );
  assert.match(human.stdout, /洪水浸水想定区域（想定最大規模）: 取得エラー（不明・安全を意味しません）/);
  assert.doesNotMatch(human.stdout, /洪水浸水想定区域（想定最大規模）: 着色/);
  assert.match(human.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.match(human.stdout, /出典: ハザードマップポータルサイト/);

  const json = run(["hazard", "--address", address, "--json"], {
    scenario: "hazard-tile-truncated",
  });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, expectedRequests);
  const out = parseJsonRun(json);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "PNG has no IEND chunk (truncated?)");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.equal(out.geocode.data.selection.candidate.lon, 139.6223);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same address with the tile repaired
  // (complete PNG) judges flood colored again -- only the truncation
  // broke the success condition above.
  const repaired = run(["hazard", "--address", address, "--json"], { scenario: "hazard-tiles-complete" });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.equal(
    repairedOut.data.layers.find((l) => l.layer === "flood-l2").status,
    "colored",
  );
});

test("every requested hazard tile truncated fails closed after geocode (Q-05 slice 51)", () => {
  // Success means: when every requested layer's tile is truncated,
  // the command is an explicit failure -- not a partial-unknown
  // success and never an all-clear -- while the successful geocode
  // Result stays attached separately in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const args = ["hazard", "--address", address, "--layers", "flood-l2,tsunami"];
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard.slice(0, 2)]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(args, { scenario: "hazard-tiles-truncated" });
  assert.equal(human.status, 1, human.stdout);
  assert.deepEqual(human.requests, expectedRequests);
  assert.match(human.stderr, /エラー \(network\): all hazard layers failed/);
  assert.match(human.stderr, /flood-l2: PNG has no IEND chunk \(truncated\?\); tsunami: PNG has no IEND chunk \(truncated\?\)/);
  assert.doesNotMatch(human.stdout, /着色あり|着色なし/);
  assert.match(human.stderr, /出典: ハザードマップポータルサイト/);

  const json = run([...args, "--json"], { scenario: "hazard-tiles-truncated" });
  assert.equal(json.status, 1, json.stdout);
  assert.deepEqual(json.requests, expectedRequests);
  const out = parseJsonRun(json);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: PNG has no IEND chunk (truncated?); tsunami: PNG has no IEND chunk (truncated?)");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same requested layers with complete
  // tiles succeed and judge both -- only the truncation failed it.
  const repaired = run([...args, "--json"], { scenario: "hazard-tiles-complete" });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repairedOut.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repairedOut.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
});

test("CRC-corrupted hazard tile after geocode stays partial-unknown (Q-05 slice 53)", () => {
  // Success means: a flood tile with intact length and IEND but a
  // flipped IDAT byte is that layer's explicit unknown (error),
  // never colored or not-colored, while judged layers stay judged
  // and the successful geocode Result stays attached in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(["hazard", "--address", address], {
    scenario: "hazard-tile-corrupt",
  });
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.requests, expectedRequests);
  assert.match(
    human.stdout,
    /一部レイヤーは判定できませんでした（不明であり、安全を意味しません）: 洪水浸水想定区域（想定最大規模）、高潮浸水想定区域/,
  );
  assert.match(human.stdout, /洪水浸水想定区域（想定最大規模）: 取得エラー（不明・安全を意味しません）/);
  assert.doesNotMatch(human.stdout, /洪水浸水想定区域（想定最大規模）: 着色/);
  assert.match(human.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.match(human.stdout, /出典: ハザードマップポータルサイト/);

  const json = run(["hazard", "--address", address, "--json"], {
    scenario: "hazard-tile-corrupt",
  });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, expectedRequests);
  const out = parseJsonRun(json);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "PNG chunk IDAT CRC mismatch");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.equal(out.geocode.data.selection.candidate.lon, 139.6223);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same address with the intact tile
  // judges flood colored again -- only the flipped byte broke it.
  const repaired = run(["hazard", "--address", address, "--json"], { scenario: "hazard-tiles-complete" });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.equal(
    repairedOut.data.layers.find((l) => l.layer === "flood-l2").status,
    "colored",
  );
});

test("every requested hazard tile CRC-corrupted fails closed after geocode (Q-05 slice 55)", () => {
  // Success means: when every requested layer's tile is complete in
  // length but CRC-corrupted, the command is an explicit failure --
  // not a partial-unknown success and never an all-clear -- while
  // the successful geocode Result stays attached separately in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const args = ["hazard", "--address", address, "--layers", "flood-l2,tsunami"];
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard.slice(0, 2)]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(args, { scenario: "hazard-tiles-corrupt" });
  assert.equal(human.status, 1, human.stdout);
  assert.deepEqual(human.requests, expectedRequests);
  assert.match(human.stderr, /エラー \(network\): all hazard layers failed/);
  assert.match(human.stderr, /flood-l2: PNG chunk IDAT CRC mismatch; tsunami: PNG chunk IDAT CRC mismatch/);
  assert.doesNotMatch(human.stdout, /着色あり|着色なし/);
  assert.match(human.stderr, /出典: ハザードマップポータルサイト/);

  const json = run([...args, "--json"], { scenario: "hazard-tiles-corrupt" });
  assert.equal(json.status, 1, json.stdout);
  assert.deepEqual(json.requests, expectedRequests);
  const out = parseJsonRun(json);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: PNG chunk IDAT CRC mismatch; tsunami: PNG chunk IDAT CRC mismatch");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same requested layers with intact
  // tiles succeed and judge both -- only the corruption failed it.
  const repaired = run([...args, "--json"], { scenario: "hazard-tiles-complete" });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repairedOut.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repairedOut.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
});

test("HTML error page hazard tile after geocode stays partial-unknown (Q-05 slice 57)", () => {
  // Success means: a flood tile served as HTTP 200 with an HTML
  // error-page body is that layer's explicit unknown (error),
  // never colored or not-colored, while judged layers stay judged
  // and the successful geocode Result stays attached in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(["hazard", "--address", address], {
    scenario: "hazard-tile-html", inspectTiles: true,
  });
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["html", 256]);
  assert.match(
    human.stdout,
    /一部レイヤーは判定できませんでした（不明であり、安全を意味しません）: 洪水浸水想定区域（想定最大規模）、高潮浸水想定区域/,
  );
  assert.match(human.stdout, /洪水浸水想定区域（想定最大規模）: 取得エラー（不明・安全を意味しません）/);
  assert.doesNotMatch(human.stdout, /洪水浸水想定区域（想定最大規模）: 着色/);
  assert.match(human.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.match(human.stdout, /出典: ハザードマップポータルサイト/);

  const json = run(["hazard", "--address", address, "--json"], {
    scenario: "hazard-tile-html", inspectTiles: true,
  });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["html", 256]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "not a PNG (bad signature)");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.equal(out.geocode.data.selection.candidate.lon, 139.6223);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same address with the real PNG tile
  // judges flood colored again -- only the HTML body broke it.
  const repaired = run(["hazard", "--address", address, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, [256, 256]);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.equal(
    repairedOut.data.layers.find((l) => l.layer === "flood-l2").status,
    "colored",
  );
});

test("every requested hazard tile an HTML error page fails closed after geocode (Q-05 slice 59)", () => {
  // Success means: when every requested layer's tile is an HTTP 200
  // HTML error page, the command is an explicit failure -- not a
  // partial-unknown success and never an all-clear -- while the
  // successful geocode Result stays attached separately in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const args = ["hazard", "--address", address, "--layers", "flood-l2,tsunami"];
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard.slice(0, 2)]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(args, { scenario: "hazard-tiles-html", inspectTiles: true });
  assert.equal(human.status, 1, human.stdout);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["html", "html"]);
  assert.match(human.stderr, /エラー \(network\): all hazard layers failed/);
  assert.match(human.stderr, /flood-l2: not a PNG \(bad signature\); tsunami: not a PNG \(bad signature\)/);
  assert.doesNotMatch(human.stdout, /着色あり|着色なし/);
  assert.match(human.stderr, /出典: ハザードマップポータルサイト/);

  const json = run([...args, "--json"], { scenario: "hazard-tiles-html", inspectTiles: true });
  assert.equal(json.status, 1, json.stdout);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["html", "html"]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: not a PNG (bad signature); tsunami: not a PNG (bad signature)");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same requested layers with real PNG
  // tiles succeed and judge both -- only the HTML bodies failed it.
  const repaired = run([...args, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, [256, 256]);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repairedOut.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repairedOut.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
});

test("empty-body hazard tile after geocode stays partial-unknown (Q-05 slice 61)", () => {
  // Success means: a flood tile served as HTTP 200 with an empty
  // (zero-byte) body is that layer's explicit unknown (error),
  // never colored or not-colored, while judged layers stay judged
  // and the successful geocode Result stays attached in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(["hazard", "--address", address], {
    scenario: "hazard-tile-empty", inspectTiles: true,
  });
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["empty", 256]);
  assert.match(
    human.stdout,
    /一部レイヤーは判定できませんでした（不明であり、安全を意味しません）: 洪水浸水想定区域（想定最大規模）、高潮浸水想定区域/,
  );
  assert.match(human.stdout, /洪水浸水想定区域（想定最大規模）: 取得エラー（不明・安全を意味しません）/);
  assert.doesNotMatch(human.stdout, /洪水浸水想定区域（想定最大規模）: 着色/);
  assert.match(human.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.match(human.stdout, /出典: ハザードマップポータルサイト/);

  const json = run(["hazard", "--address", address, "--json"], {
    scenario: "hazard-tile-empty", inspectTiles: true,
  });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["empty", 256]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "not a PNG (bad signature)");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.equal(out.geocode.data.selection.candidate.lon, 139.6223);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same address with the real PNG tile
  // judges flood colored again -- only the empty body broke it.
  const repaired = run(["hazard", "--address", address, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, [256, 256]);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.equal(
    repairedOut.data.layers.find((l) => l.layer === "flood-l2").status,
    "colored",
  );
});

test("every requested hazard tile an empty body fails closed after geocode (Q-05 slice 63)", () => {
  // Success means: when every requested layer's tile is an HTTP 200
  // empty (zero-byte) body, the command is an explicit failure -- not a
  // partial-unknown success and never an all-clear -- while the
  // successful geocode Result stays attached separately in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const args = ["hazard", "--address", address, "--layers", "flood-l2,tsunami"];
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard.slice(0, 2)]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(args, { scenario: "hazard-tiles-empty", inspectTiles: true });
  assert.equal(human.status, 1, human.stdout);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["empty", "empty"]);
  assert.match(human.stderr, /エラー \(network\): all hazard layers failed/);
  assert.match(human.stderr, /flood-l2: not a PNG \(bad signature\); tsunami: not a PNG \(bad signature\)/);
  assert.doesNotMatch(human.stdout, /着色あり|着色なし/);
  assert.match(human.stderr, /出典: ハザードマップポータルサイト/);

  const json = run([...args, "--json"], { scenario: "hazard-tiles-empty", inspectTiles: true });
  assert.equal(json.status, 1, json.stdout);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["empty", "empty"]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: not a PNG (bad signature); tsunami: not a PNG (bad signature)");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same requested layers with real PNG
  // tiles succeed and judge both -- only the empty bodies failed it.
  const repaired = run([...args, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, [256, 256]);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repairedOut.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repairedOut.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
});

test("oversize hazard tile after geocode stays partial-unknown (Q-05 slice 65)", () => {
  // Success means: a flood tile served as a valid but 512x512 PNG
  // (the portal contract is 256x256) is that layer's explicit unknown (error),
  // never colored or not-colored, while judged layers stay judged
  // and the successful geocode Result stays attached in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(["hazard", "--address", address], {
    scenario: "hazard-tile-oversize", inspectTiles: true,
  });
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, [512, 256]);
  assert.match(
    human.stdout,
    /一部レイヤーは判定できませんでした（不明であり、安全を意味しません）: 洪水浸水想定区域（想定最大規模）、高潮浸水想定区域/,
  );
  assert.match(human.stdout, /洪水浸水想定区域（想定最大規模）: 取得エラー（不明・安全を意味しません）/);
  assert.doesNotMatch(human.stdout, /洪水浸水想定区域（想定最大規模）: 着色/);
  assert.match(human.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.match(human.stdout, /出典: ハザードマップポータルサイト/);

  const json = run(["hazard", "--address", address, "--json"], {
    scenario: "hazard-tile-oversize", inspectTiles: true,
  });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, [512, 256]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "unexpected hazard tile dimensions 512x512 (expected 256x256); refusing to read a pixel at 256-based coordinates");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.equal(out.geocode.data.selection.candidate.lon, 139.6223);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same address with the real PNG tile
  // judges flood colored again -- only the oversize dimensions broke it.
  const repaired = run(["hazard", "--address", address, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, [256, 256]);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.equal(
    repairedOut.data.layers.find((l) => l.layer === "flood-l2").status,
    "colored",
  );
});

test("every requested hazard tile oversize fails closed after geocode (Q-05 slice 67)", () => {
  // Success means: when every requested layer's tile is a valid
  // but 512x512 PNG (the portal contract is 256x256), the command is an explicit failure -- not a
  // partial-unknown success and never an all-clear -- while the
  // successful geocode Result stays attached separately in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const args = ["hazard", "--address", address, "--layers", "flood-l2,tsunami"];
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard.slice(0, 2)]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(args, { scenario: "hazard-tiles-oversize", inspectTiles: true });
  assert.equal(human.status, 1, human.stdout);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, [512, 512]);
  assert.match(human.stderr, /エラー \(network\): all hazard layers failed/);
  assert.match(human.stderr, /flood-l2: unexpected hazard tile dimensions 512x512/);
  assert.match(human.stderr, /tsunami: unexpected hazard tile dimensions 512x512/);
  assert.doesNotMatch(human.stdout, /着色あり|着色なし/);
  assert.match(human.stderr, /出典: ハザードマップポータルサイト/);

  const json = run([...args, "--json"], { scenario: "hazard-tiles-oversize", inspectTiles: true });
  assert.equal(json.status, 1, json.stdout);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, [512, 512]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: unexpected hazard tile dimensions 512x512 (expected 256x256); refusing to read a pixel at 256-based coordinates; tsunami: unexpected hazard tile dimensions 512x512 (expected 256x256); refusing to read a pixel at 256-based coordinates");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same requested layers with real PNG
  // tiles succeed and judge both -- only the oversize dimensions failed it.
  const repaired = run([...args, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, [256, 256]);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repairedOut.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repairedOut.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
});

test("interlaced hazard tile after geocode stays partial-unknown (Q-05 slice 69)", () => {
  // Success means: a flood tile served as a valid 256x256 but
  // interlaced (Adam7) PNG is that layer's explicit unknown (error),
  // never misread as non-interlaced scanlines sampling the wrong
  // pixel, while judged layers stay judged and the successful
  // geocode Result stays attached in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(["hazard", "--address", address], {
    scenario: "hazard-tile-interlaced", inspectTiles: true,
  });
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["interlaced", 256]);
  assert.match(
    human.stdout,
    /一部レイヤーは判定できませんでした（不明であり、安全を意味しません）: 洪水浸水想定区域（想定最大規模）、高潮浸水想定区域/,
  );
  assert.match(human.stdout, /洪水浸水想定区域（想定最大規模）: 取得エラー（不明・安全を意味しません）/);
  assert.doesNotMatch(human.stdout, /洪水浸水想定区域（想定最大規模）: 着色/);
  assert.match(human.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.match(human.stdout, /出典: ハザードマップポータルサイト/);

  const json = run(["hazard", "--address", address, "--json"], {
    scenario: "hazard-tile-interlaced", inspectTiles: true,
  });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["interlaced", 256]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "unsupported PNG encoding: bitDepth=8 interlace=1 compression=0 filter=0");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.equal(out.geocode.data.selection.candidate.lon, 139.6223);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same address with the real
  // non-interlaced PNG tile judges flood colored again -- only the
  // interlace method broke it.
  const repaired = run(["hazard", "--address", address, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, [256, 256]);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.equal(
    repairedOut.data.layers.find((l) => l.layer === "flood-l2").status,
    "colored",
  );
});

test("unknown-critical-chunk hazard tile after geocode stays partial-unknown (Q-05 slice 83)", () => {
  // Success means: a flood tile carrying an unknown critical PNG
  // chunk is that layer's explicit unknown (error), never read as
  // its unchanged pixel bytes, while judged layers stay judged and
  // the successful geocode Result stays attached in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(["hazard", "--address", address], {
    scenario: "hazard-tile-unknown-critical", inspectTiles: true,
  });
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["unknown-critical", 256]);
  assert.match(
    human.stdout,
    /一部レイヤーは判定できませんでした（不明であり、安全を意味しません）: 洪水浸水想定区域（想定最大規模）、高潮浸水想定区域/,
  );
  assert.match(human.stdout, /洪水浸水想定区域（想定最大規模）: 取得エラー（不明・安全を意味しません）/);
  assert.doesNotMatch(human.stdout, /洪水浸水想定区域（想定最大規模）: 着色/);
  assert.match(human.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.match(human.stdout, /出典: ハザードマップポータルサイト/);

  const json = run(["hazard", "--address", address, "--json"], {
    scenario: "hazard-tile-unknown-critical", inspectTiles: true,
  });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["unknown-critical", 256]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "unknown PNG critical chunk: VpAB");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.equal(out.geocode.data.selection.candidate.lon, 139.6223);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same address with the intact PNG
  // tile judges flood colored again -- only the unknown critical
  // chunk broke it.
  const repaired = run(["hazard", "--address", address, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, [256, 256]);
  assertPrivateChunkSuccess(parseJsonRun(repaired), false);
  const ancillary = run(["hazard", "--address", address, "--json"], {
    scenario: "hazard-tile-unknown-ancillary", inspectTiles: true,
  });
  assert.equal(ancillary.status, 0, ancillary.stderr);
  assert.deepEqual(ancillary.requests, expectedRequests);
  assertHazardTileReceipts(ancillary.tileResponses, ["unknown-ancillary", 256]);
  const ancillaryOut = parseJsonRun(ancillary);
  assertPrivateChunkSuccess(ancillaryOut, false);
  assert.equal(ancillaryOut.geocode.ok, true);
  assert.deepEqual(ancillaryOut.geocode.data.selection.candidate, out.geocode.data.selection.candidate);
  assertPrivateChunkControls(repaired.tileResponses,
    human.tileResponses, json.tileResponses, ancillary.tileResponses);
});

test("bad-plte hazard tile after geocode stays partial-unknown (Q-05 slice 88)", () => {
  // Success means: a flood tile carrying a malformed PLTE chunk is
  // that layer's explicit unknown (error), never read as its
  // unchanged pixel bytes, while judged layers stay judged and the
  // successful geocode Result stays attached in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(["hazard", "--address", address], {
    scenario: "hazard-tile-bad-plte", inspectTiles: true,
  });
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["bad-plte", 256]);
  assert.match(
    human.stdout,
    /一部レイヤーは判定できませんでした（不明であり、安全を意味しません）: 洪水浸水想定区域（想定最大規模）、高潮浸水想定区域/,
  );
  assert.match(human.stdout, /洪水浸水想定区域（想定最大規模）: 取得エラー（不明・安全を意味しません）/);
  assert.doesNotMatch(human.stdout, /洪水浸水想定区域（想定最大規模）: 着色/);
  assert.match(human.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.match(human.stdout, /出典: ハザードマップポータルサイト/);

  const json = run(["hazard", "--address", address, "--json"], {
    scenario: "hazard-tile-bad-plte", inspectTiles: true,
  });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["bad-plte", 256]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "invalid PNG PLTE length: 4");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.equal(out.geocode.data.selection.candidate.lon, 139.6223);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same address with the intact PNG
  // tile judges flood colored again -- only the malformed PLTE
  // chunk broke it, and the received bytes differ only by that chunk.
  const repaired = run(["hazard", "--address", address, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, [256, 256]);
  assertPrivateChunkSuccess(parseJsonRun(repaired), false);
  assertBadPlteControls(repaired.tileResponses,
    human.tileResponses, json.tileResponses);
});

test("bad-filter hazard tile after geocode stays partial-unknown (Q-05 slice 93)", () => {
  // Success means: a flood tile whose final scanline carries an
  // undefined filter byte (5) is that layer's explicit unknown
  // (error), never judged from its intact earlier rows, while judged
  // layers stay judged and the successful geocode Result stays
  // attached in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(["hazard", "--address", address], {
    scenario: "hazard-tile-bad-filter", inspectTiles: true,
  });
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["bad-filter", 256]);
  assert.match(
    human.stdout,
    /一部レイヤーは判定できませんでした（不明であり、安全を意味しません）: 洪水浸水想定区域（想定最大規模）、高潮浸水想定区域/,
  );
  assert.match(human.stdout, /洪水浸水想定区域（想定最大規模）: 取得エラー（不明・安全を意味しません）/);
  assert.doesNotMatch(human.stdout, /洪水浸水想定区域（想定最大規模）: 着色/);
  assert.match(human.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.match(human.stdout, /出典: ハザードマップポータルサイト/);

  const json = run(["hazard", "--address", address, "--json"], {
    scenario: "hazard-tile-bad-filter", inspectTiles: true,
  });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["bad-filter", 256]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "unsupported PNG scanline filter: 5");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.equal(out.geocode.data.selection.candidate.lon, 139.6223);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same address with the intact PNG
  // tile judges flood colored again -- only the undefined final
  // filter byte broke it, and the inflated bytes differ only there.
  const repaired = run(["hazard", "--address", address, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, [256, 256]);
  assertPrivateChunkSuccess(parseJsonRun(repaired), false);
  assertBadFilterControls(repaired.tileResponses,
    human.tileResponses, json.tileResponses);
});

test("every requested hazard tile bad-plte fails closed after geocode (Q-05 slice 90)", () => {
  // Success means: when every requested layer's tile carries a
  // malformed PLTE chunk, the command is an explicit failure -- not
  // a partial-unknown success and never an all-clear -- while the
  // successful geocode Result stays attached separately in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const args = ["hazard", "--address", address, "--layers", "flood-l2,tsunami"];
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard.slice(0, 2)]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(args, { scenario: "hazard-tiles-bad-plte", inspectTiles: true });
  assert.equal(human.status, 1, human.stdout);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["bad-plte", "bad-plte"]);
  assert.match(human.stderr, /エラー \(network\): all hazard layers failed/);
  assert.match(human.stderr, /flood-l2: invalid PNG PLTE length: 4/);
  assert.match(human.stderr, /tsunami: invalid PNG PLTE length: 4/);
  assert.doesNotMatch(human.stdout, /着色あり|着色なし/);
  assert.match(human.stderr, /出典: ハザードマップポータルサイト/);

  const json = run([...args, "--json"], { scenario: "hazard-tiles-bad-plte", inspectTiles: true });
  assert.equal(json.status, 1, json.stdout);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["bad-plte", "bad-plte"]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: invalid PNG PLTE length: 4; tsunami: invalid PNG PLTE length: 4");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same requested layers with intact
  // PNG tiles succeed and judge both -- only the malformed PLTE
  // chunks failed it, and the received bytes differ only by them.
  const repaired = run([...args, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, [256, 256]);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repairedOut.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repairedOut.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
  assertBadPlteControls(repaired.tileResponses,
    human.tileResponses, json.tileResponses);
});

test("every requested hazard tile bad-filter fails closed after geocode (Q-05 slice 95)", () => {
  // Success means: when every requested layer's tile carries an
  // undefined final scanline filter byte (5), the command is an
  // explicit failure -- not a partial-unknown success and never an
  // all-clear -- while the successful geocode Result stays attached
  // separately in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const args = ["hazard", "--address", address, "--layers", "flood-l2,tsunami"];
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard.slice(0, 2)]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(args, { scenario: "hazard-tiles-bad-filter", inspectTiles: true });
  assert.equal(human.status, 1, human.stdout);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["bad-filter", "bad-filter"]);
  assert.match(human.stderr, /エラー \(network\): all hazard layers failed/);
  assert.match(human.stderr, /flood-l2: unsupported PNG scanline filter: 5/);
  assert.match(human.stderr, /tsunami: unsupported PNG scanline filter: 5/);
  assert.doesNotMatch(human.stdout, /着色あり|着色なし/);
  assert.match(human.stderr, /出典: ハザードマップポータルサイト/);

  const json = run([...args, "--json"], { scenario: "hazard-tiles-bad-filter", inspectTiles: true });
  assert.equal(json.status, 1, json.stdout);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["bad-filter", "bad-filter"]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: unsupported PNG scanline filter: 5; tsunami: unsupported PNG scanline filter: 5");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same requested layers with intact
  // PNG tiles succeed and judge both -- only the undefined final
  // filter bytes failed it, and the inflated bytes differ only there.
  const repaired = run([...args, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, [256, 256]);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repairedOut.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repairedOut.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
  assertBadFilterControls(repaired.tileResponses,
    human.tileResponses, json.tileResponses);
});

test("every requested hazard tile interlaced fails closed after geocode (Q-05 slice 71)", () => {
  // Success means: when every requested layer's tile is a valid
  // 256x256 but interlaced (Adam7) PNG, the command is an explicit
  // failure -- not a partial-unknown success and never an all-clear
  // -- while the successful geocode Result stays attached
  // separately in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const args = ["hazard", "--address", address, "--layers", "flood-l2,tsunami"];
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard.slice(0, 2)]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(args, { scenario: "hazard-tiles-interlaced", inspectTiles: true });
  assert.equal(human.status, 1, human.stdout);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["interlaced", "interlaced"]);
  assert.match(human.stderr, /エラー \(network\): all hazard layers failed/);
  assert.match(human.stderr, /flood-l2: unsupported PNG encoding: bitDepth=8 interlace=1/);
  assert.match(human.stderr, /tsunami: unsupported PNG encoding: bitDepth=8 interlace=1/);
  assert.doesNotMatch(human.stdout, /着色あり|着色なし/);
  assert.match(human.stderr, /出典: ハザードマップポータルサイト/);

  const json = run([...args, "--json"], { scenario: "hazard-tiles-interlaced", inspectTiles: true });
  assert.equal(json.status, 1, json.stdout);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["interlaced", "interlaced"]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: unsupported PNG encoding: bitDepth=8 interlace=1 compression=0 filter=0; tsunami: unsupported PNG encoding: bitDepth=8 interlace=1 compression=0 filter=0");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same requested layers with real
  // non-interlaced PNG tiles succeed and judge both -- only the
  // interlace method failed it.
  const repaired = run([...args, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, [256, 256]);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repairedOut.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repairedOut.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
});

test("every requested hazard tile unknown-critical-chunk fails closed after geocode (Q-05 slice 85)", () => {
  // Success means: when every requested layer's tile carries an
  // unknown critical PNG chunk, the command is an explicit failure
  // -- not a partial-unknown success and never an all-clear --
  // while the successful geocode Result stays attached separately
  // in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const args = ["hazard", "--address", address, "--layers", "flood-l2,tsunami"];
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard.slice(0, 2)]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(args, { scenario: "hazard-tiles-unknown-critical", inspectTiles: true });
  assert.equal(human.status, 1, human.stdout);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["unknown-critical", "unknown-critical"]);
  assert.match(human.stderr, /エラー \(network\): all hazard layers failed/);
  assert.match(human.stderr, /flood-l2: unknown PNG critical chunk: VpAB/);
  assert.match(human.stderr, /tsunami: unknown PNG critical chunk: VpAB/);
  assert.doesNotMatch(human.stdout, /着色あり|着色なし/);
  assert.match(human.stderr, /出典: ハザードマップポータルサイト/);

  const json = run([...args, "--json"], { scenario: "hazard-tiles-unknown-critical", inspectTiles: true });
  assert.equal(json.status, 1, json.stdout);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["unknown-critical", "unknown-critical"]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: unknown PNG critical chunk: VpAB; tsunami: unknown PNG critical chunk: VpAB");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same requested layers with intact
  // PNG tiles succeed and judge both -- only the unknown critical
  // chunk failed it.
  const repaired = run([...args, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, [256, 256]);
  assertPrivateChunkSuccess(parseJsonRun(repaired), true);
  const ancillary = run([...args, "--json"], {
    scenario: "hazard-tiles-unknown-ancillary", inspectTiles: true,
  });
  assert.equal(ancillary.status, 0, ancillary.stderr);
  assert.deepEqual(ancillary.requests, expectedRequests);
  assertHazardTileReceipts(ancillary.tileResponses, ["unknown-ancillary", "unknown-ancillary"]);
  const ancillaryOut = parseJsonRun(ancillary);
  assertPrivateChunkSuccess(ancillaryOut, true);
  assert.equal(ancillaryOut.geocode.ok, true);
  assert.deepEqual(ancillaryOut.geocode.data.selection.candidate, out.geocode.data.selection.candidate);
  assertPrivateChunkControls(repaired.tileResponses,
    human.tileResponses, json.tileResponses, ancillary.tileResponses);
});

test("palette hazard tile after geocode still judges colored (Q-05 slice 73)", () => {
  // Success means: a flood tile re-encoded as a palette PNG (color
  // type 3, PLTE + tRNS) carrying the same pixel judges exactly as
  // the RGBA tile does -- colored, with the same rgba -- while the
  // no-tile layer stays the only unknown and the successful geocode
  // Result stays attached in JSON. The official-exception side of
  // the tile contract: supported encodings must not fail closed.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(["hazard", "--address", address], {
    scenario: "hazard-tile-palette", inspectTiles: true,
  });
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["palette", 256]);
  assert.match(human.stdout, /洪水浸水想定区域（想定最大規模）: 着色あり/);
  assert.match(human.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.match(
    human.stdout,
    /一部レイヤーは判定できませんでした（不明であり、安全を意味しません）: 高潮浸水想定区域/,
  );
  assert.match(human.stdout, /出典: ハザードマップポータルサイト/);

  const json = run(["hazard", "--address", address, "--json"], {
    scenario: "hazard-tile-palette", inspectTiles: true,
  });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["palette", 256]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["storm-surge-l2"]);
  assert.deepEqual([...out.data.summary.judgedLayers].sort(), ["flood-l2", "tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "colored");
  assert.deepEqual(byLayer["flood-l2"].rgba, { r: 255, g: 0, b: 0, a: 200 });
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.equal(out.geocode.data.selection.candidate.lon, 139.6223);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Equivalence control: the RGBA tile with the same pixel judges
  // identically -- only the encoding differed above.
  const rgba = run(["hazard", "--address", address, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(rgba.status, 0, rgba.stderr);
  assert.deepEqual(rgba.requests, expectedRequests);
  assertHazardTileReceipts(rgba.tileResponses, [256, 256]);
  const rgbaOut = parseJsonRun(rgba);
  assert.deepEqual(rgbaOut.data.summary.unknownLayers, ["storm-surge-l2"]);
  const rgbaFlood = rgbaOut.data.layers.find((l) => l.layer === "flood-l2");
  assert.equal(rgbaFlood.status, "colored");
  assert.deepEqual(rgbaFlood.rgba, byLayer["flood-l2"].rgba);
});

test("every requested hazard tile palette still judges both after geocode (Q-05 slice 75)", () => {
  // Success means: when every requested layer's tile is a palette
  // PNG carrying the same pixel as the RGBA tile (flood colored,
  // tsunami fully transparent via tRNS alpha 0), both layers judge
  // exactly as with RGBA tiles -- no unknown layers, no failure --
  // and the successful geocode Result stays attached in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const args = ["hazard", "--address", address, "--layers", "flood-l2,tsunami"];
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard.slice(0, 2)]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(args, { scenario: "hazard-tiles-palette", inspectTiles: true });
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["palette", "palette"]);
  assert.match(human.stdout, /洪水浸水想定区域（想定最大規模）: 着色あり/);
  assert.match(human.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.doesNotMatch(human.stdout, /一部レイヤーは判定できませんでした/);
  assert.match(human.stdout, /出典: ハザードマップポータルサイト/);

  const json = run([...args, "--json"], { scenario: "hazard-tiles-palette", inspectTiles: true });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["palette", "palette"]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, false);
  assert.deepEqual(out.data.summary.unknownLayers, []);
  assert.deepEqual([...out.data.summary.judgedLayers].sort(), ["flood-l2", "tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "colored");
  assert.deepEqual(byLayer["flood-l2"].rgba, { r: 255, g: 0, b: 0, a: 200 });
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.deepEqual(byLayer.tsunami.rgba, { r: 0, g: 0, b: 0, a: 0 });
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Equivalence control: RGBA tiles with the same pixels judge
  // identically -- only the encoding differed above.
  const rgba = run([...args, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true });
  assert.equal(rgba.status, 0, rgba.stderr);
  assert.deepEqual(rgba.requests, expectedRequests);
  assertHazardTileReceipts(rgba.tileResponses, [256, 256]);
  const rgbaOut = parseJsonRun(rgba);
  assert.deepEqual(rgbaOut.data.summary.unknownLayers, []);
  assert.deepEqual(
    Object.fromEntries(rgbaOut.data.layers.map((l) => [l.layer, [l.status, l.rgba]])),
    Object.fromEntries(out.data.layers.map((l) => [l.layer, [l.status, l.rgba]])),
  );
});

for (const { scoped, modes, slice } of [
  { scoped: false, modes: ["low-match", "flood-high-match"], slice: 78 },
  { scoped: true, modes: ["low-match", "high-match", "high-mismatch"], slice: 80 },
]) {
  test(`synthetic tRNS keys distinguish judged and unknown after geocode (Q-05 slice ${slice})`, () => {
    const address = "神奈川県横浜市西区高島二丁目16番";
    const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
    const args = ["hazard", "--address", address,
      ...(scoped ? ["--layers", "flood-l2,tsunami"] : [])];
    const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard.slice(0, scoped ? 2 : 3)]
      .map((url) => ({ method: "GET", url, redirect: "error" }));
    let baseline;
    for (const mode of modes) {
      const scenario = "hazard-trns-" + mode;
      const receiptTypes = mode === "flood-high-match"
        ? ["trns-high-match", "trns-low-match"] : ["trns-" + mode, "trns-" + mode];
      const opaque = mode === "high-mismatch";
      const human = run(args, { scenario, inspectTiles: true });
      assert.equal(human.status, 0, human.stderr);
      assert.deepEqual(human.requests, expectedRequests);
      assertHazardTileReceipts(human.tileResponses, receiptTypes);
      const label = opaque ? "着色あり（公表レイヤー上の該当区域）" : "着色なし（安全を意味しません）";
      assert.ok(human.stdout.includes("洪水浸水想定区域（想定最大規模）: " + label), human.stdout);
      assert.ok(human.stdout.includes("津波浸水想定: " + label), human.stdout);
      assert.match(human.stdout, /出典: ハザードマップポータルサイト/);
      assert.doesNotMatch(human.stdout, /取得エラー/);
      if (scoped) {
        assert.doesNotMatch(human.stdout, /一部レイヤーは判定できませんでした/);
      } else {
        assert.match(human.stdout, /一部レイヤーは判定できませんでした（不明であり、安全を意味しません）: 高潮浸水想定区域/);
        assert.match(human.stdout, /高潮浸水想定区域: タイルなし（不明・安全を意味しません）/);
      }

      const json = run([...args, "--json"], { scenario, inspectTiles: true });
      assert.equal(json.status, 0, json.stderr);
      assert.deepEqual(json.requests, expectedRequests);
      assertHazardTileReceipts(json.tileResponses, receiptTypes);
      baseline ??= json.tileResponses;
      assertTrnsTileControls(baseline, human.tileResponses);
      assertTrnsTileControls(baseline, json.tileResponses);
      const out = parseJsonRun(json);
      assert.equal(out.ok, true);
      assert.equal(out.data.summary.partialUnknown, !scoped);
      assert.deepEqual(out.data.summary.unknownLayers, scoped ? [] : ["storm-surge-l2"]);
      assert.deepEqual(out.data.summary.judgedLayers, ["flood-l2", "tsunami"]);
      const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
      for (const layer of ["flood-l2", "tsunami"]) {
        assert.equal(byLayer[layer].status, opaque ? "colored" : "not-colored");
        assert.deepEqual(byLayer[layer].rgba, { r: 120, g: 90, b: 60, a: opaque ? 255 : 0 });
      }
      if (!scoped) {
        assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
        assert.equal(Object.hasOwn(byLayer["storm-surge-l2"], "rgba"), false);
      }
      assert.match(out.data.disclaimer, /安全を意味しません/);
      assert.match(out.source.name, /ハザードマップポータルサイト/);
      assert.equal(out.geocode.ok, true);
      assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
      assert.equal(out.geocode.data.selection.candidate.lon, 139.6223);
      assert.match(out.disclaimer, /公式の緊急速報/);
    }
  });
}

test("--json is rejected for watch and update-data", () => {
  for (const args of [["watch", "--json"], ["update-data", "--json"]]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(" "));
    const out = parseJsonRun(r);
    assert.equal(out.ok, false);
    assert.match(out.error.message, /使えないフラグです: --json/);
  }
});

// ------------------------------------------------------------------
// --quiet (short general disclaimer; source/timestamps never dropped)
// ------------------------------------------------------------------

// Phrases that only appear in the full GENERAL_DISCLAIMER.
const FULL_ONLY = /source\.name だけでは|避難所データは最新でない場合/;

test("--quiet shortens the general disclaimer but keeps source and time", () => {
  const shelters = run(["shelters", ...YOKOHAMA, "--limit", "2", "--quiet"]);
  assert.equal(shelters.status, 0, shelters.stderr);
  assert.match(shelters.stdout, /公式の緊急速報.*代替ではありません/);
  assert.match(shelters.stdout, /免責の全文は --quiet なしで表示/);
  assert.match(shelters.stdout, /出典: /);
  assert.match(shelters.stdout, /データ取得日: /);
  assert.doesNotMatch(shelters.stdout, FULL_ONLY);

  for (const args of [
    ["warnings", "--area", "神奈川", "--quiet"],
    ["quakes", "--limit", "2", "--quiet"],
    ["tsunami", "--quiet"],
    ["typhoon", "--quiet"],
  ]) {
    const r = run(args, { scenario: "ok" });
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stdout, /公式の緊急速報.*代替ではありません/, args.join(" "));
    assert.match(r.stdout, /出典: /, args.join(" "));
    assert.match(r.stdout, /取得時刻: /, args.join(" "));
    assert.doesNotMatch(r.stdout, FULL_ONLY, args.join(" "));
  }
});

test("--quiet error path keeps attempted source/time and short disclaimer", () => {
  const r = run(["quakes", "--quiet"], { scenario: "network-error" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /公式の緊急速報.*代替ではありません/);
  assert.match(r.stderr, /出典: /);
  assert.match(r.stderr, /取得試行時刻: /);
  assert.doesNotMatch(r.stderr, FULL_ONLY);
});

test("--quiet keeps domain and localized disclaimers in full", () => {
  const hazard = run(["hazard", ...YOKOHAMA, "--quiet"], { scenario: "ok" });
  assert.equal(hazard.status, 0, hazard.stderr);
  assert.match(hazard.stdout, /着色なし・タイルなしは安全を意味しません/);
  assert.doesNotMatch(hazard.stdout, FULL_ONLY);

  const en = run(["warnings", "--area", "神奈川", "--lang", "en", "--quiet"], {
    scenario: "ok",
  });
  assert.equal(en.status, 0, en.stderr);
  assert.match(en.stdout, /not a substitute for official emergency alerts/);
  assert.match(en.stdout, /Source: /);
  assert.match(en.stdout, /Retrieved: /);
});

test("--quiet ambiguous --address keeps candidates, source, short disclaimer", () => {
  const r = run(["shelters", "--address", "曖昧な横浜", "--quiet"], {
    scenario: "ok",
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /候補が一意に決まりません/);
  assert.match(r.stderr, /出典: .*取得時刻: /);
  assert.match(r.stderr, /公式の緊急速報.*代替ではありません/);
  assert.doesNotMatch(r.stderr, FULL_ONLY);
});

test("--quiet is rejected with --json and for watch/update-data", () => {
  const both = run(["quakes", "--json", "--quiet"], { scenario: "ok" });
  assert.equal(both.status, 2);
  const out = parseJsonRun(both);
  assert.equal(out.ok, false);
  assert.match(out.error.message, /--json では --quiet は使えません/);
  assert.match(out.disclaimer, FULL_ONLY);
  assert.equal(both.requests.length, 0);

  for (const args of [["watch", "--quiet"], ["update-data", "--quiet"]]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /使えないフラグです: --quiet/, args.join(" "));
  }

  const valued = run(["quakes", "--quiet=true"], { scenario: "ok" });
  assert.equal(valued.status, 2);
  assert.match(valued.stderr, /--quiet は値を取りません/);
  assert.equal(valued.requests.length, 0);
});

test("typhoon stale and partial disclosures appear together (Q-05 slice 9)", () => {
  const r = run(["typhoon"], { scenario: "typhoon-stale-partial" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /一部未確認（取得上限または電文の順序不明）: VPTW61/);
  assert.match(r.stdout, /最新状況は未確認（鮮度注意。発表から6時間超）/);
  assert.match(r.stdout, /最新の電文でも発表から6時間以上過ぎています（鮮度注意）/);
  assert.match(r.stdout, /現在の状態とは限らない/);

  const j = parseJsonRun(run(["typhoon", "--json"], { scenario: "typhoon-stale-partial" }));
  assert.equal(j.ok, true);
  assert.deepEqual(j.data.feedCoverage.uncheckedSlots, ["VPTW61"]);
  assert.equal(j.data.stale, true);
  assert.equal(j.data.staleBulletins.length, 1);
  assert.equal(j.data.staleBulletins[0].ended, false);
  assert.ok(j.source.url);
  assert.ok(j.disclaimer);
});

test("typhoon discloses partial results in text and JSON", () => {
  const r = run(["typhoon"], { scenario: "typhoon-partial" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /一部未確認（取得上限または電文の順序不明）: VPTW61/);
  assert.match(r.stdout, /表示件数は確認できた電文のみ/);
  const j = parseJsonRun(run(["typhoon", "--json"], { scenario: "typhoon-partial" }));
  assert.equal(j.ok, true);
  assert.deepEqual(j.data.feedCoverage.uncheckedSlots, ["VPTW61"]);
  assert.equal(j.data.activeCount, 1);
});

test("watch Slack CLI and environment opt-in with offline delivery", () => {
  const url = "https://hooks.slack.com/services/TMOCK/BMOCK/SECRET-MOCK";
  for (const [flags, env] of [
    [["--slack", url], {}],
    [[], { SAFETY_KIT_JP_SLACK_WEBHOOK_URL: url }],
  ]) {
    const r = run(["watch", "--test-notification", "--min-urgency", "slack=quiet", ...flags], {
      scenario: "ok", env,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.requests, [{ method: "POST", url }]);
    assert.doesNotMatch(r.stdout + r.stderr, /SECRET-MOCK/);
  }
});

test("watch Slack dry-run previews new events without creating state or posting", (t) => {
  const state = stateDir(t);
  const url = "https://hooks.slack.com/services/TMOCK/BMOCK/SECRET-MOCK";
  const r = run(
    ["watch", "--once", "--dry-run", "--notify-initial", "--slack", url, "--state", state],
    { scenario: "ok" },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /通知イベント 10件/);
  assert.match(r.stdout, /\(dry-run\) would notify:/);
  assert.ok(r.requests.length > 0, "source fixtures should still be fetched");
  assert.ok(r.requests.every(({ method, url: requestUrl }) =>
    method === "GET" && new URL(requestUrl).hostname !== "hooks.slack.com"
  ));
  assert.equal(existsSync(state), false);
  assert.doesNotMatch(r.stdout + r.stderr, /SECRET-MOCK/);
});

test("watch Slack dry-run neither retries pending deliveries nor mutates existing state", (t) => {
  const state = stateDir(t);
  const url = "https://hooks.slack.com/services/TMOCK/BMOCK/SECRET-MOCK";
  const args = ["watch", "--once", "--state", state];
  const env = { SAFETY_KIT_JP_SLACK_WEBHOOK_URL: url };
  // The offline mock fails outbound posts to populate the real Slack outbox.
  const seed = run([...args, "--notify-initial"], { scenario: "sink-error", env });
  assert.equal(seed.status, 1, seed.stdout + seed.stderr);
  assert.equal(seed.requests.filter((q) => q.method === "POST" && q.url === url).length, 10);
  const before = readFileSync(state);
  const pending = JSON.parse(before).pending;
  assert.equal(pending.length, 10);
  assert.ok(pending.every((delivery) => delivery.sink === "slack"));
  const markerTime = new Date("2020-01-01T00:00:00Z");
  utimesSync(state, markerTime, markerTime);
  const beforeStat = statSync(state);
  const preview = run([...args, "--dry-run"], { scenario: "ok-v2", env });
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.match(preview.stdout, /通知イベント 3件/);
  assert.ok(preview.requests.length > 0);
  assert.ok(preview.requests.every(({ method, url: requestUrl }) =>
    method === "GET" && new URL(requestUrl).hostname !== "hooks.slack.com"
  ));
  assert.deepEqual(readFileSync(state), before);
  assert.equal(statSync(state).mtimeMs, beforeStat.mtimeMs);
  assert.doesNotMatch(preview.stdout + preview.stderr + before.toString(), /SECRET-MOCK/);
});

test("watch Slack test notification rejects dry-run before sending", () => {
  const url = "https://hooks.slack.com/services/TMOCK/BMOCK/SECRET-MOCK";
  const r = run(["watch", "--test-notification", "--dry-run", "--slack", url], { scenario: "ok" });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /--test-notification は --dry-run と併用できません/);
  assert.deepEqual(r.requests, []);
  assert.doesNotMatch(r.stdout + r.stderr, /SECRET-MOCK/);
});

test("watch --once distinguishes stale-only and incomplete typhoon feeds", (t) => {
  const state = stateDir(t);
  const args = ["watch", "--once", "--dry-run", "--state", state];
  const stale = run(args, { scenario: "typhoon-ended" });
  assert.equal(stale.status, 0, stale.stderr);
  assert.match(stale.stdout, /台風 古い電文のみ（現在の活動状況は不明）/);
  assert.doesNotMatch(stale.stdout, /活動中0件/);

  const partial = run(args, { scenario: "typhoon-partial" });
  assert.equal(partial.status, 0, partial.stderr);
  assert.match(partial.stdout, /台風 電文あり（活動中1件）（一部未確認: VPTW61。件数は取得分のみ）/);
  assert.equal(existsSync(state), false);
});

test("watch --once reports a held typhoon end as unknown, not zero active", (t) => {
  const state = stateDir(t);
  const args = ["watch", "--once", "--state", state];
  const env = { SKJ_CLI_TEST_NOW: "2026-12-09T12:00:00+09:00" };
  const baseline = run(args, { scenario: "ok",
    env: { SKJ_CLI_TEST_NOW: "2026-12-09T11:00:00+09:00" } });
  assert.equal(baseline.status, 0, baseline.stderr);
  const saved = JSON.parse(readFileSync(state, "utf8"));
  saved.typhoonUnknownOrderObservedAt = "2026-12-09T02:30:00.000Z";
  writeFileSync(state, JSON.stringify(saved));
  const result = run([...args, "--dry-run"], { scenario: "typhoon-ended-held", env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /台風 不明（消滅報の順序未確認・活動中の観測分 0件）/);
  assert.doesNotMatch(result.stdout, /電文あり（活動中0件）/);
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")), saved);
});

test("--json warnings keeps local zero, unknown municipality, and upstream outage distinct", () => {
  const query = (municipality, scenario, now = "2026-12-09T11:00:00+09:00") =>
    run(["warnings", "--area", "神奈川", "--municipality", municipality, "--json"],
      { scenario, env: { SKJ_CLI_TEST_NOW: now } });
  const known = query("相模原市", "ok");
  assert.equal(known.status, 0);
  const scoped = parseJsonRun(known);
  assert.equal(scoped.ok, true);
  assert.deepEqual(scoped.data.municipalityFilter.matchedMunicipalities, [{ name: "相模原市", code: "1415020" }]);
  assert.equal(
    scoped.data.municipalityFilter.areaConstraint,
    "prefecture-prefix-only",
  );
  assert.deepEqual(scoped.data.municipalityWarnings, []);
  assert.ok(scoped.data.warnings.some((item) =>
    item.areaName === "神奈川県" && item.kindName === "大雨警報"));
  assert.match(scoped.source.url, /test_VPWS50\.xml$/);
  assert.equal(scoped.source.publishedAt, "2026-12-09T08:30:00+09:00");
  // B4 slice 9: bulletin freshness rides along as an additive
  // field; the existing Result keys keep their meaning, and
  // individual warning expiry is explicitly not determined.
  assert.equal(scoped.bulletinFreshness.reportDateTime, "2026-12-09T08:30:00+09:00");
  assert.equal(scoped.bulletinFreshness.retrievedAt, scoped.source.retrievedAt);
  assert.equal(scoped.bulletinFreshness.freshness, "known");
  assert.equal(scoped.bulletinFreshness.ageAtRetrievalMinutes, 150);
  assert.equal(scoped.bulletinFreshness.expiryDetermined, false);
  const future = query("相模原市", "ok", "2026-12-09T08:29:00+09:00");
  assert.equal(future.status, 1);
  const futureReply = parseJsonRun(future);
  assert.equal(futureReply.ok, false);
  assert.equal(futureReply.error.kind, "parse");
  assert.equal(Object.hasOwn(futureReply, "data"), false);
  assert.equal(Object.hasOwn(futureReply, "bulletinFreshness"), false);

  const noMatch = query("存在しない市", "ok");
  const outage = query("相模原市", "http-error");
  for (const reply of [noMatch, outage]) assert.equal(reply.status, 1);
  const unknown = parseJsonRun(noMatch);
  const failed = parseJsonRun(outage);
  assert.equal(unknown.error.kind, "not-found");
  assert.equal(unknown.error.code, "unknown-municipality");
  assert.equal(failed.error.kind, "http");
  assert.match(unknown.source.url, /test_VPWS50\.xml$/);
  assert.match(failed.source.url, /regular\.xml$/);
  for (const failure of [unknown, failed]) {
    assert.equal(failure.ok, false);
    assert.equal(Object.hasOwn(failure, "data"), false);
    // No bulletin was usable, so no freshness is claimed.
    assert.equal(Object.hasOwn(failure, "bulletinFreshness"), false);
  }
  for (const answer of [scoped, unknown, failed]) {
    assert.match(answer.source.name, /気象庁/);
    assert.match(answer.source.retrievedAt, ISO_TIME);
    assert.match(answer.disclaimer, /公式の緊急速報/);
  }
});

// ------------------------------------------------------------------
// Q-05 slice 2: cross-subcommand usage-error contract. Every query
// subcommand rejects an unknown flag the same way: exit 2, the JSON
// error envelope (ok:false / invalid-input / disclaimer) on stdout,
// and no fetch. watch and update-data reject --json itself (above).
// ------------------------------------------------------------------

test("Q-05 slice 2: every query subcommand shares the --json usage-error envelope", () => {
  for (const cmd of QUERY_COMMANDS) {
    const r = run([cmd, "--bogus-flag", "x", "--json"], { scenario: "ok" });
    assert.equal(r.status, 2, cmd);
    const out = parseJsonRun(r);
    assert.equal(out.ok, false, cmd);
    assert.equal(out.error.kind, "invalid-input", cmd);
    assert.match(out.error.message, new RegExp(`${cmd} では使えないフラグです: --bogus-flag`), cmd);
    assert.match(out.disclaimer, /公式の緊急速報/, cmd);
    assert.equal(r.requests.length, 0, cmd);
  }
});

// ------------------------------------------------------------------
// Q-05 slice 3: cross-subcommand upstream-failure contract. Success
// means: when the upstream is down, no query subcommand reports an
// empty success. Exercise the network path of each query subcommand,
// including address geocoding for shelters (coordinates stay offline).
// Each exits 1 with ok:false, no data, and an attributed error. An
// HTTP 503 is "network" for hazard tiles and "http" elsewhere;
// a connection failure is "network" in every case.
// ------------------------------------------------------------------

const UPSTREAM_CASES = [
  ["shelters", "--address", "神奈川県横浜市西区高島二丁目16番"],
  ["warnings"],
  ["quakes"],
  ["tsunami"],
  ["typhoon"],
  ["tornado"],
  ["short-heavy-rain"],
  ["volcano"],
  ["river-flood"],
  ["wbgt", "--station", "43056", "--month", "202604"],
  ["heat-alert-archive", "--date", "2026/08/01", "--hour", "14"],
  ["hazard", ...YOKOHAMA],
  ["elevation", ...YOKOHAMA],
  ["seismic", ...YOKOHAMA],
];

test("Q-05 slice 3: every network query subcommand fails closed on upstream outage", () => {
  assert.deepEqual(UPSTREAM_CASES.map(([cmd]) => cmd), QUERY_COMMANDS);
  for (const scenario of ["http-error", "network-error"]) {
    for (const args of UPSTREAM_CASES) {
      const label = `${args[0]} (${scenario})`;
      const r = run([...args, "--json"], { scenario });
      assert.equal(r.status, 1, label);
      const out = parseJsonRun(r);
      assert.equal(out.ok, false, label);
      assert.equal(Object.hasOwn(out, "data"), false, label);
      const expectedKind = scenario === "network-error" || args[0] === "hazard"
        ? "network" : "http";
      assert.equal(out.error.kind, expectedKind, label);
      assert.equal(typeof out.error.message, "string", label);
      assert.ok(out.error.message.length > 0, label);
      assert.equal(typeof out.source.name, "string", label);
      assert.ok(out.source.name.length > 0, label);
      assert.match(out.disclaimer, /公式の緊急速報/, label);
      assert.ok(r.requests.length > 0, `${label}: upstream was not contacted`);
    }
  }
});

test("bad-palette-index hazard tile after geocode stays partial-unknown (Q-05 slice 98)", () => {
  // Success means: a one-entry palette flood tile whose final pixel
  // carries index 1 (no PLTE entry) is that layer's explicit unknown
  // (error), never judged from its intact earlier pixels, while
  // judged layers stay judged and the successful geocode Result
  // stays attached in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(["hazard", "--address", address], {
    scenario: "hazard-tile-bad-palette-index", inspectTiles: true,
  });
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["bad-palette-index", 256]);
  assert.match(
    human.stdout,
    /一部レイヤーは判定できませんでした（不明であり、安全を意味しません）: 洪水浸水想定区域（想定最大規模）、高潮浸水想定区域/,
  );
  assert.match(human.stdout, /洪水浸水想定区域（想定最大規模）: 取得エラー（不明・安全を意味しません）/);
  assert.doesNotMatch(human.stdout, /洪水浸水想定区域（想定最大規模）: 着色/);
  assert.match(human.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.match(human.stdout, /出典: ハザードマップポータルサイト/);

  const json = run(["hazard", "--address", address, "--json"], {
    scenario: "hazard-tile-bad-palette-index", inspectTiles: true,
  });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["bad-palette-index", 256]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, true);
  assert.equal(out.data.summary.partialUnknown, true);
  assert.deepEqual(out.data.summary.unknownLayers, ["flood-l2", "storm-surge-l2"]);
  assert.deepEqual(out.data.summary.judgedLayers, ["tsunami"]);
  const byLayer = Object.fromEntries(out.data.layers.map((l) => [l.layer, l]));
  assert.equal(byLayer["flood-l2"].status, "error");
  assert.equal(byLayer["flood-l2"].error, "palette index 1 out of range");
  assert.equal(Object.hasOwn(byLayer["flood-l2"], "rgba"), false);
  assert.equal(byLayer.tsunami.status, "not-colored");
  assert.equal(byLayer["storm-surge-l2"].status, "no-tile");
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.equal(out.geocode.data.selection.candidate.lon, 139.6223);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same address with the intact
  // one-entry palette tile judges flood colored again -- only the
  // final pixel's index broke it, and the inflated bytes differ
  // only there.
  const repaired = run(["hazard", "--address", address, "--json"], { scenario: "hazard-tile-palette", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, ["palette", 256]);
  assertPrivateChunkSuccess(parseJsonRun(repaired), false);
  assertBadPaletteIndexControls(repaired.tileResponses,
    human.tileResponses, json.tileResponses);
});

test("every requested hazard tile bad-palette-index fails closed after geocode (Q-05 slice 100)", () => {
  // Success means: when every requested layer's one-entry palette
  // tile carries a final-pixel index with no PLTE entry, the command
  // is an explicit failure -- not a partial-unknown success and
  // never an all-clear -- while the successful geocode Result stays
  // attached separately in JSON.
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const args = ["hazard", "--address", address, "--layers", "flood-l2,tsunami"];
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard.slice(0, 2)]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(args, { scenario: "hazard-tiles-bad-palette-index", inspectTiles: true });
  assert.equal(human.status, 1, human.stdout);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["bad-palette-index", "bad-palette-index"]);
  assert.match(human.stderr, /エラー \(network\): all hazard layers failed/);
  assert.match(human.stderr, /flood-l2: palette index 1 out of range/);
  assert.match(human.stderr, /tsunami: palette index 1 out of range/);
  assert.doesNotMatch(human.stdout, /着色あり|着色なし/);
  assert.match(human.stderr, /出典: ハザードマップポータルサイト/);

  const json = run([...args, "--json"], { scenario: "hazard-tiles-bad-palette-index", inspectTiles: true });
  assert.equal(json.status, 1, json.stdout);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["bad-palette-index", "bad-palette-index"]);
  const out = parseJsonRun(json);
  assert.equal(out.ok, false);
  assert.equal(Object.hasOwn(out, "data"), false);
  assert.equal(out.error.kind, "network");
  assert.equal(out.error.message,
    "all hazard layers failed: flood-l2: palette index 1 out of range; tsunami: palette index 1 out of range");
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.match(out.disclaimer, /公式の緊急速報/);

  // Counterexample control: the same requested layers with intact
  // one-entry palette tiles succeed and judge both -- only the
  // final-pixel indices failed it, and the inflated bytes differ
  // only there.
  const repaired = run([...args, "--json"], { scenario: "hazard-tiles-palette", inspectTiles: true });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(repaired.requests, expectedRequests);
  assertHazardTileReceipts(repaired.tileResponses, ["palette", "palette"]);
  const repairedOut = parseJsonRun(repaired);
  assert.deepEqual(repairedOut.data.summary.unknownLayers, []);
  assert.deepEqual(
    [...repairedOut.data.summary.judgedLayers].sort(),
    ["flood-l2", "tsunami"],
  );
  assert.deepEqual(Object.fromEntries(repairedOut.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
  assertBadPaletteIndexControls(repaired.tileResponses,
    human.tileResponses, json.tileResponses);
});

test("final IDAT padding preserves CLI classification after geocode (Q-05 slice 103)", () => {
  // Only the independent storm-surge 404 remains unknown. Both judged
  // layers and the geocode Result must match the unpadded control.
  const env = { SKJ_CLI_TEST_NOW: "2026-12-11T01:30:00.000Z" };
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(["hazard", "--address", address], {
    scenario: "hazard-tile-idat-trailing", inspectTiles: true, env,
  });
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["idat-trailing", 256]);
  assert.match(
    human.stdout,
    /一部レイヤーは判定できませんでした（不明であり、安全を意味しません）: 高潮浸水想定区域/,
  );
  assert.match(human.stdout, /洪水浸水想定区域（想定最大規模）: 着色あり/);
  assert.match(human.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.match(human.stdout, /出典: ハザードマップポータルサイト/);

  const json = run(["hazard", "--address", address, "--json"], {
    scenario: "hazard-tile-idat-trailing", inspectTiles: true, env,
  });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["idat-trailing", 256]);
  const out = parseJsonRun(json);
  assertPrivateChunkSuccess(out, false);
  assert.match(out.data.disclaimer, /安全を意味しません/);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.equal(out.geocode.data.selection.candidate.lon, 139.6223);
  assert.match(out.disclaimer, /公式の緊急速報/);

  const control = run(["hazard", "--address", address, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true, env });
  assert.equal(control.status, 0, control.stderr);
  assert.deepEqual(control.requests, expectedRequests);
  assertHazardTileReceipts(control.tileResponses, [256, 256]);
  assert.equal(out.source.retrievedAt, env.SKJ_CLI_TEST_NOW);
  assert.deepEqual(out, parseJsonRun(control));
  assertIdatTrailingControls(control.tileResponses,
    human.tileResponses, json.tileResponses);
});

test("final IDAT padding on every requested tile preserves CLI success (Q-05 slice 105)", () => {
  // Both layers can be judged: zero or nonzero padding after the
  // stream does not cause an unknown layer or a command failure.
  const env = { SKJ_CLI_TEST_NOW: "2026-12-11T01:30:00.000Z" };
  const address = "神奈川県横浜市西区高島二丁目16番";
  const geocodeUrl = `https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=${encodeURIComponent(address)}&charset=UTF8`;
  const args = ["hazard", "--address", address, "--layers", "flood-l2,tsunami"];
  const expectedRequests = [geocodeUrl, ...downstreamOutageUrls.hazard.slice(0, 2)]
    .map((url) => ({ method: "GET", url, redirect: "error" }));
  const human = run(args, { scenario: "hazard-tiles-idat-trailing", inspectTiles: true, env });
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.requests, expectedRequests);
  assertHazardTileReceipts(human.tileResponses, ["idat-trailing", "idat-trailing"]);
  assert.match(human.stdout, /洪水浸水想定区域（想定最大規模）: 着色あり/);
  assert.match(human.stdout, /津波浸水想定: 着色なし（安全を意味しません）/);
  assert.doesNotMatch(human.stdout, /一部レイヤーは判定できませんでした/);
  assert.match(human.stdout, /出典: ハザードマップポータルサイト/);

  const json = run([...args, "--json"], { scenario: "hazard-tiles-idat-trailing", inspectTiles: true, env });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(json.requests, expectedRequests);
  assertHazardTileReceipts(json.tileResponses, ["idat-trailing", "idat-trailing"]);
  const out = parseJsonRun(json);
  assertPrivateChunkSuccess(out, true);
  assert.match(out.source.name, /ハザードマップポータルサイト/);
  assert.equal(out.geocode.ok, true);
  assert.equal(out.geocode.data.selection.candidate.lat, 35.4657);
  assert.match(out.disclaimer, /公式の緊急速報/);

  const control = run([...args, "--json"], { scenario: "hazard-tiles-complete", inspectTiles: true, env });
  assert.equal(control.status, 0, control.stderr);
  assert.deepEqual(control.requests, expectedRequests);
  assertHazardTileReceipts(control.tileResponses, [256, 256]);
  assert.equal(out.source.retrievedAt, env.SKJ_CLI_TEST_NOW);
  assert.deepEqual(out, parseJsonRun(control));
  assertIdatTrailingControls(control.tileResponses, human.tileResponses, json.tileResponses);
});


test("shelters --geojson emits a FeatureCollection without pet/distance", () => {
  const r = run(["shelters", ...YOKOHAMA, "--limit", "2", "--geojson"]);
  assert.equal(r.status, 0, r.stderr);
  const geo = JSON.parse(r.stdout);
  assert.equal(geo.type, "FeatureCollection");
  assert.equal(geo.features.length, 2);
  const [lon, lat] = geo.features[0].geometry.coordinates;
  assert.ok(lon > 139 && lon < 140 && lat > 35 && lat < 36, `${lon},${lat}`);
  assert.match(geo.features[0].properties.source.attribution, /国土地理院/);
  assert.match(geo.features[0].properties.disclaimer, /代替ではありません/);
  assert.ok(!r.stdout.includes("distanceKm") && !r.stdout.includes('"pet"'));
  const empty = run(["shelters", ...YOKOHAMA, "--radius", "0.001", "--geojson"]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout).features, []);
  for (const extra of [["--pet"], ["--json"], ["--quiet"]]) {
    const bad = run(["shelters", ...YOKOHAMA, "--geojson", ...extra]);
    assert.equal(bad.status, 2, extra.join(" "));
  }
});

test("shelters --geojson keeps CSIS attribution without geocode details or raw error input", () => {
  const args = ["shelters", "--geojson", "--address"];
  const safeAddress = "合成照会専用テスト番地";
  const okRun = run([...args, safeAddress, "--limit", "1"], { scenario: "ok" });
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.equal(okRun.requests.length, 1);
  const result = parseJsonRun(okRun);
  assert.equal(result.type, "FeatureCollection");
  assert.equal(result.safetyKitJp.geocodingSource.url, "https://geocode.csis.u-tokyo.ac.jp/");
  assert.match(result.safetyKitJp.geocodingSource.name, /CSISシンプルジオコーディング実験を利用/);
  assert.match(result.safetyKitJp.geocodingCaution, /入力地点とずれる/);
  assert.deepEqual(result.features[0].properties.geocodingSource, result.safetyKitJp.geocodingSource);
  assert.equal(result.features[0].properties.geocodingCaution, result.safetyKitJp.geocodingCaution);
  assert.ok(!okRun.stdout.includes(safeAddress));
  assert.doesNotMatch(okRun.stdout, /"geocode"|"query"|"candidates"|"selection"/);

  for (const [address, scenario, status, kind, code] of [
    ["曖昧な横浜・合成番地", "ok", 2, "invalid-input", "ambiguous-address"],
    ["存在しない合成番地", "ok", 1, "not-found", undefined],
    [safeAddress, "network-error", 1, "network", undefined],
    [safeAddress, "http-error", 1, "http", undefined],
  ]) {
    const failure = run([...args, address], { scenario });
    assert.equal(failure.status, status, failure.stderr);
    assert.equal(failure.requests.length, 1);
    const out = parseJsonRun(failure);
    assert.equal(out.ok, false);
    assert.equal(out.error.kind, kind);
    assert.equal(out.error.code, code);
    assert.equal(out.source.url, "https://geocode.csis.u-tokyo.ac.jp/");
    assert.match(out.source.name, /CSISシンプルジオコーディング実験を利用/);
    assert.match(out.disclaimer, /公式の緊急速報/);
    assert.ok(!failure.stdout.includes(address));
    assert.doesNotMatch(failure.stdout, /"geocode"|"query"|"candidates"|139\.623001|141\.247498|高島二丁目/);
    assert.equal(failure.stderr, "");
  }

  const invalid = [
    ["--lat", safeAddress, "--lon", "139"],
    ["--lat", "35", "--lon", safeAddress],
    ["--lat", "35", "--lon", "139", safeAddress],
    ["--lat", "35", "--lon", "139", "--limit", safeAddress],
  ];
  for (const opts of invalid) {
    const failure = run(["shelters", "--geojson", ...opts], { scenario: "ok" });
    assert.equal(failure.status, 2);
    assert.equal(parseJsonRun(failure).error.kind, "invalid-input");
    assert.ok(!failure.stdout.includes(safeAddress));
    assert.equal(failure.stderr, "");
    assert.equal(failure.requests.length, 0);
  }
});
