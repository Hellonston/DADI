import { isDeepStrictEqual } from 'node:util';
import express from 'express';
import { listen } from '../catalog/http-listener.mjs';
import { buildRevision } from '../build/build.mjs';
import { compileOperation } from '../build/compiler.mjs';
import { handoffPacket } from '../build/handoff-build.mjs';
import { projectHtmlTable } from '../build/html-table.mjs';
import { capturedReadBodies, readPublic } from '../build/public-http.mjs';
import { documentDigest, evidenceSnapshot } from './evidence.mjs';

export async function verifyPublicTable({handoff,replay,action,archive,captureEntries,origin,name,inputName}) {
  const key = {portalRef:handoff.site,actionId:action.action_id,revision:action.revision};
  const failed = question => ({result:{key,decision:'insufficient_evidence',question}});
  let base;
  try { base = new URL(origin); } catch { return failed('Which operator-approved origin supplies the public GETs?'); }
  if (base.origin !== handoff.origin || base.protocol !== 'https:' || base.href !== base.origin + '/')
    return failed('Which operator-approved HTTPS origin matches the handoff?');
  if (typeof name !== 'string' || typeof inputName !== 'string' ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(name) || !/^[a-z][a-z0-9_]{0,63}$/.test(inputName) ||
      ['constructor','prototype'].includes(inputName)) return failed('Which reviewed tool and input names describe this action?');
  const packet = handoffPacket(handoff,replay,action,null,captureEntries);
  if (packet.question) return failed(packet.question);
  const step = packet.request.steps[0], binding = step?.pathInput;
  if (packet.effect !== 'read' || packet.request.session !== 'public_get' || !step.htmlTable ||
      binding?.observed.length !== 2 || Object.keys(packet.request.input).length !== 1)
    return failed('Which two observed sibling values define this standalone public HTML GET?');
  delete packet.request.input[binding.input];
  packet.request.input[inputName] = 'string';
  binding.input = inputName;
  try { compileOperation(packet.request); }
  catch { return failed('Which valid read-only binding defines the two public requests?'); }

  const archived = [];
  for (const value of binding.observed) {
    const url = new URL(step.path.replace('{route_value}',value),base);
    if (url.origin !== base.origin) return failed('Which captured path stays within the approved origin?');
    let expected;
    for (const body of capturedReadBodies(archive,url.href,'html')) {
      let table;
      try { table = projectHtmlTable(body,step.htmlTable); }
      catch { return failed('Which archived response has the same projected table schema?'); }
      if (expected && !isDeepStrictEqual(table.rows,expected.rows))
        return failed('Which unambiguous archived result defines each input?');
      expected = table;
    }
    if (!expected) return failed('Which archived successful GET matches each observed URL?');
    archived.push({value,url,expected});
  }
  if (isDeepStrictEqual(archived[0].expected.rows,archived[1].expected.rows))
    return failed('Which archived result distinguishes the two inputs?');

  const live = [];
  for (const {value,url,expected} of archived) {
    let response, projected;
    try {
      response = await readPublic(url,'html');
      projected = projectHtmlTable(response.text,step.htmlTable);
    } catch (error) {
      return failed('Live public GET could not be verified: ' + error.message);
    }
    if (!isDeepStrictEqual(projected,expected))
      return failed('Which archived reference agrees with the live projected rows?');
    live.push({input:value,url:url.href,method:'GET',status:response.status,startedAt:response.startedAt,
      headers:response.headers,sha256:response.sha256,projection:projected,html:response.text});
  }
  const receipts = live.map(({html,...receipt}) => receipt);
  const baseline = archived.map(({value,url,expected}) => ({input:value,url:url.href,projection:expected}));
  packet.evidence.live = documentDigest(receipts);
  packet.evidence.archive = documentDigest(baseline);
  const snapshot = evidenceSnapshot(packet);
  const state = {responses:receipts.map(({url,sha256}) => ({url,sha256}))};
  const cases = archived.map(({value,expected}) => ({args:{[inputName]:value},expected:{rows:expected.rows},
    observation:{path:'/_dadi_reference_state',before:state,after:state}}));
  if (live.some(item => new URL(item.url).pathname === cases[0].observation.path))
    return failed('Which readback path does not collide with the captured results?');
  const result = await buildRevision(key,{
    loadMapping:() => packet,
    sourceSnapshot:() => snapshot,
    reviewEvidence:mapping => mapping.evidence.live === documentDigest(receipts) && mapping.evidence.archive === documentDigest(baseline) ?
      null : 'Which reviewed live and archived observations match this revision?',
    designer:mapping => ({decision:'candidate',name,description:mapping.intent,requestRef:mapping.requestRef,question:''}),
    loadReference:() => ({...key,cases,effect:'read',open:() => {
      const app = express();
      app.get(cases[0].observation.path,(_req,res) => res.json(state));
      for (const item of live) app.get(new URL(item.url).pathname,(_req,res) =>
        res.status(item.status).type('html').send(item.html));
      return listen(app);
    }})
  });
  return {result:{...result,key},receipt:{snapshot,live:receipts,archive:baseline}};
}
