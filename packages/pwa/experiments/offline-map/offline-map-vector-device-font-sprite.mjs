/**
 * Device-font offline vector-map sprite index (ROADMAP
 * 2026-12-31, device-font-6.23.1-v1 fourth stage). Not shipped
 * in the PWA build; no fetch, storage, URL generation, or
 * rendering here.
 *
 * Success means only this: the device-font byte gate verifies
 * (ledger against the built manifest, supplied bytes covering
 * style + four sprite resources + every planned tile + zero
 * glyphs, digests recomputed), the provider style bytes given
 * here are exactly the style bytes the ledger digest binds, so
 * the prepared device-font style candidate is derived from the
 * verified style, and both sprite indexes (ofm.json at pixel
 * ratio 1, ofm@2x.json at pixel ratio 2) parse from the very
 * bytes supplied as bounded indexes naming the same icons,
 * with valid non-overlapping rectangles, covering every static
 * icon-image name the prepared style requests. A template or
 * expression icon-image fails closed as unhandled. Indexes are
 * parsed as ordinary JSON (whitespace, key order, and equivalent
 * string escapes are accepted) with duplicate object keys --
 * including escaped aliases, at the root and inside each icon --
 * rejected by the shared duplicate-aware parser; the raw bytes
 * stay the ledger-bound bytes and are never normalized for
 * digest purposes. A parse/structure failure reports only the
 * finite classification spriteFailureIndex ("ofm.json" or
 * "ofm@2x.json") and spriteFailureKind ("syntax", "duplicate",
 * or "structure"), never index text. The PNG
 * companions are digest-verified by the byte gate but not
 * decoded here. This does not prove any icon renders, that
 * tiles decode, or that Japanese labels render offline with
 * device fonts; glyphsVerified, bundleVerified,
 * inventoryVerified, and renderingVerified remain false. Real
 * acquisition, persistent-storage acceptance, real rendering,
 * and publication each need their own approval.
 *
 * The separate storage-only verifier (scope "storage-only-v1",
 * Issue #440 F5/F7) shares the ledger/byte/index gates above
 * but classifies every image reference (icon-image plus the
 * four *-pattern paint properties) instead of requiring static
 * icon names only: static names, finite match/step branch
 * outputs, static patterns, and finitely determined match
 * labels must exist in both indexes. A match label is
 * determined only when a selected (non-fallback) branch output
 * is the bare ["get", property] reading the same property as
 * the match selector, so that branch can only produce one of
 * its string labels. Every remaining known dynamic shape
 * (other get/to-string/concat/step forms, including a
 * same-getter fallback) stays coverage-unverified in this
 * storage-only scope. The classifier reads expressions as
 * written and never erases or rewrites them, and the known
 * shapes are not claimed identical to any real provider
 * style. Unknown operators, templates, URL/path-like names,
 * and over-complex expressions fail closed with finite counts
 * only. Storage-only success never sets spriteVerified,
 * bundleVerified, inventoryVerified,
 * iconReferenceCoverageVerified, or renderingVerified; it is
 * not a rendering receipt.
 */
import { readPlainRecord } from "./offline-map-plan.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";
import { OFFLINE_VECTOR_SPRITE_LIMITS }
  from "./offline-map-vector-sprite.mjs";
import { verifyOfflineVectorDeviceFontBytes }
  from "./offline-map-vector-device-font-bytes.mjs";
import { DEVICE_FONT_PROFILE_ID, prepareOfflineVectorDeviceFontProfile }
  from "./offline-map-vector-device-font-profile.mjs";
import { parseOfflineVectorFixtureJsonDetailed }
  from "./offline-map-vector-localize.mjs";

const ENTRY_KEYS = ["kind", "id", "byteCount", "sha256"];
const BLOB_KEYS = ["kind", "id", "bytes"];
const ICON_KEYS = new Set(["width", "height", "x", "y", "pixelRatio", "sdf"]);
const INDEXES = Object.freeze([
  Object.freeze({ id: "ofm.json", pixelRatio: 1 }),
  Object.freeze({ id: "ofm@2x.json", pixelRatio: 2 }),
]);
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayName = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayProto, "byteLength").get;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, "buffer").get;
const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
const typedArraySet = typedArrayProto.set;

function result(fields) {
  return Object.freeze({
    ledgerVerified: false, bytesVerified: false, spriteVerified: false,
    profileId: DEVICE_FONT_PROFILE_ID,
    glyphsVerified: false, bundleVerified: false,
    inventoryVerified: false, renderingVerified: false,
    reason: null, spriteFailureIndex: null, spriteFailureKind: null,
    scope: null, storageOnlySpriteVerified: false,
    iconReferenceCoverageVerified: false,
    iconCount: null, iconReferenceCount: null,
    staticIconReferenceCount: null, dynamicIconReferenceCount: null,
    patternReferenceCount: null, staticImageNameCount: null,
    missingIconCount: null, unhandledIconReferenceCount: null,
    sheetWidth: null, sheetHeight: null, totalBytes: null,
    ...fields,
  });
}

