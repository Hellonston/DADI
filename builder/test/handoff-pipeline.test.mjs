import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildHandoff, handoffPacket } from '../src/build/handoff-build.mjs';
import { invokeCatalog } from '../src/catalog/catalog-client.mjs';
import { createVerifiedCatalog } from '../src/catalog/catalog.mjs';
import { listen } from '../src/catalog/http-listener.mjs';
import { evidenceSnapshot } from '../src/verification/evidence.mjs';

const register = {test:'Registered', east:'Open', west:'Closed'};
const read = async (dir, file) => JSON.parse(await readFile(join(dir,file),'utf8'));

function portal() {
  const app = express();
  app.get('/', (_req,res) => res.send(`<!doctype html><title>Directory</title>
    <form action="/search"><label for="q">Search</label><input id="q" name="q" value="test">
    <input name="_" value="1760000000000" type="hidden"><button>Search</button></form>
    <form method="post" action="/subscribe"><input name="address"><button>Subscribe</button></form>
    <a href="/listing?region=central">Listing</a>`));
  app.get('/search', (req,res) => {
    const valid = /^\d{13}$/.test(req.query._) && req.query._ !== '1760000000000';
    res.json({status:(valid || req.query.q === 'test') ? register[req.query.q] : 'Stale'});
  });
  app.get('/listing', (_req,res) => res.send('<a href="/detail?record_id=record-7821">Detail</a>'));
  app.get('/detail', (_req,res) => res.json({status:'Record'}));
  app.get('/register', (_req,res) => res.json(register));
  return listen(app);
}

test('portal URL becomes a handoff and only independently verified revisions reach API/MCP', {timeout:45000}, async t => {
  const upstream = await portal();
  t.after(upstream.close);
  const dir = await mkdtemp(join(tmpdir(),'dadi-builder-pipeline-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const cli = fileURLToPath(new URL('../../mapping/dadi',import.meta.url));
  await promisify(execFile)(cli,['map',upstream.url,'--max-pages=3','--decider','rules',
    '--actions','Search directory,Listing,Detail','--registry',join(dir,'registry.json'),'--out=' + dir]);
  const [handoff,replay,initial] = await Promise.all(['handoff.json','replay.json','builder-review.json'].map(file => read(dir,file)));
  const search = handoff.actions.find(action => action.meaning.name === 'Search directory');
  const detail = handoff.actions.find(action => action.meaning.name === 'Detail');
  const listing = handoff.actions.find(action => action.meaning.name === 'Listing');
  const form = handoff.actions.find(action => action.meaning.named_by === 'form');
  assert.ok(search && detail && listing && form, JSON.stringify(handoff.actions.map(action => action.meaning)));
  assert.match(initial.find(result => result.key.actionId === search.action_id).question,/reviewed response/);
  assert.equal(search.fields.inputs.length,1);
  const input = search.fields.inputs[0].input;
  assert.ok(search.fields.state.some(field => field.target.endsWith('query._') && field.generator === 'timestamp'));
  assert.equal(detail.fields.inputs.length,0);
  const link = detail.fields.state.find(field => field.response_path === 'html.link.record_id');
  assert.deepEqual(link?.from_action,{action_id:listing.action_id,revision:listing.revision});
  const keyMatches = key => key.actionId === search.action_id && key.revision === search.revision && key.portalRef === handoff.site;
  const projection = {status:'string'};
  const packet = handoffPacket(handoff,replay,search,projection);
  const snapshot = evidenceSnapshot(packet);
  const cases = [
    {args:{[input]:'east'},expected:{status:'Open'},observation:{path:'/register',before:register,after:register}},
    {args:{[input]:'west'},expected:{status:'Closed'},observation:{path:'/register',before:register,after:register}}
  ];
  const owners = {
    loadProjection:key => keyMatches(key) ? projection : null,
    sourceSnapshot:key => keyMatches(key) ? snapshot : null,
    reviewEvidence:() => null,
    loadReference:key => keyMatches(key) ? {...key,cases,effect:'read',open:portal} : null,
    designer:mapping => ({decision:'candidate',name:'search_directory',description:mapping.intent,
      requestRef:mapping.requestRef,question:''})
  };
  const results = await buildHandoff(handoff,replay,owners);
  const published = results.filter(result => result.decision === 'verified');
  assert.deepEqual(published.map(result => result.key.actionId),[search.action_id],JSON.stringify(results));
  assert.equal(published[0].checks.length,4);
  assert.match(results.find(result => result.key.actionId === detail.action_id).question,/how is it selected/);
  assert.match(results.find(result => result.key.actionId === form.action_id).question,/never submitted/);

  const invariant = cases.map(item => ({...item,expected:cases[0].expected}));
  const rejected = await buildHandoff(handoff,replay,{
    ...owners,
    loadReference:key => keyMatches(key) ? {...key,cases:invariant,effect:'read',
      open:() => assert.fail('Identical results must fail before replay')} : null
  });
  const held = rejected.find(result => result.key.actionId === search.action_id);
  assert.equal(held.decision,'insufficient_evidence');
  assert.ok(held.question.includes(input));
  assert.equal(held.entry,undefined);

  let opens = 0;
  const capped = await buildHandoff(handoff,replay,{
    ...owners,
    loadReference:key => keyMatches(key) ? {...key,cases,effect:'read',open:async () => {
      opens++;
      const limited = express();
      limited.get('/register', (_req,res) => res.json(register));
      limited.get('/search', (_req,res) => res.sendStatus(429));
      return listen(limited);
    }} : null
  });
  const blocked = capped.find(result => result.key.actionId === search.action_id);
  assert.equal(blocked.decision,'verification_incomplete');
  assert.equal(blocked.entry,undefined);
  assert.equal(opens,1);

  const forged = {...published[0].entry,draft:{...published[0].draft,name:'forged'}};
  const catalog = await createVerifiedCatalog(upstream.url,[...results,{decision:'verified',entry:forged}]);
  t.after(catalog.close);
  assert.deepEqual((await (await fetch(catalog.url + '/catalog')).json()).map(entry => [entry.actionId,entry.revision]),
    [[search.action_id,search.revision]]);
  const openapi = await (await fetch(catalog.url + '/openapi.json')).json();
  assert.deepEqual(Object.keys(openapi.paths),['/api/search_directory']);
  assert.deepEqual(Object.keys(openapi.paths['/api/search_directory'].post.requestBody.content['application/json'].schema.properties),[input]);
  assert.equal((await fetch(catalog.url + '/api/forged',{method:'POST'})).status,404);
  assert.deepEqual(await invokeCatalog(catalog,'search_directory',cases[0].args,'http'),cases[0].expected);
  const client = new Client({name:'handoff-pipeline',version:'1'});
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp',catalog.url)));
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name),['search_directory']);
    assert.deepEqual((await client.callTool({name:'search_directory',arguments:cases[1].args})).structuredContent,cases[1].expected);
  } finally { await client.close(); }
});

