import { isDeepStrictEqual } from 'node:util';
import express from 'express';
import { listen } from '../catalog/http-listener.mjs';
import { buildRevision } from '../build/build.mjs';
import { compileOperation } from '../build/compiler.mjs';
import { handoffPacket } from '../build/handoff-build.mjs';
import { pageHeadings, projectHtmlTable } from '../build/html-table.mjs';
import { capturedReadBodies, publicGetUrl, readPublic } from '../build/public-http.mjs';
import { documentDigest, evidenceSnapshot } from './evidence.mjs';
import { decideNames } from './names.mjs';

const textList = items => [...new Set(items.filter(x => typeof x === 'string' && x.trim()).map(x => x.slice(0,160)))].slice(0,16);
const escapeHtml = value => value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const tableFixture = ({columns,rows}) => '<table><thead><tr>' + columns.map(x => '<th>' + escapeHtml(x) + '</th>').join('') +
  '</tr></thead><tbody>' + rows.map(row => '<tr>' + columns.map(x => '<td>' + escapeHtml(row[x]) + '</td>').join('') + '</tr>').join('') + '</tbody></table>';

const cellType = value => /^(?:true|false)$/i.test(value) ? 'boolean' :
  /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) && Number.isFinite(Number(value)) ? 'number' : 'text';
function hasTableSchema(table, columns) {
  return isDeepStrictEqual(table?.columns,columns) && Array.isArray(table.rows) && table.rows.length > 0 &&
    table.rows.every(row => row && typeof row === 'object' && !Array.isArray(row) &&
      Object.keys(row).length === columns.length && columns.every(column => Object.hasOwn(row,column) && typeof row[column] === 'string'));
}
const rowValues = ({columns,rows}) => rows.map(row => JSON.stringify(columns.map(column => row[column]))).sort();
const columnTypes = ({columns,rows}) => columns.map(column => new Set(rows.map(row => row[column]).filter(Boolean).map(cellType)));

