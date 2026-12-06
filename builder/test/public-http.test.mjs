import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { listen } from '../src/catalog/http-listener.mjs';
import { createVerifiedCatalog } from '../src/catalog/catalog.mjs';
import { buildHandoff, handoffPacket } from '../src/build/handoff-build.mjs';
import { projectHtmlTable } from '../src/build/html-table.mjs';
import { readPublic } from '../src/build/public-http.mjs';
import { evidenceSnapshot } from '../src/verification/evidence.mjs';
import { verifyPublicTable } from '../src/verification/public-table-evidence.mjs';

const html = value => `<table><tr><th colspan="2">Report</th></tr>
  <tr><th>Item</th><th>Value</th></tr><tr><th>A</th><td>${value}</td></tr></table>`;
const origin = 'https://example.com';
const path = '/reports/r{route_value}.html';
const key = {portalRef:'example.com',actionId:'act_1',revision:1};
const url = year => origin + path.replace('{route_value}',year);
const action = {action_id:key.actionId,revision:key.revision,status:'complete',
  meaning:{name:'Read reports',effect:'read'},outcome_evidence:{response:{ref:'req.1',mime:'text/html'}},
  requests:[{ref:'req.1',har_index:0,method:'GET',url:origin + path,template:'replay.json#/operations/act_1/steps/0'}],
  bindings:[{target:'req.1.path.2',source:'caller',input:'route_value',type:'string'},
    {target:'req.*.header.Cookie',source:'portal_session'}]};
const handoff = {format:'dadi.handoff/1',origin,site:key.portalRef,connection:{cookies:['redacted']},actions:[action]};
const replay = {site:key.portalRef,operations:{act_1:{action_id:key.actionId,revision:key.revision,effect:'read',steps:[{
  har_index:0,method:'GET',status:200,url:url('2025'),path_template:path,
  fields:{'path.2':{location:'path',position:2,path_prefix:'r',path_suffix:'.html',sample:'2025',values:['2025','2026']}}
}]}}};
const capture = (year,value,headers=[]) => ({request:{url:url(year),method:'GET',headers,cookies:[]},
  response:{status:200,content:{mimeType:'text/html',text:html(value)}}});

test('projects a relevant table, including implied sections and column spans', () => {
  const fallback = '<table><caption>Balance</caption><tr><td colspan="2">Account</td><td>Total</td></tr>' +
    '<tr><td>cash</td><td>USD</td><td>15</td></tr></table>';
  assert.deepEqual(projectHtmlTable(html(10) + fallback,{task:'Balance'}),{
    columns:['Account','Account_2','Total'],rows:[{Account:'cash',Account_2:'USD',Total:'15'}]});
  assert.deepEqual(projectHtmlTable(html(10)).rows,[{Item:'A',Value:'10'}]);
  assert.throws(() => projectHtmlTable(html(10) + html(20)),/ambiguous/);
});

test('requires each sibling to be recorded without a Cookie or Authorization header', () => {
  for (const headers of [[{name:'Cookie'}],[{name:'Authorization'}]]) {
    const packet = handoffPacket(handoff,replay,action,null,[capture('2025',10),capture('2026',20,headers)]);
    assert.match(packet.question,/without cookies/);
  }
  const modified = capture('2026',20);
  modified.response.content.text = html(20).replace('Value','Sum');
  assert.match(handoffPacket(handoff,replay,action,null,[capture('2025',10),modified]).question,/consistent schema/);
});

