import assert from "node:assert/strict";
import { installTestClock } from "./fixed-clock.mjs";

const displayTime = Date.parse("2026-12-11T01:30:03.999Z");
const setTime = installTestClock(Date.parse("2026-12-11T01:29:59.012Z"));
const { downstreamOutageUrls } = await import("../../../core/test/fixtures/downstream-lookup-contract.mjs");
const { hazardTileMockResponse } = await import("../../../core/test/fixtures/hazard-tiles-synthetic.mjs");
const schedule = [
  { url: downstreamOutageUrls.hazard[0], time: "2026-12-11T01:30:00.123Z", status: 200 },
  { url: downstreamOutageUrls.hazard[1], time: "2026-12-11T01:30:01.456Z", status: 200 },
  { url: downstreamOutageUrls.hazard[2], time: "2026-12-11T01:30:02.789Z", status: 404 },
];
const pending = new Map();

globalThis.fetch = (input, init) => {
  const url = String(input);
  assert.ok(schedule.some((entry) => entry.url === url), "unexpected offline tile URL");
  assert.equal(init?.redirect, "error");
  assert.ok(!pending.has(url), "unexpected repeated tile request");
  return new Promise((resolve) => {
    pending.set(url, resolve);
    if (pending.size !== schedule.length) return;
    // One response per event-loop turn; the completed buffered PNG body
    // is consumed in microtasks before the next synthetic instant.
    for (const { url, time, status } of schedule) {
      setImmediate(() => {
        const response = hazardTileMockResponse(url);
        assert.equal(response.status, status);
        setTime(Date.parse(time));
        pending.get(url)(response);
        if (status === 404) {
          // The last response takes the synchronous no-tile path after
          // awaiting fetch. Advance before the aggregate is displayed.
          queueMicrotask(() => setTime(displayTime));
        }
      });
    }
  });
};

process.on("exit", () => {
  assert.equal(pending.size, 3);
  assert.equal(Date.now(), displayTime);
});
