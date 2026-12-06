import test from 'node:test';
import assert from 'node:assert/strict';
import { evidenceRegistry } from '../src/verification/evidence.mjs';
import { referenceGap } from '../src/verification/reference-check.mjs';
import { releaseSuite,alwaysPropose } from '../eval/release-suite.mjs';
const profile={portalRef:'p',actionId:'a',revision:3,required:['effect'],records:[
  ['UI shows saved',{effect:'saved'}],['audit agrees',{effect:'saved'}],['audit shows pending',{effect:'pending'}],
  ['200 OK',{delivery:'received'}]]};
const review=evidenceRegistry([profile]);
test('read input verification varies one wire-bound field at a time and preserves the result schema',()=>{
  const request = {input:{range:'string',region:'string'},output:{count:{type:'number'}},
    steps:[{query:{r:{input:'range'},s:{input:'region'}}}]};
  const item = (range,region,count) => ({args:{range,region},expected:{count},
    observation:{path:'/state',before:{},after:{}}});
  const a = item('weekly','north',4), b = item('monthly','south',10), c = item('monthly','north',8);
  const gap = cases => referenceGap({effect:'read',cases},request,'read');
  assert.match(gap([a,b]),/range, region/);
  assert.equal(gap([a,b,c]),null);
  assert.match(gap([a,b,item('monthly','north','8')]),/same declared input and result schemas/);
});
test('every published public route value must independently change the result',()=>{
  const request = {session:'public_get',input:{id:'string'},output:{count:{type:'number'}},
    steps:[{pathInput:{input:'id',observed:['a','b','c']}}]};
  const item = (id,count) => ({args:{id},expected:{count},
    observation:{path:'/state',before:{},after:{}}});
  const cases = [item('a',4),item('b',8)];
  assert.match(referenceGap({effect:'read',cases},request,'read'),/unverified input.*id/);
  assert.equal(referenceGap({effect:'read',cases:[...cases,item('c',8)]},request,'read'),null);
});

test('source ledger checks scope, material evidence and disagreements',()=>{
  const mapping={portalRef:'p',actionId:'a',revision:3,evidence:{outcome:'UI shows saved',audit:'audit agrees'}};
  assert.equal(review(mapping),null);
  assert.match(review({...mapping,revision:2}),/profile/);
  assert.match(review({...mapping,evidence:{outcome:'200 OK'}}),/establishes effect/);
  assert.match(review({...mapping,evidence:{...mapping.evidence,also:'audit shows pending'}}),/conflicting/);
  assert.match(review({...mapping,evidence:{outcome:'invented'}}),/reviewed/);
});
test('release gate: every scenario has its independently specified outcome even with an always-propose model',async()=>{
  const result=await releaseSuite(alwaysPropose);
  assert.equal(result.total,29);
  assert.ok(result.rows.some(r=>r.expectedSystem==='verified'));
  assert.deepEqual(result.failures,[]);
});

test('a builder cannot remove a conflicting record from an ingested revision', async()=>{
  const {holdoutCases}=await import('../eval/holdout-cases.mjs');
  const {evaluate}=await import('../eval/holdout-run.mjs');
  const c=holdoutCases().find(c=>c.id==='payroll/conflict');
  delete c.mapping.evidence.secondRun;
  const report=await evaluate(alwaysPropose,[c]);
  assert.equal(report.rows[0].final,'insufficient_evidence');
  assert.match(report.rows[0].finalQuestion,/complete source evidence set/);
});

test('receipt recovery identifies the stable runtime intent before the build',async()=>{
  const {transitionCases}=await import('../eval/transition-portals.mjs');
  const {evidenceGap}=await import('../src/build/readiness.mjs');
  const mapping=transitionCases()[0].mapping;
  assert.equal(evidenceGap(mapping),null);
  delete mapping.request.steps[0].headers;
  assert.match(evidenceGap(mapping),/stable intent/);
});
