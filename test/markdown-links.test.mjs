import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

// Remove fenced code blocks and inline code spans: link-shaped text in
// examples is documentation of syntax, not a link that must resolve.
function stripCode(text) {
  const kept = [];
  let fence = null;
  for (const line of text.split(/\r?\n/)) {
    const marker = line.match(/^\s*(```+|~~~+)/)?.[1];
    if (marker) {
      if (fence === null) fence = marker[0];
      else if (marker[0] === fence) fence = null;
      continue;
    }
    if (fence === null) kept.push(line);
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

// entries: [{ path, text }] with repo-relative POSIX paths.
// exists: (repoRelativePosixPath) => boolean
function findBrokenLinks(entries, exists) {
  const broken = [];
  for (const { path, text } of entries) {
    for (const target of linkTargets(text)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) continue;
      const pathPart = target.split("#")[0].split("?")[0];
      if (pathPart === "") continue; // same-page anchor
      let decoded;
      try {
        decoded = decodeURIComponent(pathPart);
      } catch {
        broken.push(`${path}: malformed link ${target}`);
        continue;
      }
      const resolved = decoded.startsWith("/")
        ? posix.normalize(decoded.slice(1))
        : posix.normalize(posix.join(dirname(path), decoded));
      if (resolved.startsWith("../") || !exists(resolved)) {
        broken.push(`${path}: broken link ${target}`);
      }
    }
  }
  return broken;
}

function markdownEntries(dir = root, prefix = "") {
  const entries = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "dist") continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) entries.push(...markdownEntries(join(dir, entry.name), rel));
    else if (entry.name.endsWith(".md")) {
      entries.push({ path: rel, text: readFileSync(join(dir, entry.name), "utf8") });
    }
  }
  return entries;
}

test("docs: relative links in Markdown files resolve", () => {
  const entries = markdownEntries();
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
    findBrokenLinks(entries, (rel) => existsSync(join(root, rel))),
    [],
  );
});

test("docs: Markdown link check ignores code examples and external links", () => {
  const entries = [
    {
      path: "docs/example.md",
      text: [
        "[ok](../README.md) [anchor](#section) [web](https://example.com/x)",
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
