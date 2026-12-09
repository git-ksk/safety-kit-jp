// Typecheck the TypeScript examples shown to users (root README,
// packages/*/README.md, and docs/*.html blocks marked
// <code class="language-ts">) against the built workspace types, so a
// README example can never again reference a nonexistent property or
// function. Runs offline with the existing typescript devDependency;
// examples are fed to the compiler in memory (no temp files) and
// @safety-kit-jp/* imports resolve to packages/*/dist/index.d.ts, so
// `npm run build` must have run first (npm test does).
//
// Convention: every ```ts fence (and language-ts docs block) must be a
// complete, compilable snippet. A genuinely partial/pseudocode block
// must say so explicitly -- ```ts no-typecheck <reason> in Markdown,
// data-no-typecheck="<reason>" in docs HTML -- and the reason is
// required; this test fails on a skip without one and reports how many
// blocks were skipped, so weakening the check is never silent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function markdownExamples(rel) {
  const text = readFileSync(join(root, rel), "utf8");
  const lines = text.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^```(ts|typescript)\b(.*)$/);
    if (!m) continue;
    const info = m[2].trim();
    const startLine = i + 2; // 1-based line of first code line
    const body = [];
    i++;
    while (i < lines.length && !/^```\s*$/.test(lines[i])) body.push(lines[i++]);
    assert.ok(i < lines.length, `${rel}:${startLine - 1}: unclosed ts fence`);
    out.push({ file: rel, startLine, code: body.join("\n"), info });
  }
  return out;
}

function htmlExamples(rel) {
  const text = readFileSync(join(root, rel), "utf8");
  const out = [];
  const re = /<pre><code class="language-ts"([^>]*)>([\s\S]*?)<\/code><\/pre>/g;
  for (const m of text.matchAll(re)) {
    const skip = m[1].match(/data-no-typecheck="([^"]*)"/);
    const code = m[2]
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&");
    out.push({
      file: rel,
      startLine: text.slice(0, m.index).split("\n").length,
      code,
      info: skip ? `no-typecheck ${skip[1]}` : "",
    });
  }
  return out;
}

function collect() {
  const examples = [...markdownExamples("README.md")];
  for (const pkg of readdirSync(join(root, "packages")).sort()) {
    const rel = `packages/${pkg}/README.md`;
    if (existsSync(join(root, rel))) examples.push(...markdownExamples(rel));
  }
  for (const page of readdirSync(join(root, "docs")).sort()) {
    if (page.endsWith(".html")) examples.push(...htmlExamples(`docs/${page}`));
  }
  return examples;
}

test("README/docs TypeScript examples typecheck against built package types", () => {
  const examples = collect();
  // Guard against the extractor silently finding nothing (renamed
  // fences etc.): there are currently 10 blocks (7 Markdown, 3 docs).
  assert.ok(examples.length >= 10, `only ${examples.length} TS examples found`);

  const checked = [];
  const skipped = [];
  for (const ex of examples) {
    if (ex.info.startsWith("no-typecheck")) {
      const reason = ex.info.slice("no-typecheck".length).trim();
      assert.ok(
        reason.length > 0,
        `${ex.file}:${ex.startLine}: no-typecheck skip needs a reason`,
      );
      skipped.push(`${ex.file}:${ex.startLine} (${reason})`);
    } else {
      assert.equal(
        ex.info,
        "",
        `${ex.file}:${ex.startLine}: unknown ts fence info "${ex.info}"`,
      );
      checked.push(ex);
    }
  }

  const paths = {};
  for (const pkg of readdirSync(join(root, "packages"))) {
    const dts = join(root, "packages", pkg, "dist", "index.d.ts");
    if (existsSync(dts)) paths[`@safety-kit-jp/${pkg}`] = [dts];
  }
  assert.ok(Object.keys(paths).length >= 5, "built package types not found; run npm run build");

  // Append `export {}` so each example is its own module: otherwise
  // import-less blocks are scripts sharing one global scope and e.g.
  // two `type Result` definitions collide. Appending keeps the
  // example's own line numbers unchanged for diagnostics.
  for (const ex of checked) ex.code += "\nexport {};\n";
  const virtual = new Map(
    checked.map((ex, i) => [join(root, `__readme_example_${i}.ts`), ex]),
  );
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.es2022.d.ts"],
    types: ["node"],
    typeRoots: [join(root, "node_modules", "@types")],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    forceConsistentCasingInFileNames: true,
    paths,
  };
  const host = ts.createCompilerHost(options);
  const origGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const ex = virtual.get(fileName);
    if (ex) return ts.createSourceFile(fileName, ex.code, languageVersion, true);
    return origGetSourceFile(fileName, languageVersion, onError, shouldCreate);
  };
  const origFileExists = host.fileExists.bind(host);
  host.fileExists = (f) => virtual.has(f) || origFileExists(f);
  const origReadFile = host.readFile.bind(host);
  host.readFile = (f) => virtual.get(f)?.code ?? origReadFile(f);

  const program = ts.createProgram([...virtual.keys()], options, host);
  const diagnostics = [
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ].filter((d) => d.file && virtual.has(d.file.fileName));

  const problems = diagnostics.map((d) => {
    const ex = virtual.get(d.file.fileName);
    const { line, character } = d.file.getLineAndCharacterOfPosition(d.start ?? 0);
    const message = ts.flattenDiagnosticMessageText(d.messageText, " ");
    return `${ex.file}:${ex.startLine + line}:${character + 1} TS${d.code}: ${message}`;
  });
  assert.deepEqual(
    problems,
    [],
    `README/docs examples do not typecheck (${checked.length} checked, ` +
      `${skipped.length} skipped${skipped.length ? `: ${skipped.join("; ")}` : ""}):\n` +
      problems.join("\n"),
  );
});
