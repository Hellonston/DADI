import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { buildRevision } from '../src/build/build.mjs';
import { createCompiledCatalog } from '../src/catalog/catalog.mjs';
import { invokeCatalog } from '../src/catalog/catalog-client.mjs';
import { evidenceRegistry, evidenceSnapshot } from '../src/verification/evidence.mjs';
import { listen } from '../src/catalog/http-listener.mjs';

const key = Object.freeze({ portalRef: 'library-demo', actionId: 'place_branch_hold', revision: 7 });
const operationName = 'reserve_branch_copy';
const context = Object.freeze({ channel: 'compiled-reference-v7' });
const outcomeEvidence = 'A completed reference run held the copy found in the selected branch and left the same copy in the other branch available.';
const correlationEvidence = 'The reserve request used the item reference returned by the branch-scoped lookup, not a copy code or a neighboring branch item.';

function makeMapping() {
  return {
    portalRef: key.portalRef,
    actionId: key.actionId,
    revision: key.revision,
    intent: 'Find the branch-specific library item and place a hold on it for the patron.',
    requestRef: 'library-hold-v7',
    evidence: { outcome: outcomeEvidence, correlation: correlationEvidence },
    request: {
      version: 1,
      input: {
        branchCode: 'string',
        copyCode: 'string',
        patronCode: 'string',
        priority: 'number',
        sendNotice: 'boolean'
      },
      output: {
        requestedBranch: { type: 'string', from: { input: 'branchCode' } },
        reservationId: { type: 'string', from: { previous: ['reserve', 'reservationId'] } },
        itemTitle: { type: 'string', from: { previous: ['find', 'title'] } },
        position: { type: 'number', from: { previous: ['reserve', 'position'] } },
        noticeQueued: { type: 'boolean', from: { previous: ['reserve', 'noticeQueued'] } }
      },
      steps: [
        { id: 'find', method: 'GET', path: '/inventory/search',
          query: { at: { input: 'branchCode' }, copy: { input: 'copyCode' } },
          outputs: { itemRef: 'string', title: 'string' } },
        { id: 'reserve', method: 'POST', path: '/reservations',
          body: {
            volume: { previous: ['find', 'itemRef'] },
            reader: { input: 'patronCode' },
            pickup: { input: 'branchCode' },
            priority: { input: 'priority' },
            notice: { input: 'sendNotice' },
            channel: { context: 'channel' }
          },
          outputs: { reservationId: 'string', position: 'number', noticeQueued: 'boolean' } }
      ]
    }
  };
}

function makeReviewEvidence(revision = key.revision) {
  return evidenceRegistry([
    { portalRef: key.portalRef, actionId: key.actionId, revision, required: ['effect', 'correlation'], records: [
      [outcomeEvidence, { effect: 'selected branch item held' }],
      [correlationEvidence, { correlation: 'lookup item reference' }],
      ['The service returned an acknowledgement containing a reservation identifier.', { delivery: 'acknowledged' }]
    ] }
  ]);
}

function initialItems() {
  return {
    'itm-central-142': { branch: 'central', copy: 'BK-142', title: 'The Branch Mystery', status: 'available' },
    'itm-east-142': { branch: 'east', copy: 'BK-142', title: 'The Branch Mystery', status: 'available' },
    'itm-east-143': { branch: 'east', copy: 'BK-143', title: 'A Catalog of Islands', status: 'available' }
  };
}

function initialAudit() {
  return { items: initialItems(), reservations: {} };
}

function itemRefFor(branch, copy) {
  return Object.entries(initialItems()).find(([, item]) => item.branch === branch && item.copy === copy)?.[0];
}

function auditAfter(args, itemRef = itemRefFor(args.branchCode, args.copyCode)) {
  const audit = initialAudit();
  audit.items[itemRef].status = 'held';
  audit.reservations['rsv-1'] = {
    item: itemRef,
    patron: args.patronCode,
    branch: args.branchCode,
    priority: args.priority,
    notice: args.sendNotice,
    channel: context.channel,
    state: 'placed'
  };
  return audit;
}

function makeCase(args, title) {
  return {
    args,
    expected: {
      requestedBranch: args.branchCode,
      reservationId: 'rsv-1',
      itemTitle: title,
      position: 1,
      noticeQueued: args.sendNotice
    },
    observation: { path: '/audit', before: initialAudit(), after: auditAfter(args) }
  };
}

function normalizedBody(raw) {
  const body = { ...raw };
  if (typeof body.priority === 'string' && body.priority.trim() !== '') body.priority = Number(body.priority);
  if (body.notice === 'true') body.notice = true;
  if (body.notice === 'false') body.notice = false;
  return body;
}