test('pins fresh public receipts and publishes only when both match independent archived tables', async t => {
  const oldFetch = globalThis.fetch;
  const sent = [];
  let mismatch = false;
  t.mock.method(globalThis,'fetch',(target,init) => {
    const request = new URL(target?.url ?? target);
    if (request.origin !== origin) return oldFetch(target,init);
    sent.push([request.href,init.method,init.credentials,init.redirect]);
    const value = request.href === url('2025') ? mismatch ? 11 : 10 : 20;
    return Promise.resolve(new Response(html(value),{headers:{
      'content-type':'text/html','etag':'v1','set-cookie':'unused=test'}}));
  });
  const archive = [capture('2025',10),capture('2026',20,[{name:'Cookie'}])];
  const captureEntries = [archive[0],capture('2026',20)];
  const run = (override = {}) => verifyPublicTable({handoff,replay,action,archive,captureEntries,
    origin,name:'annual_reports',inputName:'year',...override});
  assert.match((await run({origin:'https://other.example'})).result.question,/approved HTTPS/);
  assert.match((await run({archive:[archive[0]]})).result.question,/archived successful GET/);
  assert.deepEqual(sent,[]);
  const {result,receipt} = await run();
  assert.equal(result.decision,'verified',JSON.stringify(result));
  assert.deepEqual(result.checks.map(({surface}) => surface),['http','mcp','http','mcp']);
  assert.equal(receipt.snapshot.mappingDigest,result.evidence.mappingDigest);
  assert.equal(receipt.snapshot.actionId,action.action_id);
  assert.deepEqual(receipt.live.map(({headers}) => headers),[
    {'content-type':'text/html',etag:'v1'},{'content-type':'text/html',etag:'v1'}]);
  assert.ok(receipt.live.every(item => /^\d{4}-\d{2}-\d{2}T/.test(item.startedAt) && /^[0-9a-f]{64}$/.test(item.sha256)));
  assert.deepEqual(receipt.live.map(({projection}) => projection),receipt.archive.map(({projection}) => projection));
  assert.deepEqual(result.entry.operation.inputSchema.parse({year:'2026'}),{year:'2026'});
  assert.equal(result.entry.operation.inputSchema.safeParse({year:'2027'}).success,false);
  assert.deepEqual(sent,[[url('2025'),'GET','omit','manual'],[url('2026'),'GET','omit','manual']]);
  const renamed = await run({name:undefined,inputName:undefined,nameMode:'rules',previousReceipt:receipt});
  assert.equal(renamed.result.decision,'verified',JSON.stringify(renamed.result));
  assert.equal(renamed.result.draft.name,'read_r');
  assert.deepEqual(renamed.result.entry.operation.inputSchema.parse({year:'2026'}),{year:'2026'});
  assert.equal(renamed.result.naming.parameter.source,'fallback');
  assert.equal(sent.length,2);
  const tampered = structuredClone(receipt);
  tampered.live[0].sha256 = 'a'.repeat(64);
  assert.match((await run({previousReceipt:tampered})).result.question,/trusted observation receipt/);
  assert.equal(sent.length,2);
  mismatch = true;
  const refused = await run();
  assert.match(refused.result.question,/agrees with the live projected rows/);
  assert.equal(refused.receipt,undefined);
  assert.equal(sent.length,3);
});

test('verifies and exposes two observed public HTML reads through HTTP and MCP', async () => {
  const captureEntries = [capture('2025',10),capture('2026',20)];
  const packet = handoffPacket(handoff,replay,action,null,captureEntries);
  assert.equal(packet.request.session,'public_get');
  const snapshot = evidenceSnapshot(packet);
  const state = {stable:true}, seen = [];
  const cases = [['2025','10'],['2026','20']].map(([route_value,Value]) => ({
    args:{route_value},expected:{rows:[{Item:'A',Value}]},observation:{path:'/state',before:state,after:state}
  }));
  const open = () => {
    const app = express();
    app.get('/state',(_req,res) => res.json(state));
    for (const [year,value] of [['2025',10],['2026',20]]) app.get('/reports/r' + year + '.html',(req,res) => {
      seen.push([req.method,year,req.headers.cookie,req.headers.authorization]);
      res.cookie('ignored','state').send(html(value));
    });
    return listen(app);
  };
  const results = await buildHandoff(handoff,replay,{captureEntries,sourceSnapshot:() => snapshot,reviewEvidence:() => null,
    designer:mapping => ({decision:'candidate',name:'read_reports',description:mapping.intent,requestRef:mapping.requestRef,question:''}),
    loadReference:() => ({...key,effect:'read',cases,open})});
  assert.equal(results[0].decision,'verified',JSON.stringify(results[0]));
  assert.deepEqual(results[0].checks.map(({surface}) => surface),['http','mcp','http','mcp']);
  assert.deepEqual(seen,[['GET','2025',undefined,undefined],['GET','2025',undefined,undefined],
    ['GET','2026',undefined,undefined],['GET','2026',undefined,undefined]]);
  const upstream = await open();
  try {
    const catalog = await createVerifiedCatalog(upstream.url,results);
    try {
      const call = route_value => fetch(catalog.url + '/api/read_reports',{method:'POST',
        headers:{'content-type':'application/json'},body:JSON.stringify({route_value})});
      assert.deepEqual(await (await call('2025')).json(),cases[0].expected);
      assert.equal((await call('2027')).status,400);
    } finally { await catalog.close(); }
  } finally { await upstream.close(); }
});

