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
const parse = (text, name) => {
  const value = JSON.parse(text);
  require(value && typeof value === "object" && !Array.isArray(value), "Invalid JSON object " + name);
  return value;
};
const strip = ({ retrievedAt, ...rest }) => rest;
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
  let same = isDeepStrictEqual(previousNames, nextNames) && isDeepStrictEqual(strip(a), strip(b));
  for (const name of expected.slice(1)) {
    const code = name.slice(0, 2);
    const compareFile = (read, m, legacyAllowed) => {
      const f = parse(read(name), name);
      require(f.code === code && typeof f.prefecture === "string" && Array.isArray(f.rows), "Invalid prefecture file " + name);
      require((f.rowFormatVersion ?? 1) === (m.rowFormatVersion ?? 1), "Row format mismatch " + name);
      require((legacyAllowed && !Object.hasOwn(f, "retrievedAt") && (m.rowFormatVersion ?? 1) === 1)
        || (typeof f.retrievedAt === "string" && Date.parse(f.retrievedAt) === Date.parse(m.retrievedAt)), "Generation mismatch " + name);
      return strip(f);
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