async function openLibrarySandbox() {
  const state = { items: initialItems(), reservations: {}, nextReservation: 1 };
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.get('/inventory/search', (req, res) => {
    const found = Object.entries(state.items).find(([, item]) => item.branch === req.query.at && item.copy === req.query.copy);
    if (!found) return res.status(404).json({ error: 'item_not_found' });
    const [itemRef, item] = found;
    res.json({ itemRef, title: item.title });
  });
  app.post('/reservations', (req, res) => {
    const body = normalizedBody(req.body);
    const item = state.items[body.volume];
    if (!item || typeof body.reader !== 'string' || !body.reader ||
        typeof body.pickup !== 'string' || !body.pickup ||
        typeof body.priority !== 'number' || !Number.isFinite(body.priority) ||
        typeof body.notice !== 'boolean' || body.channel !== context.channel) {
      return res.status(400).json({ error: 'invalid_reservation' });
    }
    if (item.status !== 'available') return res.status(409).json({ error: 'already_held' });
    item.status = 'held';
    const reservationId = 'rsv-' + state.nextReservation++;
    state.reservations[reservationId] = {
      item: body.volume,
      patron: body.reader,
      branch: body.pickup,
      priority: body.priority,
      notice: body.notice,
      channel: body.channel,
      state: 'placed'
    };
    res.json({ reservationId, position: Object.keys(state.reservations).length, noticeQueued: body.notice });
  });
  app.get('/audit', (_req, res) => res.json({ items: state.items, reservations: state.reservations }));
  return { ...await listen(app), context };
}

function makeReference() {
  return {
    ...key,
    effect:'write',
    cases: [
      makeCase({ branchCode: 'central', copyCode: 'BK-142', patronCode: 'reader-nine', priority: 2, sendNotice: true }, 'The Branch Mystery'),
      makeCase({ branchCode: 'east', copyCode: 'BK-143', patronCode: 'reader-four', priority: 5, sendNotice: false }, 'A Catalog of Islands')
    ],
    open: openLibrarySandbox
  };
}

function designer(mapping) {
  return { decision: 'candidate', name: operationName, description: mapping.intent, requestRef: mapping.requestRef, question: '' };
}

function harness({ mapping = makeMapping(), reference = makeReference(), reviewEvidence = makeReviewEvidence(), snapshot, loadReference } = {}) {
  const pinnedSnapshot = snapshot ?? evidenceSnapshot(mapping);
  const calls = { snapshotInputs: [] };
  return { reference, mapping, calls, dependencies: {
    loadMapping: async requestedKey => {
      assert.deepEqual(requestedKey, key);
      return structuredClone(mapping);
    },
    designer,
    sourceSnapshot: async received => {
      calls.snapshotInputs.push(received);
      return pinnedSnapshot;
    },
    reviewEvidence,
    loadReference: loadReference ?? (async requestedKey => {
      assert.deepEqual(requestedKey, key);
      return reference;
    })
  } };
}

async function runBuild(options) {
  return buildRevision(key, harness(options).dependencies);
}

async function closePair(catalog, sandbox) {
  let failure;
  try { await catalog.close(); } catch (error) { failure ??= error; }
  try { await sandbox.close(); } catch (error) { failure ??= error; }
  if (failure) throw failure;
}

async function exercisePublicCatalog(entry, reference) {
  for (const [surface, referenceCase] of [['http', reference.cases[0]], ['mcp', reference.cases[1]]]) {
    const sandbox = await reference.open();
    const catalog = await createCompiledCatalog(sandbox.url, [entry], {context:sandbox.context});
    try {
      if (surface === 'http') {
        const spec = await (await fetch(catalog.url + '/openapi.json')).json();
        const operation = spec.paths['/api/' + operationName]?.post;
        assert.ok(operation, 'OpenAPI operation is published');
        const inputSchema = operation.requestBody.content['application/json'].schema;
        assert.deepEqual(Object.keys(inputSchema.properties).sort(), ['branchCode', 'copyCode', 'patronCode', 'priority', 'sendNotice'].sort());
        assert.equal(inputSchema.properties.priority.type, 'number');
        assert.equal(inputSchema.properties.sendNotice.type, 'boolean');
        assert.equal(inputSchema.properties.applicationId, undefined);
        const outputSchema = operation.responses[200].content['application/json'].schema;
        assert.deepEqual(Object.keys(outputSchema.properties).sort(), ['itemTitle', 'noticeQueued', 'position', 'requestedBranch', 'reservationId'].sort());
        const invalid = await fetch(catalog.url + '/api/' + operationName, { method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...referenceCase.args, priority: 'high' }) });
        assert.equal(invalid.status, 400);
      }
      assert.deepEqual(await invokeCatalog(catalog, operationName, referenceCase.args, surface), referenceCase.expected);
      const audit = await (await fetch(sandbox.url + referenceCase.observation.path)).json();
      assert.deepEqual(audit, referenceCase.observation.after);
    } finally {
      await closePair(catalog, sandbox);
    }
  }
}

test('buildRevision verifies a two-step compiled hold and publishes it with arbitrary HTTP and MCP parameters', async () => {
  const { dependencies, reference, calls } = harness();
  const report = await buildRevision(key, dependencies);
  assert.equal(report.decision, 'verified', JSON.stringify(report));
  assert.deepEqual(calls.snapshotInputs[0], key);
  assert.ok(report.entry, 'verified report exposes the publishable entry');
  assert.equal(report.checks.length, 4);
  assert.deepEqual(report.checks.map(check => check.case + '/' + check.surface).sort(), ['0/http', '0/mcp', '1/http', '1/mcp']);
  assert.ok(report.checks.every(check => check.decision === 'verified'));
  await exercisePublicCatalog(report.entry, reference);
});

