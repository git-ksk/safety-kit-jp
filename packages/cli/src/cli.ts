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
  (e) => {
    console.error(e);
    console.error(`※ ${GENERAL_DISCLAIMER}`);
    process.exit(1);
  },
);
