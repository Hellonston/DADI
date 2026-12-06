import { isDeepStrictEqual } from 'node:util';
import { buildCatalogRevisions } from '../../src/build/catalog-build.mjs';
import { evidenceSnapshot } from '../../src/verification/evidence.mjs';
import { reviewApplicationEvidence } from './fixture-evidence.mjs';
import { fixture } from './mapping.mjs';
import { createPortal, ids } from './portal.mjs';

function packet(scenario) {
  const mapped = fixture(scenario);
  const read = scenario === 'read';
  const fields = read ? {state_label:'string'} : {accepted:'boolean'};
  const payload = {case_no:{input:'applicationId'}};
  if (!read) payload.command = {literal:mapped.request.constants.command};
  const step = {id:mapped.requestRef,method:mapped.request.method,path:mapped.request.path,
    [read ? 'query' : 'body']:payload,outputs:{case_no:'string',...fields}};
  return {...mapped, request:{version:1,input:{applicationId:'string'},steps:[step],output:{
    applicationId:{type:'string',from:{previous:[step.id,'case_no']}},
    [read ? 'status' : 'accepted']:{type:read ? 'string' : 'boolean',from:{previous:[step.id,Object.keys(fields)[0]]}}
  }}};
}

// The browser exercises controls by their visible labels. Only the verifier sees the reference state.
async function applicationReference(key,browser) {
  const read = key.actionId === 'act_17';
  const open = () => createPortal({reference:true,submittedId:read ? ids[0] : undefined});
  const portal = await open();
  const page = await browser.newPage();
  const cases = [];
  try {
    for (const applicationId of ids) {
      portal.reset();
      await page.goto(portal.url);
      const before = portal.snapshot();
      const row = page.locator('[data-case="' + applicationId + '"]');
      if (!read) {
        await Promise.all([page.waitForNavigation(), row.getByRole('button',{name:'Submit',exact:true}).click()]);
      }
      const status = await row.locator('strong').innerText();
      const after = portal.snapshot();
      const expectedState = before.map(record => read || record.id !== applicationId ? record :
        {...record,status:'submitted',submissions:record.submissions + 1});
      if (!isDeepStrictEqual(after,expectedState) || status !== expectedState.find(r=>r.id===applicationId).status)
        throw Error('Browser reference disagrees with application register');
      cases.push({args:{applicationId},expected:read ? {applicationId,status} : {applicationId,accepted:true},
        observation:{path:'/reference-state',before,after}});
    }
    return {...key,cases,effect:read ? 'read' : 'write',open};
  } finally {
    try { await page.close(); } finally { await portal.close(); }
  }
}

export function buildDemoCatalog(designer,browser) {
  const packets = ['submit','read'].map(packet);
  const keys = packets.map(({portalRef,actionId,revision}) => ({portalRef,actionId,revision}));
  const snapshots = packets.map(evidenceSnapshot);
  return buildCatalogRevisions(keys,{
    designer, reviewEvidence:reviewApplicationEvidence,
    loadMapping:key=>packets.find(m=>m.actionId===key.actionId),
    sourceSnapshot:key=>snapshots.find(s=>s.actionId===key.actionId),
    loadReference:key=>applicationReference(key,browser)
  });
}
