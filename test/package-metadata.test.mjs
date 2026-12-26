import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Distribution metadata lock: every publishable package must carry the
// fields npm shows (description/keywords/homepage/bugs/repository) and
// publishConfig.access=public (scoped packages default to restricted),
// plus a LICENSE file in the tarball. Internal dependencies must pin
// the exact workspace version so a partial publish cannot resolve a
// mismatched sibling. The PWA is private and exempt from publishing
// fields, but still carries repository metadata.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const PUBLISHABLE = ["core", "data", "shelters", "cli", "mcp", "watcher"];
const REPO = "https://github.com/git-ksk/safety-kit-jp";

test("publishable packages carry complete npm metadata", () => {
  const versions = new Map();
  for (const name of PUBLISHABLE) {
    const dir = join(root, "packages", name);
    const pkg = readJson(join(dir, "package.json"));
    versions.set(pkg.name, pkg.version);
    assert.equal(pkg.name, `@safety-kit-jp/${name}`);
    assert.ok(!pkg.private, `${name}: must not be private`);
    assert.ok(
      typeof pkg.description === "string" && pkg.description.length >= 40,
      `${name}: description missing/short`,
    );
    assert.ok(
      Array.isArray(pkg.keywords) && pkg.keywords.length >= 3,
      `${name}: keywords missing`,
    );
    assert.equal(pkg.license, "MIT", `${name}: license`);
    assert.ok(existsSync(join(dir, "LICENSE")), `${name}: LICENSE file missing`);
    assert.ok(existsSync(join(dir, "README.md")), `${name}: README missing`);
    assert.equal(pkg.homepage, `${REPO}/tree/main/packages/${name}#readme`);
    assert.deepEqual(pkg.bugs, { url: `${REPO}/issues` });
    assert.deepEqual(pkg.repository, {
      type: "git",
      url: `git+${REPO}.git`,
      directory: `packages/${name}`,
    });
    assert.deepEqual(
      pkg.publishConfig,
      { access: "public" },
      `${name}: scoped packages need explicit public access`,
    );
    assert.equal(pkg.engines?.node, ">=20", `${name}: engines`);
    assert.ok(
      Array.isArray(pkg.files) && pkg.files.length > 0,
      `${name}: files allowlist missing`,
    );
  }
  // One version across the workspace, internal deps pinned to it.
  // Root and the private PWA follow the same version so the repo tag
  // vX.Y.Z names exactly one workspace state (VERSIONING.md).
  const workspaceVersion = [...versions.values()][0];
  assert.equal(new Set(versions.values()).size, 1, "workspace versions diverge");
  assert.equal(
    readJson(join(root, "package.json")).version,
    workspaceVersion,
    "root package version diverges from the workspace version",
  );
  assert.equal(
    readJson(join(root, "packages", "pwa", "package.json")).version,
    workspaceVersion,
    "pwa version diverges from the workspace version",
  );
  for (const name of PUBLISHABLE) {
    const pkg = readJson(join(root, "packages", name, "package.json"));
    for (const [dep, range] of Object.entries(pkg.dependencies ?? {})) {
      if (dep.startsWith("@safety-kit-jp/")) {
        assert.equal(range, versions.get(dep), `${name}: ${dep} not pinned`);
      }
    }
  }
});

test("publishable packages build on prepack and pack their entry files", () => {
  // Without prepack, publishing from a clean tree (dist gitignored)
  // would ship a tarball with no entry files; stale dist likewise.
  for (const name of PUBLISHABLE) {
    const dir = join(root, "packages", name);
    const pkg = readJson(join(dir, "package.json"));
    // --force matters: plain `tsc -b .` is incremental and will not
    // re-emit a deleted dist/, shipping an entry-less tarball.
    assert.match(pkg.scripts?.prepack ?? "", /tsc -b \. --force/, `${name}: prepack must force-build`);
    // --ignore-scripts: do not actually rebuild dist/ here — test
    // files run in parallel and CLI tests spawn dist/cli.js, so a
    // concurrent force-rebuild races them. The prepack assertion
    // above covers clean-tree publish; this checks the packed file
    // list against the built tree.
    const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: dir, encoding: "utf8", timeout: 120_000,
    });
    const packed = new Set(JSON.parse(out)[0].files.map((f) => f.path));
    const entries = [pkg.main, pkg.types, ...Object.values(pkg.bin ?? {})]
      .filter(Boolean)
      .map((p) => p.replace(/^\.\//, ""));
    for (const entry of entries) {
      assert.ok(packed.has(entry), `${name}: packed tarball missing ${entry}`);
    }
  }
});

