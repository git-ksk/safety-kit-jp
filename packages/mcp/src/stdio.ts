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
 * Split a byte stream into newline-delimited frames, enforcing
 * MAX_STDIO_FRAME_BYTES per frame while reading. An oversized frame
 * is discarded up to its newline and reported once as
 * `{ kind: "oversized" }`, so the following frame is still read.
 * A final frame without a trailing newline is yielded at EOF.
 * CRLF line endings are accepted, matching the previous readline
 * transport. Bytes are decoded only once a whole frame is present,
 * so multi-byte characters split across chunks survive intact.
 */
export async function* readStdioFrames(
  input: AsyncIterable<Uint8Array | string>,
): AsyncGenerator<StdioFrame> {
  let parts: Buffer[] = [];
  let bufferedBytes = 0;
  let oversized = false;

  const takeFrame = (): StdioFrame => {
    if (oversized) {
      oversized = false;
      parts = [];
      bufferedBytes = 0;
      return { kind: "oversized" };
    }
    let line = Buffer.concat(parts, bufferedBytes).toString("utf8");
    parts = [];
    bufferedBytes = 0;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    return { kind: "line", line };
  };

  for await (const chunk of input) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    let start = 0;
    for (;;) {
      const newline = buf.indexOf(0x0a, start);
      const end = newline === -1 ? buf.length : newline;
      if (!oversized && end > start) {
        if (bufferedBytes + (end - start) > MAX_STDIO_FRAME_BYTES) {
          oversized = true;
          parts = [];
          bufferedBytes = 0;
        } else {
          parts.push(buf.subarray(start, end));
          bufferedBytes += end - start;
        }
      }
      if (newline === -1) break;
      yield takeFrame();
      start = newline + 1;
    }
  }
  if (oversized || bufferedBytes > 0) yield takeFrame();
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
    request = JSON.parse(trimmed);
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