test('a false-positive acknowledgement that holds the neighboring branch item is a binding mismatch', async () => {
  const mapping = makeMapping();
  mapping.request.steps[1].body.volume = { literal: 'itm-east-142' };
  const report = await runBuild({ mapping });
  assert.equal(report.decision, 'binding_mismatch');
  assert.equal(report.entry, undefined);
  assert.match(report.reason ?? '', /Observed effect differs/);
  assert.ok(report.checks.some(check => check.decision === 'binding_mismatch'));
});

test('a missing independent reference is insufficient evidence', async () => {
  const report = await runBuild({ loadReference: async () => null });
  assert.equal(report.decision, 'insufficient_evidence');
  assert.equal(report.entry, undefined);
  assert.match(report.question, /independent reference/);
});

test('mapped, reference and evidence revisions cannot be substituted across revisions', async () => {
  const wrongMapping = makeMapping();
  wrongMapping.revision = 8;
  const mapped = await runBuild({ mapping: wrongMapping });
  assert.equal(mapped.decision, 'insufficient_evidence');
  assert.match(mapped.question, /exact mapped revision/);

  const wrongReference = { ...makeReference(), revision: 8 };
  const referenced = await runBuild({ reference: wrongReference });
  assert.equal(referenced.decision, 'insufficient_evidence');
  assert.match(referenced.question, /exact revision/);

  const evidenced = await runBuild({ reviewEvidence: makeReviewEvidence(8) });
  assert.equal(evidenced.decision, 'insufficient_evidence');
  assert.match(evidenced.question, /evidence profile/);
});

test('unsupported or internally inconsistent recipes fail closed before publication', async t => {
  const mutations = [
    ['an unsupported method', mapping => { mapping.request.steps[0].method = 'DELETE'; }],
    ['a non-static path', mapping => { mapping.request.steps[0].path = '/inventory/{branch}/search'; }],
    ['a missing prior output', mapping => { mapping.request.steps[1].body.volume = { previous: ['find', 'missing'] }; }],
    ['an unknown output source', mapping => { mapping.request.output.reservationId.from = { previous: ['missing', 'reservationId'] }; }],
    ['a non-primitive literal', mapping => { mapping.request.steps[1].body.volume = { literal: { item: 'itm-east-142' } }; }]
  ];
  for (const [name, mutate] of mutations) {
    await t.test(name, async () => {
      const mapping = makeMapping();
      mutate(mapping);
      const report = await runBuild({ mapping });
      assert.equal(report.decision, 'insufficient_evidence');
      assert.equal(report.entry, undefined);
      assert.match(report.question, /supported binding/);
    });
  }
});

test('a write reference without readback cannot certify an acknowledgement', async () => {
  const reference = makeReference();
  for (const referenceCase of reference.cases) delete referenceCase.observation;
  const report = await runBuild({ reference });
  assert.equal(report.decision, 'insufficient_evidence');
  assert.equal(report.entry, undefined);
  assert.match(report.question, /readback/);
});

test('trusted evidence cannot be replaced after the source snapshot', async () => {
  const original = makeMapping();
  const snapshot = evidenceSnapshot(original);
  const mapping = makeMapping();
  mapping.evidence.outcome += ' Tampered after ingestion.';
  const report = await runBuild({ mapping, snapshot });
  assert.equal(report.decision, 'insufficient_evidence');
  assert.equal(report.entry, undefined);
  assert.match(report.question, /original request|complete source evidence set/);
});

test('HTTP and MCP report an uncertain write once per invocation with retry disabled', async t => {
  const {compileOperation} = await import('../src/build/compiler.mjs');
  const {Client} = await import('@modelcontextprotocol/sdk/client/index.js');
  const {StreamableHTTPClientTransport} = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const app = express();
  let writes = 0;
  app.post('/commit', (req,res) => {writes++; res.destroy();});
  const portal = await listen(app);
  t.after(portal.close);
  const operation = compileOperation({version:1,input:{id:'string'},output:{},steps:[
    {id:'commit',method:'POST',path:'/commit',body:{id:{input:'id'}},outputs:{}}
  ]});
  const entries = [{mapping:key,draft:{name:'place_hold',description:'Place a hold'},operation}];
  const catalog = await createCompiledCatalog(portal.url,entries);
  t.after(catalog.close);
  entries.length = 0;
  const http = await fetch(catalog.url+'/api/place_hold',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:'a'})
  });
  assert.equal(http.status,502);
  assert.deepEqual(await http.json(),{error:'outcome_unknown',retryable:false});
  assert.equal(writes,1);
  const client = new Client({name:'hold-test',version:'1'});
  t.after(()=>client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp',catalog.url)));
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool=>tool.name),['place_hold']);
  const result = await client.callTool({name:'place_hold',arguments:{id:'b'}});
  assert.equal(result.isError,true);
  assert.deepEqual(JSON.parse(result.content[0].text),{error:'outcome_unknown',retryable:false});
  assert.equal(writes,2);
});
