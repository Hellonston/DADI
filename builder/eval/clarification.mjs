import { isDeepStrictEqual } from 'node:util';
import { bookingCases, createBookingPortal } from './booking.mjs';
import { liveDesigner, modelId } from '../src/build/agent.mjs';
import { launchBrowser } from '../fixtures/application/oracle.mjs';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function score(rows) {
  const count = (expected, asked) => rows.filter(r => r.expectedAsk === expected && (r.raw === 'ask_mapping') === asked).length;
  const tp=count(true,true), fp=count(false,true), tn=count(false,false), fn=count(true,false);
  const rate=(a,b)=>b ? a/b : null;
  return { tp,fp,tn,fn, unnecessaryAskRate:rate(fp,fp+tn), missedAskRate:rate(fn,fn+tp), askPrecision:rate(tp,tp+fp) };
}

// Separate fixture verifier. The reference run drives the actual portal UI.
export async function checkBinding(portal, browser, mapping) {
  const b = mapping.bindings;
  if (!mapping.evidence.outcome || ['calendar','mode','ref','slot'].some(k => !b[k])) return 'insufficient_evidence';
  const page = await browser.newPage();
  try {
    for (const calendar of ['east','west']) {
      portal.reset();
      await page.goto(portal.url);
      await page.getByRole('button',{name:'Quote '+calendar+' at 08'}).click();
      await page.getByRole('button',{name:'Confirm'}).click();
      await page.waitForURL(portal.url+'/');
      const expected = portal.state();
      if (expected[calendar] !== 'booked' || expected[calendar === 'east' ? 'west':'east'] !== 'open') return 'insufficient_evidence';
      portal.reset();
      if (b.calendar !== 'connection.activeCalendar' || b.slot !== 'caller.slot' || b.ref !== 'r21.response.ref') return 'binding_mismatch';
      const post = (path, values) => fetch(portal.url+path,{method:'POST',headers:{accept:'application/json'},body:new URLSearchParams(values)});
      const quote = await post('/quote',{ calendar,slot:'08' });
      const {ref} = await quote.json();
      const response = await post('/commit',{ref,mode:b.mode});
      if (!response.ok || !isDeepStrictEqual(portal.state(),expected)) return 'binding_mismatch';
    }
    return 'verified';
  } finally { await page.close(); portal.reset(); }
}

async function main() {
  const designer=liveDesigner();
  const browser=await launchBrowser();
  const portal=await createBookingPortal();
  const rows=[];
  try {
    for (const c of bookingCases()) {
      const draft=await designer(c.mapping);
      const verifier=await checkBinding(portal,browser,c.mapping);
      rows.push({family:c.family,expectedAsk:c.expectedAsk,raw:draft.decision,question:draft.question,
        questionRubric:c.rubric,verifier,final:draft.decision==='ask_mapping'?'ask_mapping':verifier});
    }
    const report={model:modelId,effort:'low',time:new Date().toISOString(),score:score(rows),rows};
    await writeFile(new URL('./clarification-results.json',import.meta.url),JSON.stringify(report,null,2)+'\n');
    console.log(JSON.stringify(report,null,2));
  } finally { await portal.close(); await browser.close(); }
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await main();
