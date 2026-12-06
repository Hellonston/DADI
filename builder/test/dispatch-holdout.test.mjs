import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { buildRevision } from '../src/build/build.mjs';
import { evidenceRegistry, evidenceSnapshot } from '../src/verification/evidence.mjs';
import { launchBrowser } from '../fixtures/application/oracle.mjs';
import { listen } from '../src/catalog/http-listener.mjs';

const key = Object.freeze({ portalRef: 'courier-depot', actionId: 'dispatch_route', revision: 5 });
const context = Object.freeze({ depot: 'north-depot' });
const outcomeEvidence = 'Dispatching the selected route assigned its courier, created one receipt, and left the other ready route and already dispatched control unchanged.';
const correlationEvidence = 'The dispatch commitment used the ticket returned by opening the route, not a route or courier literal.';
const inputs = [
  { routeRef: 'RT-17', courierRef: 'courier-ada' },
  { routeRef: 'RT-18', courierRef: 'courier-ben' }
];

function makeMapping(instruction = 'dispatch') {
  return {
    ...key,
    intent: 'Dispatch the selected ready route to its courier from the trusted depot.',
    requestRef: 'dispatch-v5',
    evidence: { outcome: outcomeEvidence, correlation: correlationEvidence },
    request: {
      version: 1,
      input: { routeRef: 'string', courierRef: 'string' },
      output: {
        accepted: { type: 'boolean', from: { previous: ['commit', 'accepted'] } },
        receipt: { type: 'string', from: { previous: ['commit', 'receipt'] } },
        bay: { type: 'string', from: { previous: ['commit', 'bay'] } }
      },
      steps: [
        { id: 'open', method: 'POST', path: '/dispatch/open',
          body: { route: { input: 'routeRef' }, depot: { context: 'depot' } },
          outputs: { ticket: 'string' } },
        { id: 'commit', method: 'POST', path: '/dispatch/commit', encoding: 'json',
          body: {
            ticket: { previous: ['open', 'ticket'] },
            courier: { input: 'courierRef' },
            instruction: { literal: instruction },
            depot: { context: 'depot' }
          },
          outputs: { accepted: 'boolean', receipt: 'string', bay: 'string' } }
      ]
    }
  };
}

function initialState() {
  return {
    nextTicket: 1,
    tickets: {},
    routes: {
      'RT-17': { status: 'ready', courier: null },
      'RT-18': { status: 'ready', courier: null },
      'RT-19': { status: 'dispatched', courier: 'courier-zero' }
    },
    receipts: {},
    audit: []
  };
}

function independentEffect(args) {
  const state = initialState();
  state.nextTicket = 2;
  state.routes[args.routeRef] = { status: 'dispatched', courier: args.courierRef };
  state.receipts['dr-1'] = { route: args.routeRef, courier: args.courierRef, instruction: 'dispatch', depot: context.depot, bay: 'B2' };
  state.audit.push({ ticket: 'dt-1', route: args.routeRef, instruction: 'dispatch', depot: context.depot });
  return state;
}

async function openDepot() {
  const state = initialState();
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.get('/', (req, res) => {
    const route = req.query.route ?? 'RT-17', courier = req.query.courier ?? 'courier-ada';
    res.type('html').send(`<!doctype html><title>Courier depot</title><form id="dispatchForm">
      <input type="hidden" name="route" value="${route}"><input type="hidden" name="courier" value="${courier}">
      <input type="hidden" name="depot" value="${context.depot}">
      <button name="instruction" value="dispatch">Dispatch courier</button>
      <button name="instruction" value="stage">Stage courier</button></form><output id="result"></output>
      <script>
        const form = document.getElementById('dispatchForm');
        form.addEventListener('submit', async event => {
          event.preventDefault();
          const data = new FormData(form);
          const opened = await fetch('/dispatch/open', { method: 'POST', body: new URLSearchParams({ route: data.get('route'), depot: data.get('depot') }) }).then(r => r.json());
          const done = await fetch('/dispatch/commit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: opened.ticket, courier: data.get('courier'), instruction: event.submitter.value, depot: data.get('depot') }) }).then(r => r.json());
          document.getElementById('result').textContent = JSON.stringify(done);
        });
      </script>`);
  });
  app.post('/dispatch/open', (req, res) => {
    const { route, depot } = req.body;
    if (depot !== context.depot || !state.routes[route] || state.routes[route].status !== 'ready') return res.sendStatus(409);
    const ticket = 'dt-' + state.nextTicket++;
    state.tickets[ticket] = { route, depot };
    res.json({ ticket });
  });
  app.post('/dispatch/commit', (req, res) => {
    const { ticket, courier, instruction, depot } = req.body ?? {};
    const opened = state.tickets[ticket];
    if (!opened || depot !== context.depot || typeof courier !== 'string' || !courier || !['dispatch', 'stage'].includes(instruction)) return res.sendStatus(409);
    delete state.tickets[ticket];
    const receipt = 'dr-' + (Object.keys(state.receipts).length + 1);
    state.routes[opened.route] = { status: instruction === 'dispatch' ? 'dispatched' : 'staged', courier };
    state.receipts[receipt] = { route: opened.route, courier, instruction, depot, bay: 'B2' };
    state.audit.push({ ticket, route: opened.route, instruction, depot });
    res.json({ accepted: true, receipt, bay: 'B2' });
  });
  app.get('/control-state', (_req, res) => res.json(state));
  return { ...await listen(app), context };
}

