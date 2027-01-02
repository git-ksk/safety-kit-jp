import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultDeps, handleMessage } from "../../packages/mcp/dist/index.js";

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
    assert.ok(html.includes("CSISシンプルジオコーディング実験を利用"), `${page}: missing CSIS notice`);
    assert.ok(html.includes('href="https://geocode.csis.u-tokyo.ac.jp/"'), `${page}: missing CSIS link`);
    assert.ok(html.includes("標高API"), `${page}: missing elevation attribution`);
    assert.ok(html.includes("ペット同行可否は各自治体の公式情報"), `${page}: missing pet attribution`);
    assert.ok(html.includes("safety-kit-jp が加工して作成"), `${page}: missing processing notice`);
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
    "実験のため予告なく制限・停止",
    "CSISシンプルジオコーディング実験を利用",
    "試験公開",
    "PDL1.0",
    "同梱・再配布せず",
    "1分10リクエスト",
    "取得間隔60秒以上は公式条件ではなく",
    "1日10GB以上のダウンロード",
    "宅地建物取引業者が重要事項説明をする際には利用できません",
    "xml.kishou.go.jp/xmlpull.html",
    "eqvol_l.xml",
    "VTSE41/VTSE42",
    "simple-geocoding-tems-of-use",
    "j-shis.bosai.go.jp/en/agreement",
    "条件付公開",
    "神奈川・京都・和歌山・広島・長崎・鳥取",
    "TERMS.md",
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
  for (const s of ["getWarnings", "getTsunami", "getQuakes", "getHazardAt", "geocodeAddress", "getElevation", "getSeismicHazard", "localizeWarning", "formatWarnings", "searchShelters", "loadManifest", "loadPrefectureRows", "PREFECTURES", "HazardTileCache", "tileCache"]) {
    assert.ok(api.includes(s), `api.html: missing ${s}`);
  }
  const cli = read("cli.html");
  for (const s of ["shelters", "warnings", "quakes", "tsunami", "hazard", "elevation", "seismic", "watch", "update-data", "--pet", "--lang", "--address", "--dry-run"]) {
    assert.ok(cli.includes(s), `cli.html: missing ${s}`);
  }
  const mcp = read("mcp.html");
  for (const s of ["search_shelters", "get_warnings", "get_quakes", "get_tsunami", "get_typhoons", "get_river_flood_forecasts", "get_hazard", "geocode_address", "get_elevation", "get_seismic_hazard"]) {
    assert.ok(mcp.includes(s), `mcp.html: missing ${s}`);
  }
});

test("docs: MCP reference and package guide list exactly the tools exposed by MCP", async () => {
  const reply = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, defaultDeps);
  const expected = reply.result.tools.map(tool => tool.name).sort();
  assert.ok(expected.length > 0);
  const names = (text, pattern) => [...text.matchAll(pattern)].map(match => match[1]).sort();
  assert.deepEqual(names(read("mcp.html"), /<tr><td><code>([a-z_]+)<\/code><\/td>/g), expected);
  const guide = readFileSync(join(docsDir, "..", "packages", "mcp", "README.md"), "utf8");
  assert.deepEqual(names(guide, /^\| `([a-z_]+)` \|/gm), expected);
});

test("docs: cli.html usage rows list every flag from the CLI help", () => {
  // The help text in packages/cli/src/index.ts is the source of truth for
  // the flag surface. Every --flag on a subcommand's usage line(s) must
  // appear in that subcommand's row of the cli.html table, so adding a
  // flag without documenting it fails here instead of drifting silently
  // (this is how --json/--quiet/--include-landslide went missing).
  const src = readFileSync(
    join(docsDir, "..", "packages", "cli", "src", "index.ts"),
    "utf8",
  );
  const usageStart = src.indexOf("使い方:");
  assert.ok(usageStart >= 0, "cli src: usage block not found");
  const usageBlock = src.slice(usageStart, src.indexOf("\n\n", usageStart));
  const flagsByCommand = new Map();
  let current = null;
  for (const line of usageBlock.split("\n")) {
    const m = line.match(/^\s{2}safety-kit-jp ([a-z-]+)\b/);
    if (m) {
      current = m[1];
      flagsByCommand.set(current, new Set());
    }
    if (!current) continue;
    for (const f of line.matchAll(/--[a-z][a-z-]*/g)) {
      flagsByCommand.get(current).add(f[0]);
    }
  }
  assert.ok(flagsByCommand.size >= 9, "cli src: expected all subcommands");
  const cli = read("cli.html");
  for (const [command, flags] of flagsByCommand) {
    const row = cli.match(
      new RegExp(`<tr><td><code>${command}</code></td>[\\s\\S]*?</tr>`),
    );
    assert.ok(row, `cli.html: no table row for ${command}`);
    for (const flag of flags) {
      assert.ok(
        row[0].includes(flag),
        `cli.html: ${command} row is missing ${flag} from the CLI help`,
      );
    }
  }
});

