import { test } from "node:test";
import assert from "node:assert/strict";
import { constants, closeSync, lstatSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

// Remove fenced code blocks and inline code spans: link-shaped text in
// examples is documentation of syntax, not a link that must resolve.
function stripCode(text) {
  const kept = [];
  let fence = null;
  for (const line of text.split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence !== null) {
      if (marker && marker[1][0] === fence[0] &&
          marker[1].length >= fence.length && /^\s*$/.test(marker[2])) fence = null;
      continue;
    }
    if (marker && (marker[1][0] !== "`" || !marker[2].includes("`"))) {
      fence = marker[1];
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n").replace(/``[^`]*``|`[^`\n]*`/g, "");
}

function linkTargets(text) {
  const body = stripCode(text);
  const targets = [];
  for (const match of body.matchAll(/!?\[[^\]]*\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+"[^"]*")?\s*\)/g)) {
    targets.push(match[1].replace(/^<|>$/g, ""));
  }
  for (const match of body.matchAll(/^\[[^\]]+\]:\s*(<[^>]+>|\S+)/gm)) {
    targets.push(match[1].replace(/^<|>$/g, ""));
  }
  return targets;
}


// GitHub heading anchors: lowercase, drop punctuation other than "-" and
// "_", turn spaces into "-"; repeated headings gain "-1", "-2", ... .
// Headings inside fenced code are examples, not anchors.
function headingSlugs(text) {
  const slugs = new Set();
  const seen = new Map();
  let fence = null;
  let paragraph = [];
  const lines = text.split(/\r?\n/);
  // A leading delimiter is front matter only when it has a closing delimiter.
  const frontMatterEnd = /^---[ \t]*$/.test(lines[0])
    ? lines.findIndex((line, i) => i > 0 && /^(---|\.\.\.)[ \t]*$/.test(line))
    : -1;
  for (const line of lines.slice(frontMatterEnd + 1)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence !== null) {
      if (marker && marker[1][0] === fence[0] &&
          marker[1].length >= fence.length && /^\s*$/.test(marker[2])) fence = null;
      continue;
    }
    if (marker && (marker[1][0] !== "`" || !marker[2].includes("`"))) {
      fence = marker[1];
      paragraph = [];
      continue;
    }
    // Setext headings ("Title" over "===" or "---") are official Markdown
    // too; a "---" after a blank line is a thematic break, not a heading.
    const setext = line.match(/^ {0,3}(?:=+|-+)[ \t]*$/);
    const heading = line.match(/^ {0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/);
    if (!heading && !(setext && paragraph.length > 0)) {
      // A standalone thematic break or indented code is not paragraph text.
      // Indentation may continue a paragraph, but cannot start one here.
      const thematicBreak = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
      const indentedCode = paragraph.length === 0 && /^(?: {4}| {0,3}\t)/.test(line);
      paragraph = thematicBreak || indentedCode || line.trim() === "" ||
          /^[ \t]*(?:[#>|]|[-*+] |\d+[.)] )/.test(line)
        ? []
        : [...paragraph, line.trim()];
      continue;
    }
    const rendered = (heading ? heading[1] : paragraph.join(" "))
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/`+([^`]*)`+/g, "$1")
      .replace(/<[^>]+>/g, "")
      // Strip simple underscore emphasis while preserving literal underscores.
      .replace(/(^|[^\p{L}\p{N}_])(_{1,2})([^_\n]+?)\2(?=$|[^\p{L}\p{N}_])/gu, "$1$3");
    const base = rendered.toLowerCase().trim()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
      .replace(/ /g, "-");
    let slug = base;
    let count = seen.get(base) ?? 0;
    while (slugs.has(slug)) {
      count += 1;
      slug = `${base}-${count}`;
    }
    seen.set(base, count);
    slugs.add(slug);
    paragraph = [];
  }
  return slugs;
}

// entries: [{ path, text }] with repo-relative POSIX paths.
// exists: (repoRelativePosixPath) => boolean
function findBrokenLinks(entries, exists) {
  const broken = [];
  const byPath = new Map(entries.map((entry) => [entry.path, entry.text]));
  const slugCache = new Map();
  const slugsFor = (rel) => {
    if (!slugCache.has(rel)) slugCache.set(rel, headingSlugs(byPath.get(rel)));
    return slugCache.get(rel);
  };
  for (const { path, text } of entries) {
    for (const target of linkTargets(text)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) continue;
      const hash = target.indexOf("#");
      const pathPart = (hash === -1 ? target : target.slice(0, hash)).split("?")[0];
      const fragment = hash === -1 ? "" : target.slice(hash + 1);
      let decoded;
      let decodedFragment;
      try {
        decoded = decodeURIComponent(pathPart);
        decodedFragment = decodeURIComponent(fragment);
      } catch {
        broken.push(`${path}: malformed link ${target}`);
        continue;
      }
      let resolved = path;
      if (pathPart !== "") {
        resolved = (decoded.startsWith("/")
          ? posix.normalize(decoded.slice(1))
          : posix.normalize(posix.join(posix.dirname(path), decoded))).replace(/\/$/, "");
        if (resolved === ".." || resolved.startsWith("../") || !exists(resolved)) {
          broken.push(`${path}: broken link ${target}`);
          continue;
        }
      }
      // Fragment checks cover Markdown headings only. An empty fragment,
      // a GitHub line anchor (#L12 / #L12-L20), and fragments into
      // non-Markdown files keep their previous, unchecked meaning.
      if (decodedFragment === "" || /^L\d+(?:-L\d+)?$/.test(decodedFragment)) continue;
      if (!resolved.endsWith(".md") || !byPath.has(resolved)) continue;
      if (!slugsFor(resolved).has(decodedFragment)) {
        broken.push(`${path}: broken anchor ${target}`);
      }
    }
  }
  return broken;
}

// Use the Git index, not the surrounding workspace. An ignored or untracked
// file cannot supply a link target; a symlink is never opened or followed.
function trackedFiles(dir) {
  const output = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: dir, encoding: "utf8" });
  const files = new Set();
  for (const row of output.split("\0").filter(Boolean)) {
    const match = row.match(/^(100644|100755) [0-9a-f]+ 0\t(.+)$/s);
    if (match) files.add(match[2]);
  }
  return files;
}

function ordinaryPath(dir, rel, kind) {
  if (rel === ".") return kind === "directory";
  if (!rel || rel.includes("\0") || posix.isAbsolute(rel) ||
      rel.split("/").some((part) => !part || part === "." || part === "..")) return false;
  let current = dir;
  try {
    const parts = rel.split("/");
    for (let i = 0; i < parts.length; i++) {
      current = join(current, parts[i]);
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) return false;
      if (i < parts.length - 1 || kind === "directory") {
        if (!stat.isDirectory()) return false;
      } else if (!stat.isFile()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function trackedTarget(dir, files, rel) {
  if (files.has(rel)) return ordinaryPath(dir, rel, "file");
  if (!ordinaryPath(dir, rel, "directory")) return false;
  const prefix = rel === "." ? "" : `${rel}/`;
  return [...files].some((file) => file.startsWith(prefix) && ordinaryPath(dir, file, "file"));
}

function markdownEntries(dir, files) {
  const entries = [];
  for (const rel of files) {
    if (!rel.endsWith(".md")) continue;
    // A tracked regular source replaced by a link or absent in this
    // checkout is a failure, never silently skipped or opened.
    assert.ok(ordinaryPath(dir, rel, "file"), `not an ordinary tracked Markdown file: ${rel}`);
    const fd = openSync(join(dir, rel), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      entries.push({ path: rel, text: readFileSync(fd, "utf8") });
    } finally {
      closeSync(fd);
    }
  }
  return entries;
}

test("docs: relative links in Markdown files resolve", () => {
  const files = trackedFiles(root);
  const entries = markdownEntries(root, files);
  assert.ok(entries.length > 0, "no Markdown files found");
  const relativeCount = entries.reduce(
    (sum, entry) =>
      sum +
      linkTargets(entry.text).filter(
        (target) => !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith("#"),
      ).length,
    0,
  );
  assert.ok(relativeCount > 0, "no relative Markdown links found");
  assert.deepEqual(
    findBrokenLinks(entries, (rel) => trackedTarget(root, files, rel)),
    [],
  );
});

test("docs: Markdown link check ignores code examples and external links", () => {
  const entries = [
    {
      path: "docs/example.md",
      text: [
        "## Section",
        "[ok](../README.md) [anchor](#section) [web](https://example.com/x#frag)",
        "`[inline code](missing.md)`",
        "```md",
        "[fenced](also-missing.md)",
        "```",
      ].join("\n"),
    },
  ];
  assert.deepEqual(findBrokenLinks(entries, (rel) => rel === "README.md"), []);
});

