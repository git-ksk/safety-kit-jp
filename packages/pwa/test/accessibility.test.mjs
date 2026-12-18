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

// Q-07 slice 2: WCAG 2.2 AA contrast of the declared palette,
// computed from the CSS variables themselves so a palette edit
// cannot silently drop below AA. Body background/foreground are
// the system canvas (color-scheme: light dark); light is checked
// against white and dark against #121212 (a non-black dark canvas,
// so the dark ratios are not flattered by pure black). Text pairs
// need 4.5:1; the border (non-text UI boundary) needs 3:1.
// VoiceOver operation remains unverified.
function cssVars(block) {
  const vars = {};
  for (const m of block.matchAll(/(--[\w-]+):\s*(#[0-9a-fA-F]{6});/g)) {
    vars[m[1]] = m[2].toLowerCase();
  }
  return vars;
}
function luminance(hex) {
  const channel = (i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
test("Q-07 slice 2: palette meets WCAG AA contrast in light and dark", () => {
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
    for (const key of ["--accent", "--accent-text", "--border", "--error"]) {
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
