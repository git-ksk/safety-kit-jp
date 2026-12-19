#!/usr/bin/env node
import { handleMessage } from "./index.js";
import { encodeStdioFrameReply, readStdioFrames } from "./stdio.js";

/**
 * Stdio transport: newline-delimited JSON-RPC on stdin/stdout.
 * Nothing but protocol messages may be written to stdout; diagnostics
 * (none by default) belong on stderr. Frames are size-capped while
 * reading (see readStdioFrames); an oversized frame is refused and
 * the transport continues with the next frame.
 */
for await (const frame of readStdioFrames(process.stdin)) {
  const reply = await encodeStdioFrameReply(frame, handleMessage);
  if (reply !== null) process.stdout.write(reply + "\n");
}