function snapshotList(value, keys) {
  if (!Array.isArray(value)) return null;
  const count = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (!Number.isSafeInteger(count) || count < 0 ||
      count > OFFLINE_VECTOR_LIMITS.maxEntries ||
      Reflect.ownKeys(value).length !== count + 1) return null;
  const snapshot = [];
  for (let i = 0; i < count; i += 1) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    snapshot.push(d && d.enumerable && Object.hasOwn(d, "value")
      ? readPlainRecord(d.value, keys) : null);
  }
  return snapshot;
}

// Bounded private copy of a supplied byte view, or null when it
// is not an ordinary Uint8Array. Oversize is reported, not
// copied, so an unbounded blob cannot force a huge allocation.
function copyBytes(value, maxBytes) {
  try {
    if (typedArrayName.call(value) !== "Uint8Array") return null;
    arrayBufferLength.call(typedArrayBuffer.call(value));
    const byteLength = typedArrayLength.call(value);
    if (byteLength > maxBytes) return { tooLarge: true, byteLength };
    const bytes = new Uint8Array(byteLength);
    typedArraySet.call(bytes, value);
    if (typedArrayLength.call(value) !== byteLength) return null;
    return { bytes, byteLength };
  } catch {
    return null;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validIcon(icon, pixelRatio) {
  if (!isPlainObject(icon)) return false;
  if (Object.keys(icon).some(key => !ICON_KEYS.has(key))) return false;
  const { width, height, x, y, sdf } = icon;
  const edge = OFFLINE_VECTOR_SPRITE_LIMITS.maxIconEdge;
  const sheet = OFFLINE_VECTOR_SPRITE_LIMITS.maxSheetEdge;
  return Number.isSafeInteger(width) && width >= 1 && width <= edge &&
    Number.isSafeInteger(height) && height >= 1 && height <= edge &&
    Number.isSafeInteger(x) && x >= 0 && x + width <= sheet &&
    Number.isSafeInteger(y) && y >= 0 && y + height <= sheet &&
    icon.pixelRatio === pixelRatio &&
    (sdf === undefined || typeof sdf === "boolean");
}

// Parse one index copy. Returns { names, sheetWidth, sheetHeight }
// or { reason } with a finite code.
function parseIndex(bytes, pixelRatio) {
  // A leading BOM is not JSON whitespace; the shared parser's
  // decoder would strip it, so refuse it here as syntax, as the
  // previous canonical gate did. Everything else is ordinary
  // JSON grammar: pretty printing, trailing newline, key order,
  // equivalent escapes, and non-canonical number spellings of
  // the same values are accepted, while duplicate root/member
  // keys (escaped aliases included) and malformed UTF-8/JSON
  // fail closed with a finite syntax/duplicate classification.
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { reason: "invalid-sprite-json", spriteFailureKind: "syntax" };
  }
  const parsed = parseOfflineVectorFixtureJsonDetailed(bytes);
  if (parsed.error) {
    return { reason: "invalid-sprite-json",
      spriteFailureKind: parsed.error };
  }
  const index = parsed.value;
  if (!isPlainObject(index)) {
    return { reason: "invalid-sprite-index", spriteFailureKind: "structure" };
  }
  const names = Object.keys(index);
  if (names.length < 1 ||
      names.length > OFFLINE_VECTOR_SPRITE_LIMITS.maxIcons) {
    return { reason: "invalid-sprite-index", spriteFailureKind: "structure",
      iconCount: names.length };
  }
  const icons = [];
  let sheetWidth = 0, sheetHeight = 0;
  for (const name of names) {
    if (name.length < 1 ||
        name.length > OFFLINE_VECTOR_SPRITE_LIMITS.maxIconNameChars ||
        /[\u0000-\u001f\u007f-\u009f]/.test(name) ||
        !validIcon(index[name], pixelRatio)) {
      return { reason: "invalid-sprite-icon", spriteFailureKind: "structure",
        iconCount: names.length };
    }
    const icon = index[name];
    icons.push(icon);
    sheetWidth = Math.max(sheetWidth, icon.x + icon.width);
    sheetHeight = Math.max(sheetHeight, icon.y + icon.height);
  }
  for (let i = 0; i < icons.length; i += 1) {
    for (let j = i + 1; j < icons.length; j += 1) {
      const a = icons[i], b = icons[j];
      if (a.x < b.x + b.width && b.x < a.x + a.width &&
          a.y < b.y + b.height && b.y < a.y + a.height) {
        return { reason: "sprite-icon-overlap", spriteFailureKind: "structure",
          iconCount: names.length, sheetWidth, sheetHeight };
      }
    }
  }
  return { names: new Set(names), iconCount: names.length,
    sheetWidth, sheetHeight };
}

export const OFFLINE_VECTOR_STORAGE_ONLY_SCOPE = "storage-only-v1";

// Finite image-reference grammar for the storage-only scope.
// Only these known shapes are accepted: a static name,
// ["get", property], ["to-string", ["get", property]],
// ["concat", ...] (below), ["match", ["get", property],
// label, output, ..., fallback], and ["step", ["zoom"],
// output, stop, output, ...]. Outputs recurse through the
// same grammar. A match/step whose outputs are all static or
// finitely determined (below) is a finite enumeration whose
// every candidate must exist in both sprite indexes; any
// remaining get-derived output makes the reference dynamic
// and its coverage unverified, however many static candidates
// it also carries. These shapes are a bounded local grammar,
// not a claim of identity with any real provider style, and
// classification never erases or rewrites an expression.
//
// Determined match labels (F7): when a selected branch output
// is the bare ["get", property] for the very property the
// match selector reads, selecting that branch means the
// property equals one of the branch labels, so the string
// labels ("" excluded, every other label a valid image name)
// are required static names, separated from the fallback.
// A numeric label on such a branch is invalid. A fallback
// reading the same property is NOT determined (it is selected
// precisely when no label matched), and neither is a
// to-string wrapper or a different property. Match labels
// must be type-homogeneous (all string or all number, across
// scalar and array labels) and duplicate-free.
//
// Dynamic concat literal fragments are confined to the two
// known forms ["concat", prefix, getLike] with prefix at
// most maxFragmentChars long and matching
// /^[A-Za-z][A-Za-z0-9-]*_$/, and ["concat",
// getLike, "_", getLike], where getLike is a bare get or
// to-string of a get. Any other dynamic fragment (scheme-,
// path-, or control-constructible text, a bare word without
// the trailing underscore, empty/multiple fragments, suffix
// forms) is refused. An all-string concat is unchanged: its
// concatenation must be a valid static image name.
//
// The exported classifier is a strict untrusted-input
// boundary, consistent with the module's snapshot discipline
// elsewhere: the style, each layer, and each layout/paint
// record must be plain objects whose own properties are all
// enumerable data descriptors, and the layers array, every
// expression array, and every match label array must be a
// dense ordinary array (Array.prototype, ownKeys exactly
// length + 1, every element an enumerable data descriptor).
// Accessor, sparse, extra-property, and custom-iterator
// inputs are rejected from descriptors alone, without
// invoking any getter or iterator, and each value is read
// once into a private snapshot that classification then
// uses, so a flipping accessor cannot make the selector and
// a branch output disagree. The layers cap, expression
// length cap, and label cap are enforced from the length
// descriptor during snapshotting, before any element loop,
// so no unbounded input is consumed.
//
// Bounds are checked before the loops they bound: an
// expression array longer than 2*maxBranches+1 is refused
// before it is destructured/copied, match/step output counts
// and the match label-count upper bound (from label array
// lengths, without iterating them) are checked against the
// cumulative branch/label budgets before label, stop, or
// output loops run. Labels (maxLabels, cumulative across
// nesting) and branches (cumulative, determined branches
// included) are each capped at 32 per reference. Everything
// else -- unknown operators, templates, URL/path-like names,
// wrong arity or types, and expressions past the
// depth/node/name bounds -- is refused. Property values are
// never evaluated or guessed beyond the determined-label
// identity above.
const IMAGE_LIMITS = Object.freeze({
  maxDepth: 5, maxNodes: 64, maxBranches: 32, maxLabels: 32,
  maxConcatParts: 8, maxNameChars: 128, maxFragmentChars: 64,
  maxPropertyChars: 64, maxReferences: 512, maxStaticNames: 1024,
});
const PATTERN_KEYS = ["background-pattern", "fill-pattern",
  "line-pattern", "fill-extrusion-pattern"];

function validImageName(name) {
  return typeof name === "string" && name.length >= 1 &&
    name.length <= IMAGE_LIMITS.maxNameChars &&
    !/[{}/\\]/.test(name) &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(name) &&
    !/^[a-z][a-z0-9+.-]*:/i.test(name);
}
function validFragment(value) {
  return typeof value === "string" &&
    value.length <= IMAGE_LIMITS.maxFragmentChars &&
    !/[{}/\\]/.test(value) &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(value) &&
    !/^[a-z][a-z0-9+.-]*:/i.test(value);
}
function validProperty(value) {
  return typeof value === "string" && value.length >= 1 &&
    value.length <= IMAGE_LIMITS.maxPropertyChars &&
    /^[A-Za-z0-9][A-Za-z0-9_:\-.]*$/.test(value);
}
// Snapshot a plain record's own properties from their
// descriptors: every own key must be a string naming an
// enumerable data property. Returns a null-prototype copy of
// the values (read once, getters never invoked), or null.
function snapshotPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const copy = Object.create(null);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== "string") return null;
    const descriptor = descriptors[key];
    if (!descriptor.enumerable ||
        !Object.hasOwn(descriptor, "value")) return null;
    copy[key] = descriptor.value;
  }
  return copy;
}

