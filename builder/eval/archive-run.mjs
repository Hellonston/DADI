import { writeFile } from 'node:fs/promises';
import { liveDesigner, modelId } from '../src/build/agent.mjs';
import { archiveCases, openArchive, verifyArchive } from './paged.mjs';
import { evaluate } from './holdout-run.mjs';

const report = {model:modelId,effort:'low',date:new Date().toISOString(),
  ...await evaluate(liveDesigner(),archiveCases(),openArchive,verifyArchive)};
await writeFile(new URL('./archive-results.json',import.meta.url),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report,null,2));
