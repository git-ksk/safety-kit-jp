#!/usr/bin/env node
import { createInterface } from "node:readline";
import { handleMessage } from "./index.js";

/**
 * Stdio transport: newline-delimited JSON-RPC on stdin/stdout.
 * Nothing but protocol messages may be written to stdout; diagnostics
 * (none by default) belong on stderr.
 */
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  let message: unknown;
  try {
    message = JSON.parse(trimmed);
  } catch {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "parse error" },
      }) + "\n",
    );
    continue;
  }
  let response;
  try {
    response = await handleMessage(message);
  } catch {
    // Unexpected failure: answer with a generic internal error and
    // keep serving. The exception text/stack is not written out:
    // it can embed tool arguments (address/coordinates) (Q-09).
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: "internal error" },
      }) + "\n",
    );
    continue;
  }
  if (response) process.stdout.write(JSON.stringify(response) + "\n");
}