// Snapshot a dense ordinary array's elements from their
// descriptors, enforcing maxLength from the length
// descriptor before any element is read. Returns { items }
// (element values read once; nested values are not yet
// snapshotted), { tooLong: true, length } when the length
// alone exceeds the cap (elements never inspected), or null
// for a non-array, a custom prototype (custom iterator
// included), an accessor/sparse/non-enumerable element, or
// any extra own property (a custom Symbol.iterator
// included). No getter or iterator is ever invoked.
function snapshotArray(value, maxLength) {
  if (!Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Array.prototype) return null;
  const lengthDescriptor =
    Object.getOwnPropertyDescriptor(value, "length");
  if (!lengthDescriptor || lengthDescriptor.enumerable ||
      !Object.hasOwn(lengthDescriptor, "value")) return null;
  const length = lengthDescriptor.value;
  if (!Number.isSafeInteger(length) || length < 0) return null;
  if (length > maxLength) return { tooLong: true, length };
  if (Reflect.ownKeys(value).length !== length + 1) return null;
  const items = new Array(length);
  for (let i = 0; i < length; i += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor || !descriptor.enumerable ||
        !Object.hasOwn(descriptor, "value")) return null;
    items[i] = descriptor.value;
  }
  return { items };
}

// Snapshot one expression array. An over-long expression is
// refused from its length descriptor plus the operator
// descriptor alone, preserving the existing precedence: a
// non-string operator is invalid, a string operator past
// the length cap is too complex.
function snapshotExpressionArray(value) {
  const snapshot = snapshotArray(value, 2 * IMAGE_LIMITS.maxBranches + 1);
  if (!snapshot) return { error: "invalid-image-reference" };
  if (snapshot.tooLong) {
    const operator = Object.getOwnPropertyDescriptor(value, "0");
    const name = operator && operator.enumerable &&
      Object.hasOwn(operator, "value") ? operator.value : null;
    return { error: typeof name === "string"
      ? "image-reference-too-complex" : "invalid-image-reference" };
  }
  return snapshot;
}

