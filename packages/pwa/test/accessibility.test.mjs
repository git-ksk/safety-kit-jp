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

// Static guard for the authored shell conventions, not a browser a11y tree.
const authoredText = (html) => html.replace(/<[^>]*>/g, "")
  .replace(/&(?:nbsp|#0*160|#x0*a0);/gi, " ").trim();

function assertShellControls(source) {
  const markup = source.replace(/<!--[\s\S]*?-->/g, "");
  const labels = new Set([...markup.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label\s*>/gi)]
    .filter(([, , body]) => authoredText(body))
    .map(([, attrs]) => attrs.match(/(?:^|\s)for\s*=\s*(["'])(.*?)\1/i)?.[2]));
  const controls = [...markup.matchAll(/<(?:input|select|textarea)(?=[\s/>])([^>]*)>/gi)];
  assert.ok(controls.length >= 10, "expected the search controls");
  for (const [, attrs] of controls) {
    const id = attrs.match(/(?:^|\s)id\s*=\s*(["'])([^"'\s]+)\1/i)?.[2];
    assert.ok(id, "control without an id");
    assert.ok(labels.has(id), 'unlabelled control #' + id);
  }
}

function assertShellViewport(source) {
  const markup = source.replace(/<!--[\s\S]*?-->/g, "");
  const readAttr = (attrs, name) => attrs.match(
    new RegExp('(?:^|\\s)' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'>]+))', "i"),
  )?.slice(1).find((value) => value !== undefined);
  const metas = [...markup.matchAll(/<meta(?=[\s/>])((?:"[^"]*"|'[^']*'|[^'">])*)>/gi)];
  const viewports = metas.filter(([, attrs]) => readAttr(attrs, "name")?.toLowerCase() === "viewport");
  assert.equal(viewports.length, 1, "expected exactly one viewport declaration");
  const content = readAttr(viewports[0][1], "content");
  assert.ok(content, "expected viewport content");
  assert.deepEqual(content.toLowerCase().split(",")
    .map((directive) => directive.trim().replace(/\s*=\s*/g, "=")).sort(),
  ["initial-scale=1", "width=device-width"], "only the current zoom-neutral directives");
}

test("Q-07 slice 3: authored shell structure and zoom directives", () => {
  assert.match(html, /<html lang="ja">/);
  assertShellViewport(html);
  const levels = [...html.matchAll(/<h([1-6])[\s>]/g)].map((m) => Number(m[1]));
  assert.equal(levels[0], 1);
  assert.equal(levels.filter((level) => level === 1).length, 1);
  for (let i = 1; i < levels.length; i += 1) {
    assert.ok(levels[i] <= levels[i - 1] + 1, "heading level skipped");
  }

  const ids = [...html.matchAll(/\sid=(["'])([^"']+)\1/g)].map((m) => m[2]);
  assert.equal(new Set(ids).size, ids.length, "duplicate id");
  for (const match of html.matchAll(/\saria-labelledby=(["'])([^"']*)\1/g)) {
    const targets = match[2].trim().split(/\s+/);
    for (const target of targets) assert.ok(ids.includes(target), "missing label target " + target);
  }

  assertShellControls(html);
  for (const match of html.matchAll(/<(button|a)(?=[\s>])[^>]*>([\s\S]*?)<\/\1>/gi)) {
    assert.ok(authoredText(match[2]), "empty authored text in " + match[1]);
  }
});

test("Q-07 slice 3: static checks reject missing and empty labels and viewport changes", () => {
  assert.throws(() => assertShellControls(html + "<input>"), /control without an id/);
  assert.throws(() => assertShellControls(html + "<select id='extra'></select>"), /unlabelled control #extra/);
  assert.throws(() => assertShellControls(html + "<textarea id='extra'></textarea><label for='extra'>&nbsp;</label>"),
    /unlabelled control #extra/);
  assert.doesNotThrow(() => assertShellControls(html + "<input id='extra'><label for='extra'>検索</label>"));
  assert.throws(() => assertShellViewport(html.replace("initial-scale=1", "initial-scale=1, user-scalable=0")),
    /zoom-neutral directives/);
  assert.throws(() => assertShellViewport(html.replace("</head>",
    "<meta content='user-scalable=0' name=VIEWPORT></head>")), /exactly one viewport/);
  assert.doesNotThrow(() => assertShellViewport(html.replace("</head>",
    "<!-- <meta name='viewport' content='user-scalable=0'> --></head>")));
});

// The manifest supplies plain attribution with a long URL. Wrap instead of
// clipping so the complete source stays available at narrow viewport widths.
test("manifest attribution wraps without hiding its original text", () => {
  assert.match(html, /<p id="attribution">/);
  assert.match(css, /#attribution\s*\{\s*overflow-wrap:\s*anywhere;\s*\}/);
});

test("Q-07 real-browser acceptance (#447): every checkbox uses checkbox label layout", () => {
  // Without class="checkbox" the generic full-width input rule made
  // #basemap-auto a full-width strip in a real browser, unlike every
  // other checkbox. qa/accessibility-browser.mjs measures the
  // rendered box; this guards the authored hook for all checkboxes.
  assert.match(html, /<label class="checkbox" for="basemap-auto">/);
  for (const match of html.matchAll(/<input[^>]*type="checkbox"[^>]*>/g)) {
    const id = match[0].match(/\sid="([^"]+)"/)?.[1];
    assert.ok(id, "checkbox without id");
    assert.ok(html.includes(`<label class="checkbox" for="${id}">`),
      "checkbox #" + id + " label lacks checkbox layout class");
  }
});

test("Q-07 focus restore (#447): shared helper, started-focused only", () => {
  // Static guard only; qa/accessibility-browser.mjs exercises the
  // delayed-refresh scenarios in a real browser. All three async
  // buttons must go through the helper, and the old unconditional
  // body-focus restore must not return.
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.equal(
    (app.match(/disableButtonWithFocusRestore\(els\./g) ?? []).length, 3);
  assert.doesNotMatch(app, /activeElement === document\.body\) els\./);
  assert.match(app, /const hadFocus = document\.activeElement === button;/);
  assert.match(app, /hadFocus && !userMoved && document\.activeElement === document\.body/);
});

test("Q-07 runner (#447): isolation gate, explicit denial, real keys, HOLDs", () => {
  // Static guard only; the runner itself is the real-browser check.
  const runner = readFileSync(
    new URL("../qa/accessibility-browser.mjs", import.meta.url), "utf8");
  // Worker Fetch blocking is set up before resume, failure stops the
  // run, and geolocation denial is explicit for the target origin.
  assert.match(runner, /Browser\.setPermission/);
  assert.match(runner, /isolation gate failed; test not started/);
  assert.match(runner, /__qa_control_worker/);
  assert.match(runner, /位置情報の許可がありません/);
  // Main path uses real keyboard travel, not direct focus/value set.
  assert.doesNotMatch(runner, /\.focus\(\)/);
  assert.doesNotMatch(runner, /\.value\s*=\s*['"]/);
  assert.match(runner, /shiftTab/);
  // Unverified items are HOLDs, and contrast kinds are distinguished.
  assert.match(runner, /HOLD \(not verified\)/);
  assert.match(runner, /computed-style contrast/);
});
