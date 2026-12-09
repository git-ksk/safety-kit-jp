import { test } from "node:test";
import assert from "node:assert/strict";
import * as watcher from "../dist/index.js";

// Locks the published runtime surface of @safety-kit-jp/watcher,
// including the sink factories re-exported from ./sinks.js.
// Adding or removing a public export must be a deliberate change:
// update packages/watcher/src/index.ts and this list together.
// (Type exports are erased at runtime and are not covered here.)
test("watcher public runtime exports are exactly the documented list", () => {
  assert.deepEqual(Object.keys(watcher).sort(), [
    "DEFAULT_INTERVAL_SEC",
    "DEFAULT_QUAKE_LIMIT",
    "MAX_INTERVAL_SEC",
    "MAX_PENDING_AGE_MS",
    "MAX_PENDING_ATTEMPTS",
    "MAX_PENDING_NOTIFICATIONS",
    "MAX_QUAKE_LIMIT",
    "MAX_SEEN_QUAKES",
    "MIN_INTERVAL_SEC",
    "createDiscordSink",
    "createMacOsSink",
    "createNtfySink",
    "createStdoutSink",
    "diffState",
    "formatEventMessage",
    "loadStateFile",
    "normalizeWatchConfig",
    "parseState",
    "pollOnce",
    "quakeKey",
    "resolveIntervalSec",
    "saveStateFile",
    "serializeState",
    "snapshotState",
    "warningKey",
    "watchLoop",
  ]);
});
