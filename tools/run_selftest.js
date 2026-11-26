#!/usr/bin/env node
/* Node CLI runner for the rehearsal-page timing self tests. */
"use strict";

const path = require("path");
const BeatEngine = require(path.join(__dirname, "..", "static", "beat-engine.js"));
const SelfTest = require(path.join(__dirname, "..", "static", "rehearse-selftest.js"));

const results = SelfTest.runAll(BeatEngine);
let failed = 0;

for (const r of results) {
  if (r.ok) {
    console.log(`PASS  ${r.name}\n      ${r.detail}`);
  } else {
    failed += 1;
    console.error(`FAIL  ${r.name}\n      ${r.detail}`);
  }
}

const passed = results.length - failed;
console.log(`\n${passed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
