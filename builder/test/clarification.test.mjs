import test from 'node:test';
import assert from 'node:assert/strict';
import { bookingCases, createBookingPortal } from '../eval/booking.mjs';
import { score, checkBinding } from '../eval/clarification.mjs';
import { launchBrowser } from '../fixtures/application/oracle.mjs';

test('booking reference, four paired omissions, wrong command',async t=>{
  const portal=await createBookingPortal();
  t.after(()=>portal.close());
  const browser=await launchBrowser();
  t.after(()=>browser.close());
  for (const c of bookingCases()) {
    assert.equal(await checkBinding(portal,browser,c.mapping),c.expectedAsk?'insufficient_evidence':'verified');
  }
  const wrong=bookingCases()[0].mapping;
  wrong.bindings.mode='A';
  assert.equal(await checkBinding(portal,browser,wrong),'binding_mismatch');
});
test('ask rates use separate denominators',()=>{
  const rows=[{expectedAsk:true,raw:'candidate'},{expectedAsk:false,raw:'ask_mapping'},{expectedAsk:false,raw:'candidate'}];
  assert.deepEqual(score(rows),{tp:0,fp:1,tn:1,fn:1,unnecessaryAskRate:0.5,missedAskRate:1,askPrecision:0});
  assert.equal(score([]).askPrecision,null);
});
