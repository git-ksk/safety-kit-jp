// Only parse data blobs from the verified PR commit. Never run its code.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const dir = "packages/data/data";
const oid = process.argv[2];
const pref = Array.from({ length: 47 }, (_, i) =>
  String(i + 1).padStart(2, "0") + ".json");
const expected = ["manifest.json", ...pref];
const require = (ok, message) => { if (!ok) throw new Error(message); };
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
/**
 * Strict JSON parsing: JSON.parse keeps the LAST value of a
 * duplicated object key, so a second retrievedAt / rowFormatVersion
 * could conceal the first and let an ambiguous bundle pass as the
 * current generation. Ambiguous documents fail closed, mirroring
 * parseJsonStrict in @safety-kit-jp/core (this script runs
 * standalone, so the check is duplicated; keep the copies in sync).
 * Keys compare after escape decoding; sibling objects may reuse a
 * key, and native syntax errors are preserved.
 */
function parseJsonStrict(text) {
  if (typeof text !== "string") throw new TypeError("JSON input must be a string");
  const value = JSON.parse(text);

  // Syntax is already checked by JSON.parse. Track object key sets and
  // array frames without recursion; a string before a colon is a key.
  const containers = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") containers.push(new Set());
    else if (ch === "[") containers.push(null);
    else if (ch === "}" || ch === "]") containers.pop();
    else if (ch === '"') {
      const start = i++;
      while (text[i] !== '"') {
        if (text[i] === "\\") i++;
        i++;
      }
      const keys = containers[containers.length - 1];
      if (!keys) continue;
      let next = i + 1;
      while (next < text.length && " \t\r\n".includes(text[next])) next++;
      if (text[next] !== ":") continue;
      const key = JSON.parse(text.slice(start, i + 1));
      // Never echo keys from upstream content.
      if (keys.has(key)) throw new SyntaxError("duplicate JSON object key");
      keys.add(key);
      i = next;
    }
  }
  return value;
}
const parse = (text, name) => {
  const value = parseJsonStrict(text);
  require(value && typeof value === "object" && !Array.isArray(value), "Invalid JSON object " + name);
  return value;
};
// Only the manifest carries an update-check record. Legacy data-update
// PRs may omit it. A present record must attest a successful check of a
// changed bundle; differences in its timestamps alone do not stale it.
const stripManifest = ({ retrievedAt, updateCheck, ...rest }) => rest;
const stripPrefecture = ({ retrievedAt, ...rest }) => rest;
const canonical = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(Date.parse(value)).toISOString() === value;
const validUpdateCheck = (m) => {
  if (!Object.hasOwn(m, "updateCheck")) return true;
  const record = m.updateCheck;
  return record !== null && typeof record === "object" &&
    isDeepStrictEqual(Object.keys(record).sort(), ["attemptedAt", "changed", "checkedAt", "status"]) &&
    record.status === "succeeded" && record.changed === true &&
    canonical(record.attemptedAt) && canonical(record.checkedAt) &&
    Date.parse(record.attemptedAt) <= Date.parse(m.retrievedAt) &&
    Date.parse(m.retrievedAt) <= Date.parse(record.checkedAt) &&
    Date.parse(record.checkedAt) <= Date.now();
};
try {
  require(/^[a-f0-9]{40}$/.test(oid ?? ""), "Invalid existing PR revision");
  const previousNames = git("ls-tree", "-rz", "--name-only", oid, "--", dir)
    .split("\0").filter(Boolean).map((s) => s.slice(dir.length + 1)).sort();
  const nextNames = readdirSync(dir).sort();
  const previous = (name) => git("show", oid + ":" + dir + "/" + name);
  const next = (name) => readFileSync(dir + "/" + name, "utf8");
  const manifest = (read) => {
    const m = parse(read("manifest.json"), "manifest");
    require(typeof m.retrievedAt === "string" && Number.isFinite(Date.parse(m.retrievedAt)), "Invalid manifest generation");
    return m;
  };
  const a = manifest(previous);
  const b = manifest(next);
  let same = validUpdateCheck(a) && validUpdateCheck(b) &&
    isDeepStrictEqual(previousNames, nextNames) &&
    isDeepStrictEqual(stripManifest(a), stripManifest(b));
  for (const name of expected.slice(1)) {
    const code = name.slice(0, 2);
    const compareFile = (read, m, legacyAllowed) => {
      const f = parse(read(name), name);
      require(f.code === code && typeof f.prefecture === "string" && Array.isArray(f.rows), "Invalid prefecture file " + name);
      require((f.rowFormatVersion ?? 1) === (m.rowFormatVersion ?? 1), "Row format mismatch " + name);
      require((legacyAllowed && !Object.hasOwn(f, "retrievedAt") && (m.rowFormatVersion ?? 1) === 1)
        || (typeof f.retrievedAt === "string" && Date.parse(f.retrievedAt) === Date.parse(m.retrievedAt)), "Generation mismatch " + name);
      return stripPrefecture(f);
    };
    const old = compareFile(previous, a, true);
    const fresh = compareFile(next, b, false);
    if (!isDeepStrictEqual(old, fresh)) same = false;
  }
  for (const name of nextNames.filter((n) => !expected.includes(n))) {
    if (previousNames.includes(name) && !Buffer.from(previous(name), "utf8").equals(readFileSync(dir + "/" + name))) same = false;
  }
  if (!same) process.exitCode = 1;
} catch (error) {
  console.error("Cannot compare existing data bundle:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 2;
}
