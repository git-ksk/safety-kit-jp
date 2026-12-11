#!/usr/bin/env node
/**
 * Assemble the offline PWA into dist/ (or --out <dir>):
 *   dist/index.html, app.js, logic.js, style.css, manifest.webmanifest,
 *   service-worker.js, icons/   (app shell, from ../public)
 *   dist/data/manifest.json + dist/data/01.json..47.json
 *   dist/data/pet-status.json   (pet-accompaniment overlay)
 *                               (copied from @safety-kit-jp/data)
 *
 * Dependency-free. Fail-closed: the build refuses to produce a dist/
 * when the bundled data is missing or inconsistent (manifest attribution
 * / retrieval date, disaster-mask order, all 47 prefecture files, row
 * counts vs manifest counts, pet overlay records without an official
 * source name/URL/verification date), because a silently broken dataset in an
 * offline disaster app is worse than a failed build.
 *
 * Serve dist/ with any static file server, e.g.:
 *   python3 -m http.server 8080 --directory packages/pwa/dist
 * Service workers require HTTPS or localhost.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DISASTER_TYPES,
  PREFECTURES,
  parsePetStatusOverlay,
  parseRow,
} from "../public/logic.js";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = join(packageDir, "public");

function parseArgs(argv) {
  let out;
  let sheltersOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out") {
      if (out !== undefined) throw new Error("--out may only be specified once");
      const directory = argv[i + 1];
      if (!directory?.trim() || directory.trimStart().startsWith("-")) {
        throw new Error("--out requires a directory path (use ./ before a name that starts with a hyphen)");
      }
      out = resolve(directory);
      i += 1;
    } else if (argv[i] === "--shelters-only" && !sheltersOnly) {
      sheltersOnly = true;
    } else {
      throw new Error(`unknown argument: ${argv[i]} (usage: build.mjs [--shelters-only] [--out <dir>])`);
    }
  }
  return { outDir: out ?? join(packageDir, sheltersOnly ? "dist-shelters-only" : "dist"), sheltersOnly };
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

// Compare absolute instants like the updater, CLI and browser cache.
function generationTime(value) {
  return typeof value === "string" ? Date.parse(value) : NaN;
}

function assertGeneration(parsed, manifest, code) {
  const expected = generationTime(manifest.retrievedAt);
  if (!Number.isFinite(expected) ||
      (Object.hasOwn(parsed, "retrievedAt") && generationTime(parsed.retrievedAt) !== expected)) {
    throw new Error(`${code}.json: mismatched or invalid retrievedAt — refusing to build with mixed-generation data`);
  }
}

// Treat inputs as build-ready only if every row is displayable in the
// app and the per-prefecture identity and count match the manifest.
function readBuildPrefecture(dataDir, manifest, pref) {
  const parsed = readJson(join(dataDir, `${pref.code}.json`), `${pref.name} data`);
  if (parsed?.prefecture !== pref.name || parsed?.code !== pref.code) {
    throw new Error(`${pref.code}.json: prefecture name or code mismatch for ${pref.name}`);
  }
  assertGeneration(parsed, manifest, pref.code);
  const expected = manifest.prefectureCounts?.[pref.name];
  if (!Array.isArray(parsed.rows) || !Number.isInteger(expected) ||
      expected <= 0 || parsed.rows.length !== expected) {
    throw new Error(`${pref.code}.json: row count mismatch for ${pref.name}`);
  }
  let emergency = 0;
  for (const row of parsed.rows) {
    if (!parseRow(row, pref.name)) throw new Error(`${pref.code}.json: malformed shelter row`);
    if (row[0] === 0) emergency += 1;
  }
  return { parsed, emergency, shelter: parsed.rows.length - emergency };
}

function validateData(dataDir, sheltersOnly) {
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
    const counts = readBuildPrefecture(dataDir, manifest, pref);
    emergency += counts.emergency;
    shelter += counts.shelter;
  }
  if (emergency !== manifest.counts?.emergency || shelter !== manifest.counts?.shelter) {
    throw new Error(
      `row counts (emergency=${emergency}, shelter=${shelter}) do not match ` +
        `manifest counts (${JSON.stringify(manifest.counts)})`,
    );
  }
  // Full build only: the pet-accompaniment overlay is validated with the same
  // fail-closed rules the app applies at runtime (sourced
  // allowed/not-allowed records only; unknown is derived, never
  // stored). Shipping a dist/ whose pet data is missing or malformed
  // would silently downgrade every shelter to 不明.
  if (sheltersOnly) return { manifest, pet: null };
  const petParsed = readJson(join(dataDir, "pet-status.json"), "pet-status overlay");
  let pet;
  try {
    pet = parsePetStatusOverlay(petParsed);
  } catch (e) {
    throw new Error(`pet-status.json is invalid: ${e.message}`);
  }
  return { manifest, pet };
}

function prepareSheltersOnlyShell(outDir) {
  const indexPath = join(outDir, "index.html");
  const html = readFileSync(indexPath, "utf8");
  const fullOnly = /<!-- full-pwa:start -->.*?<!-- full-pwa:end -->/gs;
  if ((html.match(fullOnly) || []).length !== 4) {
    throw new Error("Unexpected number of optional feature UI sections");
  }
  const limited = html.replace(fullOnly, "")
    .replace('<html lang="ja">', '<html lang="ja" data-profile="shelters-only">')
    .replace('<meta charset="utf-8">', `<meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'">`)
    .replace("データ出典情報・ペット同行データ・選択中の都道府県データ",
      "データ出典情報と選択中の都道府県データ")
    .replace('<p id="data-date">', '<p>都道府県のデータを取得すると、配信元にファイルのリクエストとIPアドレスが伝わります。検索の緯度・経度は送信しません。</p>\n    <p id="data-date">');
  if (!limited.includes('data-profile="shelters-only"') ||
    !limited.includes("Content-Security-Policy") ||
    /id="(?:pet-only|geocode|hazard|include-landslide)"/.test(limited) ||
    /geocode[.]csis|disaportaldata/.test(limited)) {
    throw new Error("Shelters-only shell contains an excluded feature or lacks its isolation policy");
  }
  writeFileSync(indexPath, limited);
  // Different names prevent either build from replacing the other
  // build’s data or deleting its caches during activation.
  for (const name of ["logic.js", "service-worker.js"]) {
    const file = join(outDir, name);
    const contents = readFileSync(file, "utf8");
    if (!contents.includes("safety-kit-jp-shell-") ||
      !contents.includes("safety-kit-jp-data-")) {
      throw new Error(`Unexpected cache naming in ${name}`);
    }
    writeFileSync(file, contents.replaceAll("safety-kit-jp-", "safety-kit-shelters-"));
  }
}

function assemble(outDir, dataDir, manifest, pet, sheltersOnly) {
  mkdirSync(join(outDir, "data"), { recursive: true });
  cpSync(publicDir, outDir, { recursive: true });
  if (sheltersOnly) prepareSheltersOnlyShell(outDir);
  cpSync(join(dataDir, "manifest.json"), join(outDir, "data", "manifest.json"));
  let dataBytes = statSync(join(outDir, "data", "manifest.json")).size;
  if (pet) {
    cpSync(join(dataDir, "pet-status.json"), join(outDir, "data", "pet-status.json"));
    dataBytes += statSync(join(outDir, "data", "pet-status.json")).size;
  }
  for (const pref of PREFECTURES) {
    const dest = join(outDir, "data", `${pref.code}.json`);
    // Embed the generation date in each prefecture file itself:
    // manifest and prefecture data are cached independently on the
    // device, so freshness of the searched data must travel with it.
    const { parsed: { prefecture, code, rows } } = readBuildPrefecture(dataDir, manifest, pref);
    writeFileSync(dest, JSON.stringify({ prefecture, code, retrievedAt: manifest.retrievedAt, rows }));
    dataBytes += statSync(dest).size;
  }

  return dataBytes;
}

function existsEntry(path) {
  try { lstatSync(path); return true; }
  catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function main() {
  const { outDir, sheltersOnly } = parseArgs(process.argv.slice(2));
  assertSafeOutDir(outDir);
  const dataDir = resolveDataDir();
  const { manifest, pet } = validateData(dataDir, sheltersOnly);
  const parent = dirname(outDir);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, ".safety-kit-pwa-"));
  const next = join(staging, "next");
  const previous = join(staging, "previous");
  let preservePrevious = false;
  let dataBytes;
  try {
    dataBytes = assemble(next, dataDir, manifest, pet, sheltersOnly);
    const replacing = existsEntry(outDir);
    if (replacing) renameSync(outDir, previous);
    try {
      renameSync(next, outDir);
    } catch (error) {
      if (replacing) {
        try { renameSync(previous, outDir); }
        catch (restoreError) {
          preservePrevious = true;
          throw new AggregateError([error, restoreError], `Could not replace output or restore it. Previous build retained at ${previous}`);
        }
      }
      throw error;
    }
  } finally {
    if (!preservePrevious) rmSync(staging, { recursive: true, force: true });
  }

  console.log(
    `built ${outDir}\n` +
      `  app shell: public/ -> ${outDir}\n` +
      `  data: 47 prefecture files + manifest.json${pet ? " + pet-status.json" : ""} ` +
      `(${(dataBytes / 1024 / 1024).toFixed(1)}MB, retrievedAt=${manifest.retrievedAt})\n` +
      (pet ? `  pet records=${pet.coverage.records} [allowed=${pet.coverage.allowed}, not-allowed=${pet.coverage.notAllowed}]\n` : "") +
      `  serve with any static server, e.g.: python3 -m http.server 8080 --directory ${outDir}`,
  );
}

main();
