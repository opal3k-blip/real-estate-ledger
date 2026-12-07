// Guards the `glob` / `minimatch` pair that firebase-tools and its helpers load.
// A glob release paired with an incompatible minimatch can return an empty
// list without throwing, so the emulator suites alone would not notice.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nm = path.join(here, 'node_modules');

let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log('ok  : ' + name); }
  catch (e) { failed++; console.log('FAIL: ' + name + '\n      ' + String(e.message).split('\n').join('\n      ')); }
};
const checkAsync = async (name, fn) => {
  try { await fn(); console.log('ok  : ' + name); }
  catch (e) { failed++; console.log('FAIL: ' + name + '\n      ' + String(e.message).split('\n').join('\n      ')); }
};

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'glob-compat-'));
const put = (rel) => {
  const p = path.join(fixture, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '{}');
};
['a.json', 'b.txt', 'sub/c.json', 'sub/deep/d.json', '.hid/e.json',
 'node_modules/pkg/f.json', 'firebase-debug.log', '.firebase/cache.json'].forEach(put);

const sorted = (list) => [...list].map((name) => name.split(String.fromCharCode(92)).join("/")).sort();
const consumerGlob = (pkg) => {
  const dir = path.dirname(fs.realpathSync(path.join(nm, pkg, 'package.json')));
  const req = createRequire(path.join(dir, 'noop.js'));
  return { dir, glob: req('glob'), globDir: path.dirname(req.resolve('glob/package.json')), req };
};

const consumers = ['firebase-tools', 'archiver-utils', 'exegesis'].map((p) => [p, consumerGlob(p)]);
const refGlobDir = fs.realpathSync(consumers[0][1].globDir);

for (const [pkg, c] of consumers) {
  check(pkg + ' loads the same glob as firebase-tools', () => {
    assert.equal(fs.realpathSync(c.globDir), refGlobDir);
  });
}

const g = consumers[0][1].glob;
const gReq = createRequire(path.join(refGlobDir, 'noop.js'));
const mmVersion = gReq('minimatch/package.json').version.split('.').map(Number);
check('minimatch under glob is 11.0.8 or newer (patched line)', () => {
  const [a, b, c] = mmVersion;
  assert.ok(a > 11 || (a === 11 && (b > 0 || c >= 8)), 'got ' + mmVersion.join('.'));
});

check('glob.sync returns top-level json only', () => {
  assert.deepEqual(sorted(g.sync('*.json', { cwd: fixture })), ['a.json']);
});
check('glob.sync ** respects ignore and skips dot directories by default', () => {
  assert.deepEqual(
    sorted(g.sync('**/*.json', { cwd: fixture, ignore: ['node_modules/**'] })),
    ['a.json', 'sub/c.json', 'sub/deep/d.json']);
});
check('glob.sync dot:true includes dot directories', () => {
  assert.deepEqual(
    sorted(g.sync('**/*.json', { cwd: fixture, dot: true, ignore: ['node_modules/**'] })),
    ['.firebase/cache.json', '.hid/e.json', 'a.json', 'sub/c.json', 'sub/deep/d.json']);
});
check('glob.sync brace and character classes', () => {
  assert.deepEqual(sorted(g.sync('{a,b}.*', { cwd: fixture })), ['a.json', 'b.txt']);
  assert.deepEqual(sorted(g.sync('sub/[cd]*.json', { cwd: fixture })), ['sub/c.json']);
});
check('globSync agrees with glob.sync', () => {
  assert.deepEqual(sorted(g.globSync('**/*.json', { cwd: fixture, ignore: ['node_modules/**'] })),
    sorted(g.sync('**/*.json', { cwd: fixture, ignore: ['node_modules/**'] })));
});
await checkAsync('async glob returns the same names as the sync call', async () => {
  const out = await g.glob('**/*.json', { cwd: fixture, ignore: ['node_modules/**'] });
  assert.deepEqual(sorted(out), ['a.json', 'sub/c.json', 'sub/deep/d.json']);
});

check('firebase-tools listFiles returns the expected project files', () => {
  const { listFiles } = consumers[0][1].req('./lib/listFiles.js');
  assert.deepEqual(
    sorted(listFiles(fixture, ['node_modules/**'])),
    ['.hid/e.json', 'a.json', 'b.txt', 'sub/c.json', 'sub/deep/d.json']);
});

check('archiver-utils file.expand returns the expected names', () => {
  const { file } = consumers[1][1].req('./index.js');
  assert.deepEqual(sorted(file.expand({ cwd: fixture }, '*.json')), ['a.json']);
  assert.deepEqual(sorted(file.expand({ cwd: fixture }, 'sub/**/*.json')), ['sub/c.json', 'sub/deep/d.json']);
});

fs.rmSync(fixture, { recursive: true, force: true });
if (failed) { console.log('\nFAILED: ' + failed + ' glob compatibility check(s)'); process.exit(1); }
console.log('\nALL PASSED (glob/minimatch compatibility for firebase-tools consumers)');
