#!/usr/bin/env node
/**
 * Assemble the offline PWA into dist/ (or --out <dir>):
 *   dist/index.html, app.js, logic.js, style.css, manifest.webmanifest,
 *   service-worker.js, icons/   (app shell, from ../public)
 *   dist/data/manifest.json + dist/data/01.json..47.json
 *                               (legacy v1 path old shells fetch)
 *   dist/data/v2/manifest.json + dist/data/v2/01.json..47.json
 *                               (only for a v2 generation; full rows)
 *   dist/data/pet-status.json   (pet-accompaniment overlay)
 *                               (copied from @safety-kit-jp/data)
 * A separate update-check.json record file next to the bundled
 * manifest (Q-04) is folded into both distributed manifests when it
 * is valid and bound to this generation, so the PWA displays the
 * weekly check result like CLI/MCP; see update-check-merge.mjs.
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
import { closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DISASTER_TYPES,
  PREFECTURES,
  manifestTextProblem,
  parseJsonStrict,
  parsePetStatusOverlay,
  parseRow,
} from "../public/logic.js";
import { mergeSeparateUpdateCheck } from "./update-check-merge.mjs";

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

const isChild = (path, root) => path.startsWith(root + sep);
const isSameOrChild = (path, root) => path === root || isChild(path, root);

function canonicalPath(path) {
  const existing = existsEntry(path);
  if (existing) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(canonicalPath(parent), basename(path));
}

// Unknown populated destinations are not build artifacts. Compare with
// the generated tree layout as well as its markers so extra files are
// not discarded when a previously generated directory was reused.
function knownBuildLayout(outDir) {
  const root = new Set(readdirSync(outDir));
  if (root.size === 0) return true;
  if (!["index.html", "service-worker.js", "data"].every(name => root.has(name))) return false;
  const compare = (dir, source) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) return false;
      const sourcePath = join(source, entry.name);
      if (!existsEntry(sourcePath)) return false;
      const expected = lstatSync(sourcePath);
      if (entry.isDirectory() && expected.isDirectory()) {
        if (!compare(join(dir, entry.name), sourcePath)) return false;
      } else if (!entry.isFile() || !expected.isFile()) return false;
    }
    return true;
  };
  for (const entry of readdirSync(outDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) return false;
    if (entry.name === "data" && entry.isDirectory()) {
      const expected = new Set(["manifest.json", "pet-status.json", ...PREFECTURES.map(p => `${p.code}.json`)]);
      const files = readdirSync(join(outDir, "data"), { withFileTypes: true });
      if (!files.some(file => file.name === "manifest.json") ||
          files.some(file => file.name === "v2"
            ? !file.isDirectory()
            : !file.isFile() || !expected.has(file.name))) return false;
      // A previous v2 build's versioned set is a known layout only
      // when complete: manifest + 47 prefecture files, nothing else.
      if (files.some(file => file.name === "v2")) {
        const v2Expected = new Set(["manifest.json", ...PREFECTURES.map(p => `${p.code}.json`)]);
        const v2Files = readdirSync(join(outDir, "data", "v2"), { withFileTypes: true });
        if (v2Files.length !== v2Expected.size ||
            v2Files.some(file => !file.isFile() || !v2Expected.has(file.name))) return false;
      }
    } else {
      const inShell = join(publicDir, entry.name);
      if (!existsEntry(inShell)) return false;
      const type = lstatSync(inShell);
      if (entry.isDirectory() && type.isDirectory()) {
        if (!compare(join(outDir, entry.name), inShell)) return false;
      } else if (!entry.isFile() || !type.isFile()) return false;
    }
  }
  return true;
}

function assertSafeOutDir(requestedOut, dataDir) {
  if (existsEntry(requestedOut) && !lstatSync(requestedOut).isDirectory()) {
    throw new Error("--out must be a directory, not a file or symbolic link");
  }
  const outDir = canonicalPath(requestedOut);
  const packageRoot = realpathSync(packageDir);
  const tempRoot = realpathSync(tmpdir());
  const areas = ["dist", "dist-shelters-only"].map(name => join(packageRoot, name));
  const insidePackage = isSameOrChild(outDir, packageRoot);
  const permitted = insidePackage ? areas.includes(outDir) :
    isChild(outDir, tempRoot) && !isSameOrChild(packageRoot, outDir);
  const dataRoot = canonicalPath(dataDir);
  if (!permitted || isSameOrChild(dataRoot, outDir) || isSameOrChild(outDir, dataRoot)) {
    throw new Error("--out must be a PWA dist directory or a separate subdirectory of the OS temp dir");
  }
  if (existsEntry(outDir) && !knownBuildLayout(outDir)) {
    throw new Error("--out already contains files outside the expected PWA build layout; choose a new directory");
  }
  return outDir;
}

function readJson(path, label) {
  if (!existsSync(path)) throw new Error(`${label} not found: ${path}`);
  try {
    return parseJsonStrict(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${label} is not valid JSON (${path}): ${e.message}`);
  }
}

const MAX_UPDATE_CHECK_BYTES = 64 * 1024;

// Optional sidecar: open without following a leaf symlink or waiting on a
// FIFO, then inspect and read the same descriptor. A size check alone is
// insufficient if the file grows during reading.
function readSeparateUpdateCheck(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_UPDATE_CHECK_BYTES) return null;
    const buffer = Buffer.allocUnsafe(MAX_UPDATE_CHECK_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read === 0) break;
      total += read;
    }
    if (total > MAX_UPDATE_CHECK_BYTES) return null;
    return buffer.subarray(0, total).toString("utf8");
  } finally {
    closeSync(fd);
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
  // One generation per build: rows (and a declared file version,
  // when present) must match the manifest's row format. Mixed or
  // mismatched rows could present 未収録 conditions as 記載なし or
  // drop stated ones, so refuse instead of shipping them.
  const manifestVersion =
    manifest.rowFormatVersion === undefined ? 1 : manifest.rowFormatVersion;
  const expectedRowLength = manifestVersion === 2 ? 11 : 8;
  if (
    (Object.hasOwn(parsed, "rowFormatVersion") &&
      parsed.rowFormatVersion !== manifestVersion) ||
    parsed.rows.some((row) => !Array.isArray(row) || row.length !== expectedRowLength)
  ) {
    throw new Error(
      `${pref.code}.json: row format does not match manifest generation (v${manifestVersion}) — refusing to build with mixed-generation data`,
    );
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
  // Apply the same metadata text checks as browser display and save.
  const textProblem = manifestTextProblem(manifest);
  if (textProblem === "type") {
    throw new Error("data manifest source or metadata field is not a string");
  }
  if (textProblem === "control") {
    throw new Error("data manifest source or retrievedAt contains a control character");
  }
  // An absent rowFormatVersion is the legacy v1 generation; an
  // unknown version is never guessed at (mirrors the data reader).
  const manifestVersion =
    manifest.rowFormatVersion === undefined ? 1 : manifest.rowFormatVersion;
  if (manifestVersion !== 1 && manifestVersion !== 2) {
    throw new Error(
      `data manifest rowFormatVersion ${JSON.stringify(manifest.rowFormatVersion)} is unknown (expected 1 or 2)`,
    );
  }
  const expectedOrder = DISASTER_TYPES.map((t) => t.id);
  if (JSON.stringify(manifest.disasterMaskOrder) !== JSON.stringify(expectedOrder)) {
    throw new Error(
      `disasterMaskOrder mismatch: manifest=${JSON.stringify(manifest.disasterMaskOrder)} ` +
        `pwa=${JSON.stringify(expectedOrder)} — refusing to build with wrong filter semantics`,
    );
  }
  // Q-04 slice 9: adopt the separate update-check record file when
  // it is valid for this generation (same rules as the data loader),
  // so a no-diff success or later failure reaches the PWA display
  // without rewriting the bundled manifest or its retrievedAt. A
  // missing, oversized, or malformed sidecar leaves the manifest
  // exactly as before; it never blocks the build or erases a valid
  // bundled record.
  const sidecarPath = join(dataDir, "update-check.json");
  try {
    const text = readSeparateUpdateCheck(sidecarPath);
    if (text !== null) {
      const merged = mergeSeparateUpdateCheck(manifest, parseJsonStrict(text));
      if (merged !== null) manifest.updateCheck = merged;
    }
  } catch {
    // Missing, unreadable or broken sidecar: keep the bundled record.
  }
  let emergency = 0;
  let shelter = 0;
  for (const pref of PREFECTURES) {
    const counts = readBuildPrefecture(dataDir, manifest, pref);
    emergency += counts.emergency;
    shelter += counts.shelter;
  }
  assertBuildCounts(manifest, emergency, shelter);
  // Full build only: the pet-accompaniment overlay is validated with the same
  // fail-closed rules the app applies at runtime (sourced
  // allowed/not-allowed records only; unknown is derived, never
  // stored). Shipping a dist/ whose pet data is missing or malformed
  // would silently downgrade every shelter to 不明.
  if (sheltersOnly) return { manifest, pet: null, petParsed: null };
  const petParsed = readJson(join(dataDir, "pet-status.json"), "pet-status overlay");
  let pet;
  try {
    pet = parsePetStatusOverlay(petParsed);
  } catch (e) {
    throw new Error(`pet-status.json is invalid: ${e.message}`);
  }
  return { manifest, pet, petParsed };
}

function assertBuildCounts(manifest, emergency, shelter) {
  if (emergency !== manifest.counts?.emergency || shelter !== manifest.counts?.shelter) {
    throw new Error(
      `row counts (emergency=${emergency}, shelter=${shelter}) do not match ` +
        `manifest counts (${JSON.stringify(manifest.counts)})`,
    );
  }
}

function prepareSheltersOnlyShell(outDir) {
  // The published profile is shelter search plus the explicitly
  // operated online basemap only. Address search, hazard coloring,
  // and pet-accompaniment data/UI remain excluded below.
  const indexPath = join(outDir, "index.html");
  const html = readFileSync(indexPath, "utf8");
  const fullOnly = /<!-- full-pwa:start -->.*?<!-- full-pwa:end -->\n?/gs;
  const sections = html.match(fullOnly) || [];
  if (sections.length !== 6 ||
      sections.filter((section) => /basemap/.test(section)).length !== 2) {
    throw new Error("Unexpected number of optional feature UI sections");
  }
  // Keep the two basemap sections (stylesheet links and panel/scripts)
  // without their full-build markers. Strip every other marked section;
  // the header disclosure is replaced with the public profile's sole
  // external-send feature so address/hazard wording cannot leak in.
  const limited = html.replace(fullOnly, (section) => {
    if (/basemap/.test(section)) {
      return section
        .replace("<!-- full-pwa:start -->\n", "")
        .replace("<!-- full-pwa:end -->\n", "");
    }
    if (section.includes("外部サービスを使う3機能")) {
      return "      外部送信機能は、検索後の標準表示（設定で停止可）・明示操作の背景地図だけです。背景地図は\n" +
        "      おおよその位置が分かるタイル座標を国土地理院へ送信します\n" +
        "      （下記の注意を参照）。\n";
    }
    return section.endsWith("\n") ? "\n" : "";
  })
    .replace('<html lang="ja">', '<html lang="ja" data-profile="shelters-only">')
    .replace(/<meta http-equiv="Content-Security-Policy" content="[^"]*">/,
      `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' https://cyberjapandata.gsi.go.jp; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'">`)
    .replace("データ出典情報・ペット同行データ・選択中の都道府県データ",
      "データ出典情報と選択中の都道府県データ")
    .replace('<p id="manifest-date">', '<p>都道府県のデータを取得すると、配信元にファイルのリクエストとIPアドレスが伝わります。検索の緯度・経度は送信しません。</p>\n    <p id="manifest-date">');
  if (!limited.includes('data-profile="shelters-only"') ||
    !limited.includes("Content-Security-Policy") ||
    /id="(?:pet-only|geocode|hazard|include-landslide|include-inland-flood)"/.test(limited) ||
    /geocode[.]csis|disaportaldata/.test(limited) ||
    !limited.includes('id="basemap-show"') ||
    !limited.includes('id="basemap-view"') ||
    !limited.includes("vendor/leaflet-1.9.4/leaflet.js") ||
    !limited.includes("https://cyberjapandata.gsi.go.jp")) {
    throw new Error("Shelters-only shell lacks the basemap or contains an excluded feature");
  }
  writeFileSync(indexPath, limited);
  // Different names prevent either build from replacing the other
  // build’s data or deleting its caches during activation.
  for (const name of ["logic.js", "service-worker.js"]) {
    const file = join(outDir, name);
    const contents = readFileSync(file, "utf8");
    if (!contents.includes("safety-kit-jp-shell-v102") ||
      !contents.includes("safety-kit-jp-data-")) {
      throw new Error(`Unexpected cache naming in ${name}`);
    }
    const fullShellFiles = /^  "(?:basemap(?:\.js|-ui\.js|\.css)|vendor\/leaflet-1\.9\.4\/leaflet\.(?:js|css))", \/\/ full-pwa only\n/gm;
    if ((contents.match(fullShellFiles) || []).length !== 5) {
      throw new Error(`Unexpected full-only shell assets in ${name}`);
    }
    // The public shell moves from v94 to v95 for the basemap-auto
    // checkbox label (Q-07 real-browser acceptance, #447); the changed
    // full development shell moves from v101 to v102. Keep the five basemap /
    // Leaflet assets in the public precache and drop only their
    // full-build marker comments.
    writeFileSync(file, contents.replace(fullShellFiles, (line) =>
        line.replace(", // full-pwa only", ","))
      .replace("safety-kit-jp-shell-v102", "safety-kit-jp-shell-v95")
      .replaceAll("safety-kit-jp-", "safety-kit-shelters-"));
  }
  const appPath = join(outDir, "app.js");
  const app = readFileSync(appPath, "utf8");
  const basemapLocationHooks = /^[ \t]*window\.dispatchEvent\?\.\(new (?:Event|CustomEvent)\("basemap-(?:coordinates-changed|browse-started|results-changed|location-changed)"(?:, \{ detail: \{ (?:groups|location)(?:: null)? \} \})?\)\); \/\/ full-pwa only\n/gm;
  if ((app.match(basemapLocationHooks) || []).length !== 9) {
    throw new Error("Unexpected basemap location hooks");
  }
  // The public basemap needs the same result/coordinate notifications
  // as the full build; retain all nine hooks without the marker.
  writeFileSync(appPath, app.replace(basemapLocationHooks, (line) =>
    line.replace(" // full-pwa only", "")));
  // The full build's address-search and hazard-tile code is copied
  // verbatim and only gated at runtime, so its endpoint strings would
  // otherwise ship in the published artifact. Neutralize them in the
  // shelters-only build (fail-closed if gated code ever runs: the
  // replacement is not a fetchable URL, and CSP blocks it anyway),
  // then prove no excluded host remains in any text asset.
  for (const name of ["app.js", "logic.js", "service-worker.js", "style.css", "manifest.webmanifest"]) {
    const file = join(outDir, name);
    const neutralized = readFileSync(file, "utf8")
      .replaceAll("https://geocode.csis.u-tokyo.ac.jp", "about:invalid#geocoding-disabled")
      .replaceAll("geocode.csis.u-tokyo.ac.jp", "geocoding-disabled.invalid")
      .replaceAll("https://disaportaldata.gsi.go.jp", "about:invalid#hazard-tiles-disabled")
      .replaceAll("disaportaldata.gsi.go.jp", "hazard-tiles-disabled.invalid");
    if (/geocode[.]csis|disaportaldata/.test(neutralized)) {
      throw new Error(`Excluded service endpoint remains in shelters-only ${name}`);
    }
    writeFileSync(file, neutralized);
  }
}

function assemble(outDir, dataDir, manifest, petParsed, sheltersOnly) {
  mkdirSync(join(outDir, "data"), { recursive: true });
  cpSync(publicDir, outDir, { recursive: true });
  if (sheltersOnly) prepareSheltersOnlyShell(outDir);
  const manifestVersion =
    manifest.rowFormatVersion === undefined ? 1 : manifest.rowFormatVersion;
  // Generation-separated distribution (A2): data/ is the legacy path
  // old shells fetch, so it always carries v1 rows. A v2 generation
  // additionally ships its full rows under data/v2/; the legacy copy
  // is a projection that drops only the condition columns (old
  // shells read them as 未収録, never as 記載なし), so an old shell
  // can never be handed 11-column rows it cannot describe. Counts,
  // attribution and retrievedAt stay identical across both paths:
  // they describe the same generation.
  const legacyManifest = manifestVersion === 2
    ? {
        ...manifest,
        rowFormatVersion: 1,
        rowFormat:
          "[kind(0=指定緊急避難場所,1=指定避難所), name, address, lat, lon, disasterMask, municipality, commonId]",
      }
    : manifest;
  writeFileSync(join(outDir, "data", "manifest.json"), JSON.stringify(legacyManifest));
  let dataBytes = statSync(join(outDir, "data", "manifest.json")).size;
  const prefectureSha256 = {};
  if (manifestVersion === 2) mkdirSync(join(outDir, "data", "v2"), { recursive: true });
  if (petParsed) {
    writeFileSync(join(outDir, "data", "pet-status.json"), JSON.stringify(petParsed));
    dataBytes += statSync(join(outDir, "data", "pet-status.json")).size;
  }
  let emergency = 0;
  let shelter = 0;
  for (const pref of PREFECTURES) {
    const dest = join(outDir, "data", `${pref.code}.json`);
    // Embed the generation date in each prefecture file itself:
    // manifest and prefecture data are cached independently on the
    // device, so freshness of the searched data must travel with it.
    const checked = readBuildPrefecture(dataDir, manifest, pref);
    const { prefecture, code, rows } = checked.parsed;
    emergency += checked.emergency;
    shelter += checked.shelter;
    writeFileSync(dest, JSON.stringify({
      prefecture,
      code,
      retrievedAt: manifest.retrievedAt,
      rowFormatVersion: 1,
      rows: manifestVersion === 2 ? rows.map((row) => row.slice(0, 8)) : rows,
    }));
    dataBytes += statSync(dest).size;
    if (manifestVersion === 2) {
      const v2Dest = join(outDir, "data", "v2", `${pref.code}.json`);
      const content = JSON.stringify({
        prefecture,
        code,
        retrievedAt: manifest.retrievedAt,
        rowFormatVersion: 2,
        rows,
      });
      prefectureSha256[code] = createHash("sha256").update(content).digest("hex");
      writeFileSync(v2Dest, content);
      dataBytes += statSync(v2Dest).size;
    }
  }

  assertBuildCounts(manifest, emergency, shelter);
  if (manifestVersion === 2) {
    // The manifest identifies the exact distributed bytes, rather than
    // assuming that a timestamp and row count uniquely identify the data.
    const v2Manifest = join(outDir, "data", "v2", "manifest.json");
    writeFileSync(v2Manifest, JSON.stringify({ ...manifest, prefectureSha256 }));
    dataBytes += statSync(v2Manifest).size;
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
  const { outDir: requestedOut, sheltersOnly } = parseArgs(process.argv.slice(2));
  const dataDir = resolveDataDir();
  const outDir = assertSafeOutDir(requestedOut, dataDir);
  const { manifest, pet, petParsed } = validateData(dataDir, sheltersOnly);
  const parent = dirname(outDir);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, ".safety-kit-pwa-"));
  const next = join(staging, "next");
  const previous = join(staging, "previous");
  let preservePrevious = false;
  let dataBytes;
  try {
    dataBytes = assemble(next, dataDir, manifest, petParsed, sheltersOnly);
    if (assertSafeOutDir(requestedOut, dataDir) !== outDir) {
      throw new Error("--out changed while building; refusing to replace it");
    }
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