function isGetItems(items) {
  return items.length === 2 && items[0] === "get" &&
    validProperty(items[1]);
}
// The property a bare ["get", property] reads, or null when
// the value is not exactly that shape under snapshot rules.
function snapshotGetProperty(value) {
  const snapshot = snapshotArray(value, 2);
  if (!snapshot || snapshot.tooLong || !isGetItems(snapshot.items)) {
    return null;
  }
  return snapshot.items[1];
}
function isGetLike(value) {
  const snapshot = snapshotArray(value, 2);
  if (!snapshot || snapshot.tooLong) return false;
  return isGetItems(snapshot.items) ||
    (snapshot.items.length === 2 &&
      snapshot.items[0] === "to-string" &&
      snapshotGetProperty(snapshot.items[1]) !== null);
}
// Pre-loop cumulative branch bound: check only, never counts.
// classifyOutputs performs the actual counting (once), so a
// pre-checked match/step is not double-counted there.
function branchBudgetExceeded(count, budget) {
  return count > IMAGE_LIMITS.maxBranches ||
    budget.branches + count > IMAGE_LIMITS.maxBranches;
}

// Classify one image value. Returns { kind, names } with kind
// "static" (every candidate enumerated in names, determined
// match labels included) or "dynamic" (known shape, names
// holds the static/determined candidates that must still
// exist while the remaining outputs stay unverified), or
// { error } with a finite reason code. The shared budget
// bounds total work per reference.
function classifyImageValue(value, depth, budget) {
  if (depth > IMAGE_LIMITS.maxDepth) {
    return { error: "image-reference-too-complex" };
  }
  if (++budget.nodes > IMAGE_LIMITS.maxNodes) {
    return { error: "image-reference-too-complex" };
  }
  if (typeof value === "string") {
    if (value === "") return { kind: "static", names: [] };
    return validImageName(value)
      ? { kind: "static", names: [value] }
      : { error: "invalid-image-reference" };
  }
  if (!Array.isArray(value)) {
    return { error: "invalid-image-reference" };
  }
  // Snapshot before classifying: no known shape needs more
  // than a match/step with maxBranches outputs
  // (2*maxBranches+1 entries), and the snapshot refuses
  // accessor/sparse/extra-property/custom-iterator arrays
  // without invoking anything.
  const snapshot = snapshotExpressionArray(value);
  if (snapshot.error) return { error: snapshot.error };
  return classifyExpressionItems(snapshot.items, depth, budget);
}

