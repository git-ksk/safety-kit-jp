import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const docsDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const PAGES = [
  "index.html",
  "api.html",
  "cli.html",
  "mcp.html",
  "guides.html",
  "sources.html",
  "disclaimer.html",
];
const read = (name) => readFileSync(join(docsDir, name), "utf8");

test("docs: all pages, stylesheet, .nojekyll and architecture.svg exist", () => {
  for (const name of [...PAGES, "style.css", ".nojekyll", "architecture.svg"]) {
    assert.ok(existsSync(join(docsDir, name)), `missing docs/${name}`);
  }
});

test("docs: internal links and assets resolve (including anchors)", () => {
  for (const page of PAGES) {
    const html = read(page);
    for (const m of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      const ref = m[1];
      if (/^(https?:|mailto:)/.test(ref)) continue;
      const [file, anchor] = ref.split("#");
      const target = file === "" ? page : file;
      assert.ok(
        existsSync(join(docsDir, target)),
        `${page}: broken link ${ref}`,
      );
      if (anchor) {
        assert.ok(
          read(target).includes(`id="${anchor}"`),
          `${page}: missing anchor ${ref}`,
        );
      }
    }
  }
});

test("docs: no external resources (no CDN, fonts, or analytics)", () => {
  for (const page of PAGES) {
    const html = read(page);
    assert.ok(
      !/<(?:link|script|img)[^>]+(?:href|src)="https?:/i.test(html),
      `${page}: external resource reference`,
    );
    assert.ok(!/<script/i.test(html), `${page}: unexpected <script>`);
  }
  assert.ok(!/url\(\s*['"]?https?:/i.test(read("style.css")), "style.css: external url()");
});

test("docs: every page carries attribution and the emergency disclaimer", () => {
  for (const page of PAGES) {
    const html = read(page);
    assert.ok(html.includes("出典：国土地理院"), `${page}: missing GSI attribution`);
    assert.ok(html.includes("気象庁"), `${page}: missing JMA attribution`);
    assert.ok(html.includes("P2P地震情報"), `${page}: missing P2P attribution`);
    assert.ok(html.includes("防災科学技術研究所 J-SHIS"), `${page}: missing J-SHIS attribution`);
    assert.ok(
      html.includes("公式の緊急速報") && html.includes("代替ではありません"),
      `${page}: missing emergency disclaimer`,
    );
    assert.ok(html.includes('lang="ja"'), `${page}: missing lang="ja"`);
    assert.ok(html.includes('name="viewport"'), `${page}: missing viewport`);
  }
});

test("docs: sources and disclaimer pages keep the fail-closed caveats", () => {
  const sources = read("sources.html");
  for (const s of [
    "ハザードマップポータルサイト",
    "公式に公開されたAPIではなく",
    "CSISシンプルジオコーディング実験を利用",
    "試験公開",
    "PDL1.0",
    "同梱・再配布せず",
    "1分10リクエスト",
  ]) {
    assert.ok(sources.includes(s), `sources.html: missing ${s}`);
  }
  // Shelter counts in docs are rounded （約X.X万件） and derived from
  // the data manifest, so the weekly data auto-update does not break
  // this test on small count changes. Exact counts live in the
  // manifest, not hard-coded here.
  const manifest = JSON.parse(
    readFileSync(
      join(docsDir, "..", "packages", "data", "data", "manifest.json"),
      "utf8",
    ),
  );
  const rounded = (n) => `約${(n / 10_000).toFixed(1)}万件`;
  for (const page of ["sources.html", "index.html"]) {
    const html = read(page);
    assert.ok(
      html.includes(rounded(manifest.counts.emergency)),
      `${page}: emergency count ${rounded(manifest.counts.emergency)} (from manifest) missing`,
    );
    assert.ok(
      html.includes(rounded(manifest.counts.shelter)),
      `${page}: shelter count ${rounded(manifest.counts.shelter)} (from manifest) missing`,
    );
  }
  const disclaimer = read("disclaimer.html");
  for (const s of ["安全を意味しません", "0mではありません", "0%ではありません", "同行不可を意味しません"]) {
    assert.ok(disclaimer.includes(s), `disclaimer.html: missing ${s}`);
  }
});

test("docs: documented API / CLI / MCP surface is present", () => {
  const api = read("api.html");
  for (const s of ["getWarnings", "getQuakes", "getHazardAt", "geocodeAddress", "getElevation", "getSeismicHazard", "localizeWarning", "formatWarnings", "searchShelters", "loadManifest", "loadPrefectureRows", "PREFECTURES", "HazardTileCache", "tileCache"]) {
    assert.ok(api.includes(s), `api.html: missing ${s}`);
  }
  const cli = read("cli.html");
  for (const s of ["shelters", "warnings", "quakes", "hazard", "elevation", "seismic", "watch", "update-data", "--pet", "--lang", "--address", "--dry-run"]) {
    assert.ok(cli.includes(s), `cli.html: missing ${s}`);
  }
  const mcp = read("mcp.html");
  for (const s of ["search_shelters", "get_warnings", "get_quakes", "get_hazard", "geocode_address", "get_elevation", "get_seismic_hazard"]) {
    assert.ok(mcp.includes(s), `mcp.html: missing ${s}`);
  }
});

test("docs: stated pet-overlay record count matches bundled data", () => {
  // The pet overlay grew 2 -> 532 records on 2026-12-09, but nine
  // documents kept saying 現在2件. Any 現在N件 / 収録はN件 claim in
  // the READMEs and docs pages must equal the bundled record count,
  // so the next data expansion cannot leave stale counts behind.
  const root = join(docsDir, "..");
  const pet = JSON.parse(
    readFileSync(join(root, "packages/data/data/pet-status.json"), "utf8"),
  );
  const count = pet.records.length;
  const files = [
    "README.md",
    ...PAGES.map((p) => `docs/${p}`),
    "packages/cli/README.md",
    "packages/data/README.md",
    "packages/mcp/README.md",
    "packages/shelters/README.md",
  ];
  let claims = 0;
  for (const f of files) {
    const text = readFileSync(join(root, f), "utf8");
    for (const m of text.matchAll(/(?:現在|収録は)\s*\**(\d[\d,]*)件/g)) {
      claims++;
      assert.equal(
        Number(m[1].replaceAll(",", "")),
        count,
        `${f}: states ${m[0]} but pet-status.json has ${count} records`,
      );
    }
  }
  assert.ok(claims >= 5, `expected several count claims, found ${claims}`);
});