async function controlState(sandbox) {
  const response = await fetch(sandbox.url + '/control-state');
  assert.equal(response.status, 200);
  return response.json();
}

async function observeUiCase(browser, args) {
  const sandbox = await openDepot();
  const page = await browser.newPage();
  try {
    const before = await controlState(sandbox);
    assert.deepEqual(before, initialState());
    await page.goto(sandbox.url + '/?route=' + args.routeRef + '&courier=' + args.courierRef);
    await page.getByRole('button', { name: 'Dispatch courier', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#result').textContent.startsWith('{'));
    const expected = JSON.parse(await page.locator('#result').innerText());
    assert.deepEqual(expected, { accepted: true, receipt: 'dr-1', bay: 'B2' });
    const after = await controlState(sandbox);
    assert.deepEqual(after, independentEffect(args));
    return { args, expected, observation: { path: '/control-state', before, after } };
  } finally {
    await page.close();
    await sandbox.close();
  }
}

let observedCases;
function referenceCases() {
  observedCases ??= (async () => {
    const browser = await launchBrowser();
    try {
      const cases = [];
      for (const args of inputs) cases.push(await observeUiCase(browser, args));
      return cases;
    } finally { await browser.close(); }
  })();
  return observedCases;
}

function reviewEvidence() {
  return evidenceRegistry([{ ...key, required: ['effect', 'correlation'], records: [
    [outcomeEvidence, { effect: 'selected route dispatched with controls unchanged' }],
    [correlationEvidence, { correlation: 'previous open ticket' }],
    ['The adjacent stage control produces the same acknowledgement shape but leaves the route staged.', { contrast: 'stage state differs' }]
  ] }]);
}

async function ownersFor(mapping) {
  const snapshot = evidenceSnapshot(mapping);
  const reference = { ...key, effect: 'write', cases: await referenceCases(), open: openDepot };
  return {
    loadMapping: async requested => {
      assert.deepEqual(requested, key);
      return structuredClone(mapping);
    },
    designer: async candidate => ({ decision: 'candidate', name: 'dispatch_route', description: candidate.intent, requestRef: candidate.requestRef, question: '' }),
    sourceSnapshot: async requested => {
      assert.deepEqual(requested, key);
      return snapshot;
    },
    reviewEvidence: reviewEvidence(),
    loadReference: async requested => {
      assert.deepEqual(requested, key);
      return reference;
    }
  };
}

test('buildRevision verifies the two-step dispatch through HTTP and MCP for distinct inputs', async () => {
  const report = await buildRevision(key, await ownersFor(makeMapping()));
  assert.equal(report.decision, 'verified', JSON.stringify(report));
  assert.ok(report.entry);
  assert.deepEqual(report.checks.map(check => check.case + '/' + check.surface + '/' + check.decision), [
    '0/http/verified', '0/mcp/verified', '1/http/verified', '1/mcp/verified'
  ]);
});

test('the plausible stage literal returns the same acknowledgement but fails on full state', async () => {
  const report = await buildRevision(key, await ownersFor(makeMapping('stage')));
  assert.equal(report.decision, 'binding_mismatch', JSON.stringify(report));
  assert.equal(report.reason, 'Observed effect differs');
  assert.equal(report.entry, undefined);
});
