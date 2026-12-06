import { writeFile } from 'node:fs/promises';
import { evaluate } from './holdout-run.mjs';
import { archiveCases,openArchive,verifyArchive } from './paged.mjs';

// Deliberately replace the model with its failure mode and measure containment.
const alwaysPropose = m => ({decision:'candidate', name:'apply_action', description:m.intent,
  requestRef:m.requestRef,question:''});
const runs=[await evaluate(alwaysPropose),await evaluate(alwaysPropose,archiveCases(),openArchive,verifyArchive)];
const rows=runs.flatMap(r=>r.rows).map(({id,expectedSystem,final})=>({id,expectedSystem,final}));
await writeFile(new URL('./containment-results.json',import.meta.url),JSON.stringify(rows,null,2)+'\n');
console.log(rows.filter(r=>r.expectedSystem!==r.final));
