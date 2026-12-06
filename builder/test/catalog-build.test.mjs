import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalogRevisions } from '../src/build/catalog-build.mjs';

test('batch workers overlap, isolate dependency errors and join in requested order',async()=>{
  const keys=['one','two','three'].map(actionId=>({portalRef:'fixture',actionId,revision:1}));
  let unblock;
  const first=new Promise(resolve=>{unblock=resolve;});
  let active=0,peak=0;
  const owners={async loadMapping(key){
    active++;
    peak=Math.max(peak,active);
    try {
      if(key.actionId==='one') await first;
      if(key.actionId==='two') { unblock(); throw Error('source unavailable'); }
      return null;
    } finally {active--;}
  }};
  const results=await buildCatalogRevisions(keys,owners,{concurrency:2});
  assert.equal(peak,2);
  assert.deepEqual(results.map(r=>r.key),keys);
  assert.deepEqual(results.map(r=>r.decision),['insufficient_evidence','verification_incomplete','insufficient_evidence']);
  await assert.rejects(buildCatalogRevisions([keys[0],keys[0]],owners),/one revision/);
});

import express from 'express';
import { evidenceSnapshot } from '../src/verification/evidence.mjs';
import { listen } from '../src/catalog/http-listener.mjs';

const temperatures = {kiln:820, ambient:21};
const stationKeys = ['indoor','outdoor'].map(actionId => ({portalRef:'station',actionId,revision:1}));

function stationOwners() {
  const mappings = stationKeys.map(key => ({
    ...key, intent:'Read the sensor temperature', requestRef:'sensor-read', evidence:'Sensor readings matched the independent register',
    request:{version:1,input:{sensor:'string'},
      output:{celsius:{type:'number',from:{previous:['sample','value']}}},
      steps:[{id:'sample',method:'GET',path:'/sample',query:{probe:{input:'sensor'}},outputs:{value:'number'}}]}
  }));
  const documents = new Map(mappings.map(m => [m.actionId,evidenceSnapshot(m)]));
  async function open() {
    const app = express();
    app.get('/sample',(req,res) => res.json({value:temperatures[req.query.probe]}));
    app.get('/register',(_req,res) => res.json(temperatures));
    return listen(app);
  }
  const cases = Object.entries(temperatures).map(([sensor,celsius]) => ({args:{sensor},expected:{celsius},
    observation:{path:'/register',before:temperatures,after:temperatures}}));
  return {loadMapping:key=>mappings.find(m=>m.actionId===key.actionId),
    sourceSnapshot:key=>documents.get(key.actionId),reviewEvidence:()=>null,
    loadReference:key=>({...key,effect:'read',cases,open}),
    designer:m=>({decision:'candidate',name:'read_temperature',description:m.intent,requestRef:m.requestRef,question:''})};
}

test('completed sibling reviews survive a name collision and neither operation is exposed',async()=>{
  const results = await buildCatalogRevisions(stationKeys,stationOwners());
  for (const result of results) {
    assert.equal(result.decision,'invalid_proposal',JSON.stringify(result));
    assert.match(result.reason,/collides/);
    assert.equal(result.entry,undefined);
    assert.equal(result.checks.length,4);
    assert.match(result.evidence.referenceDigest,/^[a-f0-9]{64}$/);
  }
});

test('a changed pinned recipe, duplicate reference inputs and missing state reads stop before design',async()=>{
  for (const change of ['recipe','duplicate','observation']) {
    const owners = stationOwners();
    owners.designer = assert.fail;
    const key = stationKeys[0];
    if (change === 'recipe') owners.loadMapping(key).request.steps[0].path = '/elsewhere';
    else {
      const reference = owners.loadReference(key);
      if (change === 'duplicate') reference.cases = [reference.cases[0],reference.cases[0]];
      else delete reference.cases[0].observation;
      owners.loadReference = () => reference;
    }
    const [result] = await buildCatalogRevisions([key],owners);
    assert.equal(result.decision,'insufficient_evidence',JSON.stringify(result));
    assert.equal(result.entry,undefined);
  }
});

test('an ask never opens a sandbox and an acceptance sandbox cannot certify both surfaces',async t=>{
  const key = stationKeys[0], owners = stationOwners();
  const ref = owners.loadReference(key), sandbox = await ref.open();
  t.after(sandbox.close);
  let opens = 0;
  ref.open = () => {opens++; return {...sandbox,close:async()=>{}};};
  owners.loadReference = () => ref;
  const design = owners.designer;
  owners.designer = m => ({...design(m),decision:'ask_mapping',question:'Which register confirms the units?'});
  const [ask] = await buildCatalogRevisions([key],owners);
  assert.equal(ask.decision,'insufficient_evidence');
  assert.equal(ask.entry,undefined);
  assert.equal(opens,0);
  owners.designer = design;
  const [shared] = await buildCatalogRevisions([key],owners);
  assert.equal(shared.decision,'verification_incomplete');
  assert.match(shared.reason,/reused/);
  assert.equal(shared.entry,undefined);
});
