// Opt-in clock for CLI test children. Load before other fixture imports:
// the core tile cache captures Date.now when its module initializes.
const fixedNow = process.env.SKJ_CLI_TEST_NOW;
if (fixedNow !== undefined) {
  const now = Date.parse(fixedNow);
  if (!Number.isFinite(now)) throw new Error("invalid SKJ_CLI_TEST_NOW");
  globalThis.Date = new Proxy(Date, {
    construct(target, args, newTarget) {
      return Reflect.construct(target, args.length ? args : [now], newTarget);
    },
    apply(target) { return new target(now).toString(); },
    get(target, key, receiver) {
      return key === "now" ? () => now : Reflect.get(target, key, receiver);
    },
  });
}
