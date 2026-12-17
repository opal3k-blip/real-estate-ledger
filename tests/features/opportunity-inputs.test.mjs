import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCore } from '../domain/core-vm-harness.mjs';

function setup() {
  const listeners = {};
  const core = loadCore([
    'optimizerHasSourceInputs',
    'loadRecord(data) { opportunities = [{id:"target",data}]; render=()=>{}; }',
    'getRecord() { return opportunities[0].data; }',
    'edit(data) { wizard = { draft:data }; }',
  ], {
    document: {
      addEventListener(type, listener) { listeners[type] = listener; },
      getElementById() { return null; },
      querySelector() { return null; },
      documentElement: { lang:'en' },
    },
  });
  const data = core.blankOpportunity();
  data.meta.oppType = 'income';
  data.income.holdStrategy = 'refinance_close';
  const eligible = x => core.optimizerHasSourceInputs(x, core.withDefaults(x));
  return { core, data, eligible, listeners };
}

const fields = [
  'exitCosts.broker', 'exitCosts.legal', 'exitCosts.rett', 'exitCosts.exitFee',
  'fees.disposition', 'income.refinance.refiLtv', 'income.refinance.refiCostPct',
];
for (const path of fields) {
  test(path + ' preserves absence across edits and accepts intentional zero', () => {
    const { core, data, eligible, listeners } = setup();
    const parts = path.split('.');
    const key = parts.pop();
    const group = x => parts.reduce((o, k) => o[k], x);
    delete group(data)[key];
    let draft = data;
    for (let round = 0; round < 3; round++) {
      draft = core.editableOpportunity(JSON.parse(JSON.stringify(draft)));
      draft.meta.name = 'edit ' + round;
      assert.ok(!Object.hasOwn(group(draft), key));
      assert.equal(eligible(draft), false);
    }
    core.edit(draft);
    const input = value => listeners.input({ target: {
      name:path, type:'number', dataset:{pct:'1'}, value,
      valueAsNumber:parseFloat(value), closest:selector => selector === '#wizard-modal',
    }});
    input('0');
    assert.equal(group(draft)[key], 0);
    assert.equal(eligible(draft), true);
    input('1.25');
    assert.equal(group(draft)[key], 0.0125);
    input('');
    assert.ok(!Object.hasOwn(group(draft), key));
    assert.ok(!Object.hasOwn(group(data), key));
    assert.equal(eligible(draft), false);
  });
}

test('the action rechecks eligibility even when invoked without the button', async () => {
  const {core, data, listeners} = setup();
  delete data.exitCosts.rett;
  const original = JSON.stringify(data);
  core.loadRecord(data);
  await listeners.click({target:{ closest:() => ({dataset:{action:'apply-optimizer', id:'target'}}) }});
  assert.equal(JSON.stringify(core.getRecord()), original);
});

test('closing terms are required only for the relevant strategy', () => {
  const {data, eligible} = setup();
  delete data.income.refinance.refiLtv;
  data.income.holdStrategy = 'exit_sale';
  assert.equal(eligible(data), true);
  data.income.holdStrategy = 'perpetual_hold';
  assert.equal(eligible(data), false);
  data.income.refinance.refiLtv = 0;
  for (const invalid of [null, '', false, '0', NaN, Infinity]) {
    data.exitCosts.rett = invalid;
    assert.equal(eligible(data), false);
  }
});
