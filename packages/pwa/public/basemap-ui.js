/**
 * Development-only basemap wiring. The shelters-only build strips
 * this module, styling, controls and coordinate-change notifications.
 * Only the explicit display/retry buttons can start a tile request.
 * Pins, pan/zoom and Leaflet rendering are not part of this slice.
 */
import {
  BASEMAP_LIMITS,
  basemapTileUrl,
  createBasemapSession,
  planBasemapTiles,
} from "./basemap.js";
import {
  cancelUnreadBody,
  parseCoordinateInput,
  readBoundedResponseBytes,
  readResponseMetadata,
} from "./logic.js";

const MAX_BASEMAP_TILE_BYTES = 1024 * 1024;
const TILE_TIMEOUT_MS = 10000;

function hasTilePngHeader(bytes) {
  // Bound decoded dimensions before passing untrusted bytes to a decoder.
  if (bytes.byteLength < 33) return false;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return header.getUint32(0) === 0x89504e47 && header.getUint32(4) === 0x0d0a1a0a &&
    header.getUint32(8) === 13 && header.getUint32(12) === 0x49484452 &&
    header.getUint32(16) === BASEMAP_LIMITS.tileSizePx &&
    header.getUint32(20) === BASEMAP_LIMITS.tileSizePx;
}

function cancelled() {
  return new DOMException("tile cancelled", "AbortError");
}

async function fetchTileBlob(tile, sessionSignal) {
  if (sessionSignal.aborted) throw cancelled();
  const controller = new AbortController();
  const abort = () => controller.abort();
  sessionSignal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, TILE_TIMEOUT_MS); // cancellation only; never starts another request
  try {
    const response = await fetch(basemapTileUrl(tile), {
      signal: controller.signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      redirect: "error",
      mode: "cors",
    });
    const metadata = readResponseMetadata(response);
    const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (controller.signal.aborted || metadata?.status !== 200 ||
        metadata.redirected || type !== "image/png") {
      cancelUnreadBody(response);
      throw new Error("invalid tile response");
    }
    const bytes = await readBoundedResponseBytes(response, MAX_BASEMAP_TILE_BYTES);
    if (controller.signal.aborted || !hasTilePngHeader(bytes)) {
      throw new Error("invalid tile PNG");
    }
    const blob = new Blob([bytes], { type: "image/png" });
    const decoded = await createImageBitmap(blob);
    try {
      if (controller.signal.aborted || decoded.width !== BASEMAP_LIMITS.tileSizePx ||
          decoded.height !== BASEMAP_LIMITS.tileSizePx) {
        throw new Error("invalid decoded tile");
      }
      // A superseded result can discard the Blob without leaking a URL.
      return blob;
    } finally {
      decoded.close();
    }
  } catch (error) {
    if (sessionSignal.aborted) throw cancelled();
    if (controller.signal.aborted) throw new Error("tile timed out");
    throw error;
  } finally {
    clearTimeout(timer);
    sessionSignal.removeEventListener("abort", abort);
  }
}

const showButton = document.getElementById("basemap-show");
const closeButton = document.getElementById("basemap-close");
const status = document.getElementById("basemap-status");
const view = document.getElementById("basemap-view");
const retryBox = document.getElementById("basemap-retry");
const latInput = document.getElementById("lat");
const lonInput = document.getElementById("lon");

