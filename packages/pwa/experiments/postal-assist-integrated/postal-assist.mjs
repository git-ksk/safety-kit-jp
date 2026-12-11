/**
 * Development-only postal input assistance. No lookup-time I/O.
 * The separate bundled postal-sample.mjs exports:
 *   sample = { source: string, date: "YYYY-MM-DD", entries: {
 *     "1234567": ["都道府県市区町村町域", ...],
 *   }};
 */
export function normalizePostal(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim()
    .replace(/[０-９]/gu, (char) => String(char.charCodeAt(0) - 0xff10))
    .replace(/－/gu, "-");
  return /^[0-9]{3}-?[0-9]{4}$/u.test(normalized)
    ? normalized.replace("-", "")
    : null;
}

function validateSample(sample) {
  if (!sample || typeof sample !== "object" || !sample.entries ||
      typeof sample.entries !== "object" || Array.isArray(sample.entries) ||
      typeof sample.source !== "string" || !sample.source.trim() ||
      typeof sample.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(sample.date)) return null;
  const entries = Object.entries(sample.entries);
  if (entries.length === 0 || entries.length > 50) return null;
  const lookup = new Map();
  for (const [key, items] of entries) {
    if (!/^\d{7}$/u.test(key) || !Array.isArray(items) || items.length === 0 || items.length > 10 ||
        !items.every((item) => typeof item === "string" && item.trim().length > 0 && item.length <= 200)) {
      return null;
    }
    lookup.set(key, [...new Set(items.map((item) => item.trim()))]);
  }
  return lookup;
}

/** Returns false without affecting the existing address form if unavailable. */
export function installPostalAssist(doc, sample) {
  const byId = (id) => doc.getElementById(id);
  const section = byId("postal-assist");
  const postal = byId("postal-assist-code");
  const address = byId("address");
  const status = byId("postal-assist-status");
  const list = byId("postal-assist-candidates");
  const source = byId("postal-assist-source");
  const lookup = validateSample(sample);
  if (!section || !postal || !address || !status || !list || !lookup) return false;

  let revision = 0;
  function render() {
    const snapshot = ++revision;
    const addressAtRender = address.value;
    const canFill = addressAtRender === "";
    list.replaceChildren();
    if (!postal.value.trim()) {
      status.textContent = "";
      return;
    }
    const key = normalizePostal(postal.value);
    if (!key) {
      status.textContent = "郵便番号を7桁で入力してください。";
      return;
    }
    const candidates = lookup.get(key);
    if (!candidates) {
      status.textContent = "試験用データにありません。住所は手入力できます。";
      return;
    }
    status.textContent = canFill
      ? "住所欄に入れる町名を選んでください。"
      : "入力済みの住所は変更しません。町名を参考に、住所を手入力できます。";
    for (const candidate of candidates) {
      const li = doc.createElement("li");
      if (!canFill) {
        li.textContent = candidate;
      } else {
        const button = doc.createElement("button");
        button.type = "button";
        button.textContent = candidate;
        button.addEventListener("click", () => {
          if (snapshot !== revision || normalizePostal(postal.value) !== key ||
              address.value !== addressAtRender || address.value !== "") return;
          address.value = candidate;
          // The existing app clears stale geocoding candidates on address input.
          // This does not submit the form or initiate geocoding.
          const EventConstructor = doc.defaultView?.Event ?? Event;
          address.dispatchEvent(new EventConstructor("input", { bubbles: true }));
          address.focus();
        });
        li.append(button);
      }
      list.append(li);
    }
  }

  postal.addEventListener("input", render);
  postal.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) event.preventDefault();
  });
  address.addEventListener("input", render);
  if (source) {
    source.textContent = `出典: ${sample.source}（${sample.date}時点、試験用の抜粋）`;
    source.hidden = false;
  }
  section.hidden = false;
  render();
  return true;
}

if (typeof document !== "undefined" && document.getElementById("postal-assist")) {
  // Load only during prototype initialization. If the sample is missing or
  // malformed, the hidden panel stays hidden and the base app remains usable.
  void import("./postal-sample.mjs")
    .then(({ sample }) => installPostalAssist(document, sample))
    .catch(() => {});
}
