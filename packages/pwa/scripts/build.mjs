#!/usr/bin/env node
/**
 * Assemble the offline PWA into dist/ (or --out <dir>):
 *   dist/index.html, app.js, logic.js, style.css, manifest.webmanifest,
 *   service-worker.js, icons/   (app shell, from ../public)
 *   dist/data/manifest.json + dist/data/01.json..47.json
 *                               (copied from @safety-kit-jp/data)
 *
 * Dependency-free. Fail-closed: the build refuses to produce a dist/
 * when the bundled data is missing or inconsistent (manifest attribution
 * / retrieval date, disaster-mask order, all 47 prefecture files, row
 * counts vs manifest counts), because a silently broken dataset in an
 * offline disaster app is worse than a failed build.
 *
 * Serve dist/ with any static file server, e.g.:
 *   python3 -m http.server 8080 --directory packages/pwa/dist
 * Service workers require HTTPS or localhost.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { DISASTER_TYPES, PREFECTURES } from "../public/logic.js";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = join(packageDir, "public");

function parseArgs(argv) {
  let out = join(packageDir, "dist");
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out" && argv[i + 1]) {
      out = resolve(argv[i + 1]);
      i += 1;
    } else {
      throw new Error(`unknown argument: ${argv[i]} (usage: build.mjs [--out <dir>])`);
    }
  }
  return out;
}

function resolveDataDir() {
  // Prefer the declared workspace dependency; fall back to the sibling
  // package in this monorepo.
  try {
    const entry = fileURLToPath(import.meta.resolve("@safety-kit-jp/data"));
    const candidate = join(dirname(entry), "..", "data");
    if (existsSync(join(candidate, "manifest.json"))) return candidate;
  } catch {
    // fall through to the sibling path
  }
  return join(packageDir, "..", "data", "data");
}

function assertSafeOutDir(outDir) {
  const allowedRoots = [packageDir, resolve(tmpdir())];
  const inside = allowedRoots.some(
    (root) => outDir === root || outDir.startsWith(root + sep),
  );
  if (!inside || outDir === packageDir) {
    throw new Error(
      `--out must be inside the pwa package or the OS temp dir, got: ${outDir}`,
    );
  }
}

function readJson(path, label) {
  if (!existsSync(path)) throw new Error(`${label} not found: ${path}`);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${label} is not valid JSON (${path}): ${e.message}`);
  }
}

function validateData(dataDir) {
  const manifest = readJson(join(dataDir, "manifest.json"), "data manifest");
  if (!manifest?.source?.attribution || !manifest?.retrievedAt) {
    throw new Error("data manifest lacks source.attribution or retrievedAt");
  }
  const expectedOrder = DISASTER_TYPES.map((t) => t.id);
  if (JSON.stringify(manifest.disasterMaskOrder) !== JSON.stringify(expectedOrder)) {
    throw new Error(
      `disasterMaskOrder mismatch: manifest=${JSON.stringify(manifest.disasterMaskOrder)} ` +
        `pwa=${JSON.stringify(expectedOrder)} — refusing to build with wrong filter semantics`,
    );
  }
  let emergency = 0;
  let shelter = 0;
  for (const pref of PREFECTURES) {
    const parsed = readJson(join(dataDir, `${pref.code}.json`), `${pref.name} data`);
    if (parsed.prefecture !== pref.name || !Array.isArray(parsed.rows)) {
      throw new Error(`${pref.code}.json: prefecture/rows mismatch for ${pref.name}`);
    }
    for (const row of parsed.rows) {
      if (row[0] === 0) emergency += 1;
      else if (row[0] === 1) shelter += 1;
      else throw new Error(`${pref.code}.json: unknown row kind ${row[0]}`);
    }
  }
  if (emergency !== manifest.counts?.emergency || shelter !== manifest.counts?.shelter) {
    throw new Error(
      `row counts (emergency=${emergency}, shelter=${shelter}) do not match ` +
        `manifest counts (${JSON.stringify(manifest.counts)})`,
    );
  }
  return manifest;
}

function main() {
  const outDir = parseArgs(process.argv.slice(2));
  assertSafeOutDir(outDir);
  const dataDir = resolveDataDir();
  const manifest = validateData(dataDir);

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(join(outDir, "data"), { recursive: true });
  cpSync(publicDir, outDir, { recursive: true });
  cpSync(join(dataDir, "manifest.json"), join(outDir, "data", "manifest.json"));
  let dataBytes = statSync(join(outDir, "data", "manifest.json")).size;
  for (const pref of PREFECTURES) {
    const dest = join(outDir, "data", `${pref.code}.json`);
    // Embed the generation date in each prefecture file itself:
    // manifest and prefecture data are cached independently on the
    // device, so freshness of the searched data must travel with it.
    const parsed = readJson(join(dataDir, `${pref.code}.json`), `${pref.name} data`);
    if (parsed.retrievedAt !== undefined && parsed.retrievedAt !== manifest.retrievedAt) {
      throw new Error(
        `${pref.code}.json retrievedAt (${parsed.retrievedAt}) does not match ` +
          `manifest retrievedAt (${manifest.retrievedAt}) — refusing to build ` +
          `with mixed-generation data`,
      );
    }
    const { prefecture, code, rows } = parsed;
    writeFileSync(dest, JSON.stringify({ prefecture, code, retrievedAt: manifest.retrievedAt, rows }));
    dataBytes += statSync(dest).size;
  }

  console.log(
    `built ${outDir}\n` +
      `  app shell: public/ -> ${outDir}\n` +
      `  data: 47 prefecture files + manifest.json ` +
      `(${(dataBytes / 1024 / 1024).toFixed(1)}MB, retrievedAt=${manifest.retrievedAt})\n` +
      `  serve with any static server, e.g.: python3 -m http.server 8080 --directory ${outDir}`,
  );
}

main();