export async function verifyPublicTable({handoff,replay,action,archive,captureEntries,origin,name,inputName,
  nameMode = 'auto', task = '', previousReceipt, probePublic = false}) {
  const key = {portalRef:handoff.site,actionId:action.action_id,revision:action.revision};
  const probes = [];
  const probeReport = () => probes.length ? {probes} : {};
  const failed = question => ({result:{key,decision:'insufficient_evidence',question,...probeReport()}});
  let base;
  try { base = new URL(origin); } catch { return failed('Which operator-approved origin supplies the public GETs?'); }
  if (base.origin !== handoff.origin || base.protocol !== 'https:' || base.href !== base.origin + '/')
    return failed('Which operator-approved HTTPS origin matches the handoff?');
  if (action.meaning.changes_data === true) return failed('Which mapped action is a read without data changes?');
  const packet = handoffPacket(handoff,replay,action,null,captureEntries,{probeArchive:probePublic ? archive : undefined});
  if (packet.question) return failed(packet.question);
  const step = packet.request.steps[0], binding = step?.pathInput ?? step?.queryInput;
  if (packet.effect !== 'read' || packet.request.session !== 'public_get' || !step.htmlTable ||
      binding?.observed.length !== 2 || Object.keys(packet.request.input).length !== 1)
    return failed('Which two observed sibling values define this standalone public HTML GET?');
  try { compileOperation(packet.request); }
  catch { return failed('Which valid read-only binding defines the two public requests?'); }

  const archived = [];
  for (const value of binding.observed) {
    const url = publicGetUrl(step,base,value);
    if (url.origin !== base.origin || url.username || url.password || url.hash)
      return failed('Which captured path stays within the approved origin without credentials or fragments?');
    if (archived.some(item => item.url.href === url.href))
      return failed('Which two distinct observed URLs define the requests?');
    let expected, headings = [];
    for (const body of capturedReadBodies(archive,url.href,'html')) {
      let table;
      try { table = projectHtmlTable(body,step.htmlTable); }
      catch { return failed('Which archived response has the same projected table schema?'); }
      if (expected && !isDeepStrictEqual(table.rows,expected.rows))
        return failed('Which unambiguous archived result defines each input?');
      if (!expected) headings = pageHeadings(body);
      expected = table;
    }
    if (!expected) return failed('Which archived successful GET matches each observed URL?');
    archived.push({value,url,expected,headings});
  }
  if (isDeepStrictEqual(archived[0].expected.rows,archived[1].expected.rows))
    return failed('Which archived result distinguishes the two inputs?');

  const baseline = archived.map(({value,url,expected}) => ({input:value,url:url.href,projection:expected}));
  const columns = step.htmlTable.columns;
  const archivedTypes = probePublic ? columnTypes(archived[0].expected) : null;
  const matchesTypes = table => isDeepStrictEqual(columnTypes(table),archivedTypes);
  if (probePublic && !matchesTypes(archived[1].expected))
    return failed('Which archived results share the same column types?');
  const live = [];
  let mismatch;
  const priorAnchor = previousReceipt?.snapshot?.archiveAnchor;
  if (previousReceipt) {
    const s = previousReceipt.snapshot, receipts = previousReceipt.live;
    const pinned = evidenceSnapshot({...packet,evidence:{...packet.evidence,live:documentDigest(receipts ?? null),archive:documentDigest(baseline),
      ...(priorAnchor ? {archiveAnchor:documentDigest(priorAnchor)} : {}),
      ...(previousReceipt.naming ? {naming:documentDigest(previousReceipt.naming)} : {})}});
    if (s?.portalRef !== key.portalRef || s.actionId !== key.actionId || s.revision !== key.revision ||
        !isDeepStrictEqual(s.digests,pinned.digests) || !isDeepStrictEqual(previousReceipt.archive,baseline) ||
        !Array.isArray(receipts) || receipts.length !== archived.length || archived.some(({value,url,expected},i) => {
          const item = receipts[i];
          return item?.input !== value || item.url !== url.href || item.method !== 'GET' ||
            !Number.isInteger(item.status) || item.status < 200 || item.status >= 300 ||
            !Number.isFinite(Date.parse(item.startedAt)) || !/^[0-9a-f]{64}$/.test(item.sha256 ?? '') ||
            !hasTableSchema(item.projection,columns) ||
            (!(probePublic && priorAnchor) && !isDeepStrictEqual(item.projection,expected));
        })) return failed('Which trusted observation receipt matches this exact public revision and archive?');
    live.push(...receipts.map(item => ({...item,html:tableFixture(item.projection)})));
  } else for (const {value,url,expected} of archived) {
    let response, projected;
    const record = outcome => {
      if (probePublic) probes.push({url:url.href,outcome,...(response && {status:response.status,startedAt:response.startedAt})});
    };
    try {
      response = await readPublic(url,'html');
    } catch (error) {
      record('request_failed');
      return failed('Live public GET could not be verified: ' + error.message);
    }
    try { projected = projectHtmlTable(response.text,step.htmlTable); }
    catch (error) {
      record('schema_mismatch');
      const question = 'Live public GET could not be verified: ' + error.message;
      if (!probePublic) return failed(question);
      mismatch ??= question;
      continue;
    }
    const matchesArchive = isDeepStrictEqual(projected,expected);
    if (probePublic && !matchesTypes(projected)) {
      record('type_mismatch');
      mismatch ??= 'Which live result matches the archived column types?';
      continue;
    }
    if (!probePublic && !matchesArchive)
      return failed('Which archived reference agrees with the live projected rows?');
    record(matchesArchive ? 'matched_archive' : 'content_mismatch');
    live.push({input:value,url:url.href,method:'GET',status:response.status,startedAt:response.startedAt,
      headers:response.headers,sha256:response.sha256,projection:projected,html:response.text,
      ...(probePublic ? {probe:true} : {})});
  }
  if (mismatch) return failed(mismatch);
  let archiveAnchor;
  if (probePublic) {
    if (previousReceipt && live.some(item => !matchesTypes(item.projection)))
      return failed('Which live result matches the archived column types?');
    if (isDeepStrictEqual(rowValues(live[0].projection),rowValues(live[1].projection)))
      return failed('Which live results have distinct content across inputs?');
    const anchor = live.find((item,i) => isDeepStrictEqual(item.projection,archived[i].expected));
    if (!anchor) return failed('Which live result matches its archived reference exactly?');
    archiveAnchor = {input:anchor.input,url:anchor.url};
    if (priorAnchor && !isDeepStrictEqual(priorAnchor,archiveAnchor))
      return failed('Which trusted observation receipt pins the matching archived input?');
  }
  let naming;
  if (name === undefined && inputName === undefined) {
    const labels = Object.values(action.fields ?? {}).flatMap(group => Array.isArray(group) ? group.map(field => field?.label) : []);
    naming = await decideNames({
      task:task.slice(0,4000), action:packet.intent.slice(0,256), verb:action.meaning.verb || packet.effect,
      path:step.path, observed:binding.observed, labels:textList(labels),
      parameter_labels:textList((action.bindings ?? []).map(item => item.label)),
      headings:textList(archived.flatMap(item => item.headings)),
      columns:textList(step.htmlTable.columns)
    },nameMode);
    name = naming.tool.name;
    inputName = naming.parameter.name;
  }
  if (typeof name !== 'string' || typeof inputName !== 'string' ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(name) || !/^[a-z][a-z0-9_]{0,63}$/.test(inputName) ||
      ['constructor','prototype'].includes(inputName)) return failed('Which reviewed tool and input names describe this action?');
  delete packet.request.input[binding.input];
  packet.request.input[inputName] = 'string';
  if (step.queryInput) Object.values(step.query).find(source => source.input === binding.input).input = inputName;
  binding.input = inputName;
  const receipts = live.map(({html,...receipt}) => receipt);
  packet.evidence.live = documentDigest(receipts);
  packet.evidence.archive = documentDigest(baseline);
  if (archiveAnchor) packet.evidence.archiveAnchor = documentDigest(archiveAnchor);
  const names = naming && {tool:naming.tool,parameter:naming.parameter,model:naming.model ?? null};
  if (names) packet.evidence.naming = documentDigest(names);
  const snapshot = {...evidenceSnapshot(packet),...(archiveAnchor ? {archiveAnchor} : {})};
  const state = {responses:receipts.map(({url,sha256}) => ({url,sha256}))};
  const cases = archived.map(({value,expected},i) => ({args:{[inputName]:value},
    expected:{rows:archiveAnchor && value !== archiveAnchor.input ? live[i].projection.rows : expected.rows},
    observation:{path:'/_dadi_reference_state',before:state,after:state}}));
  if (live.some(item => new URL(item.url).pathname === cases[0].observation.path))
    return failed('Which readback path does not collide with the captured results?');
  const result = await buildRevision(key,{
    loadMapping:() => packet,
    sourceSnapshot:() => snapshot,
    reviewEvidence:mapping => mapping.evidence.live === documentDigest(receipts) && mapping.evidence.archive === documentDigest(baseline) &&
      (!archiveAnchor || mapping.evidence.archiveAnchor === documentDigest(archiveAnchor)) &&
      (!names || mapping.evidence.naming === documentDigest(names)) ?
      null : 'Which reviewed live and archived observations match this revision?',
    designer:mapping => ({decision:'candidate',name,description:mapping.intent,requestRef:mapping.requestRef,question:''}),
    loadReference:() => ({...key,cases,effect:'read',open:() => {
      const app = express();
      app.get(cases[0].observation.path,(_req,res) => res.json(state));
      const fixtures = new Map(live.map(item => [new URL(item.url).href,item]));
      app.use((req,res) => {
        const item = fixtures.get(new URL(req.originalUrl,base).href);
        if (req.method !== 'GET' || !item) return res.sendStatus(404);
        res.status(item.status).type('html').send(item.html);
      });
      return listen(app);
    }})
  });
  return {result:{...result,key,...probeReport(),...(archiveAnchor ? {archiveAnchor} : {}),...(naming ? {naming} : {})},
    receipt:{snapshot,live:receipts,archive:baseline,...(names ? {naming:names} : {})}};
}
