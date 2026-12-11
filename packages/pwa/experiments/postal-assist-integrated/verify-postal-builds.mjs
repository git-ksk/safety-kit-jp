#!/usr/bin/env node
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { resolve, join, relative } from "node:path";

const [full, limited, trial] = process.argv.slice(2);
if (!full || !limited || !trial || process.argv.length !== 5) {
  console.error("usage: node verify-postal-builds.mjs <normal-dir> <shelters-only-dir> <dev-trial-dir>");
  process.exit(2);
}
const dirs = [full, limited, trial].map(dir => resolve(dir));
assert.equal(new Set(dirs).size, 3, "supply three separate build directories");

async function readAssets(dir) {
  const files = [];
  async function walk(root) {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      const path = join(root, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files.push(relative(dir, path));
    }
  }
  await walk(dir);
  const index = await readFile(join(dir, "index.html"), "utf8");
  const sources = files.filter(file => /\.(?:js|mjs|css|html|webmanifest)$/iu.test(file));
  const code = await Promise.all(sources.map(async file => ({
    file,
    content: await readFile(join(dir, file), "utf8"),
  })));
  return { files, index, code };
}
const [normal, sheltersOnly, dev] = await Promise.all(dirs.map(readAssets));
const prototypeMarker = /postal-assist|postal-sample|postal-preview-|郵便番号で町名の入力を補助/u;
for (const [label, asset] of [["normal", normal], ["shelters-only", sheltersOnly]]) {
  assert.deepEqual(asset.files.filter(file => prototypeMarker.test(file)), [], `${label} leaked trial asset(s)`);
  assert.deepEqual(asset.code.filter(({ content }) => prototypeMarker.test(content)).map(({ file }) => file),
    [], `${label} leaked trial DOM/script/stylesheet/precache reference(s)`);
}
assert.match(normal.index, /id=["']address["']/u, "normal manual address path moved unexpectedly");
assert.doesNotMatch(sheltersOnly.index, /id=["']address["']/u, "limited build acquired an online address path");
assert.match(dev.index, /id=["']address["']/u, "trial must use the normal address field");
assert.match(dev.index, /id=["']geocode["']/u, "trial must keep explicit geocoding");
assert.match(dev.index, /id=["']postal-assist["']/u, "trial panel missing");
assert.match(dev.index, /<script[^>]*\bsrc=["'][^"']*postal-preview-bootstrap\.mjs["']/u, "trial bootstrap is not loaded");
for (const asset of ["postal-assist.mjs", "postal-sample.mjs", "postal-preview-bootstrap.mjs", "postal-preview-worker.js"]) {
  assert.equal(dev.files.filter(file => file.split(/[\\/]/u).at(-1) === asset).length, 1, `missing/duplicate trial asset: ${asset}`);
}
const runtime = dev.code.find(({ file }) => file.split(/[\\/]/u).at(-1) === "postal-assist.mjs");
assert.match(runtime.content, /[.]\/postal-sample[.]mjs/u, "trial data should be loaded from a bundled relative asset");
const bootstrap = dev.code.find(({ file }) => file === "postal-preview-bootstrap.mjs")?.content ?? "";
assert.match(bootstrap, /http:\/\/127[.]0[.]0[.]1:48319/u, "trial addresses should be constrained to the authorized local origin");
assert.match(bootstrap, /[.]\/postal-assist[.]mjs/u, "trial bootstrap must load the postal aid");
const worker = dev.code.find(({ file }) => file === "postal-preview-worker.js")?.content ?? "";
assert.match(worker, /safety-kit-postal-preview-/u, "local trial must use its own cache namespace");
assert.match(worker, /http:\/\/127[.]0[.]0[.]1:48319/u, "worker must also be constrained to the local origin");
assert.ok(!dev.files.includes("service-worker.js"), "trial must not expose the stock service worker");
for (const asset of ["postal-assist.mjs", "postal-sample.mjs"]) {
  assert.ok(worker.includes(asset), `offline trial worker does not cache ${asset}`);
}
console.log("Postal build isolation passed for normal, shelters-only, and isolated development trial.");
