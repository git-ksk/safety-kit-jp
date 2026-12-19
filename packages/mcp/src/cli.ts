#!/usr/bin/env node
import { createInterface } from "node:readline";
import { handleMessage } from "./index.js";
import { encodeStdioReply } from "./stdio.js";

/**
 * Stdio transport: newline-delimited JSON-RPC on stdin/stdout.
 * Nothing but protocol messages may be written to stdout; diagnostics
 * (none by default) belong on stderr.
 */
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  const reply = await encodeStdioReply(line, handleMessage);
  if (reply !== null) process.stdout.write(reply + "\n");
}
