/**
 * Basemap wiring, shared by the full build and the published
 * shelters-only build (address/hazard/pet UI stays excluded there).
 * A tile request starts only from the explicit display/retry/pan/
 * zoom buttons or, under the 2026-12-27 map-first adoption, from
 * decideBasemapAutoShow after a search when the auto-display toggle
 * is on (default on, persisted on-device), the browser is online,
 * and the user has not closed the map this page session. The first
 * auto display shows a short notice that the displayed area and
 * source IP reach GSI and how to turn auto display off. Every start
 * goes through the bounded session (per-view, concurrency, session
 * and view-interval caps). Leaflet only places tiles that
 * were already fetched and PNG-validated, via imageOverlay on each
 * tile's geographic bounds; Leaflet's own tile layer is never used
 * (it would fetch outside those caps) and every Leaflet interaction
 * (drag, wheel, pinch, keyboard) is disabled, so moving still
 * requires the explicit buttons above. If Leaflet failed to load or
 * throws, rendering falls back to the plain tile grid. Search-result
 * pins are overlaid on-device from the latest displayed results and
 * re-projected onto each new view rectangle.
 */
import {
  BASEMAP_LIMITS,
  decideBasemapAutoShow,
  decideSchematicVisible,
  planBasemapLocation,
  projectBasemapLocation,
  basemapTileBounds,
  basemapTileUrl,
  createBasemapSession,
  planBasemapPins,
  planBasemapTiles,
  projectBasemapPins,
  shiftBasemapCenter,
} from "./basemap.js";
import {
  cancelUnreadBody,
  parseCoordinateInput,
  readBoundedResponseBytes,
  readResponseMetadata,
} from "./logic.js";

const MAX_BASEMAP_TILE_BYTES = 1024 * 1024;
const TILE_TIMEOUT_MS = 10000;
const PLACEMENT_TIMEOUT_MS = 5000;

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
const controls = document.getElementById("basemap-controls");
const controlButtons = controls ? [...controls.querySelectorAll("button")] : [];
const pinsStatus = document.getElementById("basemap-pins-status");
const latInput = document.getElementById("lat");
const lonInput = document.getElementById("lon");
const autoToggle = document.getElementById("basemap-auto");
const schematicMap = document.getElementById("schematic-map");
const schematicSvg = document.getElementById("schematic-map-svg");
const autoNotice = document.getElementById("basemap-auto-notice");
const AUTO_KEY = "safety-kit-jp:basemap-auto";
const AUTO_NOTICE_KEY = "safety-kit-jp:basemap-auto-notice-seen";
function storageGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function storageSet(key, value) {
  try { localStorage.setItem(key, value); } catch { /* setting stays session-only */ }
}