test("docs: stated pet-overlay counts match bundled data by claim kind", () => {
  // Counts are rows, not facilities, and allowed/not-allowed are
  // different claims: 収録N行 must equal the record count, 可N行 the
  // allowed count, 不可N行 the not-allowed count, 施設数はN the
  // distinct (municipality, name) count. A bare 現在N件 claim is
  // ambiguous (total? allowed?) and must not come back.
  const root = join(docsDir, "..");
  const pet = JSON.parse(
    readFileSync(join(root, "packages/data/data/pet-status.json"), "utf8"),
  );
  const expected = {
    total: pet.records.length,
    allowed: pet.records.filter((r) => r.status === "allowed").length,
    notAllowed: pet.records.filter((r) => r.status === "not-allowed").length,
    facilities: new Set(
      pet.records.map((r) => `${r.municipality}\0${r.name}`),
    ).size,
  };
  const files = [
    "README.md",
    ...PAGES.map((p) => `docs/${p}`),
    "packages/cli/README.md",
    "packages/data/README.md",
    "packages/mcp/README.md",
    "packages/shelters/README.md",
  ];
  const claims = { total: 0, allowed: 0, notAllowed: 0, facilities: 0 };
  const check = (file, kind, stated, text) => {
    claims[kind]++;
    assert.equal(
      Number(stated.replaceAll(",", "")),
      expected[kind],
      `${file}: states ${text} but pet-status.json ${kind} is ${expected[kind]}`,
    );
  };
  for (const f of files) {
    const text = readFileSync(join(root, f), "utf8");
    for (const m of text.matchAll(/収録\s*\**(\d[\d,]*)行/g)) {
      check(f, "total", m[1], m[0]);
    }
    for (const m of text.matchAll(/(?<!不)可(\d[\d,]*)行/g)) {
      check(f, "allowed", m[1], m[0]);
    }
    for (const m of text.matchAll(/不可(\d[\d,]*)行/g)) {
      check(f, "notAllowed", m[1], m[0]);
    }
    for (const m of text.matchAll(/施設数は(\d[\d,]*)/g)) {
      check(f, "facilities", m[1], m[0]);
    }
    assert.ok(
      !/(?:現在|収録は)\s*\**\d[\d,]*件/.test(text),
      `${f}: ambiguous bare count claim (現在N件) — state 収録N行（可N行・不可N行）`,
    );
  }
  assert.ok(claims.total >= 5, `expected several total claims, found ${claims.total}`);
  assert.ok(claims.allowed >= 5, `expected several allowed claims, found ${claims.allowed}`);
  assert.ok(claims.notAllowed >= 5, `expected several not-allowed claims, found ${claims.notAllowed}`);
});

test("docs: public shelters-only PWA is linked and labelled as limited", () => {
  const appUrl = "https://git-ksk.github.io/safety-kit-jp/app/";
  for (const page of ["index.html", "guides.html"]) {
    const html = read(page);
    assert.ok(html.includes(`href="${appUrl}"`), `${page}: missing public PWA link`);
    assert.ok(html.includes("避難所検索と背景地図の限定版"), `${page}: limited-edition label missing`);
    assert.ok(
      html.includes("住所検索・ハザード確認・ペット同行表示は含みません"),
      `${page}: excluded features not stated`,
    );
  }
  const readme = readFileSync(join(docsDir, "..", "README.md"), "utf8");
  assert.ok(readme.includes(appUrl), "README.md: missing public PWA URL");
  const pwaReadme = readFileSync(
    join(docsDir, "..", "packages", "pwa", "README.md"),
    "utf8",
  );
  assert.ok(pwaReadme.includes(appUrl), "packages/pwa/README.md: missing public PWA URL");
  assert.ok(
    !pwaReadme.includes("未公開のため現時点では開けません"),
    "packages/pwa/README.md: stale unpublished claim",
  );
});

