/**
 * Finite, non-shipped first stage of the device-font offline-map profile
 * (device-font-6.23.1-v1). Pure synchronous transform only; no fetch,
 * storage, persistence, or rendering here.
 *
 * Success means only this: the strict provider-style parser accepts the
 * supplied provider style bytes, at least one text-field is a syntactically
 * nonempty label candidate (a non-whitespace plain string, a non-whitespace
 * string literal, or any other validated dynamic expression), every layer
 * declaring text-font uses exactly one supported provider font stack
 * (icon-only symbol layers may omit text-font), that stack maps to the
 * reviewed OS font list, the declared source zoom bounds when present are
 * the fixed OFM values (minzoom 0, maxzoom 14), and the returned localized
 * style candidate drops glyphs/font-faces while keeping local vector tiles,
 * local sprite, canonical attribution, and explicit minzoom 0 / maxzoom 14.
 * Dynamic text-field expressions are only syntactic candidates; they are
 * neither evaluated nor proven to display any text. Reviewed provider label
 * expressions are preserved byte-for-value without locale or character
 * edits. This transform does not prove that any glyph is covered, that fonts
 * resolve on a device, or that anything renders; glyphsVerified,
 * bundleVerified, inventoryVerified, and renderingVerified remain false.
 */
import { parseOfflineVectorFixtureStyle } from "./offline-map-vector-localize.mjs";
import { OFM_FIXTURE } from "./offline-map-vector-provider.mjs";

export const DEVICE_FONT_PROFILE_ID = "device-font-6.23.1-v1";

const MAX_STYLE_BYTES = 2_000_000;
const FONT_STACKS = Object.freeze({
  "Noto Sans Regular": Object.freeze([
    "Noto Sans CJK JP", "Hiragino Sans", "sans-serif",
  ]),
  "Noto Sans Bold": Object.freeze([
    "Noto Sans CJK JP Bold", "Noto Sans CJK JP", "Hiragino Sans", "sans-serif",
  ]),
  "Noto Sans Italic": Object.freeze([
    "Noto Sans CJK JP Italic", "Noto Sans CJK JP", "Hiragino Sans", "sans-serif",
  ]),
});

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayName = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayProto, "byteLength").get;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, "buffer").get;
const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
const typedArraySet = typedArrayProto.set;

function isLabelCandidate(value) {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value) && value[0] === "literal") {
    return typeof value[1] === "string" && value[1].trim().length > 0;
  }
  return true;
}

function result(fields) {
  return Object.freeze({
    prepared: false, reason: null, profileId: DEVICE_FONT_PROFILE_ID,
    localizedStyle: null, renderOptions: null,
    fontstacks: Object.freeze([]),
    glyphsVerified: false, styleVerified: false,
    bundleVerified: false, inventoryVerified: false, renderingVerified: false,
    ...fields,
  });
}

function copyStyleBytes(value) {
  try {
    if (typedArrayName.call(value) !== "Uint8Array") {
      return { reason: "invalid-style-bytes" };
    }
    arrayBufferLength.call(typedArrayBuffer.call(value));
    const size = typedArrayLength.call(value);
    if (size < 1) return { reason: "invalid-style-bytes" };
    if (size > MAX_STYLE_BYTES) return { reason: "style-too-large" };
    const bytes = new Uint8Array(size);
    typedArraySet.call(bytes, value);
    if (typedArrayLength.call(value) !== size) {
      return { reason: "invalid-style-bytes" };
    }
    return { bytes };
  } catch {
    return { reason: "invalid-style-bytes" };
  }
}

// Reject inline format/text-font overrides nested anywhere in a text-field
// expression. The expression itself is never rewritten.
function textFieldProblem(value, depth = 0) {
  if (depth > 32) return "invalid-text-field";
  if (depth === 0 && typeof value !== "string" && !Array.isArray(value)) {
    return "invalid-text-field";
  }
  if (typeof value === "string") return null;
  if (typeof value === "number") {
    return Number.isFinite(value) ? null : "invalid-text-field";
  }
  if (typeof value === "boolean" || value === null) return null;
  if (Array.isArray(value)) {
    if (value.length < 1 || typeof value[0] !== "string") return "invalid-text-field";
    if (value[0] === "format") return "invalid-text-field";
    if (depth === 0 && value[0] === "literal" &&
        (value.length !== 2 || typeof value[1] !== "string")) {
      return "invalid-text-field";
    }
    for (const item of value) {
      if (textFieldProblem(item, depth + 1)) return "invalid-text-field";
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) {
      if (key === "text-font" || key === "format" ||
          key === "font-faces" || key === "glyphs") {
        return "invalid-text-field";
      }
      if (textFieldProblem(value[key], depth + 1)) return "invalid-text-field";
    }
    return null;
  }
  return "invalid-text-field";
}

