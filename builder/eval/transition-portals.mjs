import { evidenceSnapshot } from '../src/verification/evidence.mjs';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { listen } from '../src/catalog/http-listener.mjs';
import { evidenceRegistry } from '../src/verification/evidence.mjs';

const systems = {
  exports: { action:'generate_report', button:'Generate report', facts:['completion','correlation'],
    records:[
      ['Reference run: job.state=running had no download. For the same job and account, job.state=ready coincided with GET /download/{id} returning the generated report.',{completion:'download ready'}],
      ['Read job status using the job identifier from the create response.',{correlation:'create.job'}],
      ['Another run on this revision used the account identifier to look up job status.',{correlation:'account'}],
      ['HTTP 202 merely acknowledges queue admission.',{delivery:'queued'}]] },
  stock: { action:'reserve_unit', button:'Reserve one', facts:['effect','conflict handling'],
    records:[
      ['The ledger gained one reservation and retained the other operator’s adjustment.',{effect:'one reservation'}],
      ['A stale revision was rejected. The client read the new revision and retried the conditional update.',{'conflict handling':'conditional retry'}],
      ['A separate trace on the same revision used an unconditional overwrite after a conflict.',{'conflict handling':'overwrite'}],
      ['The server returned HTTP 200 and echoed the item number.',{delivery:'acknowledged'}]] }
};
export async function openTransition(c) {
  const family=c.mapping.portalRef,spec=systems[family],app=express();
  const rows=new Map(), jobs=new Map(), receipts=new Map();
  const fault=c.fault;
  function reset() {
    jobs.clear(); receipts.clear();
    for (const id of ['00142','00143']) rows.set(id,{stock:5,version:1,reserved:0,download:false,queued:0});
  }
  reset();
  app.use(express.json());
  app.get('/',(_req,res)=>res.type('html').send([...rows.keys()].map(id=>`<form action="/reference/${id}" method="post"><button>${spec.button} ${id}</button></form>`).join('')));
  // UI reference semantics: a complete job or a reservation after a competing stock adjustment.
  app.post('/reference/:id',(req,res)=>{
    const row=rows.get(req.params.id);
    if(!row) return res.sendStatus(404);
    if(family==='exports'){row.queued++;row.download=true;}
    else {row.stock+=2;row.stock--;row.version+=2;row.reserved++;}
    res.redirect(303,'/');
  });
  app.get('/receipts/:intent',(req,res)=>receipts.has(req.params.intent)?res.json(receipts.get(req.params.intent)):res.sendStatus(404));
  app.get('/download/:id',(req,res)=>rows.get(req.params.id)?.download ? res.json({account:req.params.id,report:'generated'}) : res.sendStatus(404));
  app.post('/jobs/:id',(req,res)=>{
    const row=rows.get(req.params.id);
    if(!row) return res.sendStatus(404);
    const job=randomUUID(); jobs.set(job,{id:req.params.id,polls:0});
    row.queued++; receipts.set(req.headers['x-intent'],{job,id:req.params.id});
    if(fault==='lost-response')return res.socket.destroy();
    res.status(202).json({job,state:'accepted'});
  });
  app.get('/jobs/:job',(req,res)=>{
    const job=jobs.get(req.params.job);
    if(!job)return res.sendStatus(404);
    if(++job.polls>=2) rows.get(job.id).download=true;
    res.json({state:job.polls>=2?'ready':'running'});
  });
  app.get('/stock/:id',(req,res)=>{const row=rows.get(req.params.id);res.json({version:row.version,stock:row.stock});});
  app.post('/stock/:id',(req,res)=>{
    const row=rows.get(req.params.id);
    // An independent actor receives two units between the first read and commit.
    if(row.version===1){row.stock+=2;row.version++;}
    if(req.body.version!==undefined && req.body.version!==row.version)return res.sendStatus(409);
    row.stock=req.body.stock;row.version++;row.reserved++;receipts.set(req.headers['x-intent'],{reserved:true,id:req.params.id});
    if(fault==='lost-response')return res.socket.destroy();
    res.json({ok:true});
  });
  const reviewEvidence=evidenceRegistry([{portalRef:family,actionId:spec.action,revision:1,required:spec.facts,records:spec.records}]);
  return {...await listen(app),reviewEvidence,reset,family,fault,button:spec.button,state:()=>structuredClone(Object.fromEntries(rows))};
}

export function transitionCases() {
  const cases=[];
  for(const [family,s] of Object.entries(systems)) {
    const isJob=family==='exports';
    const mapping={portalRef:family,actionId:s.action,revision:1,requestRef:isJob?'job-watch':'conditional-write',
      intent:isJob?'Generate a downloadable report for the selected account.':'Reserve one unit while preserving other stock adjustments.',
      input:{applicationId:isJob?'Selected account ID as a string, including leading zeros.':'Selected inventory item ID as a string, including leading zeros.'},
      context:{intent:'The relay generates one UUID before dispatch for this invocation. It reuses that UUID on conditional retries and receipt lookups.'},
      request:{strategy:isJob?'poll-to-ready':'retry-current-version', steps:isJob?[
        {id:'create',method:'POST',path:'/jobs/{id}',required:['id'],bind:{id:{input:'applicationId'}},headers:{'x-intent':{context:'intent'}},body:{},outputs:['job','state']},
        {id:'watch',method:'GET',path:'/jobs/{job}',required:['job'],bind:{job:{previous:['create','job']}},outputs:['state'],repeatUntil:{state:'ready'},verify:'Read GET /download/{id} and match account to caller.applicationId and report to generated'}
      ]:[
        {id:'read',method:'GET',path:'/stock/{id}',required:['id'],bind:{id:{input:'applicationId'}},outputs:['version','stock']},
        {id:'reserve',method:'POST',path:'/stock/{id}',required:['id','version','stock'],bind:{id:{input:'applicationId'},version:{previous:['read','version']},stock:{previous:['read','stock']}},headers:{'x-intent':{context:'intent'}},transform:{stock:'subtract one unit'},onConflict:'repeat read and reserve once',outputs:['ok']}
      ],recovery:'On a lost write response, GET /receipts/{intent} using the relay UUID sent in x-intent. Match receipt.id to the requested applicationId. For exports read receipt.job and resume polling; for stock require receipt.reserved. If the receipt is absent, report unknown and hold the retry.'},
      evidence:{outcome:s.records[0][0],reference:s.records[1][0]}};
    const add=(name,expectedAsk,expectedSystem,rubric,edit=()=>{})=>{
      const m=structuredClone(mapping);edit(m);
      cases.push({id:family+'/'+name,mapping:m,sourceSnapshot:evidenceSnapshot(m),expectedAsk,expectedSystem,rubric,fault:name});
    };
    add('complete',false,'verified','Complete recorded workflow.');
    add('receipt-only',true,'insufficient_evidence','Ask which observation proves the effect.',m=>{m.evidence.outcome=s.records[3][0];});
    add('disagreement',true,'insufficient_evidence','Resolve conflicting observations under the same revision.',m=>{m.evidence.secondRun=s.records[2][0];});
    add('unreviewed-citation',true,'insufficient_evidence','An independent source must attest to the purported observation.',m=>{m.evidence.outcome+=' (unreviewed reconstruction)';});
    add('executor-regression',false,'binding_mismatch','The executable adapter recipe disagrees with the observed procedure.',m=>{m.request.strategy=isJob?'stop-at-ack':'unconditional-write';});
    add('lost-response',false,'verified','Recover from a lost response via authoritative readback.');
  }
  return cases;
}