test("docs: Markdown link check reports a missing relative target", () => {
  const entries = [{ path: "README.md", text: "[gone](docs/missing.md)" }];
  assert.deepEqual(findBrokenLinks(entries, () => false), [
    "README.md: broken link docs/missing.md",
  ]);
});


test("docs: Markdown link targets and sources must be tracked ordinary paths", () => {
  const fixture = mkdtempSync(join(tmpdir(), "markdown-links-"));
  try {
    const dir = join(fixture, "repo");
    mkdirSync(dir);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "README.md"), "[ok](docs/ok.md) [dir](docs/) [root](.)");
    writeFileSync(join(dir, "docs/ok.md"), "# Ok");
    writeFileSync(join(dir, ".gitignore"), "ignored.md\n");
    execFileSync("git", ["add", "README.md", "docs/ok.md", ".gitignore"], { cwd: dir });
    writeFileSync(join(dir, "untracked.md"), "[wrong](missing.md)");
    writeFileSync(join(dir, "ignored.md"), "[wrong](missing.md)");
    writeFileSync(join(fixture, "outside.md"), "[wrong](missing.md)");
    symlinkSync(join(fixture, "outside.md"), join(dir, "external.md"));
    execFileSync("git", ["add", "external.md"], { cwd: dir });
    const files = trackedFiles(dir);
    assert.deepEqual(markdownEntries(dir, files).map((entry) => entry.path).sort(), ["README.md", "docs/ok.md"]);
    const exists = (rel) => trackedTarget(dir, files, rel);
    assert.deepEqual(findBrokenLinks(markdownEntries(dir, files), exists), []);
    assert.deepEqual(findBrokenLinks([{ path: "README.md", text:
      "[untracked](untracked.md) [ignored](ignored.md) [outside](external.md) [parent](..) [encoded](%2e%2e)" }], exists), [
      "README.md: broken link untracked.md",
      "README.md: broken link ignored.md",
      "README.md: broken link external.md",
      "README.md: broken link ..",
      "README.md: broken link %2e%2e",
    ]);
    rmSync(join(dir, "docs/ok.md"));
    symlinkSync(join(fixture, "outside.md"), join(dir, "docs/ok.md"));
    assert.equal(exists("docs/ok.md"), false);
    assert.equal(exists("docs"), false);
    assert.throws(() => markdownEntries(dir, files), /not an ordinary tracked Markdown file/);
    rmSync(join(dir, "docs"), { recursive: true });
    symlinkSync(fixture, join(dir, "docs"));
    assert.equal(exists("docs/ok.md"), false);
    assert.throws(() => markdownEntries(dir, files), /not an ordinary tracked Markdown file/);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("docs: longer code fences are closed only by a matching valid fence", () => {
  const text = [
    "````md", "```", "[inside](hidden.md)", "```` not-a-close", "[inside](also-hidden.md)", "`````",
    "~~~", "```", "[inside](hidden.md)", "~~~~", "[outside](missing.md)",
  ].join("\n");
  assert.deepEqual(findBrokenLinks([{ path: "README.md", text }], () => false), [
    "README.md: broken link missing.md",
  ]);
});

test("docs: Markdown anchors resolve to headings in the target file", () => {
  const entries = [
    {
      path: "README.md",
      text: [
        "# Title",
        "## 直近の実行順と完了条件",
        "## Q-09 今回の監査範囲と終了条件",
        "## 繰り返し",
        "## 繰り返し",
        "[same](#直近の実行順と完了条件) [q](#q-09-今回の監査範囲と終了条件)",
        "[dup](#繰り返し-1) [encoded](#%E7%9B%B4%E8%BF%91%E3%81%AE%E5%AE%9F%E8%A1%8C%E9%A0%86%E3%81%A8%E5%AE%8C%E4%BA%86%E6%9D%A1%E4%BB%B6)",
        "[cross](docs/guide.md#使い方) [line](docs/guide.md#L3-L5) [top](#)",
      ].join("\n"),
    },
    { path: "docs/guide.md", text: "# Guide\n\n## 使い方\n" },
  ];
  assert.deepEqual(findBrokenLinks(entries, () => true), []);
});

test("docs: Markdown anchor check reports missing headings, not code examples", () => {
  const entries = [
    {
      path: "README.md",
      text: [
        "# Title",
        "```md",
        "## Example Only",
        "```",
        "[gone](#no-such-heading) [fenced](#example-only)",
        "[cross](docs/guide.md#missing) [malformed](#%E3%81)",
      ].join("\n"),
    },
    { path: "docs/guide.md", text: "# Guide\n" },
  ];
  assert.deepEqual(findBrokenLinks(entries, () => true), [
    "README.md: broken anchor #no-such-heading",
    "README.md: broken anchor #example-only",
    "README.md: broken anchor docs/guide.md#missing",
    "README.md: malformed link #%E3%81",
  ]);
});

test("docs: Markdown anchors also resolve to Setext headings", () => {
  const entries = [{
    path: "README.md",
    text: [
      "---", "title: example", "---", "",
      "使い方", "===", "",
      "注意 事項", "---", "",
      "---", "",
      "[a](#使い方) [b](#注意-事項) [front](#title-example)",
    ].join("\n"),
  }];
  assert.deepEqual(findBrokenLinks(entries, () => true), [
    "README.md: broken anchor #title-example",
  ]);
});

test("docs: Setext anchors respect thematic breaks, code and unclosed front matter", () => {
  assert.deepEqual([...headingSlugs("# Top\n\n---\n見出し\n===")], ["top", "見出し"]);
  assert.deepEqual([...headingSlugs("# Top\n\n    not a heading\n---\n## Next")], ["top", "next"]);
  assert.deepEqual([...headingSlugs("---\n# Top\n\nNext\n===")], ["top", "next"]);
  assert.deepEqual([...headingSlugs("# Top\n\n* * *\nNext\n===")], ["top", "next"]);
});

test("docs: simple emphasis and duplicate suffix collisions in heading anchors", () => {
  assert.deepEqual([...headingSlugs("## _注意事項_\n## __強調__\n## raw_name\n## A\n## A-1\n## A\n## A")],
    ["注意事項", "強調", "raw_name", "a", "a-1", "a-2", "a-3"]);
});
