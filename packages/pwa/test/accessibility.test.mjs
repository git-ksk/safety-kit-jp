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