// Classify an already-snapshotted expression array (depth
// and node budget already counted by the caller). Element
// values are the single-read snapshot values; nested
// expressions are snapshotted when reached, exactly once.
function classifyExpressionItems(items, depth, budget) {
  if (items.length < 1 || typeof items[0] !== "string") {
    return { error: "invalid-image-reference" };
  }
  const [operator, ...args] = items;
  if (operator === "get") {
    return isGetItems(items)
      ? { kind: "dynamic", names: [] }
      : { error: "invalid-image-reference" };
  }
  if (operator === "to-string") {
    return args.length === 1 &&
        snapshotGetProperty(args[0]) !== null
      ? { kind: "dynamic", names: [] }
      : { error: "invalid-image-reference" };
  }
  if (operator === "concat") {
    if (args.length < 1 || args.length > IMAGE_LIMITS.maxConcatParts) {
      return { error: "invalid-image-reference" };
    }
    if (args.every(part => typeof part === "string")) {
      // All-string concat is unchanged: a static name, checked
      // as a whole, however it was fragmented.
      let literal = "";
      for (const part of args) {
        if (!validFragment(part)) {
          return { error: "invalid-image-reference" };
        }
        literal += part;
        if (++budget.nodes > IMAGE_LIMITS.maxNodes) {
          return { error: "image-reference-too-complex" };
        }
      }
      return validImageName(literal)
        ? { kind: "static", names: [literal] }
        : { error: "invalid-image-reference" };
    }
    // Dynamic concat: only the two known literal-fragment
    // forms. Every other fragment that could construct a
    // scheme, path, or control sequence -- or any empty,
    // multiple, or suffix fragment -- is refused outright.
    const knownForm =
      (args.length === 2 && typeof args[0] === "string" &&
        args[0].length <= IMAGE_LIMITS.maxFragmentChars &&
        /^[A-Za-z][A-Za-z0-9-]*_$/.test(args[0]) &&
        isGetLike(args[1])) ||
      (args.length === 3 && isGetLike(args[0]) &&
        args[1] === "_" && isGetLike(args[2]));
    if (!knownForm) return { error: "invalid-image-reference" };
    budget.nodes += args.length;
    if (budget.nodes > IMAGE_LIMITS.maxNodes) {
      return { error: "image-reference-too-complex" };
    }
    return { kind: "dynamic", names: [] };
  }
  if (operator === "match") {
    // ["match", input, label, output, ..., fallback]
    if (args.length < 4 || args.length % 2 !== 0) {
      return { error: "invalid-image-reference" };
    }
    const selectorProperty = snapshotGetProperty(args[0]);
    if (selectorProperty === null) {
      return { error: "invalid-image-reference" };
    }
    // Pre-loop bounds: the output count (selected branches
    // plus fallback) against the cumulative branch budget,
    // then each label array snapshotted under the label cap
    // (length enforced before any element read) and the
    // label total against the cumulative label budget,
    // before any label value is validated.
    if (branchBudgetExceeded(args.length / 2, budget)) {
      return { error: "image-reference-too-complex" };
    }
    let labelCount = 0;
    const labelValues = [];
    for (let i = 1; i < args.length - 1; i += 2) {
      let values;
      if (Array.isArray(args[i])) {
        const snapshot = snapshotArray(args[i], IMAGE_LIMITS.maxLabels);
        if (!snapshot) return { error: "invalid-image-reference" };
        if (snapshot.tooLong) {
          return { error: "image-reference-too-complex" };
        }
        values = snapshot.items;
      } else {
        values = [args[i]];
      }
      labelValues.push(values);
      labelCount += values.length;
      if (labelCount > IMAGE_LIMITS.maxLabels ||
          budget.labels + labelCount > IMAGE_LIMITS.maxLabels) {
        return { error: "image-reference-too-complex" };
      }
    }
    budget.labels += labelCount;
    // Label validation (bounded by the pre-check above):
    // type homogeneity and duplicates across every branch,
    // scalar and array labels alike.
    const labels = new Set();
    let labelType = null;
    const entries = [];
    for (let i = 1; i < args.length - 1; i += 2) {
      const output = args[i + 1];
      const values = labelValues[(i - 1) / 2];
      if (values.length < 1) {
        return { error: "invalid-image-reference" };
      }
      // Snapshot an array output once, here, so the
      // determined check and the later classification read
      // the same values; a snapshot failure is deferred to
      // the output's turn in classifyOutputs, after label
      // validation, as before.
      const outputEntry = Array.isArray(output)
        ? snapshotExpressionArray(output) : { value: output };
      // Determined only for a selected branch whose output is
      // the bare getter of the selector property itself.
      const determined = Boolean(outputEntry.items) &&
        isGetItems(outputEntry.items) &&
        outputEntry.items[1] === selectorProperty;
      const determinedNames = [];
      for (const item of values) {
        if ((typeof item !== "string" && typeof item !== "number") ||
            (typeof item === "string" && !validFragment(item)) ||
            (typeof item === "number" && !Number.isFinite(item))) {
          return { error: "invalid-image-reference" };
        }
        if (labelType === null) labelType = typeof item;
        else if (typeof item !== labelType) {
          return { error: "invalid-image-reference" };
        }
        const key = typeof item + ":" + item;
        if (labels.has(key)) return { error: "invalid-image-reference" };
        labels.add(key);
        if (determined) {
          // The branch can only produce one of its labels, so
          // each must be a usable image name; "" names no
          // image and is excluded, a numeric label can never
          // be one and invalidates the reference.
          if (typeof item !== "string") {
            return { error: "invalid-image-reference" };
          }
          if (item === "") continue;
          if (!validImageName(item)) {
            return { error: "invalid-image-reference" };
          }
          determinedNames.push(item);
        }
      }
      entries.push(determined
        ? { names: determinedNames } : outputEntry);
    }
    // The fallback is never determined, even when it reads the
    // selector property: it runs when no label matched.
    entries.push({ value: args[args.length - 1] });
    return classifyOutputs(entries, depth, budget);
  }
  if (operator === "step") {
    // ["step", ["zoom"], output, stop, output, ...]
    // At least one stop/output pair is required: the input
    // and default output alone are not a valid step.
    const zoom = args.length >= 4 && args.length % 2 === 0
      ? snapshotArray(args[0], 1) : null;
    if (!zoom || zoom.tooLong || zoom.items.length !== 1 ||
        zoom.items[0] !== "zoom") {
      return { error: "invalid-image-reference" };
    }
    // Pre-loop output-count bound, before the stop loop.
    if (branchBudgetExceeded(args.length / 2, budget)) {
      return { error: "image-reference-too-complex" };
    }
    const entries = [{ value: args[1] }];
    let previous = -Infinity;
    for (let i = 2; i < args.length; i += 2) {
      const stop = args[i];
      if (typeof stop !== "number" || !Number.isFinite(stop) ||
          stop <= previous) {
        return { error: "invalid-image-reference" };
      }
      previous = stop;
      entries.push({ value: args[i + 1] });
    }
    return classifyOutputs(entries, depth, budget);
  }
  return { error: "unknown-image-expression" };
}

