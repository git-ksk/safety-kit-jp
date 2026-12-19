#!/usr/bin/env node
// Local-only development overlay. Neither ordinary PWA build imports this.
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parseJsonStrict } from "../../public/logic.js";

const ORIGIN = "http://127.0.0.1:48319";
const WORKER = "postal-preview-worker.js";
const BOOT = "postal-preview-bootstrap.mjs";
const MODULE = "postal-assist.mjs";
const SAMPLE = "postal-sample.mjs";
const CSS = "postal-assist.css";
const here = dirname(fileURLToPath(import.meta.url));

function spliceOne(source, marker, replacement) {
  if (source.indexOf(marker) === -1 || source.indexOf(marker) !== source.lastIndexOf(marker)) {
    throw new Error(`Preview overlay expected one marker: ${marker}`);
  }
  return source.replace(marker, () => replacement);
}

function existsEntry(path) {
  try { lstatSync(path); return true; }
  catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function fixture(name) {
  const path = join(here, name);
  if (!lstatSync(path).isFile()) throw new Error(`Not a regular experiment asset: ${name}`);
  return path;
}

function build() {
  const argv = process.argv.slice(2);
  if (argv.length !== 2 || argv[0] !== "--out" || !isAbsolute(argv[1])) {
    throw new Error("usage: node build.mjs --out <fresh absolute directory under OS temp>");
  }
  const temp = realpathSync(tmpdir());
  const requested = resolve(argv[1]);
  const parent = realpathSync(dirname(requested));
  if (parent !== temp && !parent.startsWith(temp + sep)) {
    throw new Error("The preview output must be under the OS temp directory.");
  }
  const out = join(parent, basename(requested));
  if (!out.startsWith(temp + sep) || existsEntry(out)) {
    throw new Error("Choose a fresh preview output directory; nothing will be overwritten.");
  }

  const controls = readFileSync(fixture("postal-controls.html"), "utf8");
  const assets = [MODULE, SAMPLE];
  assets.forEach(fixture);
  if (existsSync(join(here, CSS))) { fixture(CSS); assets.push(CSS); }
  for (const name of [MODULE, SAMPLE]) {
    const checked = spawnSync(process.execPath, ["--check", fixture(name)], { stdio: "inherit" });
    if (checked.error) throw checked.error;
    if (checked.status !== 0) throw new Error(`Invalid prototype module: ${name}`);
  }

  const staging = mkdtempSync(join(parent, ".safety-postal-preview-"));
  const next = join(staging, "site");
  let reserved = false;
  try {
    const built = spawnSync(process.execPath, [
      resolve(here, "../../scripts/build.mjs"), "--out", next,
    ], { stdio: "inherit" });
    if (built.error) throw built.error;
    if (built.status !== 0) throw new Error("The normal PWA staging build failed.");
    const read = (name) => readFileSync(join(next, name), "utf8");
    const write = (name, content) => writeFileSync(join(next, name), content);

    for (const name of [...assets, WORKER, BOOT]) {
      if (existsEntry(join(next, name))) throw new Error(`Preview asset would collide: ${name}`);
    }

    const index = read("index.html");
    const geocode = '      <button id="geocode" type="button">';
    let html = spliceOne(index, geocode, `${controls.trimEnd()}\n${geocode}`);
    html = spliceOne(html, '  <script type="module" src="app.js"></script>',
      `  <script type="module" src="${BOOT}"></script>`);
    html = spliceOne(html, "</head>", `${assets.includes(CSS)
      ? `  <link rel="stylesheet" href="${CSS}">\n` : ""}</head>`);
    html = spliceOne(html, "  <header>", '  <header>\n    <p role="note">開発用試作・郵便番号は一部のサンプルのみ（全国版ではありません）</p>');
    html = spliceOne(html, "<title>避難場所検索（オフライン） | safety-kit-jp</title>",
      "<title>開発用試作：郵便番号入力補助 | safety-kit-jp</title>");

    const manifest = parseJsonStrict(read("manifest.webmanifest"));
    manifest.name = "開発用試作：郵便番号入力補助";
    manifest.short_name = "郵便番号試作";
    const boot = `if (location.origin !== ${JSON.stringify(ORIGIN)}) {
  document.querySelector("main")?.remove();
  const message = document.createElement("p");
  message.textContent = "この試作は専用のローカルプレビューでのみ利用できます。";
  document.querySelector("header")?.append(message);
} else {
  await import("./app.js");
  await import("./${MODULE}");
}
`;
    const app = spliceOne(read("app.js"), 'register("service-worker.js")', `register("${WORKER}")`);
    const rawLogic = read("logic.js");
    const rawWorker = read("service-worker.js");
    const rev = createHash("sha256").update(html).update(app).update(rawLogic).update(rawWorker)
      .update(boot).update(JSON.stringify(manifest));
    for (const name of assets) rev.update(name).update(readFileSync(fixture(name)));
    const suffix = rev.digest("hex").slice(0, 16);
    const shellName = rawLogic.match(/safety-kit-jp-shell-v\d+/u)?.[0];
    if (!shellName || !rawWorker.includes(shellName)) throw new Error("Missing matching stock cache names.");
    const isolate = (source) => source
      .replaceAll(shellName, `${shellName}-${suffix}`)
      .replaceAll("safety-kit-jp-", "safety-kit-postal-preview-");

    let worker = isolate(rawWorker);
    worker = spliceOne(worker, '  "app.js",',
      ["app.js", BOOT, ...assets].map(name => `  "${name}",`).join("\n"));
    const jsMimeMarker = 'pathname.endsWith(".js")';
    if (worker.split(jsMimeMarker).length - 1 !== 2) throw new Error("Unexpected worker MIME checks.");
    worker = worker.replaceAll(jsMimeMarker, '(pathname.endsWith(".js") || pathname.endsWith(".mjs"))');
    worker = spliceOne(worker, String.raw`app\.js`, String.raw`postal-preview-bootstrap\.mjs`);
    worker = spliceOne(worker, "const scope = self.registration.scope;",
      `const scope = self.registration.scope;\nif (new URL(scope).origin !== ${JSON.stringify(ORIGIN)}) throw new Error("Not the local postal preview origin");`);
    write("index.html", html);
    write("app.js", app);
    write("logic.js", isolate(rawLogic));
    write("manifest.webmanifest", JSON.stringify(manifest, null, 2) + "\n");
    write(BOOT, boot);
    write(WORKER, worker);
    rmSync(join(next, "service-worker.js"));
    for (const name of assets) copyFileSync(fixture(name), join(next, name));

    // Reserve the fresh destination exclusively; never rename on top of an
    // unrelated empty directory. The temporary staging is ours to clean up.
    mkdirSync(out);
    reserved = true;
    for (const name of readdirSync(next)) renameSync(join(next, name), join(out, name));
    reserved = false;
    console.log(`\nPostal development preview only: ${out}`);
    console.log(`python3 -m http.server 48319 --bind 127.0.0.1 --directory ${JSON.stringify(out)}`);
    console.log(`Open ${ORIGIN}/ . Do not publish or bundle this output.`);
  } finally {
    if (reserved) rmSync(out, { recursive: true, force: true });
    rmSync(staging, { recursive: true, force: true });
  }
}

try { build(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