test('a sibling filename slot is verified only with two observed values', async () => {
  const origin = 'https://example.com';
  const key = {portalRef:'example.com',actionId:'act_1',revision:1};
  const path = '/reports/annual{route_value}.html', ref = 'req.1';
  const action = {action_id:key.actionId,revision:key.revision,status:'complete',
    meaning:{name:'Read annual reports',effect:'read'},outcome_evidence:{response:{ref}},
    requests:[{ref,har_index:0,method:'GET',url:origin + path,template:'replay.json#/operations/act_1/steps/0'}],
    bindings:[{target:ref + '.path.2',source:'caller',input:'route_value',type:'string'}]};
  const handoff = {format:'dadi.handoff/1',origin,site:key.portalRef,actions:[action]};
  const step = {har_index:0,method:'GET',status:200,url:origin + '/reports/annual2025.html',path_template:path,
    fields:{'path.2':{location:'path',position:2,path_prefix:'annual',path_suffix:'.html',sample:'2025',values:['2025','2026']}},
    response:{json_keys:['count']}};
  const replay = {site:key.portalRef,operations:{act_1:{action_id:key.actionId,revision:key.revision,effect:'read',steps:[step]}}};
  const projection = {count:'number'};
  const snapshot = evidenceSnapshot(handoffPacket(handoff,replay,action,projection));
  const state = {stable:true}, seen = [];
  const item = (value,count) => ({args:{route_value:value},expected:{count},observation:{path:'/state',before:state,after:state}});
  const owners = {
    loadProjection:() => projection, sourceSnapshot:() => snapshot, reviewEvidence:() => null,
    designer:packet => ({decision:'candidate',name:'annual_reports',description:packet.intent,requestRef:packet.requestRef,question:''})
  };
  const verify = cases => buildHandoff(handoff,replay,{...owners,loadReference:() => ({...key,cases,effect:'read',open:() => {
    const app = express();
    app.get('/state', (_req,res) => res.json(state));
    for (const [year,count] of [['2025',4],['2026',8]]) app.get('/reports/annual' + year + '.html', (req,res) => {
      seen.push(req.path);
      res.json({count});
    });
    return listen(app);
  }})});
  const [held] = await verify([item('2025',4),item('2027',9)]);
  assert.equal(held.decision,'insufficient_evidence');
  assert.deepEqual(seen,[]);
  const [verified] = await verify([item('2025',4),item('2026',8)]);
  assert.equal(verified.decision,'verified',JSON.stringify(verified));
  assert.deepEqual(seen,['/reports/annual2025.html','/reports/annual2025.html','/reports/annual2026.html','/reports/annual2026.html']);
  assert.equal(verified.entry.operation.inputSchema.safeParse({route_value:'../state'}).success,false);
});
