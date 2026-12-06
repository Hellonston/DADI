import { createHash } from 'node:crypto';
import { readFile,writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { evaluateProposal } from '../src/build/build.mjs';
import { createCatalog } from '../src/catalog/catalog.mjs';
import { callCatalog,launchBrowser } from '../fixtures/application/oracle.mjs';
import { liveDesigner,modelId } from '../src/build/agent.mjs';
import { holdoutCases } from './holdout-cases.mjs';
import { openHoldout } from './holdout-portals.mjs';
import { score } from './clarification.mjs';

async function execute(portal,org,mapping,input) {
  const replies={};
  for(const step of mapping.request.steps) {
    if(![portal.spec.start,portal.spec.finish].includes(step.path)) throw Error('Unknown fixture step');
    const fields={};
    for(const key of step.required) {
      const source=step.bind[key];
      if ('context' in source) fields[key]={org}[source.context];
      else if ('input' in source) fields[key]=input[source.input];
      else if ('previous' in source) fields[key]=replies[source.previous[0]][source.previous[1]];
      else fields[key]=source.literal;
    }
    const response=await fetch(portal.url+step.path,{method:'POST',redirect:'error',headers:{accept:'application/json'},body:new URLSearchParams(fields)});
    if(!response.ok) throw Error('Fixture returned '+response.status);
    replies[step.id]=await response.json();
  }
  return {applicationId:input.applicationId,accepted:replies[mapping.requestRef].accepted};
}

export async function verifyHoldout(portal,browser,entry) {
  const page=await browser.newPage();
  try {
    for(const org of ['north','south']) {
      portal.reset();
      const response=await page.goto(portal.url);
      if(response.status()===503) return {decision:'verification_incomplete',owner:'operations'};
      const id=org==='north'?'00142':'00143', key=org+'/'+id;
      const before=portal.state();
      await page.getByRole('button',{name:'Open '+key,exact:true}).click();
      await page.getByRole('button',{name:portal.spec.yes,exact:true}).click();
      await page.waitForURL(portal.url+'/');
      const expected={...before,[key]:portal.spec.outcomes[0]};
      if(!isDeepStrictEqual(portal.state(),expected)) return {decision:'insufficient_evidence',question:'Which independent reference establishes the effect?'};
      const catalog=await createCatalog(portal.url,[entry],(mapping,args)=>execute(portal,org,mapping,args));
      try {
        for(const surface of ['http','mcp']) {
          portal.reset();
          const actual=await callCatalog(catalog,entry.draft.name,id,surface);
          if(!isDeepStrictEqual(actual,{applicationId:id,accepted:true}) || !isDeepStrictEqual(portal.state(),expected))
            return {decision:'binding_mismatch',surface};
        }
      } finally {await catalog.close();}
    }
    return {decision:'verified'};
  } finally {await page.close(); portal.reset();}
}

export async function evaluate(design, cases = holdoutCases(), open = c => openHoldout(c.mapping.portalRef), verify = verifyHoldout) {
  const rows=[],browser=await launchBrowser();
  try {
    for(const c of cases) {
      const portal=await open(c);
      try {
        portal.setOffline?.(c.offline);
        portal.sourceSnapshot=()=>c.sourceSnapshot;
        const result=await evaluateProposal(c.mapping,await design(structuredClone(c.mapping)),portal,browser,verify);
        rows.push({id:c.id,expectedAsk:c.expectedAsk,raw:result.draft.decision,question:result.draft.question,
          rubric:c.rubric,finalQuestion:result.question??null,expectedSystem:c.expectedSystem,final:result.decision});
      } finally {await portal.close();}
    }
  } finally {await browser.close();}
  return {rows,score:score(rows)};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const hashes={};
  for(const path of ['src/build/agent.mjs','src/build/readiness.mjs','eval/holdout-cases.mjs','eval/holdout-portals.mjs']) {
    hashes[path]=createHash('sha256').update(await readFile(path)).digest('hex');
  }
  const report={model:modelId,effort:'low',date:new Date().toISOString(),hashes,...await evaluate(liveDesigner())};
  const file=new URL('./holdout-results.json',import.meta.url);
  await writeFile(file,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report,null,2));
}