test("root and pwa stay private with repository metadata", () => {
  const rootPkg = readJson(join(root, "package.json"));
  assert.equal(rootPkg.private, true);
  assert.equal(rootPkg.repository?.url, `git+${REPO}.git`);
  const pwa = readJson(join(root, "packages", "pwa", "package.json"));
  assert.equal(pwa.private, true);
  assert.equal(pwa.publishConfig, undefined);
  assert.equal(pwa.repository?.directory, "packages/pwa");
  assert.match(pwa.description, /shelters-only build includes only the basemap/);
  assert.doesNotMatch(pwa.description, /shelters-only build does not include those functions/);
});

test("package-lock workspace entries stay in sync with package.json", () => {
  // A stale lock entry silently ships the wrong shape to `npm ci`
  // consumers (e.g. the CLI bin once pointed at dist/index.js in the
  // lock after package.json moved it to dist/cli.js). npm only
  // rewrites these entries on install/update, so pin them here.
  const lock = readJson(join(root, "package-lock.json"));
  const entries = [["", join(root, "package.json")]];
  for (const name of [...PUBLISHABLE, "pwa"]) {
    entries.push([`packages/${name}`, join(root, "packages", name, "package.json")]);
  }
  for (const [key, path] of entries) {
    const pkg = readJson(path);
    const locked = lock.packages?.[key];
    assert.ok(locked, `${key || "root"}: missing from package-lock.json`);
    for (const field of [
      "name", "version", "license", "engines", "bin",
      "dependencies", "devDependencies", "workspaces",
    ]) {
      assert.deepEqual(
        locked[field], pkg[field],
        `${key || "root"}: package-lock ${field} diverges from package.json (run npm install)`,
      );
    }
  }
});

// Q-09 slice 4: pin the external dependency inventory. The only
// external runtime dependency is fast-xml-parser (core); everything
// else is a workspace sibling. A new external dependency — direct or
// transitive in the lockfile — must be a deliberate, reviewed change
// (supply-chain surface, audit, terms), never a silent side effect of
// an unrelated edit. `npm audit` reported 0 vulnerabilities on
// 2026-12-19; that is a point-in-time result, not a standing claim.
test("external dependency inventory is exactly the reviewed set", () => {
  const packageNames = readdirSync(join(root, "packages"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const externalRuntime = {};
  for (const name of packageNames) {
    const pkg = readJson(join(root, "packages", name, "package.json"));
    for (const field of [
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
      "bundledDependencies",
    ]) {
      assert.equal(pkg[field], undefined, `${name}: unexpected ${field}`);
    }
    const external = Object.keys(pkg.dependencies ?? {})
      .filter((dep) => !dep.startsWith("@safety-kit-jp/"))
      .sort();
    if (external.length > 0) externalRuntime[name] = external;
  }
  assert.deepEqual(externalRuntime, { core: ["fast-xml-parser"] });

  const rootPkg = readJson(join(root, "package.json"));
  assert.equal(rootPkg.dependencies, undefined, "root: no runtime deps");
  assert.deepEqual(Object.keys(rootPkg.devDependencies).sort(), [
    "@types/node",
    "typescript",
  ]);

  const lock = readJson(join(root, "package-lock.json"));
  const lockedExternal = Object.keys(lock.packages)
    .filter((key) => key.startsWith("node_modules/"))
    .map((key) => key.slice("node_modules/".length))
    .filter((name) => !name.startsWith("@safety-kit-jp/"))
    .sort();
  assert.deepEqual(lockedExternal, [
    "@nodable/entities",
    "@types/node",
    "anynum",
    "fast-xml-builder",
    "fast-xml-parser",
    "is-unsafe",
    "path-expression-matcher",
    "strnum",
    "typescript",
    "undici-types",
    "xml-naming",
  ]);
  // Every locked external package carries registry integrity metadata.
  for (const name of lockedExternal) {
    const entry = lock.packages[`node_modules/${name}`];
    assert.match(entry.resolved ?? "", /^https:\/\/registry\.npmjs\.org\//, name);
    assert.match(entry.integrity ?? "", /^sha512-/, name);
  }
});