if (showButton && closeButton && status && view && retryBox && controls &&
    controlButtons.length === 7 && pinsStatus && latInput && lonInput) {
  const session = createBasemapSession({
    fetchTile(tile, signal) {
      if (!isCurrent(activeView)) throw cancelled();
      return fetchTileBlob(tile, signal);
    },
  });
  let activeView = null;
  let pinPlan = null;
  let pinCoordinates = null;
  const objectUrls = new Set();
  let map = null;
  let placement = null;
  let pinLayers = [];
  let locationLayers = [];
  // Latest device GPS fix for the blue dot, with the exact input
  // text it produced; any coordinate edit clears it so a manual or
  // address coordinate is never labelled as the current location.
  let currentLocation = null;
  const coordinateChangeMessage = "座標が変わったため背景地図を閉じました。検索し直すか「地図を表示」を押してください。";
  // Closing the map suppresses auto display for this page session;
  // the explicit button re-enables it. The persisted toggle is the
  // durable opt-out across sessions.
  let autoSuppressed = false;
  if (autoToggle) {
    autoToggle.checked = storageGet(AUTO_KEY) !== "off";
    autoToggle.addEventListener("change", () => {
      storageSet(AUTO_KEY, autoToggle.checked ? "on" : "off");
      status.textContent = autoToggle.checked
        ? "検索後に背景地図を自動で表示します（次回の検索から）。"
        : "検索後の背景地図の自動表示を止めました。表示中の地図はそのままです。「地図を表示」では表示できます。";
    });
  }
  const offlineMessage = "オフラインのため背景地図を取得できません。一覧と模式図はそのまま使えます。";

  function teardownMap() {
    if (map) {
      try { map.remove(); } catch { /* already gone; grid fallback clears the view */ }
      map = null;
    }
    // Leaflet leaves its container classes behind on remove(); a
    // leftover leaflet-container would restyle the grid fallback and
    // misreport a closed map as still rendered.
    for (const name of [...view.classList]) {
      if (name.startsWith("leaflet-")) view.classList.remove(name);
    }
    pinLayers = [];
  }

  function revokeTileUrl(url) {
    if (objectUrls.delete(url)) URL.revokeObjectURL(url);
  }

  function detachPlacementObservers(current) {
    if (!current) return;
    for (const stop of [...current.cancel]) stop();
    current.resizeObserver?.disconnect();
    if (current.onResize) window.removeEventListener("resize", current.onResize);
    if (current.resizeFrame !== null) cancelAnimationFrame(current.resizeFrame);
    current.resizeFrame = null;
  }

  function clearPlacement() {
    const current = placement;
    placement = null;
    detachPlacementObservers(current);
    teardownMap();
    view.replaceChildren();
    retryBox.replaceChildren();
    for (const url of [...objectUrls]) revokeTileUrl(url);
  }

  // Schematic is the fallback only: hide it while a usable basemap
  // view (at least one fetched tile) is on screen, restore it when
  // the map closes or cannot be fetched.
  function syncSchematic(mapUsable) {
    if (!schematicMap) return;
    schematicMap.hidden = !decideSchematicVisible({
      hasSchematic: (schematicSvg?.childElementCount ?? 0) > 0,
      mapUsable,
    });
  }

  function stop(message = "") {
    activeView = null;
    session.close();
    view.hidden = true;
    clearPlacement();
    for (const name of ["display", "aspect-ratio", "max-width",
      "grid-template-columns", "grid-template-rows"]) view.style.removeProperty(name);
    closeButton.hidden = true;
    controls.hidden = true;
    pinsStatus.textContent = "";
    status.textContent = message;
    syncSchematic(false);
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

  function createTileUrl(blob) {
    const url = URL.createObjectURL(blob);
    objectUrls.add(url);
    return url;
  }

  function hasDecodedTileImage(img) {
    return img?.complete === true && img.naturalWidth === BASEMAP_LIMITS.tileSizePx &&
      img.naturalHeight === BASEMAP_LIMITS.tileSizePx;
  }

  function tileLatLngBounds(tile) {
    const bounds = basemapTileBounds(tile);
    return [[bounds.south, bounds.west], [bounds.north, bounds.east]];
  }

  function updateTileStatus(request) {
    const shown = request.available?.size ?? 0;
    if (shown === request.total) {
      status.textContent = "背景地図を表示しています。地図の見え方は安全性を示しません。避難経路や開設状況は自治体の公式情報を確認してください。";
    } else {
      const outcome = shown === 0 ? "背景地図を取得できませんでした。" : "背景地図の一部を取得できませんでした。";
      const limit = request.limitReached ? "このページでの取得上限に達しました。" : "";
      status.textContent = outcome + limit + "欠けた部分は安全を意味しません。一覧と模式図はそのまま使えます。";
    }
  }

  function keepViewStatus(request, message) {
    const shown = request.available?.size ?? 0;
    const previous = "前の取得結果を表示中です。";
    const missing = shown < request.total
      ? "前の地図には未取得の区画があります（安全を意味しません）。" : "";
    const limit = request.limitReached ? "このページでの取得上限に達しました。" : "";
    status.textContent = message + previous + missing + limit +
      "地図の見え方は安全性を示しません。移動しても避難場所の一覧は再検索しません。";
  }

  function clearRenderedPins() {
    for (const layer of [...pinLayers, ...locationLayers]) {
      try { layer.remove(); } catch { /* DOM cleanup still clears the old marker */ }
    }
    pinLayers = [];
    locationLayers = [];
    for (const pin of view.querySelectorAll(
      ".basemap-pin, .basemap-pin-leaflet, .basemap-location, .basemap-location-accuracy")) pin.remove();
    pinsStatus.textContent = "";
  }

  // Blue dot + accuracy circle for the device GPS fix, drawn only
  // on-device and only over a fetched background tile. Returns the
  // status note; an outside-view fix is reported, never clamped.
  function renderLocation(request) {
    if (!currentLocation || currentLocation.latText !== request.lat ||
        currentLocation.lonText !== request.lon) return "";
    let projected;
    try {
      projected = projectBasemapLocation(currentLocation, request.tiles);
    } catch {
      return "現在地の位置を確定できないため、青点は表示していません。";
    }
    if (!projected) {
      return "現在地は表示範囲の外にあるため、青点は表示していません（端に寄せていません）。";
    }
    const col = Math.floor(projected.left * request.cols);
    const row = Math.floor(projected.top * request.rows);
    const tile = request.tiles[row * request.cols + col];
    if (!tile || !request.available.has(tileKey(tile))) {
      return "背景地図を取得できなかった区画のため、現在地の青点は表示していません。";
    }
    const accuracy = currentLocation.accuracyMeters;
    const drawCircle = projected.accuracyRadiusFraction !== null &&
      projected.accuracyRadiusFraction <= 1;
    if (request.leaflet && map) {
      if (drawCircle && globalThis.L.circle) {
        locationLayers.push(globalThis.L.circle(
          [currentLocation.lat, currentLocation.lon],
          { radius: accuracy, color: "#1a73e8", weight: 1,
            fillColor: "#1a73e8", fillOpacity: 0.15, interactive: false },
        ).addTo(map));
      }
      locationLayers.push(globalThis.L.marker(
        [currentLocation.lat, currentLocation.lon], {
          icon: globalThis.L.divIcon({
            className: "basemap-location-leaflet", html: "",
            iconSize: [16, 16], iconAnchor: [8, 8],
          }),
          keyboard: false, interactive: false,
          title: "現在地", alt: "現在地",
        }).addTo(map));
    } else {
      if (drawCircle) {
        const circle = document.createElement("span");
        circle.className = "basemap-location-accuracy";
        circle.style.left = (projected.left * 100) + "%";
        circle.style.top = (projected.top * 100) + "%";
        circle.style.width = (projected.accuracyRadiusFraction * 200) + "%";
        view.append(circle);
      }
      const dot = document.createElement("span");
      dot.className = "basemap-location";
      dot.style.left = (projected.left * 100) + "%";
      dot.style.top = (projected.top * 100) + "%";
      dot.setAttribute("role", "img");
      dot.setAttribute("aria-label", "現在地");
      dot.title = "現在地";
      view.append(dot);
    }
    if (accuracy === null) {
      return "青点は現在地です（精度不明のため精度円は表示していません。座標は端末内だけで描いています）。";
    }
    if (!drawCircle) {
      return "青点は現在地です（精度 約" + Math.round(accuracy) +
        "m の円は表示範囲より大きいため描いていません。座標は端末内だけで描いています）。";
    }
    return "青点と円は現在地と精度（約" + Math.round(accuracy) +
      "m）です。座標は端末内だけで描いています。";
  }

  function renderPins(request) {
    clearRenderedPins();
    if (!pinPlan || pinCoordinates?.lat !== request.lat || pinCoordinates?.lon !== request.lon) {
      pinsStatus.textContent =
        "現在の入力条件での検索結果がまだないため、避難場所のピンは表示していません。先に近くの避難場所を検索してください。";
      return;
    }
    if (pinPlan.total === 0) {
      pinsStatus.textContent =
        "検索条件に合う避難場所は一覧にありません。安全な場所が無いという意味ではありません。";
      return;
    }
    let projected;
    try {
      projected = projectBasemapPins(pinPlan.pins, request.tiles);
    } catch {
      pinsStatus.textContent =
        "ピンの位置を確定できないため、ピンは表示していません。一覧で確認してください。";
      return;
    }
    let missingBackground = 0;
    let shown = 0;
    for (const pin of projected.positioned) {
      // planBasemapTiles returns row-major order. Pins over an
      // unavailable background tile have no map context, so do not
      // draw them until that exact tile becomes available.
      const col = Math.floor(pin.left * request.cols);
      const row = Math.floor(pin.top * request.rows);
      const tile = request.tiles[row * request.cols + col];
      if (!tile || !request.available.has(tileKey(tile))) {
        missingBackground += 1;
        continue;
      }
      if (request.leaflet && map) {
        const label = (pin.index + 1) + ". " + pin.name;
        // divIcon html carries only the integer list number; the
        // facility name goes to title/alt attributes, never HTML.
        pinLayers.push(globalThis.L.marker([pin.lat, pin.lon], {
          icon: globalThis.L.divIcon({
            className: "basemap-pin-leaflet",
            html: String(pin.index + 1),
            iconSize: [24, 24],
            iconAnchor: [12, 12],
          }),
          keyboard: false,
          title: label,
          alt: label,
        }).addTo(map));
      } else {
        const marker = document.createElement("span");
        marker.className = "basemap-pin";
        marker.style.left = (pin.left * 100) + "%";
        marker.style.top = (pin.top * 100) + "%";
        marker.setAttribute("role", "img");
        // Facility names are untrusted text: textContent/aria-label only,
        // never an HTML string.
        marker.setAttribute("aria-label", (pin.index + 1) + ". " + pin.name);
        marker.title = (pin.index + 1) + ". " + pin.name;
        marker.textContent = String(pin.index + 1);
        view.append(marker);
      }
      shown += 1;
    }
    const notes = [request.available.size === 0
      ? "背景地図を取得できなかったため、ピンは表示していません。"
      : "避難場所のピンを" + shown +
        "件表示しています（番号は一覧と同じ。ピンは端末内だけで描き、検索結果は送信しません）。"];
    if (missingBackground > 0) {
      notes.push("背景地図を取得できなかった区画の" + missingBackground +
        "件はピンなしです。一覧で確認してください。");
    }
    if (projected.outside > 0) {
      notes.push("表示範囲の外にある" + projected.outside +
        "件は端に寄せず、ピンなしです。");
    }
    if (pinPlan.overflow > 0) {
      notes.push("上限" + BASEMAP_LIMITS.maxPins + "件を超えた" +
        pinPlan.overflow + "件はピンなしです。");
    }
    if (pinPlan.invalid > 0) {
      notes.push("名称・座標が使えない" + pinPlan.invalid + "件はピンなしです。");
    }
    notes.push("端にあるピンは一部が隠れる場合があります。一覧でも確認してください。ピンの有無や位置は開設状況・安全性・避難経路を示しません。");
    pinsStatus.textContent = notes.join("");
  }

  // A fetched Blob is not proof of display. Each placement owns its
  // callbacks; a late load from a removed map must never unlock a pin
  // or change another view's status, even when retry triggered fallback.
  function isPlacementCurrent(current) {
    return current === placement && isCurrent(current.request) &&
      !current.request.moving && current.frame.epoch === current.request.renderEpoch;
  }

  function refreshPlacement(current) {
    if (!isPlacementCurrent(current)) return;
    if (current.pending > 0) {
      status.textContent = "背景地図の表示を確認しています…";
      pinsStatus.textContent = "";
      return;
    }
    try {
      renderPins(current.request);
      const locationNote = renderLocation(current.request);
      if (locationNote) pinsStatus.textContent += locationNote;
      syncSchematic(current.request.available.size > 0);
      updateTileStatus(current.request);
    } catch {
      placementFailed(current);
    }
  }

  function placementFailed(current) {
    if (!isPlacementCurrent(current)) return;
    if (current.kind === "leaflet") {
      // A placement failure is local. Reuse the same verified Blobs;
      // no implicit fetch, extra retry or reset of the session's caps.
      mountFrame(current.request, current.frame, "grid");
    } else {
      stop("背景地図を表示できませんでした。一覧と模式図はそのまま使えます。");
    }
  }

  function setGridPlaceholder(slot, pending) {
    slot.element.textContent = pending ? "表示を確認しています…" : "取得できませんでした";
  }

  function placeTile(current, tile, blob) {
    const { request, kind } = current;
    const key = tileKey(tile);
    const slot = current.slots.get(key);
    if (!slot) return;
    current.pending += 1;
    let url, layer, img;
    let timer = null;
    let finished = false;
    const onLoad = () => queueMicrotask(() => finish(hasDecodedTileImage(layer?.getElement() ?? img)));
    const onError = () => queueMicrotask(() => finish(false));
    const cancel = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (layer) {
        layer.off("load", onLoad);
        layer.off("error", onError);
      }
      if (img) {
        img.removeEventListener("load", onLoad);
        img.removeEventListener("error", onError);
      }
      current.cancel.delete(cancel);
    };
    const finish = (ok) => {
      if (finished) return;
      cancel();
      current.pending -= 1;
      if (!isPlacementCurrent(current)) return;
      if (!ok) {
        if (kind === "leaflet") {
          placementFailed(current);
          return;
        }
        if (url) revokeTileUrl(url);
        setGridPlaceholder(slot, false);
        refreshPlacement(current);
        return;
      }
      try {
        if (kind === "leaflet") {
          slot.rectangle.remove();
          slot.label.remove();
        } else {
          slot.element.replaceWith(img);
        }
        request.available.add(key);
      } catch {
        placementFailed(current);
        return;
      }
      refreshPlacement(current);
    };
    current.cancel.add(cancel);
    timer = setTimeout(onError, PLACEMENT_TIMEOUT_MS);
    try {
      url = createTileUrl(blob);
      if (kind === "leaflet") {
        const L = globalThis.L;
        const bounds = tileLatLngBounds(tile);
        layer = L.imageOverlay(url, bounds, { interactive: false, alt: "" });
        layer.on("load", onLoad);
        layer.on("error", onError);
        layer.addTo(map);
      } else {
        setGridPlaceholder(slot, true);
        img = document.createElement("img");
        img.alt = "";
        img.addEventListener("load", onLoad);
        img.addEventListener("error", onError);
        img.src = url;
      }
    } catch {
      onError();
    }
  }

  function renderRetries(request, frame) {
    retryBox.replaceChildren();
    if (request.limitReached) return;
    for (const tile of frame.tiles) {
      const key = tileKey(tile);
      if (!frame.retryable.has(key)) continue;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "取得できなかった地図の一部を再取得する（1回だけ）";
      retry.addEventListener("click", async () => {
        if (!isCurrent(request) || request.moving || request.renderEpoch !== frame.epoch ||
            retry.disabled || !frame.retryable.delete(key)) return;
        retry.disabled = true;
        const retried = await session.retry(tile);
        if (!isCurrent(request) || request.moving || request.renderEpoch !== frame.epoch ||
            retried.state === "superseded") return;
        retry.remove();
        if (retried.state === "ok" && placement?.frame === frame) {
          const blob = retried.results[0].value;
          frame.blobs.set(key, blob);
          placeTile(placement, tile, blob);
        } else if (retried.state === "limit-reached") {
          request.limitReached = true;
          renderRetries(request, frame);
        }
        if (placement?.frame === frame) refreshPlacement(placement);
      });
      retryBox.append(retry);
    }
  }

  function watchLocalSize(current, bounds) {
    current.onResize = () => {
      if (!isPlacementCurrent(current) || current.resizeFrame !== null) return;
      current.resizeFrame = requestAnimationFrame(() => {
        current.resizeFrame = null;
        if (!isPlacementCurrent(current) || !map || view.clientWidth === 0 || view.clientHeight === 0) return;
        try {
          map.invalidateSize({ pan: false, animate: false });
          map.fitBounds(bounds, { padding: [0, 0], animate: false });
        } catch {
          placementFailed(current);
        }
      });
    };
    if (typeof ResizeObserver === "function") {
      current.resizeObserver = new ResizeObserver(current.onResize);
      current.resizeObserver.observe(view);
    } else {
      window.addEventListener("resize", current.onResize);
    }
  }

  // Place only already-fetched tiles. The bounds remain unchanged
  // on resize/orientation changes, with no session/network operation.
  function renderLeaflet(current) {
    const L = globalThis.L;
    if (!L?.map || !L.imageOverlay || !L.rectangle || !L.marker || !L.divIcon) return false;
    const { frame, request } = current;
    view.style.display = "block";
    map = L.map(view, {
      dragging: false, scrollWheelZoom: false, doubleClickZoom: false,
      boxZoom: false, keyboard: false, touchZoom: false,
      zoomControl: false, attributionControl: false, trackResize: false,
      zoomSnap: 0, fadeAnimation: false, zoomAnimation: false,
      markerZoomAnimation: false, inertia: false, worldCopyJump: false,
    });
    request.leaflet = true;
    let south = 90, west = 180, north = -90, east = -180;
    for (const tile of frame.tiles) {
      const key = tileKey(tile);
      const bounds = tileLatLngBounds(tile);
      south = Math.min(south, bounds[0][0]);
      west = Math.min(west, bounds[0][1]);
      north = Math.max(north, bounds[1][0]);
      east = Math.max(east, bounds[1][1]);
      const rectangle = L.rectangle(bounds, {
        color: "#b00020", weight: 1, dashArray: "4", fillOpacity: 0.08, interactive: false,
      }).addTo(map);
      const pending = frame.blobs.has(key);
      const label = L.marker(
        [(bounds[0][0] + bounds[1][0]) / 2, (bounds[0][1] + bounds[1][1]) / 2],
        {
          icon: L.divIcon({
            className: pending ? "basemap-pending-label" : "basemap-missing-label",
            html: pending ? "表示を確認しています…" : "取得できませんでした",
            iconSize: [160, 24], iconAnchor: [80, 12],
          }),
          keyboard: false, interactive: false,
        },
      ).addTo(map);
      current.slots.set(key, { rectangle, label });
    }
    const bounds = [[south, west], [north, east]];
    map.fitBounds(bounds, { padding: [0, 0], animate: false });
    watchLocalSize(current, bounds);
    return true;
  }

  function renderGrid(current) {
    const { frame, request } = current;
    view.style.display = "grid";
    view.style.gridTemplateColumns = "repeat(" + request.cols + ", minmax(0, 1fr))";
    view.style.gridTemplateRows = "repeat(" + request.rows + ", minmax(0, 1fr))";
    for (const tile of frame.tiles) {
      const element = document.createElement("div");
      element.className = "basemap-missing";
      const slot = { element };
      setGridPlaceholder(slot, frame.blobs.has(tileKey(tile)));
      current.slots.set(tileKey(tile), slot);
      view.append(element);
    }
  }

  function mountFrame(request, frame, kind) {
    clearPlacement();
    request.leaflet = false;
    request.available = new Set();
    view.hidden = false;
    view.style.removeProperty("grid-template-columns");
    view.style.removeProperty("grid-template-rows");
    const current = {
      request, frame, kind, slots: new Map(), pending: 0, cancel: new Set(),
      resizeObserver: null, onResize: null, resizeFrame: null,
    };
    placement = current;
    try {
      if (kind === "leaflet") {
        if (!renderLeaflet(current)) {
          placementFailed(current);
          return;
        }
      } else {
        renderGrid(current);
      }
      for (const tile of frame.tiles) {
        const blob = frame.blobs.get(tileKey(tile));
        if (blob) placeTile(current, tile, blob);
      }
      renderRetries(request, frame);
      refreshPlacement(current);
    } catch {
      placementFailed(current);
    }
  }

  function render(request, tiles, result) {
    request.moving = false;
    const frame = {
      epoch: ++request.renderEpoch, tiles, blobs: new Map(), retryable: new Set(),
    };
    for (const item of result.results) {
      const key = tileKey(item.tile);
      if (item.ok) frame.blobs.set(key, item.value);
      else if (!item.cancelled) frame.retryable.add(key);
    }
    request.tiles = tiles;
    request.cols = new Set(tiles.map((tile) => tile.x)).size;
    request.rows = new Set(tiles.map((tile) => tile.y)).size;
    view.style.aspectRatio = request.cols + " / " + request.rows;
    view.style.maxWidth = Math.min(BASEMAP_LIMITS.maxViewportWidthPx,
      BASEMAP_LIMITS.maxViewportHeightPx * request.cols / request.rows) + "px";
    request.total = tiles.length;
    request.limitReached = result.state === "limit-reached";
    controls.hidden = false;
    syncControls(request);
    mountFrame(request, frame, "leaflet");
  }

  function syncControls(request) {
    for (const button of controlButtons) {
      const action = button.dataset.basemapAction;
      button.disabled =
        (action === "zoom-in" && request.zoom >= BASEMAP_LIMITS.maxZoom) ||
        (action === "zoom-out" && request.zoom <= BASEMAP_LIMITS.minZoom) ||
        (action === "reset" && request.zoom === BASEMAP_LIMITS.initialZoom &&
          request.centerLat === request.homeLat && request.centerLon === request.homeLon);
    }
  }

  // One explicit pan/zoom/reset click = at most one new bounded view.
  // Interval/limit/edge refusals start no fetch and keep the old view.
  async function moveView(action) {
    const request = activeView;
    if (!request || !isCurrent(request) || request.moving || controls.hidden || view.hidden) return;
    const tooSoonMessage = "表示の切替間隔（2秒）を空けてから、もう一度押してください。地図は取得していません。";
    const limitMessage = "このページでの取得上限に達したため、地図を移動できません。";
    if (session.remaining <= 0) {
      keepViewStatus(request, limitMessage);
      return;
    }
    if (session.viewRetryAfterMs > 0) {
      keepViewStatus(request, tooSoonMessage);
      return;
    }
    let center = { lat: request.centerLat, lon: request.centerLon };
    let zoom = request.zoom;
    let tiles;
    try {
      if (action === "zoom-in") zoom += 1;
      else if (action === "zoom-out") zoom -= 1;
      else if (action === "reset") {
        center = { lat: request.homeLat, lon: request.homeLon };
        zoom = BASEMAP_LIMITS.initialZoom;
      } else {
        const step = {
          "pan-north": [0, -BASEMAP_LIMITS.panStepYPx],
          "pan-south": [0, BASEMAP_LIMITS.panStepYPx],
          "pan-east": [BASEMAP_LIMITS.panStepXPx, 0],
          "pan-west": [-BASEMAP_LIMITS.panStepXPx, 0],
        }[action];
        if (!step) return;
        center = shiftBasemapCenter({
          lat: center.lat, lon: center.lon, zoom, dxPx: step[0], dyPx: step[1],
        });
      }
      tiles = planBasemapTiles({ ...center, zoom, widthPx: 512, heightPx: 384 });
      if (tiles.length === 0) throw new Error("empty viewport");
    } catch {
      keepViewStatus(request, "その方向へは地図を移動できません。地図は取得していません。");
      return;
    }
    // Atomic admission is non-destructive on refusal, even if an
    // explicit retry or delayed network start changed the interval
    // after our pure precheck. Do not mutate controls or old results
    // until admission succeeds.
    const move = session.tryMoveView(tiles);
    if (move.state !== "started") {
      keepViewStatus(request, move.state === "too-soon" ? tooSoonMessage : limitMessage);
      return;
    }
    request.moving = true;
    request.renderEpoch += 1;
    detachPlacementObservers(placement);
    for (const button of controlButtons) button.disabled = true;
    retryBox.replaceChildren();
    keepViewStatus(request, "背景地図を取得しています…");
    const result = await move.result;
    if (!isCurrent(request) || result.state === "superseded") return;
    request.centerLat = center.lat;
    request.centerLon = center.lon;
    request.zoom = zoom;
    render(request, tiles, result);
  }
  for (const button of controlButtons) {
    button.addEventListener("click", () => moveView(button.dataset.basemapAction));
  }

  async function showBasemap() {
    // Stop the prior generation before parsing or checking the interval.
    stop();
    if (!navigator.onLine) {
      status.textContent = offlineMessage;
      return;
    }
    const request = {
      lat: latInput.value, lon: lonInput.value,
      centerLat: null, centerLon: null, homeLat: null, homeLon: null,
      zoom: BASEMAP_LIMITS.initialZoom, moving: false, renderEpoch: 0,
    };
    const coords = parseCoordinateInput(request.lat, request.lon);
    let tiles;
    try {
      if (!coords) throw new Error("invalid coordinates");
      request.centerLat = request.homeLat = coords.lat;
      request.centerLon = request.homeLon = coords.lon;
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
  }

  showButton.addEventListener("click", () => {
    autoSuppressed = false;
    void showBasemap();
  });

  closeButton.addEventListener("click", () => {
    autoSuppressed = true;
    stop("背景地図を閉じました。新たな取得は止めています（送信済みの通信は取り消せません）。" +
      "このページでは検索後の自動表示も止めています（「地図を表示」で再開できます）。");
    showButton.focus();
  });
  const coordinateChanged = () => {
    pinPlan = null;
    pinCoordinates = null;
    currentLocation = null;
    if (activeView) stop(coordinateChangeMessage);
  };
  window.addEventListener("basemap-results-changed", (event) => {
    // The associated list can be cleared or renumbered while a new
    // map view or image is pending. Old list numbers must disappear
    // synchronously; only the current placement can draw new pins.
    clearRenderedPins();
    const groups = event.detail?.groups;
    pinPlan = Array.isArray(groups) ? planBasemapPins(groups) : null;
    pinCoordinates = pinPlan ? { lat: latInput.value, lon: lonInput.value } : null;
    // Re-draw pins for the currently visible coordinate snapshot.
    if (placement && !view.hidden) refreshPlacement(placement);
    // Map-first auto display (2026-12-27 adoption): a finished
    // search shows the basemap without the button, under the same
    // caps, unless the toggle is off, the user closed the map this
    // session, it is already visible, or the browser is offline
    // (then the list and schematic stay as the fallback).
    const decision = decideBasemapAutoShow({
      autoEnabled: autoToggle ? autoToggle.checked : false,
      online: navigator.onLine,
      hasResults: Array.isArray(groups),
      hasCoordinates: parseCoordinateInput(latInput.value, lonInput.value) !== null,
      alreadyVisible: !view.hidden,
      suppressedByClose: autoSuppressed,
    });
    if (decision.show) {
      if (autoNotice && storageGet(AUTO_NOTICE_KEY) !== "seen") {
        autoNotice.hidden = false;
        storageSet(AUTO_NOTICE_KEY, "seen");
      }
      void showBasemap();
    } else if (decision.reason === "offline") {
      status.textContent = offlineMessage;
    }
  });
  for (const input of [latInput, lonInput]) {
    input.addEventListener("input", coordinateChanged);
    input.addEventListener("change", coordinateChanged);
  }
  window.addEventListener("basemap-coordinates-changed", coordinateChanged);
  window.addEventListener("basemap-location-changed", (event) => {
    const planned = planBasemapLocation(event.detail?.location);
    currentLocation = planned
      ? { ...planned, latText: latInput.value, lonText: lonInput.value }
      : null;
    if (placement && !view.hidden) refreshPlacement(placement);
  });
  window.addEventListener("basemap-browse-started", () => {
    pinPlan = null;
    pinCoordinates = null;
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
