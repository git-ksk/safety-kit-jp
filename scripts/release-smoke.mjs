// Opt-in release acceptance; ordinary parallel tests do not run prepack.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packages = ["core", "data", "shelters", "watcher", "mcp", "cli"];
const registry = "https://registry.npmjs.org/";
const root = fileURLToPath(new URL("../", import.meta.url));
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const digest = (algorithm, bytes, encoding = "hex") =>
  createHash(algorithm).update(bytes).digest(encoding);

const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 30_000 });
assert.equal(git(["status", "--porcelain"]).trim(), "", "Use a clean checkout of the release candidate");
const commit = git(["rev-parse", "--verify", "HEAD"]).trim();
const temp = realpathSync(mkdtempSync(join(tmpdir(), "skj-package-smoke-")));

try {
  const source = join(temp, "source");
  const consumer = join(temp, "consumer");
  const tarballs = join(temp, "tarballs");
  const home = join(temp, "home");
  const cache = join(temp, "npm-cache");
  for (const dir of [source, consumer, tarballs, home]) mkdirSync(dir);
  const env = {
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(":"),
    HOME: home,
    TMPDIR: temp,
    LANG: "C.UTF-8",
    TZ: "UTC",
    npm_config_registry: registry,
    npm_config_cache: cache,
    npm_config_userconfig: join(home, "empty-user.npmrc"),
    npm_config_globalconfig: join(home, "empty-global.npmrc"),
    npm_config_fetch_retries: "0",
    npm_config_fetch_timeout: "30000",
    npm_config_update_notifier: "false",
  };
  const run = (cmd, args, options = {}) => {
    const { cwd = source, input, env: runEnv = env } = options;
    const result = spawnSync(cmd, args, {
      cwd, input, env: runEnv, encoding: "utf8", timeout: 180_000, maxBuffer: 8 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, cmd + " " + args[0] + ": " + (result.stderr || result.stdout));
    return result;
  };
  const npm = (args, options) => run("npm", [...args, "--no-audit", "--no-fund"], options);
  const archive = join(temp, "source.tar");
  git(["archive", "--format=tar", "--output=" + archive, commit]);
  run("tar", ["-xf", archive]);
  rmSync(archive);
  // The build starts from tracked bytes only, never local dist or node_modules.
  const workspace = readJson(join(source, "package.json"));
  const lock = readJson(join(source, "package-lock.json"));
  assert.equal(lock.lockfileVersion, 3, "Unexpected workspace lockfile format");
  const version = workspace.version;
  const consumerManifest = { name: "skj-acceptance", version: "0.0.0", private: true, dependencies: {} };
  const consumerPackages = {};
  const records = [];
  // npm ci warms an empty cache only from the commit's locked official-registry tarballs.
  for (const [key, item] of Object.entries(lock.packages)) {
    if (!key || key.startsWith("packages/")) continue;
    assert.match(key, /^node_modules\//);
    if (item.link) {
      assert.ok(packages.concat("pwa").some((name) => item.resolved === "packages/" + name), key);
      continue;
    }
    const url = new URL(item.resolved);
    assert.equal(url.origin, new URL(registry).origin, key);
    assert.equal(url.username + url.password + url.search + url.hash, "", key);
    assert.ok(url.pathname.endsWith(".tgz"), key);
    assert.match(item.integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/, key);
    if (!item.dev) consumerPackages[key] = item;
  }
  assert.equal(existsSync(join(source, ".npmrc")), false, "Unexpected project npm configuration");
  // Forward only the proxy settings (and the extra CA bundle a TLS-inspecting
  // proxy needs) to the registry fetch: environments that require a proxy
  // cannot reach the registry without them, while the locked tarball
  // integrity checks above still pin what is accepted. Every other step
  // (pack, consumer install, CLI/MCP) keeps the isolated env.
  const proxyEnv = Object.fromEntries(
    ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "no_proxy", "NO_PROXY", "NODE_EXTRA_CA_CERTS"]
      .filter((name) => process.env[name])
      .map((name) => [name, process.env[name]]),
  );
  npm(["ci", "--ignore-scripts"], { env: { ...env, ...proxyEnv } });

  for (const suffix of packages) {
    const dir = join(source, "packages", suffix);
    const sourcePkg = readJson(join(dir, "package.json"));
    const name = "@safety-kit-jp/" + suffix;
    assert.equal(sourcePkg.name, name);
    assert.equal(sourcePkg.version, version, name + ": version drift");
    assert.ok(!sourcePkg.private);
    assert.equal(existsSync(join(dir, ".npmrc")), false, "Unexpected package npm configuration");
    const [packed, ...unexpected] = JSON.parse(
      npm(["pack", "--offline", "--json", "--pack-destination", tarballs], { cwd: dir }).stdout,
    );
    assert.equal(unexpected.length, 0);
    assert.equal(packed.name, name);
    assert.equal(packed.version, version);
    assert.equal(packed.filename, "safety-kit-jp-" + suffix + "-" + version + ".tgz");
    const path = join(tarballs, packed.filename);
    const bytes = readFileSync(path);
    assert.equal(packed.size, bytes.length, name + ": archive size");
    assert.equal(packed.integrity, "sha512-" + digest("sha512", bytes, "base64"), name + ": integrity");
    assert.deepEqual(JSON.parse(run("tar", ["-xOf", path, "package/package.json"]).stdout), sourcePkg);
    const listed = new Set(run("tar", ["-tf", path]).stdout.trim().split("\n")
      .filter((entry) => !entry.endsWith("/")));
    assert.deepEqual(listed, new Set(packed.files.map((file) => "package/" + file.path)));
    for (const file of ["LICENSE", "README.md", sourcePkg.main, sourcePkg.types, ...Object.values(sourcePkg.bin ?? {})]) {
      assert.ok(listed.has("package/" + file.replace(/^\.\//, "")), name + ": missing " + file);
    }
    for (const [dep, range] of Object.entries(sourcePkg.dependencies ?? {})) {
      if (dep.startsWith("@safety-kit-jp/")) {
        assert.ok(packages.some((part) => dep === "@safety-kit-jp/" + part), dep);
        assert.equal(range, version, name + ": sibling pin");
      }
    }
    const resolved = "file:../tarballs/" + packed.filename;
    consumerManifest.dependencies[name] = resolved;
    consumerPackages["node_modules/" + name] = {
      ...lock.packages["packages/" + suffix], resolved, integrity: packed.integrity,
    };
    records.push({ name, version, sha256: digest("sha256", bytes), integrity: packed.integrity, size: bytes.length });
  }

  const manifestRel = "data/manifest.json";
  const sourceManifest = readJson(join(source, "packages", "data", manifestRel));
  // Offline smoke cannot resolve against the build workspace (even by absolute path).
  rmSync(source, { recursive: true });
  writeFileSync(join(consumer, "package.json"), JSON.stringify(consumerManifest));
  writeFileSync(join(consumer, "package-lock.json"), JSON.stringify({
    name: consumerManifest.name,
    version: consumerManifest.version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: consumerManifest.name, version: consumerManifest.version, dependencies: consumerManifest.dependencies },
      ...consumerPackages,
    },
  }));
  npm(["ci", "--offline", "--ignore-scripts"], { cwd: consumer });
  for (const [key, item] of Object.entries(consumerPackages)) {
    const installed = join(consumer, key);
    assert.ok(lstatSync(installed).isDirectory(), key + ": not a standalone installed package");
    assert.equal(realpathSync(installed), installed, key + ": link to another tree");
    assert.equal(readJson(join(installed, "package.json")).version, item.version, key + ": installed version");
  }
  assert.deepEqual(readJson(join(consumer, "node_modules/@safety-kit-jp/data", manifestRel)), sourceManifest);

  // Fail the focused test even if a child catches an unexpected network attempt.
  // This instrumentation is for the two Node processes, not an OS sandbox.
  const denyNetwork = join(temp, "deny-network.mjs");
  writeFileSync(denyNetwork, [
    'import net from "node:net";',
    'function deny() { console.error("Unexpected network attempt"); throw new Error("Offline smoke"); }',
    "net.Socket.prototype.connect = deny;",
    "globalThis.fetch = deny;",
  ].join("\n"));
  const offlineEnv = { ...env, NODE_OPTIONS: "--import=" + pathToFileURL(denyNetwork).href };
  const bin = (name, owner) => {
    const installedBin = join(consumer, "node_modules/.bin", name);
    assert.ok(realpathSync(installedBin).startsWith(
      join(consumer, "node_modules/@safety-kit-jp", owner) + sep,
    ), name + ": entry point escaped installed package");
    return installedBin;
  };
  // Fixed coordinates already exercised by the CLI/MCP repository tests; no geocoding.
  const lat = 35.4657;
  const lon = 139.6223;
  const cli = run(bin("safety-kit-jp", "cli"), [
    "shelters", "--lat", String(lat), "--lon", String(lon), "--limit", "1", "--json",
  ], { cwd: consumer, env: offlineEnv });
  assert.equal(cli.stderr, "");
  const cliResult = JSON.parse(cli.stdout);
  const protocolVersion = "2025-06-18";
  const req = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
  const input = [
    req(1, "initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "pack-smoke", version } }),
    { jsonrpc: "2.0", method: "notifications/initialized" },
    req(2, "tools/list"),
    req(3, "tools/call", { name: "search_shelters", arguments: { lat, lon, limit: 1 } }),
  ].map((line) => JSON.stringify(line)).join("\n") + "\n";
  const mcp = run(bin("safety-kit-jp-mcp", "mcp"), [], { cwd: consumer, input, env: offlineEnv });
  assert.equal(mcp.stderr, "");
  const messages = mcp.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(messages.map((message) => message.id), [1, 2, 3]);
  assert.ok(messages.every((message) => message.jsonrpc === "2.0" && !message.error));
  assert.equal(messages[0].result.protocolVersion, protocolVersion);
  assert.deepEqual(messages[0].result.serverInfo, { name: "safety-kit-jp", version });
  assert.ok(messages[1].result.tools.some((tool) => tool.name === "search_shelters"));
  assert.equal(messages[2].result.isError, false);
  const mcpResult = messages[2].result.structuredContent;
  for (const out of [cliResult, mcpResult]) {
    assert.equal(out.ok, true);
    assert.equal(out.data.hits.length, 1);
    assert.ok(Number.isFinite(out.data.hits[0].distanceKm) && out.data.hits[0].distanceKm >= 0);
    assert.deepEqual(out.source, {
      name: sourceManifest.source.name, url: sourceManifest.source.publicPageUrl, retrievedAt: sourceManifest.retrievedAt,
    });
    assert.match(out.disclaimer, /公式の緊急速報/);
    assert.equal(out.dataFreshness.freshness, "known");
    assert.equal(out.dataFreshness.retrievedAt, sourceManifest.retrievedAt);
  }
  for (const field of ["data", "source", "disclaimer", "dataFreshness", "dataUpdateCheck"]) {
    assert.deepEqual(mcpResult[field], cliResult[field], "CLI/MCP disagreement: " + field);
  }
  const npmVersion = npm(["--version", "--offline"], { cwd: consumer }).stdout.trim();
  console.log(JSON.stringify({ commit, node: process.version, npm: npmVersion, version, packages: records,
    consumer: "offline-ignore-scripts", shelterHits: cliResult.data.hits.length, networkAttempts: 0 }));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
