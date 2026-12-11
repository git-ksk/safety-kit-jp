import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

// Standalone staging can set POSTAL_ASSIST_MODULE to the trial asset. In the
// repo this test uses the development-only source directly.
const source = process.env.POSTAL_ASSIST_MODULE
  ? pathToFileURL(resolve(process.env.POSTAL_ASSIST_MODULE))
  : new URL("../experiments/postal-assist-integrated/postal-assist.mjs", import.meta.url);
const { installPostalAssist, normalizePostal } = await import(source);

class Element extends EventTarget {
  #text = "";

  constructor(tag, doc) {
    super();
    this.tagName = tag.toUpperCase();
    this.doc = doc;
    this.value = "";
    this.type = "";
    this.children = [];
    this.attributes = new Map();
    this.hidden = false;
  }

  get textContent() {
    return this.#text + this.children.map(el => el.textContent).join("");
  }
  set textContent(value) {
    this.#text = String(value ?? "");
    this.children.length = 0;
  }
  append(...elements) { this.children.push(...elements); }
  appendChild(element) { this.append(element); return element; }
  replaceChildren(...elements) { this.#text = ""; this.children = [...elements]; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  focus() { this.doc.activeElement = this; }
  querySelectorAll(tag) {
    return this.children.flatMap(node => [
      ...(node.tagName.toLowerCase() === tag ? [node] : []),
      ...node.querySelectorAll(tag),
    ]);
  }
}

function notify(node, type) { node.dispatchEvent(new Event(type)); }
function input(node, value) { node.value = value; notify(node, "input"); }

const town = "北海道札幌市北区北二十条西";
const north = "北海道夕張市末広";
const south = "北海道夕張市丁未";
const sample = {
  source: "日本郵便",
  date: "2026-11-30",
  entries: { "0010020": [town], "0680411": [north, south] },
};

function setup(data = sample) {
  const nodes = new Map();
  const doc = {
    activeElement: null,
    defaultView: { Event },
    getElementById: (id) => nodes.get(id) ?? null,
    createElement: (tag) => new Element(tag, doc),
  };
  function add(id, tag) {
    const node = doc.createElement(tag);
    nodes.set(id, node);
    return node;
  }
  const panel = add("postal-assist", "details");
  panel.hidden = true;
  const postal = add("postal-assist-code", "input");
  const address = add("address", "input");
  const status = add("postal-assist-status", "p");
  const list = add("postal-assist-candidates", "ul");
  const source = add("postal-assist-source", "p");
  const geocode = add("geocode", "button");
  let searches = 0;
  let addressEvents = 0;
  // Simulate the app's independent explicit and invalidation listeners.
  geocode.addEventListener("click", () => { searches++; });
  address.addEventListener("input", (event) => {
    assert.equal(event.target, address);
    addressEvents++;
  });
  const installed = installPostalAssist(doc, data);
  return { panel, postal, address, status, list, source, geocode, doc, installed,
    searches: () => searches, addressEvents: () => addressEvents,
    buttons: () => list.querySelectorAll("button"),
  };
}

test("normalizes seven digits without losing leading zeros", () => {
  for (const value of ["0010020", "001-0020", "００１－００２０", " ００１0020 "]) {
    assert.equal(normalizePostal(value), "0010020");
  }
  for (const value of [null, 10020, "", "〒001-0020", "001 0020", "001--0020", "001020", "00100200", "1-001002", "001–0020"]) {
    assert.equal(normalizePostal(value), null, String(value));
  }
});

test("multiple matches require explicit candidate choice; choose fills, focuses, and sends one input event only", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw Error("postal lookup must not fetch"); });
  const u = setup();
  assert.equal(u.installed, true);
  assert.equal(u.panel.hidden, false);
  assert.match(u.source.textContent, /日本郵便.*2026-11-30/);
  input(u.postal, "０６８－０４１１");
  assert.equal(u.address.value, "");
  assert.equal(u.addressEvents(), 0);
  assert.deepEqual(u.buttons().map(b => b.textContent), [north, south]);
  assert.ok(u.buttons().every(b => b.type === "button"));
  notify(u.buttons()[1], "click");
  assert.equal(u.address.value, south);
  assert.equal(u.doc.activeElement, u.address);
  assert.equal(u.addressEvents(), 1);
  assert.equal(u.searches(), 0);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(u.buttons().length, 0);
  notify(u.geocode, "click");
  assert.equal(u.searches(), 1, "explicit search still works");
});

test("single match is not auto-filled; stale match cannot change address after a code edit", () => {
  const u = setup();
  input(u.postal, "001-0020");
  assert.equal(u.buttons().length, 1);
  assert.equal(u.address.value, "");
  const stale = u.buttons()[0];
  input(u.postal, "0680411");
  notify(stale, "click");
  assert.equal(u.address.value, "");
  assert.equal(u.addressEvents(), 0);
  assert.equal(u.searches(), 0);
  input(u.postal, "0010020");
  notify(u.buttons()[0], "click");
  assert.equal(u.address.value, town);
});

test("manual address, including a detailed address or whitespace, is never replaced", () => {
  const u = setup();
  input(u.postal, "0680411");
  const stale = u.buttons()[1];
  input(u.address, town + "12番3号 4F");
  assert.equal(u.buttons().length, 0);
  assert.match(u.list.textContent, new RegExp(south));
  assert.match(u.status.textContent, /変更しません/);
  notify(stale, "click");
  assert.equal(u.address.value, town + "12番3号 4F");
  input(u.address, " ");
  input(u.postal, "0010020");
  assert.equal(u.address.value, " ");
  assert.equal(u.buttons().length, 0);
  assert.equal(u.searches(), 0);
});

test("unknown/invalid/cleared code does not keep detached candidates or change the manual address", () => {
  const u = setup();
  input(u.postal, "0010020");
  const stale = u.buttons()[0];
  input(u.postal, "9999999");
  assert.equal(u.buttons().length, 0);
  assert.match(u.status.textContent, /手入力/);
  notify(stale, "click");
  input(u.postal, "12");
  assert.match(u.status.textContent, /7桁/);
  input(u.postal, "");
  assert.equal(u.status.textContent, "");
  assert.equal(u.address.value, "");
  assert.equal(u.addressEvents(), 0);
});

test("unavailable or corrupt bundled sample leaves the original form usable", () => {
  for (const data of [null, { ...sample, entries: {} }, { ...sample, entries: { "0010020": [99] } },
    { ...sample, entries: { "0010020": [town], short: [town] } }]) {
    const u = setup(data);
    assert.equal(u.installed, false);
    assert.equal(u.panel.hidden, true);
    input(u.postal, "0010020");
    assert.equal(u.buttons().length, 0);
    input(u.address, "手入力した住所1-2");
    notify(u.geocode, "click");
    assert.equal(u.address.value, "手入力した住所1-2");
    assert.equal(u.searches(), 1);
  }
});

test("Enter on postal input prevents accidental submit but does not block IME commit", () => {
  const u = setup();
  const key = (value, isComposing) => {
    const event = new Event("keydown", { cancelable: true });
    Object.defineProperties(event, { key: { value }, isComposing: { value: isComposing } });
    u.postal.dispatchEvent(event);
    return event;
  };
  input(u.postal, "0010020");
  assert.equal(key("Enter", false).defaultPrevented, true);
  assert.equal(key("Enter", true).defaultPrevented, false);
  assert.equal(key("Tab", false).defaultPrevented, false);
  assert.equal(u.address.value, "");
  assert.equal(u.searches(), 0);
});
