import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mergeSeparateUpdateCheck } from "../packages/pwa/scripts/update-check-merge.mjs";
import { parseJsonStrict } from "../packages/pwa/public/logic.js";

const script = fileURLToPath(new URL("../scripts/pages-inputs.mjs", import.meta.url));
const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
const generation = "2026-01-01T00:00:00.000Z";
const baked = { retrievedAt: generation, updateCheck: {
  status: "succeeded", attemptedAt: generation,
  checkedAt: "2026-01-01T00:01:00.000Z", changed: true,
} };
const check = { version: 1, bundledRetrievedAt: generation, record: {
  status: "failed", attemptedAt: "2026-01-02T00:00:00.000Z", lastSucceededAt: null,
} };
function setup(t, record = "valid") {
  const root = mkdtempSync(join(tmpdir(), "pages-inputs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, "remote");
  const clone = join(root, "checkout");
  const snapshot = join(root, "snapshot.json");
  mkdirSync(remote);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/u.test(key)) delete env[key];
  const git = (cwd, ...args) => execFileSync(realGit, ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env, encoding: "utf8" }).trim();
  const commit = () => { git(remote, "add", "."); git(remote, "commit", "-qm", "fixture"); };
  git(remote, "init", "-qb", "main");
  git(remote, "config", "user.name", "Fixture");
  git(remote, "config", "user.email", "fixture@example.invalid");
  mkdirSync(join(remote, "packages/data/data"), { recursive: true });
  mkdirSync(join(remote, "docs"));
  writeFileSync(join(remote, "packages/data/data/manifest.json"), JSON.stringify(baked));
  writeFileSync(join(remote, "docs/index.html"), "initial site");
  writeFileSync(join(remote, "ROADMAP.md"), "initial plan");
  commit();
  const build = git(remote, "rev-parse", "HEAD");
  if (record !== "absent") {
    writeRecord(record, true);
  }
  function writeRecord(kind, initial = false) {
    if (initial) git(remote, "switch", "--orphan", "auto/update-check-record");
    else git(remote, "switch", "auto/update-check-record");
    const file = join(remote, "update-check.json");
    rmSync(file, { force: true });
    if (kind === "symlink") symlinkSync("not-data", file);
    else if (kind === "oversize") writeFileSync(file, "x".repeat(65537));
    else if (kind === "malformed") writeFileSync(file, "{bad");
    else if (kind === "foreign") writeFileSync(file, JSON.stringify({ ...check, bundledRetrievedAt: "2026-01-02T00:00:00.000Z" }));
    else if (kind === "older") writeFileSync(file, JSON.stringify({ ...check, record: { ...baked.updateCheck } }));
    else writeFileSync(file, JSON.stringify(check));
    commit();
    git(remote, "switch", "main");
  }
  git(root, "clone", "-q", "--depth=1", "--branch", "main", pathToFileURL(remote).href, clone);
  const sidecar = join(clone, "packages/data/data/update-check.json");
  const run = (command, extraEnv = {}) => spawnSync(process.execPath, [script, command, ...(command === "check-main" ? [] : [snapshot])], {
    cwd: clone, env: { ...env, PAGES_BUILD_SHA: build, GITHUB_SHA: build, ...extraEnv }, encoding: "utf8",
  });
  const advanceMain = (file, text) => {
    writeFileSync(join(remote, file), text);
    commit();
  };
  const visible = () => {
    try {
      return mergeSeparateUpdateCheck(baked, parseJsonStrict(readFileSync(sidecar, "utf8")),
        new Date("2026-02-01T00:00:00.000Z")) ?? baked.updateCheck;
    } catch {
      return baked.updateCheck;
    }
  };
  return { root, build, env, run, visible, sidecar, snapshot, advanceMain, writeRecord };
}

const ok = result => assert.equal(result.status, 0, result.stdout + result.stderr);
test("Pages restores a bounded same-generation blob and retains the last baked success", t => {
  const f = setup(t);
  ok(f.run("restore"));
  assert.deepEqual(f.visible(), { ...check.record, lastSucceededAt: baked.updateCheck.checkedAt });
  ok(f.run("verify"));
});

test("Pages absent, malformed, foreign/older generation, wrong mode and oversized records keep baked evidence", t => {
  for (const kind of ["absent", "malformed", "foreign", "older", "symlink", "oversize"]) {
    const f = setup(t, kind);
    ok(f.run("restore"));
    if (["absent", "symlink", "oversize"].includes(kind)) assert.equal(existsSync(f.sidecar), false, kind);
    assert.deepEqual(f.visible(), baked.updateCheck, kind);
    ok(f.run("verify"));
  }
});

test("Pages fetch failure after ref observation refuses publish; ref changes also block deploy", t => {
  const f = setup(t);
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), '#!/bin/sh\n[ "$1" != fetch ] || exit 1\nexec ' +
    JSON.stringify(realGit) + ' "$@"\n', { mode: 0o700 });
  assert.notEqual(f.run("restore", { PATH: bin + ":" + f.env.PATH }).status, 0);
  assert.equal(existsSync(f.sidecar), false);
  assert.deepEqual(f.visible(), baked.updateCheck);
  assert.notEqual(f.run("verify").status, 0);
  ok(f.run("restore"));
  ok(f.run("verify"));
  f.writeRecord("foreign");
  const rejected = f.run("verify");
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /record ref changed/u);
});

test("Pages unknown ref lookup cannot authorize a stale publish", t => {
  const f = setup(t);
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), '#!/bin/sh\n[ "$1" != ls-remote ] || exit 1\nexec ' +
    JSON.stringify(realGit) + ' "$@"\n', { mode: 0o700 });
  assert.notEqual(f.run("restore", { PATH: bin + ":" + f.env.PATH }).status, 0);
  assert.deepEqual(f.visible(), baked.updateCheck);
  assert.notEqual(f.run("verify").status, 0);
});

test("Pages old event SHA cannot choose checkout; later root note is allowed but changed site inputs refuse deploy", t => {
  const f = setup(t);
  assert.notEqual(f.run("restore", { PAGES_BUILD_SHA: "0".repeat(40) }).status, 0);
  assert.notEqual(f.run("restore", { GITHUB_SHA: "0".repeat(40) }).status, 0);
  ok(f.run("check-main"));
  ok(f.run("restore"));
  f.advanceMain("ROADMAP.md", "unrelated note");
  ok(f.run("check-main"));
  ok(f.run("verify"));
  f.advanceMain("docs/index.html", "new site");
  assert.notEqual(f.run("check-main").status, 0);
  const refused = f.run("verify");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Pages inputs changed/u);
});
