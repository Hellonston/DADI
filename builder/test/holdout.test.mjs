import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../src/build/build.mjs';
import { evidenceGap } from '../src/build/readiness.mjs';
import { holdoutCases } from '../eval/holdout-cases.mjs';
import { evaluate } from '../eval/holdout-run.mjs';

test('structural gaps go directly to mapping without a model call', async () => {
  for (const c of holdoutCases().filter(c => c.id.endsWith('/gap'))) {
    const hold = await build(c.mapping, () => assert.fail('model called for structural gap'));
    assert.equal(hold.decision, 'insufficient_evidence');
    assert.match(hold.question, /t09\.ticket|t07\.org/);
  }
  const mapped = holdoutCases()[0].mapping;
  mapped.request.steps[1].bind.ticket.previous = ['t07', 'typo'];
  assert.match(evidenceGap(mapped), /t09\.ticket/);
});

test('two unseen fixtures execute independently through the generated interfaces', async () => {
  const candidate = mapping => ({decision:'candidate',name:'apply_action',description:mapping.intent,requestRef:mapping.requestRef,question:''});
  const report = await evaluate(candidate);
  for (const row of report.rows) {
    assert.equal(row.final,row.expectedSystem,row.id);
  }
  assert.equal(report.score.fn,6);
  assert.equal(report.score.tn,6);
});

test('malformed step declarations fail closed', () => {
  for (const steps of [[], [null], [{id:'s', required:[], outputs:'ticket'}]]) {
    const mapping=holdoutCases()[0].mapping;
    mapping.request.steps=steps;
    assert.ok(evidenceGap(mapping));
  }
});

test('archive reference rejects a plausible first-page-only binding',async()=>{
  const {archiveCases,openArchive,verifyArchive}=await import('../eval/paged.mjs');
  const cases=archiveCases();
  const report=await evaluate(m=>({decision:'candidate',name:'list_documents',description:m.intent,requestRef:m.requestRef,question:''}),cases,openArchive,verifyArchive);
  for(const row of report.rows) assert.equal(row.final,row.expectedSystem,row.id);
});
