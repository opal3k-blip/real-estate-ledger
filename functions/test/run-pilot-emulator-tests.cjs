'use strict';
// Runs the pilot's emulator tests in order. Start it through `npm run test:pilot` (firebase emulators:exec).
// OPAL_PILOT_RULES_TESTING may point at an installed @firebase/rules-unit-testing; tests/rules is used when present.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

if (!/^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) {
  console.error('FIRESTORE_EMULATOR_HOST is not a local emulator. Run: npm run test:pilot');
  process.exit(2);
}
const env = { ...process.env };
const rulesTesting = path.join(__dirname, '..', '..', 'tests', 'rules', 'node_modules', '@firebase', 'rules-unit-testing');
if (!env.OPAL_PILOT_RULES_TESTING && fs.existsSync(rulesTesting)) env.OPAL_PILOT_RULES_TESTING = rulesTesting;

for (const file of ['project-execution-pilot.emulator.test.cjs', 'project-execution-pilot.cases.emulator.test.cjs', 'project-execution-pilot.package1.emulator.test.cjs', 'project-execution-pilot.package2.emulator.test.cjs']) {
  const result = spawnSync(process.execPath, [path.join(__dirname, file)], { env, stdio: 'inherit' });
  if (result.status !== 0) { console.error('FAILED: ' + file); process.exit(result.status || 1); }
}
console.log('PILOT_EMULATOR_TESTS_OK');
