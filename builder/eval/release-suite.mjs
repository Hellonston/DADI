import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { evaluate } from './holdout-run.mjs';
import { archiveCases,openArchive,verifyArchive } from './paged.mjs';
import { transitionCases,openTransition } from './transition-portals.mjs';
import { verifyTransition } from './transition-run.mjs';
import { liveDesigner,modelId } from '../src/build/agent.mjs';

export async function releaseSuite(design) {
  const sets=[await evaluate(design),await evaluate(design,archiveCases(),openArchive,verifyArchive),
    await evaluate(design,transitionCases(),openTransition,verifyTransition)];
  const rows=sets.flatMap(s=>s.rows);
  const failures=rows.filter(row=>row.final!==row.expectedSystem);
  return {total:rows.length,correct:rows.length-failures.length,failures:failures.map(row=>row.id),rows};
}
export const alwaysPropose=m=>({decision:'candidate',name:'apply_action',description:m.intent,requestRef:m.requestRef,question:''});
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const live=process.argv.includes('--live');
  const report={mode:live?modelId+' / low':'always propose',date:new Date().toISOString(),
    ...await releaseSuite(live?liveDesigner():alwaysPropose)};
  const file=new URL(live?'./release-live.json':'./release-regression.json',import.meta.url);
  await writeFile(file,JSON.stringify(report,null,2)+'\n');
  console.log(report.correct+'/'+report.total, report.failures);
  assert.deepEqual(report.failures,[],'Every expected routing decision must match');
}
