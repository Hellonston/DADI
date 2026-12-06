import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../src/build/build.mjs';
import { simulatedDesigner } from '../src/build/agent.mjs';
import { fixture } from '../fixtures/application/mapping.mjs';
import { createPortal } from '../fixtures/application/portal.mjs';
import { launchBrowser } from '../fixtures/application/oracle.mjs';

test('real UI reference and actual HTTP/MCP candidate calls', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const portal = await createPortal();
  t.after(() => portal.close());
  for (const [scenario, expected] of Object.entries({ submit: 'verified', read: 'verified', wrong: 'binding_mismatch', partial: 'insufficient_evidence' })) {
    await t.test(scenario, async () => {
      const result = await build(fixture(scenario), simulatedDesigner, portal, browser);
      assert.equal(result.decision, expected);
      assert.equal(Boolean(result.entry), expected === 'verified');
      if (scenario === 'wrong') assert.deepEqual(result.checks.map(c => [c.resultMatches, c.stateMatches]), Array(4).fill([true,false]));
    });
  }
  await t.test('a confident model cannot approve missing evidence', async () => {
    const designer = () => simulatedDesigner(fixture('submit'));
    assert.equal((await build(fixture('partial'), designer, portal, browser)).decision, 'insufficient_evidence');
  });
  await t.test('constant cannot replace the target parameter', async () => {
    const mapping = fixture('submit');
    mapping.request.constants.case_no = '00143';
    assert.equal((await build(mapping, simulatedDesigner, portal, browser)).decision, 'invalid_proposal');
  });
  await t.test('unregistered revision cannot borrow another reference', async () => {
    const mapping = { ...fixture('read'), revision: 2 };
    assert.equal((await build(mapping, simulatedDesigner, portal, browser)).decision, 'insufficient_evidence');
  });
  await t.test('a reference that accepts the wrong action cannot certify a candidate', async () => {
    const ambiguous = await createPortal({ saveAlsoSubmits: true });
    try {
      const result = await build(fixture('submit'), simulatedDesigner, ambiguous, browser);
      assert.equal(result.decision, 'insufficient_evidence');
      assert.match(result.question, /Save from Submit/);
    } finally { await ambiguous.close(); }
  });
  await t.test('invented request reference cannot be compiled', async () => {
    const designer = m => ({ ...simulatedDesigner(m), requestRef:'fiction' });
    assert.equal((await build(fixture('submit'), designer, portal, browser)).decision, 'invalid_proposal');
  });
});

test('the demo builds both catalog entries through browser references and the compiled batch',async t=>{
  const {buildDemoCatalog} = await import('../fixtures/application/demo-catalog.mjs');
  const browser = await launchBrowser();
  t.after(()=>browser.close());
  const results = await buildDemoCatalog(simulatedDesigner,browser);
  assert.deepEqual(results.map(r=>[r.key.actionId,r.decision,r.checks?.length]),[
    ['act_42','verified',4],['act_17','verified',4]
  ]);
  assert.deepEqual(results.map(r=>r.entry.effect),['write','read']);
});
