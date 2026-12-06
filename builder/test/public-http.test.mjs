import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { listen } from '../src/catalog/http-listener.mjs';
import { createVerifiedCatalog } from '../src/catalog/catalog.mjs';
import { buildHandoff, handoffPacket } from '../src/build/handoff-build.mjs';
import { projectHtmlTable } from '../src/build/html-table.mjs';
import { readPublic } from '../src/build/public-http.mjs';
import { evidenceSnapshot } from '../src/verification/evidence.mjs';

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

test('paces repeated requests, stops on blocks and challenges, and does not follow redirects', async () => {
  for (const status of [403,429,200,302]) {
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
      await assert.rejects(second,status === 200 ? /challenge/ : new RegExp('HTTP ' + status));
      assert.ok(starts[1] - starts[0] >= 980);
      if (status !== 302) await assert.rejects(first,/stopped/);
      assert.equal(starts.length,2);
    } finally { await server.close(); }
  }
});