const FORBIDDEN_STRINGS = Object.freeze([
  "font-faces",
  OFM_FIXTURE.glyphBase,
  OFM_FIXTURE.spriteBase,
  OFM_FIXTURE.sourceUrl,
  OFM_FIXTURE.tileBase,
]);
function hasForbiddenOutput(value, depth = 0) {
  if (depth > 32) return true;
  if (typeof value === "string") {
    return FORBIDDEN_STRINGS.some(part => value.includes(part));
  }
  if (Array.isArray(value)) {
    return value.some(item => hasForbiddenOutput(item, depth + 1));
  }
  if (value && typeof value === "object") {
    for (const key of Reflect.ownKeys(value)) {
      if (key === "font-faces" || key === "glyphs" ||
          hasForbiddenOutput(key, depth + 1) ||
          hasForbiddenOutput(value[key], depth + 1)) return true;
    }
  }
  return false;
}

function deepFreeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

/**
 * Prepare a frozen local device-font style candidate from provider style
 * bytes. Fail-closed: invalid bytes/style, unsupported fonts or source zoom
 * bounds (declared source minzoom must be 0 and maxzoom must be 14; omitted
 * bounds use those fixed OFM defaults), implicit/dynamic/multi-stack
 * text-font declarations, nested format or text-font overrides, or
 * external/font-faces references return a finite reason with no candidate.
 * Label candidates are syntactic only; dynamic text-field expressions are
 * preserved without evaluating or claiming that they render text.
 */
export function prepareOfflineVectorDeviceFontProfile(styleBytes) {
  try {
    const copied = copyStyleBytes(styleBytes);
    if (!copied.bytes) return result({ reason: copied.reason });

    const parsed = parseOfflineVectorFixtureStyle(copied.bytes);
    if (!parsed.style) return result({ reason: parsed.reason });
    const style = parsed.style;
    const source = style.sources.openmaptiles;
    if ((source.minzoom !== undefined && source.minzoom !== 0) ||
        (source.maxzoom !== undefined &&
          source.maxzoom !== OFM_FIXTURE.sourceMaxZoom)) {
      return result({ reason: "invalid-source-zoom" });
    }

    const mappedFontstacks = new Set();
    const layers = [];
    let hasActualTextField = false;
    for (const layer of style.layers) {
      const layout = layer.layout;
      if (layout === undefined) {
        layers.push(layer);
        continue;
      }
      const hasTextField = Object.hasOwn(layout, "text-field");
      const hasTextFont = Object.hasOwn(layout, "text-font");
      if (hasTextField) {
        const textField = layout["text-field"];
        if (layer.type !== "symbol" || textFieldProblem(textField)) {
          return result({ reason: "invalid-text-field" });
        }
        if (isLabelCandidate(textField)) {
          hasActualTextField = true;
        }
      }
      if (!hasTextFont) {
        if (hasTextField) return result({ reason: "implicit-text-font" });
        layers.push(layer);
        continue;
      }
      if (layer.type !== "symbol") {
        return result({ reason: "invalid-text-font" });
      }
      const font = layout["text-font"];
      if (!Array.isArray(font) || font.length !== 1 ||
          typeof font[0] !== "string") {
        return result({ reason: "invalid-text-font" });
      }
      if (!Object.hasOwn(FONT_STACKS, font[0])) {
        return result({ reason: "unsupported-text-font" });
      }
      mappedFontstacks.add(font[0]);
      layers.push({
        ...layer,
        layout: {
          ...layout,
          "text-font": [...FONT_STACKS[font[0]]],
        },
      });
    }

    if (!hasActualTextField) {
      return result({ reason: "missing-text-field" });
    }

    const localSource = {
      type: "vector",
      tiles: ["{z}/{x}/{y}"],
      attribution: OFM_FIXTURE.attribution,
      minzoom: 0,
      maxzoom: OFM_FIXTURE.sourceMaxZoom,
    };
    const { glyphs, sprite, sources, layers: ignoredLayers, ...rest } = style;
    const candidate = {
      ...rest,
      sources: { openmaptiles: localSource },
      sprite: "sprite:ofm",
      layers,
    };
    if (hasForbiddenOutput(candidate) ||
        Object.hasOwn(candidate, "glyphs") ||
        Object.hasOwn(candidate, "font-faces")) {
      return result({ reason: "invalid-style" });
    }
    deepFreeze(candidate);
    const renderOptions = deepFreeze({ localIdeographFontFamily: false });
    return result({
      prepared: true,
      localizedStyle: candidate,
      renderOptions,
      fontstacks: Object.freeze([...mappedFontstacks].sort()),
    });
  } catch {
    return result({ reason: "invalid-style" });
  }
}