// Entries are { value } outputs to classify recursively,
// { items } / { error } match branch outputs already
// snapshotted for the determined check (classified from
// that snapshot, never re-read), or { names } determined
// match branches already enumerated.
// Every entry counts once toward the cumulative branch
// budget, determined branches included; this is the single
// counting site the match/step pre-checks defer to, kept as
// a defense if a caller ever skips its pre-check.
function classifyOutputs(entries, depth, budget) {
  if (entries.length > IMAGE_LIMITS.maxBranches) {
    return { error: "image-reference-too-complex" };
  }
  budget.branches += entries.length;
  if (budget.branches > IMAGE_LIMITS.maxBranches) {
    return { error: "image-reference-too-complex" };
  }
  let dynamic = false;
  const names = [];
  for (const entry of entries) {
    if (entry.names) {
      names.push(...entry.names);
      continue;
    }
    let classified;
    if (entry.items || entry.error) {
      // Already snapshotted; count depth/nodes as a recursive
      // classification would, then use the snapshot as-is.
      if (depth + 1 > IMAGE_LIMITS.maxDepth ||
          ++budget.nodes > IMAGE_LIMITS.maxNodes) {
        return { error: "image-reference-too-complex" };
      }
      classified = entry.error ? { error: entry.error }
        : classifyExpressionItems(entry.items, depth + 1, budget);
    } else {
      classified = classifyImageValue(entry.value, depth + 1, budget);
    }
    if (classified.error) return classified;
    if (classified.kind === "dynamic") dynamic = true;
    names.push(...classified.names);
  }
  return { kind: dynamic ? "dynamic" : "static", names };
}

/**
 * Classify every image reference in a prepared style for the
 * storage-only scope: layout icon-image plus the four paint
 * *-pattern properties. Returns finite counts and the static
 * and determined candidate names that must exist in both
 * sprite indexes (remaining dynamic outputs stay unverified),
 * or
 * a finite reason code. Names are returned only to the
 * caller verifying index coverage; diagnostics elsewhere are
 * counts and reason codes, never style text.
 */
