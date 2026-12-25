/**
 * Development-only basemap UI wiring (ROADMAP 2026-12-25, slice 4).
 *
 * Not part of the published shelters-only build: scripts/build.mjs
 * deletes this module and strips the marked UI section from
 * index.html there. Tiles are fetched only after the explicit
 * "地図を表示" button, through the bounded session in basemap.js
 * (per-view / concurrency / session caps, abort on close, late
 * results discarded). No fetch happens on load, on a timer, or for
 * prefetching. Shelter pins, pan/zoom, and Leaflet rendering are
 * later slices; this renders the planned tile grid as-is.
 */
import {
  BASEMAP_LIMITS,
  basemapTileUrl,
  createBasemapSession,
  planBasemapTiles,
} from "./basemap.js";

const showButton = document.getElementById("basemap-show");
const closeButton = document.getElementById("basemap-close");
const status = document.getElementById("basemap-status");
const view = document.getElementById("basemap-view");
const retryBox = document.getElementById("basemap-retry");

if (showButton && closeButton && status && view && retryBox) {
  const session = createBasemapSession({
    fetchTile: async (tile, signal) => {
      const response = await fetch(basemapTileUrl(tile), {
        signal,
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`tile HTTP ${response.status}`);
      const blob = await response.blob();
      if (!blob.type.startsWith("image/")) {
        throw new Error("tile response is not an image");
      }
      return URL.createObjectURL(blob);
    },
  });
  let objectUrls = [];

  function clearTiles() {
    for (const url of objectUrls) URL.revokeObjectURL(url);
    objectUrls = [];
    view.replaceChildren();
    retryBox.replaceChildren();
  }

  function render(tiles, results) {
    clearTiles();
    const byKey = new Map(results.map((r) => [`${r.tile.z}/${r.tile.x}/${r.tile.y}`, r]));
    const cols = new Set(tiles.map((t) => t.x)).size;
    view.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
    for (const tile of tiles) {
      const result = byKey.get(`${tile.z}/${tile.x}/${tile.y}`);
      if (result?.ok) {
        const img = document.createElement("img");
        img.src = result.value;
        img.alt = "";
        objectUrls.push(result.value);
        view.append(img);
      } else {
        const missing = document.createElement("div");
        missing.className = "basemap-missing";
        missing.textContent = "取得できませんでした";
        view.append(missing);
        if (result && !result.ok) {
          const retry = document.createElement("button");
          retry.type = "button";
          retry.textContent = "取得できなかった地図の一部を再取得する（1回だけ）";
          retry.addEventListener("click", async () => {
            retry.disabled = true;
            const retried = await session.retry(tile);
            if (retried.state === "ok") {
              const img = document.createElement("img");
              img.src = retried.results[0].value;
              img.alt = "";
              objectUrls.push(retried.results[0].value);
              missing.replaceWith(img);
              retry.remove();
              status.textContent = "背景地図を表示しています（開発版）。地図の欠落や見え方は安全性を示しません。";
            } else {
              status.textContent = "再取得できませんでした。一覧と模式図はそのまま使えます。";
            }
          });
          retryBox.append(retry);
        }
      }
    }
    view.hidden = false;
    closeButton.hidden = false;
  }

  showButton.addEventListener("click", async () => {
    const lat = Number(document.getElementById("lat")?.value);
    const lon = Number(document.getElementById("lon")?.value);
    let tiles;
    try {
      tiles = planBasemapTiles({
        lat,
        lon,
        zoom: BASEMAP_LIMITS.initialZoom,
        widthPx: 512,
        heightPx: 384,
      });
    } catch {
      status.textContent = "緯度・経度を入力してから地図を表示してください。地図は取得していません。";
      return;
    }
    status.textContent = "背景地図を取得しています…";
    const { state, results } = await session.showView(tiles);
    if (state === "too-soon") {
      status.textContent = "表示の切替間隔（2秒）を空けてから、もう一度押してください。";
      return;
    }
    if (state === "superseded") return;
    render(tiles, results);
    status.textContent = state === "ok"
      ? "背景地図を表示しています（開発版）。地図の欠落や見え方は安全性を示しません。避難経路や開設状況は自治体の公式情報を確認してください。"
      : state === "limit-reached"
        ? "このページでの地図取得上限に達したため、一部を表示できません。一覧と模式図はそのまま使えます。"
        : "背景地図の一部を取得できませんでした。欠けた部分は安全を意味しません。一覧と模式図はそのまま使えます。";
  });

  closeButton.addEventListener("click", () => {
    session.close();
    clearTiles();
    view.hidden = true;
    closeButton.hidden = true;
    status.textContent = "背景地図を閉じました。新たな取得は止めています（送信済みの通信は取り消せません）。";
  });
}
