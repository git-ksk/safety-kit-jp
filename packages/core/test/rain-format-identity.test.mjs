import assert from "node:assert/strict";
import test from "node:test";
import { assessCrossGenerationRainIdentity as assess } from "../dist/rain-format-identity.js";

const report = (url, overrides = {}) => ({
  kind: "published", issuedAt: "2026-08-03T16:34:28+09:00", editorialOffice: "気象台",
  issuanceAreas: [{ code: "450010" }, { code: "450020" }], source: { url },
  ...overrides,
});
const modern = report("VPBS50", { eventId: "JPSB202608031634_202608031634" });
const legacy = report("VPOA50", {
  issuedAt: "2026-08-03T07:34:00Z", issuanceAreas: [...modern.issuanceAreas].reverse(),
  eventId: "JPOA202608031634_202608031634",
});
const unresolved = { state: "unresolved", sharedMetadata: [] };

test("parallel metadata is a clue, including timezone and area order, not identity", () => {
  assert.deepEqual(assess([modern], [legacy]), {
    state: "unresolved", sharedMetadata: [{ modernUrl: "VPBS50", legacyUrl: "VPOA50" }],
  });
  assert.equal(assess([modern], [{ ...legacy, eventId: modern.eventId }]).state, "unresolved");
});

test("no match or one format absent does not prove events unrelated", () => {
  assert.deepEqual(assess([modern], []), { state: "one-or-both-formats-unobserved" });
  assert.deepEqual(assess([], [legacy]), { state: "one-or-both-formats-unobserved" });
  assert.deepEqual(assess([], []), { state: "one-or-both-formats-unobserved" });
  for (const overrides of [
    { issuedAt: "2026-08-03T07:35:00Z" }, { issuedAt: "not a date" },
    { editorialOffice: "別の気象台" }, { issuanceAreas: [{ code: "450010" }] },
    { issuanceAreas: [] }, { issuanceAreas: [{ code: "ABC" }] },
  ]) assert.deepEqual(assess([modern], [{ ...legacy, ...overrides }]), unresolved);
});

test("correction and cancellation never become cross-format publication clues", () => {
  for (const kind of ["correction", "cancellation"]) {
    assert.deepEqual(assess([modern], [{ ...legacy, kind }]), unresolved);
    assert.deepEqual(assess([{ ...modern, kind }], [legacy]), unresolved);
  }
});

test("one-to-many clues are retained without any automatic choice or repeat", () => {
  const earlier = { ...legacy, source: { url: "VPOA50-A" } };
  const both = [legacy, earlier, legacy];
  const input = [modern, modern];
  assert.deepEqual(assess(input, both), assess([...input].reverse(), [...both].reverse()));
  assert.deepEqual(assess(input, both), {
    state: "unresolved", sharedMetadata: [
      { modernUrl: "VPBS50", legacyUrl: "VPOA50" },
      { modernUrl: "VPBS50", legacyUrl: "VPOA50-A" },
    ],
  });
});