if (showButton && closeButton && status && view && retryBox && latInput && lonInput) {
  const session = createBasemapSession({
    fetchTile(tile, signal) {
      if (!isCurrent(activeView)) throw cancelled();
      return fetchTileBlob(tile, signal);
    },
  });
  let activeView = null;
  const objectUrls = new Set();
  const coordinateChangeMessage = "座標が変わったため背景地図を閉じました。表示するにはもう一度ボタンを押してください。";
  const offlineMessage = "オフラインのため背景地図を取得できません。一覧と模式図はそのまま使えます。";

  function stop(message = "") {
    activeView = null;
    session.close();
    view.hidden = true;
    view.replaceChildren();
    retryBox.replaceChildren();
    for (const url of objectUrls) URL.revokeObjectURL(url);
    objectUrls.clear();
    closeButton.hidden = true;
    status.textContent = message;
  }

  function isCurrent(request) {
    if (!request || request !== activeView) return false;
    if (!navigator.onLine || latInput.value !== request.lat || lonInput.value !== request.lon) {
      stop(navigator.onLine ? coordinateChangeMessage : offlineMessage);
      return false;
    }
    return true;
  }

  function tileKey(tile) {
    return [tile.z, tile.x, tile.y].join("/");
  }

  function createTileImage(blob) {
    const img = document.createElement("img");
    const url = URL.createObjectURL(blob);
    objectUrls.add(url);
    img.alt = "";
    img.src = url;
    return img;
  }

  function updateTileStatus(request) {
    const shown = view.querySelectorAll("img").length;
    if (shown === request.total) {
      status.textContent = "背景地図を表示しています（開発版）。地図の見え方は安全性を示しません。避難経路や開設状況は自治体の公式情報を確認してください。";
    } else {
      const outcome = shown === 0 ? "背景地図を取得できませんでした。" : "背景地図の一部を取得できませんでした。";
      const limit = request.limitReached ? "このページでの取得上限に達しました。" : "";
      status.textContent = outcome + limit + "欠けた部分は安全を意味しません。一覧と模式図はそのまま使えます。";
    }
  }

  function render(request, tiles, result) {
    const byKey = new Map(result.results.map((item) => [tileKey(item.tile), item]));
    const cols = new Set(tiles.map((tile) => tile.x)).size;
    const rows = new Set(tiles.map((tile) => tile.y)).size;
    // Scale the whole tile grid to fit both bounds; clipping a row
    // could hide a tile we already requested and counted.
    view.style.gridTemplateColumns = "repeat(" + cols + ", minmax(0, 1fr))";
    view.style.maxWidth = Math.min(BASEMAP_LIMITS.maxViewportWidthPx,
      BASEMAP_LIMITS.maxViewportHeightPx * cols / rows) + "px";
    request.total = tiles.length;
    request.limitReached = result.state === "limit-reached";
    for (const tile of tiles) {
      const found = byKey.get(tileKey(tile));
      if (found?.ok) {
        view.append(createTileImage(found.value));
        continue;
      }
      const missing = document.createElement("div");
      missing.className = "basemap-missing";
      missing.textContent = "取得できませんでした";
      view.append(missing);
      if (!found || found.cancelled || request.limitReached) continue;

      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "取得できなかった地図の一部を再取得する（1回だけ）";
      retry.addEventListener("click", async () => {
        if (!isCurrent(request) || retry.disabled) return;
        retry.disabled = true;
        const retried = await session.retry(tile);
        if (!isCurrent(request) || retried.state === "superseded") return;
        if (retried.state === "ok") {
          missing.replaceWith(createTileImage(retried.results[0].value));
        } else if (retried.state === "limit-reached") {
          request.limitReached = true;
        }
        // Even a successful retry must not hide other holes or limits.
        retry.remove();
        updateTileStatus(request);
      });
      retryBox.append(retry);
    }
    view.hidden = false;
    updateTileStatus(request);
  }

  showButton.addEventListener("click", async () => {
    // Stop the prior generation before parsing or checking the interval.
    stop();
    if (!navigator.onLine) {
      status.textContent = offlineMessage;
      return;
    }
    const request = { lat: latInput.value, lon: lonInput.value };
    const coords = parseCoordinateInput(request.lat, request.lon);
    let tiles;
    try {
      if (!coords) throw new Error("invalid coordinates");
      tiles = planBasemapTiles({
        ...coords,
        zoom: BASEMAP_LIMITS.initialZoom,
        widthPx: 512,
        heightPx: 384,
      });
      if (tiles.length === 0) throw new Error("empty viewport");
    } catch {
      status.textContent = "有効な緯度・経度を入力してから地図を表示してください。地図は取得していません。";
      return;
    }
    activeView = request;
    closeButton.hidden = false;
    status.textContent = "背景地図を取得しています…";
    const result = await session.showView(tiles);
    if (!isCurrent(request) || result.state === "superseded") return;
    if (result.state === "too-soon") {
      stop("表示の切替間隔（2秒）を空けてから、もう一度押してください。");
      return;
    }
    render(request, tiles, result);
  });

  closeButton.addEventListener("click", () => {
    stop("背景地図を閉じました。新たな取得は止めています（送信済みの通信は取り消せません）。");
    showButton.focus();
  });
  const coordinateChanged = () => {
    if (activeView) stop(coordinateChangeMessage);
  };
  for (const input of [latInput, lonInput]) {
    input.addEventListener("input", coordinateChanged);
    input.addEventListener("change", coordinateChanged);
  }
  window.addEventListener("basemap-coordinates-changed", coordinateChanged);
  window.addEventListener("basemap-browse-started", () => {
    if (activeView) stop("座標を使わない一覧に切り替えたため背景地図を閉じました。");
  });
  window.addEventListener("offline", () => {
    if (activeView) stop(offlineMessage);
  });
  window.addEventListener("pagehide", () => {
    if (activeView) stop();
  });
  // Stay disabled if this local module failed to load.
  showButton.disabled = false;
}