export function classifyOfflineVectorStorageOnlyImageReferences(style) {
  const failure = reason => Object.freeze({
    classified: false, reason, staticNames: Object.freeze([]),
    iconReferenceCount: null, staticIconReferenceCount: null,
    dynamicIconReferenceCount: null, patternReferenceCount: null,
    staticImageNameCount: null, unhandledIconReferenceCount: null,
  });
  try {
    // Snapshot the style record, then the layers array under
    // its cap, from descriptors alone: accessors, sparse or
    // extra-property arrays, and custom iterators are
    // rejected without invoking anything, and every value
    // below is the single-read snapshot value.
    const styleRecord = snapshotPlainRecord(style);
    const layers = styleRecord
      ? snapshotArray(styleRecord.layers, 512) : null;
    if (!layers || layers.tooLong) {
      return failure("invalid-image-reference");
    }
    const staticNames = new Set();
    let iconCount = 0, staticIcons = 0, dynamicIcons = 0;
    let patternCount = 0, references = 0;
    for (const layerValue of layers.items) {
      const layer = snapshotPlainRecord(layerValue);
      if (!layer) return failure("invalid-image-reference");
      const values = [];
      // A layout/paint that is not a record at all (absent,
      // primitive, array) carries no image reference, as
      // before; a record must snapshot cleanly.
      for (const [recordValue, keys, pattern] of [
        [layer.layout, ["icon-image"], false],
        [layer.paint, PATTERN_KEYS, true],
      ]) {
        if (!recordValue || typeof recordValue !== "object" ||
            Array.isArray(recordValue)) continue;
        const record = snapshotPlainRecord(recordValue);
        if (!record) return failure("invalid-image-reference");
        for (const key of keys) {
          if (Object.hasOwn(record, key)) {
            values.push({ value: record[key], pattern });
          }
        }
      }
      for (const { value, pattern } of values) {
        if (value === "") continue; // style-spec default: no image
        if (++references > IMAGE_LIMITS.maxReferences) {
          return failure("image-reference-too-complex");
        }
        const classified = classifyImageValue(
          value, 0, { nodes: 0, branches: 0, labels: 0 });
        if (classified.error) return failure(classified.error);
        for (const name of classified.names) {
          staticNames.add(name);
          if (staticNames.size > IMAGE_LIMITS.maxStaticNames) {
            return failure("image-reference-too-complex");
          }
        }
        if (pattern) patternCount += 1;
        else {
          iconCount += 1;
          if (classified.kind === "dynamic") dynamicIcons += 1;
          else staticIcons += 1;
        }
      }
    }
    return Object.freeze({
      classified: true, reason: null,
      staticNames: Object.freeze([...staticNames]),
      iconReferenceCount: iconCount,
      staticIconReferenceCount: staticIcons,
      dynamicIconReferenceCount: dynamicIcons,
      patternReferenceCount: patternCount,
      staticImageNameCount: staticNames.size,
      unhandledIconReferenceCount: 0,
    });
  } catch {
    return failure("invalid-image-reference");
  }
}


