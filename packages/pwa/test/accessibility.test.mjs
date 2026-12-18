import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../public/style.css", import.meta.url), "utf8");

test("Q-07 slice 1: skip link, visible focus, target sizes, forced colors", () => {
  assert.match(html, /<a class="skip-link" href="#main">/);
  assert.match(html, /<main id="main" tabindex="-1">/);
  assert.match(css, /\.skip-link:focus/);
  assert.match(css, /:focus-visible \{[^}]*outline: 3px solid/);
  assert.match(css, /summary \{ min-height: 2\.75rem/);
  assert.match(css, /label\.checkbox input \{[^}]*height: 1\.25rem/);
  assert.match(css, /@media \(forced-colors: active\)/);
  // Every form control keeps a programmatic label.
  for (const id of ["address", "lat", "lon", "prefecture", "disaster-type", "limit", "browse-query"]) {
    assert.ok(html.includes(`for="${id}"`), id);
    assert.ok(html.includes(`id="${id}"`), id);
  }
  // Status regions announce updates without stealing focus.
  assert.ok((html.match(/role="status"/g) ?? []).length >= 10);
});

// Static contrast regression for selected tokens on representative canvases,
// not a claim about computed browser colors or overall WCAG conformance.
const paletteKeys = ["--accent", "--accent-text", "--border", "--error"];
function cssVars(block) {
  const vars = {};
  // Recognize every declaration of a tracked token before validating its
  // value. Unsupported overrides must fail, not look like inheritance.
  const source = block.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of source.matchAll(/(?:^|;)\s*(--[\w-]+)\s*:\s*([^;]*)/g)) {
    const [, key, raw] = match;
    if (!paletteKeys.includes(key)) continue;
    const value = raw.trim().toLowerCase();
    assert.match(value, /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/, key + " unsupported static color");
    assert.equal(Object.hasOwn(vars, key), false, key + " duplicate palette declaration");
    vars[key] = value.length === 4
      ? "#" + [...value.slice(1)].map((digit) => digit.repeat(2)).join("")
      : value;
  }
  return vars;
}
function luminance(hex) {
  const channel = (i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
test("Q-07 slice 2: selected palette pairs meet AA thresholds on representative canvases", () => {
  const light = cssVars(css.match(/^:root \{([^}]*)\}/m)[1]);
  const dark = {
    ...light,
    ...cssVars(css.match(
      /@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]*)\}/)[1]),
  };
  for (const [name, vars, bg] of [
    ["light", light, "#ffffff"],
    ["dark", dark, "#121212"],
  ]) {
    for (const key of paletteKeys) {
      assert.match(vars[key] ?? "", /^#[0-9a-f]{6}$/, name + " " + key);
    }
    // Badge text and focus outline use --accent on the canvas;
    // primary button / skip link use --accent-text on --accent;
    // error status text uses --error on the canvas.
    assert.ok(contrast(vars["--accent"], bg) >= 4.5, name + " accent/canvas");
    assert.ok(
      contrast(vars["--accent-text"], vars["--accent"]) >= 4.5,
      name + " accent-text/accent");
    assert.ok(contrast(vars["--error"], bg) >= 4.5, name + " error/canvas");
    assert.ok(contrast(vars["--border"], bg) >= 3, name + " border/canvas");
  }
});

test("palette parser distinguishes inherited and explicit dark colors", () => {
  const light = cssVars("--border: #8a8a8a;");
  assert.equal(({ ...light, ...cssVars("--accent: #abc;") })["--border"], "#8a8a8a");
  const dark = { ...light, ...cssVars("--accent: #abc; /* note */ --border: #111") };
  assert.equal(dark["--border"], "#111111");
  assert.ok(contrast(dark["--border"], "#121212") < 3);
  assert.throws(() => cssVars("--border: rgb(17 17 17);"), /unsupported static color/);
  assert.throws(() => cssVars("--border: #fff; --border: #111;"), /duplicate palette/);
});
