// Install before importing the core: its default cache captures Date.now.
export function installTestClock(initialMs) {
  let now = initialMs;
  globalThis.Date = new Proxy(Date, {
    construct(target, args, newTarget) {
      return Reflect.construct(target, args.length ? args : [now], newTarget);
    },
    apply(target) { return new target(now).toString(); },
    get(target, key, receiver) {
      return key === "now" ? () => now : Reflect.get(target, key, receiver);
    },
  });
  return (ms) => { now = ms; };
}

const fixedNow = process.env.SKJ_CLI_TEST_NOW;
if (fixedNow !== undefined) {
  const now = Date.parse(fixedNow);
  if (!Number.isFinite(now)) throw new Error("invalid SKJ_CLI_TEST_NOW");
  installTestClock(now);
}
