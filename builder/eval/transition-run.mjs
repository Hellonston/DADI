import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createCatalog } from '../src/catalog/catalog.mjs';
import { callCatalog } from '../fixtures/application/oracle.mjs';

async function execute(portal,mapping,{applicationId}) {
  const id=applicationId, base=portal.url;
  const [first, second] = mapping.request.steps;
  const localPath = (template, token, value) => {
    const path = template.replace('{'+token+'}',encodeURIComponent(value));
    if (!/^\/(jobs|stock)\/[a-zA-Z0-9-]+$/.test(path)) throw Error('Unsupported local adapter path');
    return path;
  };
  const intent=randomUUID();
  async function commit(path,body) {
    try {
      return await fetch(base+path,{method:'POST',headers:{'content-type':'application/json','x-intent':intent},body:JSON.stringify(body)});
    } catch(error) {
      const lookup=await fetch(base+'/receipts/'+intent);
      if(!lookup.ok) throw error;
      const receipt=await lookup.json();
      if(receipt.id!==id || (portal.family==='stock' ? receipt.reserved!==true : typeof receipt.job!=='string'))
        throw Error('Unverified write receipt');
      return Response.json(receipt);
    }
  }
  const strategy=mapping.request.strategy;
  if(portal.family==='exports') {
    const submitted=await commit(localPath(first.path,'id',id),first.body);
    const location=(await submitted.json()).job;
    if(strategy==='poll-to-ready') {
      let ready=false;
      for(let attempt=0;attempt<3 && !ready;attempt++) {
        const status=await fetch(base+localPath(second.path,'job',location));
        ready=(await status.json()).state===second.repeatUntil.state;
      }
      if(!ready)throw Error('Job outcome unknown');
      const file=await fetch(base+'/download/'+encodeURIComponent(id));
      if(!file.ok)throw Error('No report after ready');
      const result=await file.json();
      if(result.account!==id || result.report!=='generated')throw Error('Unexpected download');
    }
  } else {
    for(let attempt=0;attempt<2;attempt++){
      const read=await fetch(base+localPath(first.path,'id',id));
      const current=await read.json();
      const payload={stock:current.stock-1};
      if(strategy==='retry-current-version')payload.version=current.version;
      const response=await commit(localPath(second.path,'id',id),payload);
      if(response.status===409 && attempt===0)continue;
      if(!response.ok)throw Error('Reservation incomplete');
      break;
    }
  }
  return {applicationId,accepted:true};
}
export async function verifyTransition(portal,browser,entry) {
  const page=await browser.newPage(), catalog=await createCatalog(portal.url,[entry],(m,a)=>execute(portal,m,a));
  try {
    for(const id of ['00142','00143']){
      portal.reset();
      const before=portal.state();
      await page.goto(portal.url);
      await page.getByRole('button',{name:portal.button+' '+id,exact:true}).click();
      await page.waitForURL(portal.url+'/');
      const expected=portal.state();
      const target=expected[id];
      const effect=portal.family==='exports'?target.download && target.queued===1:target.stock===6 && target.reserved===1 && target.version===3;
      if(!effect || !isDeepStrictEqual(before[id==='00142'?'00143':'00142'],expected[id==='00142'?'00143':'00142']))return {decision:'insufficient_evidence'};
      for(const surface of ['http','mcp']){
        portal.reset();
        const result=await callCatalog(catalog,entry.draft.name,id,surface);
        if(!isDeepStrictEqual(result,{applicationId:id,accepted:true}) || !isDeepStrictEqual(expected,portal.state()))
          return {decision:'binding_mismatch',surface};
      }
    }
    return {decision:'verified'};
  }finally{await page.close();await catalog.close();}
}
