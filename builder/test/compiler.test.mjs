import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { compileOperation } from '../src/build/compiler.mjs';

function body(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { data += chunk; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function listen(handler) {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

function operationContract() {
  return {
    version: 1,
    input: { applicationId: 'string', retries: 'number', active: 'boolean' },
    output: {
      applicationId: { type: 'string', from: { input: 'applicationId' } },
      org: { type: 'string', from: { context: 'org' } },
      mode: { type: 'string', from: { literal: 'audit' } },
      ticket: { type: 'string', from: { previous: ['open', 'ticket'] } },
      state: { type: 'string', from: { previous: ['finish', 'state'] } },
      seen: { type: 'number', from: { previous: ['finish', 'seen'] } }
    },
    steps: [
      { id: 'open', method: 'POST', path: '/open', body: {
        row: { input: 'applicationId' }, org: { context: 'org' }, mode: { literal: 'audit' }, retries: { input: 'retries' }
      }, outputs: { ticket: 'string' } },
      { id: 'finish', method: 'GET', path: '/finish', query: {
        ticket: { previous: ['open', 'ticket'] }, active: { input: 'active' }
      }, outputs: { state: 'string', seen: 'number' } }
    ]
  };
}

function args() {
  return { applicationId: '00142', retries: 0, active: true };
}

test('compiles and invokes a multi-step operation through typed input and output schemas', async t => {
  const requests = [];
  const server = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    if (url.pathname === '/open') {
      const form = new URLSearchParams(await body(req));
      requests.push(['open', req.headers['content-type'], Object.fromEntries(form)]);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ticket: 'ticket-' + form.get('row'), extra: 'projected away' }));
      return;
    }
    if (url.pathname === '/finish') {
      requests.push(['finish', url.searchParams.get('ticket'), url.searchParams.get('active')]);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ state: 'ready', seen: 2 }));
      return;
    }
    res.writeHead(404).end();
  });
  t.after(server.close);

  const source = operationContract();
  const operation = compileOperation(source);
  source.steps[0].path = '/mutated-after-compile';
  const result = await operation.invoke(args(), { origin: server.url, context: { org: 'north', unused: 'ignored' } });

  assert.deepEqual(result, {
    applicationId: '00142', org: 'north', mode: 'audit', ticket: 'ticket-00142', state: 'ready', seen: 2
  });
  assert.deepEqual(requests, [
    ['open', 'application/x-www-form-urlencoded', { row: '00142', org: 'north', mode: 'audit', retries: '0' }],
    ['finish', 'ticket-00142', 'true']
  ]);
  assert.equal(operation.inputSchema.safeParse(args()).success, true);
  assert.equal(operation.inputSchema.safeParse({ ...args(), extra: true }).success, false);
  assert.equal(operation.outputSchema.safeParse(result).success, true);
  assert.equal(operation.outputSchema.safeParse({ ...result, extra: true }).success, false);
});

test('compile rejects closed-shape violations, type mismatches, forward references, and unsafe paths', () => {
  const invalid = (edit, pattern) => {
    const contract = operationContract();
    edit(contract);
    assert.throws(() => compileOperation(contract), pattern);
  };

  invalid(c => { c.unexpected = true; }, /invalid operation contract/);
  invalid(c => { c.version = 2; }, /invalid operation contract/);
  invalid(c => { c.steps[0].method = 'PUT'; }, /invalid operation contract/);
  invalid(c => { c.steps.push({ ...c.steps[0], id: 'open' }); }, /duplicate step id/);
  invalid(c => { c.steps[0].body.row = { previous: ['finish', 'state'] }; }, /unknown or forward step/);
  invalid(c => { c.steps[0].body.row = { previous: ['open', 'ticket'] }; }, /unknown or forward step/);
  invalid(c => { c.output.ticket.from = { previous: ['open', 'missing'] }; }, /unknown output/);
  invalid(c => { c.output.mode.type = 'number'; }, /resolves to string but requires number/);
  invalid(c => { c.output.applicationId.type = 'number'; }, /resolves to string but requires number/);
  invalid(c => { c.output.ticket.type = 'number'; }, /resolves to string but requires number/);
  invalid(c => { c.steps[1].method = 'GET'; c.steps[1].body = { x: { input: 'applicationId' } }; }, /cannot declare a body/);
  invalid(c => { c.input.applicationId = 'object'; }, /invalid operation contract/);
  invalid(c => { c.steps[0].body.row = { input: 'missing' }; }, /unknown input field/);
  invalid(c => { c.steps[0].body.row = { input: 'applicationId', literal: 'x' }; }, /invalid operation contract/);
  invalid(c => { c.input = JSON.parse('{"__proto__":"string"}'); }, /unsafe object key/);

  for (const path of ['open', '//evil.example/open', '/\\evil.example/open', '/open?x=1', '/open#x', '/open/{id}'])
    invalid(c => { c.steps[0].path = path; }, /origin-relative path/);
});

