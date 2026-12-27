import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Q-09 slice 3: pin the set of external hosts that appear literally in
// shipped code (runtime endpoints, attribution links, and spec
// references in comments alike). Adding a new literal host must be a
// deliberate change here and in PRIVACY.md's per-route disclosure, not
// a silent side effect. User-configured endpoints (watcher webhook /
// ntfy URLs from the operator's own config) are not literals and are
// covered by the privacy-doc route test instead.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// host -> why it may appear. Every entry must still occur (stale
// entries fail), and no other host may occur.
const allowedHttpsHosts = new Map([
  ["www.data.jma.go.jp", "JMA disaster-information XML feeds"],
  ["xml.kishou.go.jp", "JMA XML specifications and samples (reference)"],
  ["www.jma.go.jp", "JMA explanatory pages (reference)"],
  ["api.p2pquake.net", "P2P earthquake information API"],
  ["disaportaldata.gsi.go.jp", "GSI hazard-map raster tiles"],
  ["disaportal.gsi.go.jp", "GSI hazard-map attribution / terms"],
  ["cyberjapandata2.gsi.go.jp", "GSI elevation API"],
  ["cyberjapandata.gsi.go.jp", "GSI elevation API documentation"],
  ["hinanmap.gsi.go.jp", "GSI shelter data source / attribution"],
  ["maps.gsi.go.jp", "GSI municipality names (reference only)"],
  ["www.gsi.go.jp", "GSI attribution"],
  ["geocode.csis.u-tokyo.ac.jp", "CSIS simple geocoding"],
  ["www.j-shis.bosai.go.jp", "J-SHIS seismic hazard API"],
  ["www.wbgt.env.go.jp", "MOE WBGT / heat-alert files"],
  ["github.com", "project repository links"],
  ["ntfy.sh", "watcher notification example (operator-configured)"],

]);

// These literals are present only in these unmodified pinned files.
// They are not an allowlist for project code or other vendored files.
const leafletDir = join(root, "packages/pwa/public/vendor/leaflet-1.9.4");
const vendorHttpsHosts = new Map([
  ["leafletjs.com", join(leafletDir, "leaflet.js")],
  ["bugs.chromium.org", join(leafletDir, "leaflet.css")],
  ["bugzilla.mozilla.org", join(leafletDir, "leaflet.css")],
]);

// Release acceptance is an opt-in developer operation. This official npm
// registry host may occur only in the release smoke script, not in any
// user-facing runtime, build script or other route.
const releaseSmokeRegistry = "registry.npmjs.org";
const releaseSmokeScript = join(root, "scripts/release-smoke.mjs");

// Plain http may appear only as XML namespace identifiers, which are
// never fetched. Any other http:// literal is a downgrade risk.
const allowedHttpHosts = new Map([
  ["xml.kishou.go.jp", "JMA XML namespace identifiers"],
  ["www.w3.org", "XML / SVG namespace identifiers"],
]);

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesUnder(join(dir, entry.name))
      : /\.(?:ts|js|mjs|html|css|json)$/.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  );
}

function scannedFiles() {
  const packages = readdirSync(join(root, "packages"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const dirs = [
    ...packages.filter((name) => name !== "pwa")
      .map((name) => join(root, "packages", name, "src")),
    join(root, "packages/pwa/public"),
    join(root, "packages/pwa/scripts"),
    join(root, "packages/data/scripts"),
    join(root, "scripts"),
  ];
  return dirs.flatMap(filesUnder);
}

test("literal external hosts in shipped code match the allowlist", () => {
  const files = scannedFiles();
  assert.ok(files.length > 30, `scan found only ${files.length} files`);
  const seenHttps = new Set();
  const seenHttp = new Set();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/https:\/\/([A-Za-z0-9.-]+)/g)) {
      seenHttps.add(match[1]);
      assert.ok(
        allowedHttpsHosts.has(match[1]) || vendorHttpsHosts.get(match[1]) === file ||
          (match[1] === releaseSmokeRegistry && file === releaseSmokeScript),
        `${file.slice(root.length + 1)}: unlisted https host ${match[1]} ` +
          "(add it here and to PRIVACY.md, or remove it)",
      );
    }
    for (const match of text.matchAll(/http:\/\/([A-Za-z0-9.-]+)/g)) {
      seenHttp.add(match[1]);
      assert.ok(
        allowedHttpHosts.has(match[1]),
        `${file.slice(root.length + 1)}: http host ${match[1]} is not a ` +
          "known namespace identifier",
      );
    }
  }
  for (const host of allowedHttpsHosts.keys()) {
    assert.ok(seenHttps.has(host), `stale allowlist entry: ${host}`);
  }
  for (const host of vendorHttpsHosts.keys()) {
    assert.ok(seenHttps.has(host), `stale vendor allowlist entry: ${host}`);
  }
  assert.ok(seenHttps.has(releaseSmokeRegistry), "stale release-smoke registry allowlist entry");
  for (const host of allowedHttpHosts.keys()) {
    assert.ok(seenHttp.has(host), `stale http allowlist entry: ${host}`);
  }
});