test('verifies two exact public query URLs and exposes only the observed caller input', async t => {
  const queryUrl = value => origin + '/reports?' + new URLSearchParams({mode:'summary',q:value});
  const cases = ['first','second & last'];
  const queryAction = {...action,requests:[{...action.requests[0],url:origin+'/reports',query:['mode','q']}],bindings:[
    {target:'req.1.query.q',source:'caller',input:'q',type:'string'},
    {target:'req.1.query.mode',source:'fixed_rule'},action.bindings[1]]};
  const queryReplay = structuredClone(replay);
  Object.assign(queryReplay.operations.act_1.steps[0],{url:queryUrl(cases[0]),path_template:'/reports',fields:{
    'query.q':{location:'query',field:'q',sample:cases[0],values:cases},
    'query.mode':{location:'query',field:'mode',kind:'constant',sample:'summary',values:['summary']}
  }});
  const entry = (i,value,headers) => {
    const item = capture('2025',value,headers);
    item.request.url = queryUrl(cases[i]);
    return item;
  };
  const entries = [entry(0,10),entry(1,20)];
  const previousFetch = globalThis.fetch, called = [];
  t.mock.method(globalThis,'fetch',(url,init) => {
    if (new URL(url?.url ?? url).origin !== origin) return previousFetch(url,init);
    called.push(String(url));
    const body = entries.find(item => item.request.url === String(url))?.response.content.text;
    return Promise.resolve(new Response(body,{status:body ? 200 : 404,headers:{'content-type':'text/html'}}));
  });
  const run = override => verifyPublicTable({handoff,replay:queryReplay,action:queryAction,archive:entries,captureEntries:entries,
    origin,name:'read_reports',inputName:'term',...override});
  assert.match((await run({captureEntries:[entries[0],entry(1,20,[{name:'Cookie'}])]})).result.question,
    /second captured public GET query value/);
  assert.match((await run({archive:[entries[0],entry(1,10)]})).result.question,/distinguishes the two inputs/);
  assert.deepEqual(called,[]);
  const {result} = await run();
  assert.equal(result.decision,'verified',JSON.stringify(result));
  assert.deepEqual(result.checks.map(({surface}) => surface),['http','mcp','http','mcp']);
  assert.deepEqual(result.entry.operation.inputSchema.parse({term:cases[1]}),{term:cases[1]});
  assert.equal(result.entry.operation.inputSchema.safeParse({term:'unobserved'}).success,false);
  assert.deepEqual(called,cases.map(queryUrl));
});

test('probes observed query URLs once without forwarding state and pins the matching archive anchor', async t => {
  const queryUrl = value => origin + '/reports?' + new URLSearchParams({q:value});
  const queryAction = {...action,requests:[{...action.requests[0],url:origin+'/reports',query:['q']}],bindings:[
    {target:'req.1.query.q',source:'caller',input:'q',type:'string'},action.bindings[1]]};
  const queryReplay = structuredClone(replay);
  Object.assign(queryReplay.operations.act_1.steps[0],{url:queryUrl('2025'),path_template:'/reports',fields:{
    'query.q':{location:'query',field:'q',sample:'2025',values:['2025','2026']}
  }});
  const archive = ['2025','2026'].map((year,i) => {
    const entry = capture(year,10+i,[{name:'Cookie',value:'session=archive'}]);
    entry.request.url = queryUrl(year);
    return entry;
  });
  const sent = [], previousFetch = globalThis.fetch;
  t.mock.method(globalThis,'fetch',(url,init) => {
    if (new URL(url?.url ?? url).origin !== origin) return previousFetch(url,init);
    sent.push([String(url),init,Date.now()]);
    const body = String(url) === queryUrl('2025') ? html(30) : archive[1].response.content.text;
    return Promise.resolve(new Response(body,{headers:{'content-type':'text/html','set-cookie':'ignore=1'}}));
  });
  const run = (override = {}) => verifyPublicTable({handoff,replay:queryReplay,action:queryAction,archive,captureEntries:archive,
    origin,name:'read_reports',inputName:'year',probePublic:true,...override});
  assert.match((await run({probePublic:false})).result.question,/supported runtime session/);
  assert.match((await run({archive:[archive[0]]})).result.question,/second captured public GET/);
  const inconsistent = structuredClone(archive);
  inconsistent[1].response.content.text = html('unknown');
  assert.match((await run({archive:inconsistent})).result.question,/archived results share the same column types/);
  assert.match((await run({action:{...queryAction,meaning:{...queryAction.meaning,changes_data:true}}})).result.question,/without data changes/);
  assert.equal(sent.length,0);
  const {result,receipt} = await run();
  assert.equal(result.decision,'verified',JSON.stringify(result));
  assert.deepEqual(result.checks.map(({surface}) => surface),['http','mcp','http','mcp']);
  assert.deepEqual(result.probes.map(({outcome}) => outcome),['content_mismatch','matched_archive']);
  assert.deepEqual(receipt.snapshot.archiveAnchor,{input:'2026',url:queryUrl('2026')});
  assert.deepEqual(result.archiveAnchor,receipt.snapshot.archiveAnchor);
  assert.deepEqual(receipt.live.map(({url,probe}) => [url,probe]),[[queryUrl('2025'),true],[queryUrl('2026'),true]]);
  assert.deepEqual(sent.map(([url,{method,credentials,redirect,headers}]) => [url,method,credentials,redirect,headers]),
    ['2025','2026'].map(year => [queryUrl(year),'GET','omit','manual',{accept:'text/html'}]));
  assert.ok(sent[1][2] - sent[0][2] >= 980);
  assert.equal((await run({previousReceipt:receipt})).result.decision,'verified');
  const tampered = structuredClone(receipt);
  tampered.snapshot.archiveAnchor = {input:'2025',url:queryUrl('2025')};
  assert.match((await run({previousReceipt:tampered})).result.question,/trusted observation receipt/);
  assert.equal(sent.length,2);
});