test('input, context, and origin failures are rejected before any dispatch', async t => {
  let dispatches = 0;
  const server = await listen((req, res) => {
    dispatches++;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ticket: 'unused' }));
  });
  t.after(server.close);
  const contract = operationContract();
  delete contract.steps[0].body.org;
  const operation = compileOperation(contract);

  await assert.rejects(() => operation.invoke({ ...args(), extra: true }, { origin: server.url, context: { org: 'north' } }));
  await assert.rejects(() => operation.invoke({ ...args(), applicationId: 42 }, { origin: server.url, context: { org: 'north' } }));
  await assert.rejects(() => operation.invoke(args(), { origin: server.url }), /trusted context is required/);
  await assert.rejects(() => operation.invoke(args(), { origin: server.url, context: {} }), /context field org is required/);
  await assert.rejects(() => operation.invoke(args(), { origin: server.url, context: { org: 7 } }), /context field org must be string/);
  await assert.rejects(() => operation.invoke(args(), { origin: 'http://user@127.0.0.1', context: { org: 'north' } }), /origin/);
  await assert.rejects(() => operation.invoke(args(), { origin: server.url + '/path', context: { org: 'north' } }), /origin/);
  await assert.rejects(() => operation.invoke(args(), { origin: 'ftp://example.com', context: { org: 'north' } }), /origin/);
  assert.equal(dispatches, 0);
});

test('responses fail closed without retries or redirect following', async t => {
  function readContract() {
    return {
      version: 1,
      input: { id: 'string' },
      output: { state: { type: 'string', from: { previous: ['read', 'state'] } } },
      steps: [{ id: 'read', method: 'GET', path: '/read', query: { id: { input: 'id' } }, outputs: { state: 'string' } }]
    };
  }
  async function failureCase(t, respond, pattern) {
    let dispatches = 0;
    const server = await listen((req, res) => {
      dispatches++;
      respond(req, res);
    });
    t.after(server.close);
    const operation = compileOperation(readContract());
    await assert.rejects(() => operation.invoke({ id: '00142' }, { origin: server.url }), pattern);
    assert.equal(dispatches, 1);
  }

  await t.test('upstream error', t => failureCase(t, (_req, res) => {
    res.writeHead(500).end('failure');
  }, /HTTP 500/));
  await t.test('malformed JSON', t => failureCase(t, (_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end('{');
  }, /valid JSON/));
  await t.test('missing projected field', t => failureCase(t, (_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ other: 'ready' }));
  }, /omits required field state/));
  await t.test('wrong projected type', t => failureCase(t, (_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ state: 7 }));
  }, /field state must be string/));

  await t.test('redirect', async t => {
    let reads = 0, targets = 0;
    const server = await listen((req, res) => {
      const url = new URL(req.url, 'http://fixture.invalid');
      if (url.pathname === '/target') {
        targets++;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ state: 'ready' }));
        return;
      }
      reads++;
      res.writeHead(302, { location: '/target' }).end();
    });
    t.after(server.close);
    const operation = compileOperation(readContract());
    await assert.rejects(() => operation.invoke({ id: '00142' }, { origin: server.url }), /failed before a valid response/);
    assert.equal(reads, 1);
    assert.equal(targets, 0);
  });
});

test('JSON writes preserve primitive types and a lost acknowledgement never triggers a replay', async t => {
  const writes = [];
  const server = await listen(async (request,response) => {
    writes.push([request.headers['content-type'], JSON.parse(await body(request))]);
    response.destroy();
  });
  t.after(server.close);
  const operation = compileOperation({version:1,input:{quantity:'number'},output:{},steps:[
    {id:'commit',method:'POST',path:'/register',encoding:'json',body:{units:{input:'quantity'}},outputs:{}}
  ]});
  await assert.rejects(operation.invoke({quantity:7},{origin:server.url}),{code:'outcome_unknown'});
  assert.deepEqual(writes,[['application/json',{units:7}]]);
});
