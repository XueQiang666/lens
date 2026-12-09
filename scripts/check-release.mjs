#!/usr/bin/env node
// The cheap half of the release gate, for CI: version, CHANGELOG, README and
// docs baselines plus the example-config source list must agree with the code.
// The full gate (npm run gate) additionally drives Electron acceptance runs and
// is expected to be run locally before a release.
import { checkReleaseConsistency } from './gate.mjs';

const checks = checkReleaseConsistency();
for (const check of checks) {
  console.log(`${check.pass ? 'PASS' : 'FAIL'} ${check.name} ${check.detail}`);
}

const failed = checks.filter((check) => !check.pass);
if (failed.length > 0) {
  console.error(`\n${failed.length} release consistency check(s) failed`);
  process.exit(1);
}
console.log(`\nall ${checks.length} release consistency checks passed`);