function hex(buffer) {
  return [...new Uint8Array(buffer)]
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Verify the device-font sprite indexes against a byte-verified
 * ledger and the prepared style candidate. Fail-closed: an
 * unverified byte gate, style bytes that are not the ledger's
 * style, an unparsable or unbounded index, mismatched 1x/2x icon
 * sets, a malformed or overlapping icon, an unhandled icon
 * reference, or a requested icon missing from the index keep
 * spriteVerified false with a finite reason code. Entries,
 * index bytes, and style bytes are snapshotted synchronously
 * before the first await, so later caller mutation cannot swap
 * the parsed bytes for unverified ones.
 */
async function verifyDeviceFontSprite(
  plan, resources, entries, session, blobs, styleBytes, storageOnly) {
  try {
    const ledger = snapshotList(entries, ENTRY_KEYS);
    const supplied = snapshotList(blobs, BLOB_KEYS);
    if (!ledger || ledger.some(entry => !entry)) {
      return result({ reason: "invalid-entries" });
    }
    if (!supplied || supplied.some(blob => !blob)) {
      return result({ reason: "invalid-blobs" });
    }
    // Bind verification and parsing to the same two snapshots.
    const indexCopies = [];
    for (const { id } of INDEXES) {
      const matches = supplied.filter(
        blob => blob.kind === "sprite" && blob.id === id);
      if (matches.length !== 1) {
        // Keep the byte gate's existing missing/duplicate handling.
        indexCopies.push(null);
        continue;
      }
      const copy = copyBytes(matches[0].bytes,
        OFFLINE_VECTOR_SPRITE_LIMITS.maxSpriteIndexBytes);
      if (!copy) return result({ reason: "invalid-sprite-blob" });
      if (copy.tooLarge) return result({ reason: "sprite-too-large" });
      // The blob record is private; never replace the caller's view.
      matches[0].bytes = copy.bytes;
      indexCopies.push(copy.bytes);
    }
    const styleCopy = copyBytes(styleBytes, 2_000_000);
    const prepared = styleCopy?.bytes
      ? prepareOfflineVectorDeviceFontProfile(styleCopy.bytes)
      : null;

    const bytes = await verifyOfflineVectorDeviceFontBytes(
      plan, resources, ledger, session, supplied);
    const base = { ledgerVerified: bytes.ledgerVerified,
      bytesVerified: bytes.bytesVerified, totalBytes: bytes.totalBytes };
    if (!bytes.bytesVerified) {
      return result({ ...base, reason: bytes.reason ?? "bytes-not-verified" });
    }
    if (!prepared) {
      return result({ ...base,
        reason: styleCopy?.tooLarge ? "style-too-large" : "invalid-style-bytes" });
    }
    if (!prepared.prepared) {
      return result({ ...base, reason: prepared.reason ?? "invalid-style" });
    }
    // The prepared candidate must come from the verified style
    // bytes, not from a different style supplied alongside.
    const styleEntry = ledger.find(
      entry => entry.kind === "style" && entry.id === "liberty");
    const subtle = globalThis.crypto?.subtle;
    if (!styleEntry || !subtle || typeof subtle.digest !== "function") {
      return result({ ...base, reason: "digest-unavailable" });
    }
    const styleDigest = hex(await subtle.digest("SHA-256", styleCopy.bytes));
    if (styleCopy.byteLength !== styleEntry.byteCount ||
        styleDigest !== styleEntry.sha256) {
      return result({ ...base, reason: "style-mismatch" });
    }
    const parsed = [];
    for (let i = 0; i < INDEXES.length; i += 1) {
      const indexBytes = indexCopies[i];
      if (!indexBytes) return result({ ...base, reason: "invalid-sprite-blob" });
      const index = parseIndex(indexBytes, INDEXES[i].pixelRatio);
      if (index.reason) {
        return result({ ...base, reason: index.reason,
          spriteFailureIndex: INDEXES[i].id,
          spriteFailureKind: index.spriteFailureKind ?? "structure",
          iconCount: index.iconCount ?? null,
          sheetWidth: index.sheetWidth ?? null,
          sheetHeight: index.sheetHeight ?? null });
      }
      parsed.push(index);
    }
    const [one, two] = parsed;
    const fields = { iconCount: one.iconCount,
      sheetWidth: one.sheetWidth, sheetHeight: one.sheetHeight };
    if (one.names.size !== two.names.size ||
        [...one.names].some(name => !two.names.has(name))) {
      return result({ ...base, ...fields, reason: "sprite-index-mismatch",
        spriteFailureKind: "structure" });
    }
    if (storageOnly) {
      const classified = classifyOfflineVectorStorageOnlyImageReferences(
        prepared.localizedStyle);
      const referenceFields = { ...fields,
        scope: OFFLINE_VECTOR_STORAGE_ONLY_SCOPE,
        iconReferenceCount: classified.iconReferenceCount,
        staticIconReferenceCount: classified.staticIconReferenceCount,
        dynamicIconReferenceCount: classified.dynamicIconReferenceCount,
        patternReferenceCount: classified.patternReferenceCount,
        staticImageNameCount: classified.staticImageNameCount,
        unhandledIconReferenceCount:
          classified.unhandledIconReferenceCount };
      if (!classified.classified) {
        return result({ ...base, ...referenceFields,
          unhandledIconReferenceCount: 1, reason: classified.reason });
      }
      const missing = classified.staticNames.filter(
        name => !one.names.has(name) || !two.names.has(name));
      if (missing.length > 0) {
        return result({ ...base, ...referenceFields,
          missingIconCount: missing.length,
          reason: "missing-sprite-icon" });
      }
      // Storage-only success is deliberately not spriteVerified:
      // dynamic references are classified, not coverage-verified,
      // and nothing here is a rendering receipt.
      return result({ ...base, ...referenceFields, missingIconCount: 0,
        storageOnlySpriteVerified: true });
    }
    const references = new Set();
    let unhandled = 0;
    for (const layer of prepared.localizedStyle.layers) {
      const layout = isPlainObject(layer?.layout) ? layer.layout : null;
      if (!layout || !Object.hasOwn(layout, "icon-image")) continue;
      const icon = layout["icon-image"];
      // The empty string is the style-spec default: no icon.
      if (icon === "") continue;
      if (typeof icon === "string" && icon.length <= 128 &&
          !/[{}\u0000-\u001f\u007f-\u009f]/.test(icon)) {
        references.add(icon);
      } else {
        unhandled += 1;
      }
    }
    const referenceFields = { ...fields,
      iconReferenceCount: references.size,
      unhandledIconReferenceCount: unhandled };
    if (unhandled > 0) {
      return result({ ...base, ...referenceFields,
        reason: "unhandled-icon-reference" });
    }
    const missing = [...references].filter(name => !one.names.has(name));
    if (missing.length > 0) {
      return result({ ...base, ...referenceFields,
        missingIconCount: missing.length, reason: "missing-sprite-icon" });
    }
    return result({ ...base, ...referenceFields, missingIconCount: 0,
      spriteVerified: true });
  } catch {
    return result({ reason: "invalid-sprite" });
  }
}

export function verifyOfflineVectorDeviceFontSprite(
  plan, resources, entries, session, blobs, styleBytes) {
  return verifyDeviceFontSprite(
    plan, resources, entries, session, blobs, styleBytes, false);
}

/**
 * Storage-only sprite gate (scope "storage-only-v1"): the same
 * ledger/byte/index verification, with image references
 * classified instead of required static. Success sets only
 * storageOnlySpriteVerified; spriteVerified, bundleVerified,
 * inventoryVerified, iconReferenceCoverageVerified, and
 * renderingVerified stay false.
 */
export async function verifyOfflineVectorDeviceFontStorageOnlySprite(
  plan, resources, entries, session, blobs, styleBytes) {
  const verified = await verifyDeviceFontSprite(
    plan, resources, entries, session, blobs, styleBytes, true);
  return verified.scope === OFFLINE_VECTOR_STORAGE_ONLY_SCOPE
    ? verified
    : Object.freeze({ ...verified,
        scope: OFFLINE_VECTOR_STORAGE_ONLY_SCOPE });
}
