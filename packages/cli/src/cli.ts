#!/usr/bin/env node
import { GENERAL_DISCLAIMER } from "@safety-kit-jp/core";
import { main } from "./index.js";

/**
 * Executable entry (package.json "bin"): the only place that runs
 * the CLI on import and calls process.exit. The library entry
 * (./index.ts) is side-effect free.
 */
main().then(
  (code) => process.exit(code),
  () => {
    // Unexpected failure: do not print the exception text/stack,
    // which can embed user input or credential URLs (Q-09).
    // Expected failures are reported by main() itself with
    // sanitized messages and their own exit codes.
    console.error("エラー: 予期しないエラーが発生しました。");
    console.error(`※ ${GENERAL_DISCLAIMER}`);
    process.exit(1);
  },
);
