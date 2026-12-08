// CLI argument validation tests. All cases are invalid-input paths
// that must exit 2 before any network access, plus one offline
// shelters search and --help. Run against the built dist (npm test
// builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

function run(args) {
  const r = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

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
