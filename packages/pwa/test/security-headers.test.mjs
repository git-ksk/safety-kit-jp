import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("Q-09 slice 1: full PWA CSP allows only self plus the three disclosed dev services", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const csp = html.match(/Content-Security-Policy" content="([^"]*)"/)?.[1] ?? "";
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /style-src 'self'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.match(csp, /form-action 'none'/);
  const connect = csp.match(/connect-src ([^;]*)/)?.[1] ?? "";
  assert.deepEqual(connect.split(" ").sort(), [
    "'self'",
    // Development-only basemap tiles (slice 4); the published
    // shelters-only CSP stays connect-src 'self' (pwa.test.mjs).
    "https://cyberjapandata.gsi.go.jp",
    "https://disaportaldata.gsi.go.jp",
    "https://geocode.csis.u-tokyo.ac.jp",
  ]);
  assert.match(html, /name="referrer" content="no-referrer"/);
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(app, /innerHTML|insertAdjacentHTML|document\.write|\beval\s*\(/);
});
