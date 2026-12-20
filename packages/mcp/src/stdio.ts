import { parseJsonStrict } from "@safety-kit-jp/core";
import type { JsonRpcId, JsonRpcResponse } from "./index.js";

/**
 * Upper bound for one newline-delimited JSON-RPC frame on stdin.
 * Tool arguments are small (names, coordinates, short queries), so
 * 1 MiB is generous headroom while keeping a hostile or broken peer
 * from growing the line buffer without bound.
 */
export const MAX_STDIO_FRAME_BYTES = 1024 * 1024;

export type StdioFrame =
  | { kind: "line"; line: string }
  | { kind: "oversized" };

/**
 * Split bytes at CR, LF or CRLF, as the previous readline transport did.
 * The cap counts payload bytes, not line endings. Over-limit frames are
 * discarded up to the next delimiter and reported once, then reading
 * continues. Decode completed frames once to preserve split UTF-8.
 */
export async function* readStdioFrames(
  input: AsyncIterable<Uint8Array | string>,
): AsyncGenerator<StdioFrame> {
  let buffer = Buffer.alloc(0);
  let bufferedBytes = 0;
  let oversized = false;
  let skipNextLf = false;

  const append = (part: Uint8Array): void => {
    if (oversized || part.length === 0) return;
    const next = bufferedBytes + part.length;
    if (next > MAX_STDIO_FRAME_BYTES) {
      oversized = true;
      buffer = Buffer.alloc(0);
      bufferedBytes = 0;
      return;
    }
    if (next > buffer.length) {
      const grown = Buffer.allocUnsafe(
        Math.min(MAX_STDIO_FRAME_BYTES, Math.max(next, buffer.length * 2, 4096)),
      );
      buffer.copy(grown, 0, 0, bufferedBytes);
      buffer = grown;
    }
    // Copy the payload, not the full input chunk: a source may reuse
    // its bytes, and slices could retain arbitrarily large backing buffers.
    buffer.set(part, bufferedBytes);
    bufferedBytes = next;
  };

  const takeFrame = (): StdioFrame => {
    const frame: StdioFrame = oversized
      ? { kind: "oversized" }
      : { kind: "line", line: buffer.toString("utf8", 0, bufferedBytes) };
    oversized = false;
    buffer = Buffer.alloc(0);
    bufferedBytes = 0;
    return frame;
  };

  for await (const chunk of input) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (bytes.length === 0) continue;
    let start = skipNextLf && bytes[0] === 0x0a ? 1 : 0;
    skipNextLf = false;
    for (let i = start; i < bytes.length; i++) {
      const byte = bytes[i];
      if (byte !== 0x0a && byte !== 0x0d) continue;
      append(bytes.subarray(start, i));
      if (byte === 0x0d) {
        if (i + 1 === bytes.length) skipNextLf = true;
        else if (bytes[i + 1] === 0x0a) i++;
      }
      start = i + 1;
      yield takeFrame();
    }
    append(bytes.subarray(start));
  }
  if (oversized || bufferedBytes > 0) yield takeFrame();
}

// A lone surrogate (reachable via a JSON \uXXXX escape) is not a
// Unicode scalar value. Do not pass these non-interoperable string
// values (RFC 8259 §8.2) to the dispatcher. Valid astral characters
// (surrogate pairs) do not match this /u pattern. Walk iteratively,
// without recursion or using the array width as a function's arity.
const LONE_SURROGATE = /[\ud800-\udfff]/u;
function hasLoneSurrogate(value: unknown): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      if (LONE_SURROGATE.test(current)) return true;
    } else if (Array.isArray(current)) {
      for (const entry of current) stack.push(entry);
    } else if (typeof current === "object" && current !== null) {
      for (const [key, entry] of Object.entries(current)) {
        if (LONE_SURROGATE.test(key)) return true;
        stack.push(entry);
      }
    }
  }
  return false;
}

const errorReply = (id: JsonRpcId, code: number, message: string): string =>
  JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });

const oversizedReply = (): string =>
  errorReply(null, -32600, "invalid request: frame too large");

/** Encode the reply for one frame read by readStdioFrames. */
export async function encodeStdioFrameReply(
  frame: StdioFrame,
  dispatch: (request: unknown) => Promise<JsonRpcResponse | null>,
): Promise<string | null> {
  if (frame.kind === "oversized") return oversizedReply();
  return encodeStdioReply(frame.line, dispatch);
}

/** Keep dispatch and serialization failures local to one parsed frame. */
export async function encodeStdioReply(
  line: string,
  dispatch: (request: unknown) => Promise<JsonRpcResponse | null>,
): Promise<string | null> {
  if (Buffer.byteLength(line, "utf8") > MAX_STDIO_FRAME_BYTES) {
    return oversizedReply();
  }
  const trimmed = line.trim();
  if (trimmed === "") return null;
  let request: unknown;
  try {
    // Duplicate keys (a second method/id/params concealing the
    // first) are a malformed frame: parse error, never dispatched
    // last-wins. The next frame is unaffected.
    request = parseJsonStrict(trimmed);
    // Ill-formed strings anywhere in the frame (id, method, params,
    // keys) are a malformed frame, never dispatched.
    if (hasLoneSurrogate(request)) {
      return errorReply(null, -32700, "parse error");
    }
  } catch {
    return errorReply(null, -32700, "parse error");
  }
  try {
    const response = await dispatch(request);
    return response === null ? null : JSON.stringify(response);
  } catch {
    // No diagnostics with input or internal details on either stream.
    if (typeof request === "object" && request !== null && !Array.isArray(request)) {
      const frame = request as Record<string, unknown>;
      if (!Object.hasOwn(frame, "id")) return null;
      if (typeof frame.id === "string" || (typeof frame.id === "number" && Number.isInteger(frame.id))) {
        return errorReply(frame.id, -32603, "internal error");
      }
    }
    return errorReply(null, -32603, "internal error");
  }
}