test("docs: quickstart is the shortest offline path in README and docs (Q-11 slice 1)", () => {
  const readme = readFileSync(join(docsDir, "..", "README.md"), "utf8");
  const start = readme.indexOf("まず試す最短手順");
  assert.ok(start >= 0, "README quickstart missing");
  const codeStart = readme.indexOf("```bash", start);
  const section = readme.slice(codeStart, readme.indexOf("```", codeStart + 7));
  const order = ["node --version", "git clone", "cd safety-kit-jp", "npm install", "npm run build", "shelters --lat"];
  let pos = -1;
  for (const step of order) {
    const next = section.indexOf(step, pos + 1);
    assert.ok(next > pos, `README quickstart order: ${step}`);
    pos = next;
  }
  assert.ok(!section.includes("npm run update-data"), "update-data must stay out of the quickstart");
  assert.ok(!section.includes("npm test"), "npm test must stay out of the quickstart");
  assert.ok(readme.includes("Node.js 20以上"), "README must state Node 20+");
  assert.ok(readme.includes("npm未公開のため"), "README must explain npx unavailability");
  assert.ok(readme.includes("dist/cli.js"), "README must cover the missing-dist case");
  const examples = readme.slice(readme.indexOf("ほかのCLIの使い方"), readme.indexOf("## 使い方（ライブラリ）"));
  assert.match(examples, /```bash\n(?:(?!^```).*\n)*?node packages\/cli\/dist\/cli\.js shelters [^\n]*--type tsunami\n[\s\S]*?^\x60{3}$\n\n災害種別:/m);
  let open = false;
  for (const line of readme.split("\n")) {
    if (line.startsWith("```")) open = !open;
    if (line === "## 使い方（ライブラリ）") assert.equal(open, false);
  }
  assert.equal(open, false, "top-level code fences must balance");
  const index = read("index.html");
  const pre = index.slice(index.indexOf("はじめ方"), index.indexOf("パッケージ構成"));
  assert.ok(!pre.includes("npm test\n"), "docs quickstart must not run the full test suite first");
  assert.ok(pre.includes("node --version"), "docs quickstart must check Node version");
});

test("docs: clean-environment onboarding fixes stay in place (Q-11 slice 2, #450)", () => {
  const root = join(docsDir, "..");
  const cliReadme = readFileSync(join(root, "packages", "cli", "README.md"), "utf8");
  // The bare bin name is not on PATH in a plain clone; the README must say so
  // instead of claiming the bin works right after build.
  assert.ok(!cliReadme.includes("ビルド後は `safety-kit-jp` コマンド（bin）としても実行できます"));
  assert.ok(cliReadme.includes("cloneしただけの環境ではPATHに入らない"));
  assert.ok(cliReadme.includes("node packages/cli/dist/cli.js"));
  assert.ok(!cliReadme.includes("照会系8サブコマンド"), "stale subcommand count");
  assert.ok(cliReadme.includes("照会系14サブコマンド"));
  // docs pages that start mid-procedure must state the prerequisites.
  assert.ok(read("cli.html").includes("Node.js 20以上でリポジトリをクローンし、リポジトリのルートで"));
  assert.ok(read("guides.html").includes("npm run build</code> を済ませてから実行します"));
  // release-smoke keeps its isolated env: it must not inherit proxy/CA
  // settings from the ambient environment. Proxy-required environments are
  // documented as unmeasured in VERSIONING.md instead.
  const smoke = readFileSync(join(root, "scripts", "release-smoke.mjs"), "utf8");
  assert.ok(!smoke.includes("proxyEnv"), "release-smoke must not forward proxy settings");
  assert.ok(!smoke.includes("NODE_EXTRA_CA_CERTS"));
  assert.ok(smoke.includes('npm(["ci", "--ignore-scripts"]);'));
  const versioning = readFileSync(join(root, "VERSIONING.md"), "utf8");
  assert.ok(versioning.includes("proxy必須または追加CAが要る環境では実行できず"));
  assert.ok(versioning.includes("未測として記録します"));
  // The isolated-browser QA runner must not auto-disable the Chrome sandbox
  // for root; non-root re-measurement is recorded as not yet done.
  const isolated = readFileSync(join(root, "packages", "pwa", "qa", "isolated-browser.mjs"), "utf8");
  assert.ok(!isolated.includes("--no-sandbox"), "isolated-browser must not disable the sandbox");
  const qaReadme = readFileSync(join(root, "packages", "pwa", "qa", "README.md"), "utf8");
  assert.ok(qaReadme.includes("非rootユーザーで実行する"));
  // The watcher guide must show the dry-run example before the state-saving
  // normal command, and distinguish normal fetching from the mock's zero
  // external fetches.
  const guides = read("guides.html");
  const watcher = guides.slice(
    guides.indexOf("<h2>プッシュ中継ウォッチャー</h2>"),
    guides.indexOf("<h2>オフラインPWA</h2>"),
  );
  const firstWatch =
    watcher.match(/^node packages\/cli\/dist\/cli\.js watch .*$/m)?.[0] ?? "";
  assert.match(firstWatch, /--dry-run/, "first watch example must be dry-run");
  const dryRunAt = watcher.indexOf("watch --once --dry-run");
  const normalAt = watcher.indexOf("watch --once --area");
  assert.ok(dryRunAt >= 0 && normalAt > dryRunAt, "dry-run example must come first");
  for (const s of [
    "止めるのは通知送信と状態ファイル更新だけ",
    "通常どおり外部取得します",
    "外部取得0は自動テストでfetchをmockに差し替えた場合だけ",
    "CLIにmock／オフライン実行の指定はありません",
  ]) {
    assert.ok(watcher.includes(s), `guides.html: missing ${s}`);
  }
  assert.ok(!watcher.includes("--mock"), "guides.html: no --mock flag exists");
});

