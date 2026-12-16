import assert from "node:assert/strict";
import { test } from "node:test";

// C3 続き表示: the GPS-less browse list pages in facility units.
// Appending must keep the stable municipality/name order, never
// duplicate or skip a facility, update the shown/remainder counts,
// and refuse to append once the inputs that produced the list have
// changed (no mixing generations into one list).
class Element {
  value = "";
  textContent = "";
  hidden = true;
  checked = false;
  childElementCount = 0;
  children = [];
  events = new Map();
  classList = { toggle() {} };
  append(...nodes) { this.children.push(...nodes); this.childElementCount = this.children.length; }
  replaceChildren(...nodes) { this.children = [...nodes]; this.childElementCount = this.children.length; }
  focus() { this.focused = true; }
  addEventListener(type, handler) { this.events.set(type, handler); }
  async emit(type) { return this.events.get(type)?.(); }
}

function textOf(node) {
  return (node.textContent ?? "") + (node.children ?? []).map(textOf).join("");
}

test("browse 続き表示 appends facility pages in order and refuses stale input", async () => {
  let showBrowseMore = true;
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const storage = new Map([["safety-kit-shelters:prefecture", "14"]]);
  globalThis.document = {
    documentElement: { dataset: { profile: "shelters-only" } },
    getElementById: (id) => id === "browse-more" && !showBrowseMore ? null : el(id),
    createElement: () => new Element(),
    createTextNode: (text) => ({ textContent: text }),
  };
  globalThis.window = { addEventListener() {} };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true, value: { onLine: true },
  });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: storage.get.bind(storage),
    setItem: storage.set.bind(storage),
    removeItem: storage.delete.bind(storage),
  } });
  const rows = ["あ小学校", "い小学校", "う小学校", "え小学校", "お小学校"].map(
    (name, i) => [1, `横浜市立${name}`, `横浜市港北区${i + 1}-1`, 35.46, 139.62, 0, "横浜市", `fixture-${i}`],
  );
  for (const [i, name] of ["あ", "い", "う"].entries()) {
    rows.push([1, "山北町" + name + "集会所", "神奈川県足柄上郡山北町" + (i + 1) + "-1", 35.36, 139.08, 0, "山北町", "county-" + i]);
  }
  rows.push([1, "山北町交流館", "神奈川県南足柄市1", 35.33, 139.1, 0, "南足柄市", "other"]);
  const browseData = {
    code: "14", prefecture: "神奈川県", retrievedAt: "2026-12-08T00:00:00Z", rows,
  };
  globalThis.fetch = async (url) => {
    if (String(url).includes("data/v2/")) return new Response("nope", { status: 404 });
    const body = String(url).includes("manifest.json")
      ? { source: { attribution: "試験" }, retrievedAt: browseData.retrievedAt,
          prefectureCounts: { 神奈川県: rows.length } }
      : browseData;
    return Response.json(body);
  };

  await import("../public/app.js");
  el("limit").value = "2";
  el("browse-query").value = "横浜市";
  await el("browse").emit("click");
  assert.equal(el("results").childElementCount, 2);
  assert.equal(el("browse-more").hidden, false);
  assert.match(el("browse-more").textContent, /残り3か所/);
  assert.match(el("results-summary").textContent, /5か所（指定5件）のうち2か所/);
  assert.match(el("results-summary").textContent, /残り3か所はまだ表示していません/);

  await el("browse-more").emit("click");
  assert.equal(el("results").childElementCount, 4);
  assert.equal(el("results").children[2].focused, true);
  assert.match(el("browse-more").textContent, /残り1か所/);
  assert.match(el("results-summary").textContent, /5か所（指定5件）のうち4か所/);

  await el("browse-more").emit("click");
  assert.equal(el("results").childElementCount, 5);
  assert.equal(el("results").children[4].focused, true);
  assert.equal(el("browse-more").hidden, true, "no remainder, no button");
  assert.match(el("results-summary").textContent, /一致した全ての施設を表示しています/);
  const shown = el("results").children.map(textOf);
  for (const [i, name] of ["あ", "い", "う", "え", "お"].entries()) {
    assert.match(shown[i], new RegExp(`${i + 1}\\. .*横浜市立${name}小学校`),
      "stable order with continuing numbers, no duplicates or skips");
  }

  // A postal/address string browses by ward, and the summary must
  // disclose that the town part did not narrow the list — also
  // after appending the next page.
  el("browse-query").value = "神奈川県横浜市港北区綱島東";
  await el("browse").emit("click");
  assert.equal(el("results").childElementCount, 2);
  assert.match(el("results-summary").textContent, /郡名・町名・番地の部分は絞り込みに使っていません/);
  await el("browse-more").emit("click");
  assert.equal(el("results").childElementCount, 4);
  assert.match(el("results-summary").textContent, /郡名・町名・番地の部分は絞り込みに使っていません/);
  el("browse-query").value = "神奈川県 足柄上郡 山北町";
  await el("browse").emit("click");
  assert.equal(el("results").childElementCount, 2);
  assert.match(el("results-summary").textContent, /3か所（指定3件）のうち2か所/);
  assert.match(el("results-summary").textContent, /郡名・町名・番地の部分は絞り込みに使っていません/);
  await el("browse-more").emit("click");
  assert.equal(el("results").childElementCount, 3);
  assert.equal(el("browse-more").hidden, true);
  assert.match(el("results-summary").textContent, /郡名・町名・番地の部分は絞り込みに使っていません/);
  assert.doesNotMatch(textOf(el("results")), /山北町交流館/);
  el("browse-query").value = "横浜市";

  // Changing the query text without re-browsing must refuse the
  // append instead of mixing the old list with new input.
  await el("browse").emit("click");
  assert.equal(el("results").childElementCount, 2);
  assert.equal(el("browse-more").hidden, false);
  el("browse-query").value = "港北区";
  await el("browse-more").emit("click");
  assert.equal(el("results").childElementCount, 2, "stale continuation must not append");
  assert.equal(el("browse-more").hidden, true);
  assert.match(el("browse-status").textContent, /入力が変わったため、続きは表示しません/);
  const doesNotPromiseContinuation = () => {
    assert.doesNotMatch(el("results-summary").textContent, /下の「続きを表示」/);
    assert.match(el("results-summary").textContent, /絞り込んでください/);
  };
  doesNotPromiseContinuation();

  // A rejected GPS search keeps the old list, but must not advertise
  // a continuation that it has already invalidated.
  el("browse-query").value = "横浜市";
  await el("browse").emit("click");
  assert.equal(el("browse-more").hidden, false);
  await el("search").emit("click");
  assert.equal(el("results").childElementCount, 2);
  assert.equal(el("browse-more").hidden, true);
  doesNotPromiseContinuation();

  // Typing in the query (input event) invalidates list and button.
  el("browse-query").value = "横浜市";
  await el("browse").emit("click");
  assert.equal(el("browse-more").hidden, false);
  await el("browse-query").emit("input");
  assert.equal(el("results").childElementCount, 0);
  assert.equal(el("browse-more").hidden, true);

  // A GPS/manual search replaces the list and hides the button.
  await el("browse").emit("click");
  assert.equal(el("browse-more").hidden, false);
  el("lat").value = "35.460000";
  el("lon").value = "139.620000";
  await el("search").emit("click");
  assert.equal(el("browse-more").hidden, true);

  // An older HTML shell may not contain the continuation button.
  showBrowseMore = false;
  await import("../public/app.js?legacy-browse-html");
  await el("browse").emit("click");
  assert.equal(el("results").childElementCount, 2);
  doesNotPromiseContinuation();
});
