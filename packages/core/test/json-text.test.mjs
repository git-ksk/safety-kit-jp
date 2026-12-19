import assert from "node:assert/strict";
import { test } from "node:test";
import { parseJsonStrict } from "../dist/index.js";

test("strict JSON preserves native values and object-local key scopes", () => {
  const settings = {
    name: "offline\u000acomment \"key\": [text] {literal}",
    options: [{ name: "first" }, { name: "second", flags: [true, null] }],
    details: { groups: [{ label: "通常", view: { label: "詳細", count: 2 } }] },
  };
  for (const source of [JSON.stringify(settings, null, 2), "[]", "{}", "null", "0", '"text"']) {
    assert.deepEqual(parseJsonStrict(source), JSON.parse(source));
  }
  assert.deepEqual(parseJsonStrict(String.raw`{"\u006eormal":true}`), { normal: true });
});

test("strict JSON requires text rather than coercing non-string arguments", () => {
  assert.throws(() => parseJsonStrict(null), TypeError);
  assert.throws(() => parseJsonStrict(new String('{"ok":true}')), TypeError);
  assert.throws(() => parseJsonStrict('{'), SyntaxError);
});
