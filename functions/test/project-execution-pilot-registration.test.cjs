'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const makePilot = require('../project-execution-pilot.cjs');
const { registrationFor, pilotAllowed } = makePilot;

const STAGING = 'real-estate-ledger-staging';
const DEMO = 'demo-opal-project-pilot';
const PROD = 'real-estate-ledger-f85a6';

(async () => {
  // 1. Decision table.
  assert.deepEqual(registrationFor(STAGING, undefined), { region: 'me-central1' });
  assert.deepEqual(registrationFor(STAGING, '127.0.0.1:8080'), { region: 'me-central1' });
  assert.deepEqual(registrationFor(DEMO, '127.0.0.1:8080'), {});
  assert.deepEqual(registrationFor(DEMO, 'localhost:8080'), {});
  const denied = [
    [DEMO, undefined], [DEMO, ''], [DEMO, null], [DEMO, 8080],
    [DEMO, 'firestore.googleapis.com:443'], [DEMO, '10.0.0.5:8080'], [DEMO, '0.0.0.0:8080'],
    [DEMO, '127.0.0.1'], [DEMO, '127.0.0.1:'], [DEMO, '127.0.0.1:0'], [DEMO, '127.0.0.1:65536'], [DEMO, '127.0.0.1:08080'],
    [DEMO, '127.0.0.1:8080.evil.com'], [DEMO, 'evil127.0.0.1:8080'], [DEMO, ' 127.0.0.1:8080'], [DEMO, '127.0.0.1:8080\n'],
    [DEMO, 'localhost.evil.com:8080'],
    [PROD, '127.0.0.1:8080'], [PROD, undefined], ['demo-other', '127.0.0.1:8080'], ['', '127.0.0.1:8080'], [undefined, '127.0.0.1:8080'],
    ['REAL-ESTATE-LEDGER-STAGING', undefined], [STAGING + '-2', undefined],
  ];
  for (const [project, host] of denied) {
    assert.equal(registrationFor(project, host), null, 'must not register: ' + JSON.stringify([project, host]));
    assert.equal(pilotAllowed(project, host), false);
  }
  registrationFor(STAGING).region = 'x'; // results are fresh objects
  assert.equal(registrationFor(STAGING).region, 'me-central1');

  // 2. Runtime guard and registration share one condition: a handler answers "disabled" exactly when registrationFor is null.
  class HttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }
  const matrix = [[STAGING, undefined], [STAGING, '127.0.0.1:8080'], [DEMO, '127.0.0.1:8080'], [DEMO, 'localhost:9000'], ...denied];
  for (const [project, host] of matrix) {
    const handler = makePilot({ db: {}, HttpsError, requireEmail() { throw new HttpsError('permission-denied', 'EMAIL_CHECKED'); }, membershipProblem() { return null; }, projectId: project, emulatorHost: host });
    let message = '';
    try { await handler({ data: {} }); } catch (error) { message = error.message; }
    assert.equal(message.includes('disabled'), registrationFor(project, host) === null, 'guard/registration disagree for ' + JSON.stringify([project, host]));
  }

  // 3. The real registration block of index.js, run with stubs: the export exists only where registrationFor allows it.
  const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.equal(source.split('exports.projectExecutionPilot').length - 1, 1, 'exactly one export of the pilot callable');
  const begin = source.indexOf('// pilot-registration:begin'), end = source.indexOf('// pilot-registration:end');
  assert.ok(begin >= 0 && end > begin, 'registration markers present');
  const block = source.slice(begin, end);
  const runBlock = env => {
    const calls = [];
    const sandbox = {
      process: { env }, exports: {}, db: {}, HttpsError, membershipProblem() { return null; }, requireContributionEmail() { return ''; },
      onCall(options, handler) { const registered = { options, handler }; calls.push(registered); return registered; },
      require(name) { assert.equal(name, './project-execution-pilot.cjs'); return makePilot; },
    };
    vm.runInNewContext(block, sandbox);
    return { exported: Object.hasOwn(sandbox.exports, 'projectExecutionPilot'), options: calls[0] && calls[0].options };
  };
  assert.deepEqual(runBlock({ GCLOUD_PROJECT: STAGING }), { exported: true, options: { region: 'me-central1' } });
  assert.deepEqual(runBlock({ GOOGLE_CLOUD_PROJECT: STAGING }), { exported: true, options: { region: 'me-central1' } });
  assert.deepEqual(runBlock({ GCLOUD_PROJECT: DEMO, FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }), { exported: true, options: {} });
  for (const env of [
    { GCLOUD_PROJECT: DEMO },
    { GCLOUD_PROJECT: DEMO, FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443' },
    { GCLOUD_PROJECT: PROD }, { GCLOUD_PROJECT: PROD, FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }, {},
  ]) {
    assert.deepEqual(runBlock(env), { exported: false, options: undefined }, 'must be absent for ' + JSON.stringify(env));
  }
  console.log('PASS: project execution pilot is exported only for Staging or a local demo emulator, and the runtime guard agrees');
})().catch(error => { console.error(error); process.exitCode = 1; });
