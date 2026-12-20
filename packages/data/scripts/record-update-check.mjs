// Weekly workflow only: record the independent verification result for
// the changed bundle. Standalone conversion and verification stay unchanged.
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseJsonStrict } from "./verify-data.mjs";

const time = (value) => {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) {
    throw new Error("update-check timestamps must be canonical UTC");
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) {
    throw new Error("update-check timestamps must be canonical UTC");
  }
  return ms;
};

async function main(args) {
  const [manifestPath, reportPath, attemptedAt, changed] = args;
  if (args.length !== 4 || !manifestPath || !reportPath ||
      (changed !== "true" && changed !== "false")) {
    throw new Error("usage: record-update-check.mjs <manifest> <report> <attemptedAt> <true|false>");
  }
  const read = async (path) => parseJsonStrict(await readFile(path, "utf8"));
  const manifest = await read(manifestPath);
  const report = await read(reportPath);
  if (report?.ok !== true || !Array.isArray(report.problems) || report.problems.length !== 0 ||
      manifest?.retrievedAt !== report.retrievedAt ||
      manifest?.rowFormatVersion !== report.rowFormatVersion) {
    throw new Error("no successful independent verification for this generation");
  }
  const checkedAt = report.verifiedAt;
  const attemptedMs = time(attemptedAt);
  const checkedMs = time(checkedAt);
  // Old no-diff bundles may use the reader's earlier parseable retrieval
  // format; newly written generations must use the canonical format.
  const retrievedMs = changed === "true"
    ? time(manifest.retrievedAt)
    : typeof manifest.retrievedAt === "string" ? Date.parse(manifest.retrievedAt) : NaN;
  if (!Number.isFinite(retrievedMs) ||
      checkedMs < attemptedMs || checkedMs < retrievedMs || checkedMs > Date.now() ||
      (changed === "true" && retrievedMs < attemptedMs)) {
    throw new Error("invalid update-check chronology");
  }
  if (changed === "false") return;

  const record = { status: "succeeded", attemptedAt, checkedAt, changed: true };
  const dir = await mkdtemp(join(dirname(manifestPath), ".update-check-"));
  try {
    const tmp = join(dir, "manifest.json");
    await writeFile(tmp, JSON.stringify({ ...manifest, updateCheck: record }, null, 2) + "\n");
    await rename(tmp, manifestPath);
  } finally {
    await rm(dir, { recursive: true });
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`record-update-check: ${error.message}`);
  process.exitCode = 1;
});
