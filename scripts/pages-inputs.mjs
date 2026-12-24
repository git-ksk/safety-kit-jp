// Pages-only input snapshot. Trusted main is checked out by the workflow;
// the bot branch is data only and is never checked out or executed.
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const RECORD_REF = "refs/heads/auto/update-check-record";
const MAIN_REF = "refs/heads/main";
const LIMIT = 64 * 1024;
const oid = (s) => typeof s === "string" && /^[0-9a-f]{40}$/u.test(s);
const status = (message) => console.log(message);
const git = (args, bytes = false) => {
  const result = spawnSync("git", args, {
    encoding: bytes ? null : "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: 30000, maxBuffer: 512 * 1024,
  });
  if (result.error || result.status !== 0) throw new Error("git operation failed: " + args[0]);
  return bytes ? result.stdout : result.stdout.trim();
};

function remoteRef(ref) {
  const result = spawnSync("git", ["ls-remote", "--exit-code", "--heads", "origin", ref], {
    encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: 30000, maxBuffer: 4096,
  });
  if (!result.error && result.status === 2 && !result.stdout.trim()) return "absent";
  if (result.error || result.status !== 0) throw new Error("cannot observe " + ref);
  const fields = result.stdout.trim().split("\t");
  if (fields.length !== 2 || !oid(fields[0]) || fields[1] !== ref) throw new Error("unexpected ref response");
  return fields[0];
}

function fetchCommit(commit) {
  if (!oid(commit)) throw new Error("invalid commit");
  git(["fetch", "--no-tags", "--depth=1", "origin", commit]);
  if (git(["rev-parse", "FETCH_HEAD^{commit}"]) !== commit) throw new Error("fetched commit differs");
}

function readRecord(commit, destination) {
  fetchCommit(commit);
  const entry = git(["ls-tree", commit, "--", "update-check.json"]);
  const match = /^100644 blob ([0-9a-f]{40})\tupdate-check\.json$/u.exec(entry);
  if (!match) throw new Error("record is not one ordinary blob");
  const size = git(["cat-file", "-s", match[1]]);
  if (!/^\d+$/u.test(size) || Number(size) > LIMIT) throw new Error("record too large");
  const payload = git(["cat-file", "blob", match[1]], true);
  if (payload.length !== Number(size) || payload.length > LIMIT) throw new Error("record length differs");
  const temp = mkdtempSync(join(destination, ".pages-record-"));
  try {
    const file = join(temp, "record.json");
    writeFileSync(file, payload, { flag: "wx", mode: 0o600 });
    renameSync(file, join(destination, "update-check.json"));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// Root documentation not consumed by Pages/build may change independently.
// All other tracked paths, incl. actual docs/, inputs, tests, build scripts,
// dependencies, data and workflow, are conservatively part of the snapshot.
const rootNotes = new Set([
  "CHANGELOG.md", "CONTRIBUTING.md", "README.md", "ROADMAP.md",
  "PRIVACY.md", "SECURITY.md", "TERMS.md", "VERSIONING.md",
]);

function effectiveInputTree(commit) {
  const lines = git(["ls-tree", "-z", commit], true).toString("utf8").split("\0").filter(Boolean);
  return lines.filter(line => {
    const match = /^100644 blob [0-9a-f]{40}\t(.+)$/u.exec(line);
    return !match || !rootNotes.has(match[1]);
  }).join("\0");
}

const build = process.env.PAGES_BUILD_SHA;
if (!oid(build) || git(["rev-parse", "HEAD"]) !== build) throw new Error("not the pinned build checkout");
const [command, snapshot] = process.argv.slice(2);
if (!snapshot || process.argv.length !== 4) throw new Error("usage: pages-inputs.mjs restore|verify <snapshot>");
if (command === "restore") {
  const dir = resolve("packages/data/data");
  if (realpathSync(dir) !== dir) throw new Error("unexpected data directory");
  let record = "unavailable";
  try {
    record = remoteRef(RECORD_REF);
    if (record === "absent") status("No record branch; keeping the bundled record.");
    else {
      let present = false;
      try { lstatSync(join(dir, "update-check.json")); present = true; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (!present) {
        readRecord(record, dir);
        status("Restored ordinary bounded record blob; the build validates schema and generation.");
      } else status("Bundled sidecar present; keeping it.");
    }
  } catch {
    status("Record unavailable or invalid; using the baked record or unknown.");
  }
  writeFileSync(snapshot, JSON.stringify({ build, record }) + "\n", { flag: "wx", mode: 0o600 });
} else if (command === "verify") {
  const saved = JSON.parse(readFileSync(snapshot, "utf8"));
  if (saved.build !== build || !(saved.record === "absent" || oid(saved.record))) {
    throw new Error("record snapshot could not be observed; refusing deploy");
  }
  const main = remoteRef(MAIN_REF);
  if (!oid(main)) throw new Error("main unavailable");
  if (main !== build) {
    fetchCommit(main);
    if (effectiveInputTree(build) !== effectiveInputTree(main)) {
      throw new Error("Pages inputs changed on main; refusing stale deploy");
    }
  }
  if (remoteRef(MAIN_REF) !== main) throw new Error("main moved while verifying; retry latest main");
  if (remoteRef(RECORD_REF) !== saved.record) throw new Error("record ref changed; refusing stale deploy");
  status("Checked current main input tree and record ref before deploy.");
} else throw new Error("unknown command");