test('probe holds publication on blocks, challenge, schema or type mismatch, no anchor or identical live content', async t => {
  const cases = [
    {status:401,body:'Login required',question:/HTTP 401/,stopped:true},
    {status:403,body:'Forbidden',question:/HTTP 403/,stopped:true},
    {status:429,body:'Too many requests',question:/HTTP 429/,stopped:true},
    {status:200,body:'<h1>Verify you are human</h1>',question:/challenge/,stopped:true},
    {status:200,body:html(10).replace('Value','Other'),question:/output schema/,outcome:'schema_mismatch'},
    {status:200,body:html('unknown'),question:/archived column types/,outcome:'type_mismatch'},
    {status:200,body:html(11),secondBody:html(21),question:/matches its archived reference exactly/,outcome:'content_mismatch'},
    {status:200,body:html(20),question:/distinct content across inputs/,outcome:'content_mismatch'}
  ];
  const oldFetch = globalThis.fetch, sent = [];
  let current;
  t.mock.method(globalThis,'fetch',(url,init) => {
    if (new URL(url?.url ?? url).origin !== current.origin) return oldFetch(url,init);
    sent.push(String(url));
    const body = String(url) === current.second ? current.secondBody ?? html(20) : current.body;
    return Promise.resolve(new Response(body,{status:current.status,headers:{'content-type':'text/html'}}));
  });
  for (const [i,example] of cases.entries()) {
    current = {...example,origin:'https://probe-' + i + '.example'};
    const at = value => value.replace(origin,current.origin);
    current.second = at(url('2026'));
    const mapped = {...action,requests:[{...action.requests[0],url:at(action.requests[0].url)}]};
    const recipe = structuredClone(replay);
    recipe.operations.act_1.steps[0].url = at(url('2025'));
    const archive = [capture('2025',10,[{name:'Cookie'}]),capture('2026',20,[{name:'Cookie'}])];
    for (const item of archive) item.request.url = at(item.request.url);
    const before = sent.length;
    const {result,receipt} = await verifyPublicTable({handoff:{...handoff,origin:current.origin},replay:recipe,action:mapped,
      archive,captureEntries:archive,origin:current.origin,probePublic:true});
    assert.match(result.question,example.question);
    assert.equal(receipt,undefined);
    assert.equal(result.probes[0].outcome,example.outcome ?? 'request_failed');
    if (example.stopped) await assert.rejects(readPublic(new URL(at(url('2026'))),'html'),/stopped/);
    assert.deepEqual(sent.slice(before),[at(url('2025')),...(example.stopped ? [] : [current.second])]);
  }
});

test('paces repeated requests, stops on blocks and challenges, and does not follow redirects', async () => {
  for (const status of [403,429,200,503,302]) {
    const app = express(), starts = [];
    app.get('/first',(_req,res) => {
      starts.push(Date.now());
      res.send(html(10));
    });
    app.get('/second',(_req,res) => {
      starts.push(Date.now());
      if (status === 302) return res.redirect('/first');
      res.status(status).send('<h1>Verify you are human</h1>');
    });
    const server = await listen(app);
    try {
      const first = () => readPublic(new URL('/first',server.url),'html');
      const second = readPublic.bind(null,new URL('/second',server.url),'html');
      await first();
      await assert.rejects(second,[200,503].includes(status) ? /challenge/ : new RegExp('HTTP ' + status));
      assert.ok(starts[1] - starts[0] >= 980);
      if (status !== 302) await assert.rejects(first,/stopped/);
      assert.equal(starts.length,2);
    } finally { await server.close(); }
  }
});
