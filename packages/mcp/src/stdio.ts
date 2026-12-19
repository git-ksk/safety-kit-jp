import type { JsonRpcId, JsonRpcResponse } from "./index.js";

const errorReply = (id: JsonRpcId, code: number, message: string): string =>
  JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });

/** Keep dispatch and serialization failures local to one parsed frame. */
export async function encodeStdioReply(
  line: string,
  dispatch: (request: unknown) => Promise<JsonRpcResponse | null>,
): Promise<string | null> {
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
