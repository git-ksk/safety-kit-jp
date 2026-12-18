// Performance measurement harness (Q-08 slice 1). Measurement only:
// no production code changes, no file writes, no network. Run after
// `npm run build`:  npm run perf -- --iterations 10
// Output is JSON on stdout. CI must not assert on these timings.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const YOKOHAMA = { lat: 35.4657, lon: 139.6223 };

export function summarize(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new Error("summarize: samples must be a non-empty array");
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  // Nearest-rank p95.
  const p95 = sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)];
  return { n: sorted.length, minMs: sorted[0], medianMs: median, p95Ms: p95, maxMs: sorted[sorted.length - 1] };
}

export function dirBytes(path) {
  if (!existsSync(path)) return "not-built";
  let total = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    total += entry.isDirectory() ? dirBytes(child) : statSync(child).size;
  }
  return total;
}

export function parseIterations(argv) {
  const i = argv.indexOf("--iterations");
  if (i === -1) return 10;
  const value = Number(argv[i + 1]);
  if (!Number.isInteger(value) || value < 1 || value > 1000) {
    throw new Error("--iterations must be an integer in [1, 1000]");
  }
  return value;
}

function timeSync(fn) {
  const start = performance.now();
  const result = fn();
  return { ms: performance.now() - start, result };
}

async function measureWarm(iterations) {
  const { searchShelters } = await import(pathToFileURL(join(root, "packages/shelters/dist/index.js")).href);
  const cases = {
    nationwide: () => searchShelters({ ...YOKOHAMA, limit: 10 }),
    nationwidePet: () => searchShelters({ ...YOKOHAMA, petAccompanied: true, limit: 10 }),
    prefecture14: () => searchShelters({ ...YOKOHAMA, prefectures: ["14"], limit: 10 }),
  };
  const out = {};
  for (const [name, fn] of Object.entries(cases)) {
    fn(); // warm-up, not sampled
    const samples = [];
    for (let i = 0; i < iterations; i++) {
      const { ms, result } = timeSync(fn);
      if (!result.ok) throw new Error(`warm case ${name} failed`);
      samples.push(ms);
    }
    out[name] = summarize(samples);
  }
  return out;
}

function measureCold(iterations) {
  const importSamples = [];
  const searchSamples = [];
  for (let i = 0; i < iterations; i++) {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--case", "cold-search"], {
      encoding: "utf8", timeout: 60000,
    });
    if (child.status !== 0) throw new Error(`cold case failed: ${child.stderr}`);
    const parsed = JSON.parse(child.stdout.trim().split("\n").at(-1));
    importSamples.push(parsed.importMs);
    searchSamples.push(parsed.searchMs);
  }
  return { import: summarize(importSamples), firstNationwideSearch: summarize(searchSamples) };
}

function measureCliStartup(iterations) {
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const { ms, result } = timeSync(() => spawnSync(
      process.execPath, [join(root, "packages/cli/dist/cli.js"), "--help"],
      { encoding: "utf8", timeout: 30000 },
    ));
    if (result.status !== 0) throw new Error(`cli --help failed: ${result.stderr}`);
    samples.push(ms);
  }
  return summarize(samples);
}

function measureMcpStartup(iterations) {
  const samples = [];
  const request = JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "perf", version: "0" } },
  }) + "\n";
  for (let i = 0; i < iterations; i++) {
    const { ms, result } = timeSync(() => spawnSync(
      process.execPath, [join(root, "packages/mcp/dist/cli.js")],
      { input: request, encoding: "utf8", timeout: 30000 },
    ));
    if (!result.stdout.includes('"id":1')) throw new Error(`mcp initialize failed: ${result.stderr}`);
    samples.push(ms);
  }
  return summarize(samples);
}

async function main(argv) {
  if (argv[0] === "--case" && argv[1] === "cold-search") {
    const start = performance.now();
    const { searchShelters } = await import(pathToFileURL(join(root, "packages/shelters/dist/index.js")).href);
    const importMs = performance.now() - start;
    const { ms: searchMs, result } = timeSync(() => searchShelters({ ...YOKOHAMA, limit: 10 }));
    if (!result.ok) throw new Error("cold search failed");
    console.log(JSON.stringify({ importMs, searchMs }));
    return;
  }
  const iterations = parseIterations(argv);
  for (const pkg of ["shelters", "cli", "mcp"]) {
    if (!existsSync(join(root, "packages", pkg, "dist"))) {
      throw new Error(`packages/${pkg}/dist missing; run npm run build first (refusing to measure stale/absent build)`);
    }
  }
  const manifest = JSON.parse(readFileSync(join(root, "packages/data/data/manifest.json"), "utf8"));
  const memBefore = process.memoryUsage();
  const warm = await measureWarm(Math.max(iterations, 10));
  const memAfter = process.memoryUsage();
  const report = {
    measuredAt: new Date().toISOString(),
    platform: process.platform, arch: process.arch, node: process.version,
    data: { retrievedAt: manifest.retrievedAt, counts: manifest.counts, rowFormatVersion: manifest.rowFormatVersion ?? 1 },
    iterations,
    cold: measureCold(iterations),
    warmSearch: warm,
    cliStartupHelp: measureCliStartup(iterations),
    mcpStartupInitialize: measureMcpStartup(iterations),
    memoryWarmSearch: {
      rssBefore: memBefore.rss, rssAfter: memAfter.rss,
      heapUsedBefore: memBefore.heapUsed, heapUsedAfter: memAfter.heapUsed,
    },
    sizesBytes: {
      data: dirBytes(join(root, "packages/data/data")),
      sheltersDist: dirBytes(join(root, "packages/shelters/dist")),
      cliDist: dirBytes(join(root, "packages/cli/dist")),
      mcpDist: dirBytes(join(root, "packages/mcp/dist")),
      pwaDist: dirBytes(join(root, "packages/pwa/dist")),
      pwaSheltersOnlyDist: dirBytes(join(root, "packages/pwa/dist-shelters-only")),
    },
    notMeasured: ["PWA first load / offline restart (needs device/browser)", "watcher steady-state memory (needs long run)"],
  };
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