test("docs: basemap Leaflet description matches the dev renderer", () => {
  for (const rel of ["README.md", "packages/pwa/README.md"]) {
    const text = readFileSync(join(docsDir, "..", rel), "utf8");
    assert.ok(!text.includes("格子表示ではまだ使いません"), `${rel}: stale Leaflet claim`);
    assert.ok(text.includes("取得・PNG検証済み"), `${rel}: missing verified-tile placement`);
    assert.match(text, /Leafletの読込・描画[\s\S]{0,60}格子表示へ切り戻します/, `${rel}: fallback must describe renderer failure`);
  }
});

test("docs: optional Mac simulator example records the same UUID and runs both guards", () => {
  const text = readFileSync(join(docsDir, "..", "packages/pwa/qa/README.md"), "utf8");
  const [, workflow] = text.match(/^```bash\n([\s\S]*?)^```$/m) ?? [];
  assert.ok(workflow, "missing simulator submission example");
  assert.match(text, /通常の `npm test` の必須依存ではない/);
  assert.match(workflow, /request_id="\$\(uuidgen \| tr '[^']+' '[^']+'\)"/);
  assert.match(workflow, /workdir="\$\(pwd -P\)"/);
  assert.match(workflow, /submit=\(\s*"\$bin\/resource-submit" simulator[\s\S]*?--request-id "\$request_id" --\s*\/bin\/bash -c '"\$1" check \|\| exit "\$\?"; shift; exec "\$@"'\s+safety-kit-pwa-qa "\$bin\/resource-guard"\s+\/usr\/bin\/python3/);
  assert.match(workflow, /printf 'request_id=%q\\nworkdir=%q\\ncommand=' "\$request_id" "\$workdir"[\s\S]*?printf '%q ' "\$\{submit\[@\]\}"[\s\S]*?\} > "\$receipt"[\s\S]*?"\$bin\/resource-guard" check\s+"\$\{submit\[@\]\}"/);
  assert.doesNotMatch(workflow, /\bpueue\s+add\b/);
});

test("docs: simulator operators distinguish parked, uncertain intake and terminal worker status", () => {
  const text = readFileSync(join(docsDir, "..", "packages/pwa/qa/README.md"), "utf8");
  const policy = text.split("### 受付・延期・終了の確認")[1]?.split("## 保持と復旧")[0];
  assert.ok(policy, "missing simulator status and reconciliation guidance");
  assert.match(policy, /受付済み・延期中[^\n]*parked[^\n]*自動再判定・再開[^\n]*手動の再投入[^\n]*行わない/);
  assert.match(policy, /受付応答の消失・タイムアウト／投入側の終了コード75[^\n]*resource_park\.py" status[^\n]*resource-status" --json[^\n]*実行証跡[^\n]*同じID・作業ディレクトリ・コマンドと引数/);
  assert.match(policy, /起動後の子処理の終了コード75[^\n]*終端失敗[^\n]*自動再実行しない/);
  assert.match(policy, /Running[^\n]*resource-status --json[^\n]*pueue status --json[^\n]*Done[^\n]*終了結果[^\n]*ワーカーの記録[^\n]*receipt\.json/);
});
