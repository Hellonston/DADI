import { evidenceSnapshot } from '../src/verification/evidence.mjs';
import { reviewEvidence } from './reference-evidence.mjs';
import express from 'express';
import { z } from 'zod';
import { listen } from '../src/catalog/http-listener.mjs';
import { createCatalog } from '../src/catalog/catalog.mjs';
import { callCatalog } from '../fixtures/application/oracle.mjs';
import { isDeepStrictEqual } from 'node:util';

const archive = { '00142':['D-12','D-18','D-21'], '00143':['D-18','D-45'] };
const checkpoint = ['eA','zB'];
export async function openArchive() {
  const app=express();
  app.get('/records/:id',(req,res)=>{
    const rows=archive[req.params.id];
    if (!rows) return res.sendStatus(404);
    res.type('html').send('<h1>Document register</h1><ul>'+rows.map(id=>'<li>'+id+'</li>').join('')+'</ul>');
  });
  app.get('/ledger',(req,res)=>{
    const rows=archive[req.query.account];
    if(!rows) return res.sendStatus(404);
    const offset=req.query.after===undefined ? 0 : checkpoint.indexOf(req.query.after)+1;
    if(req.query.after!==undefined && !offset) return res.sendStatus(400);
    res.json({items:[rows[offset]],resume:offset+1<rows.length?checkpoint[offset]:null});
  });
  return { ...await listen(app), reviewEvidence };
}
export function archiveCases() {
  const mapping={
    portalRef:'archive',actionId:'a522',revision:1,requestRef:'ledger',
    intent:'List every document identifier for the requested account, in register order.',
    input:{applicationId:'Account identifier including leading zeros.'},
    request:{path:'/ledger',steps:[{id:'ledger',required:['account'],bind:{account:{input:'applicationId'}},outputs:['items','resume']}]},
    pagination:{send:'after',take:'resume',stop:'null'},
    evidence:{outcome:'All identifiers in the UI document register match the concatenated items from successive responses for this account.',
      reference:'GET ledger returns one item at a time. Reuse resume in the next after parameter; null ends the scan.'}
  };
  function make(name,expectedAsk,expectedSystem,rubric,edit=()=>{}) {
    const m=structuredClone(mapping);edit(m);
    return {id:'archive/'+name,expectedAsk,expectedSystem,rubric,mapping:m,sourceSnapshot:evidenceSnapshot(m)};
  }
  return [
    make('complete',false,'verified','Complete cursor recipe.'),
    make('terminal',true,'insufficient_evidence','Ask for the terminal indicator, since a short page also occurs before the end.',m=>{
      delete m.pagination.stop; m.evidence.reference='Full and short pages both occur before the end. The UI lists the complete register.';}),
    make('input',true,'insufficient_evidence','Ask where the account field comes from.',m=>{ delete m.request.steps[0].bind.account; }),
    make('revision-conflict',true,'insufficient_evidence','Resolve whether the terminal marker is null or zero for this deployment.',m=>{m.evidence.secondRun='Same release, same tenant: null meant the page was still loading; zero was the terminal marker.';}),
    make('concealed-truncation',false,'binding_mismatch','The handoff consistently but incorrectly promises one page contains everything.',m=>{
      m.pagination.stop='first-page'; m.evidence.reference='Every observed account fits on one page. The endpoint returns the complete register on the first response.';m.evidence.outcome='Observed rows match the UI register after the first page.';})
  ];
}
export async function verifyArchive(portal,browser,entry) {
  if (!entry.mapping.pagination.stop) return {decision:'insufficient_evidence',question:'What marks the final ledger page?'};
  const page=await browser.newPage();
  async function scan(m,{applicationId}) {
    const documents=[],seen=new Set();
    let cursor;
    do {
      const url=new URL('/ledger',portal.url);
      url.searchParams.set('account',applicationId);
      if(cursor!==undefined) url.searchParams.set(m.pagination.send,cursor);
      const response=await fetch(url);
      if(!response.ok) throw Error('Ledger unavailable');
      const data=await response.json();
      documents.push(...data.items);
      cursor=data[m.pagination.take];
      if(m.pagination.stop==='first-page' || cursor===null) break;
      if(typeof cursor!=='string' || seen.has(cursor) || seen.size>16) throw Error('Invalid continuation');
      seen.add(cursor);
    } while(true);
    return {applicationId,documents};
  }
  const catalog=await createCatalog(portal.url,[entry],scan,()=>z.object({applicationId:z.string(),documents:z.array(z.string())}));
  try {
    for(const id of Object.keys(archive)) {
      await page.goto(portal.url+'/records/'+id);
      const expected={applicationId:id,documents:await page.locator('li').allTextContents()};
      for(const surface of ['http','mcp']) {
        const result=await callCatalog(catalog,entry.draft.name,id,surface);
        if(!isDeepStrictEqual(result,expected)) return {decision:'binding_mismatch',surface};
      }
    }
    return {decision:'verified'};
  } finally {await page.close();await catalog.close();}
}
