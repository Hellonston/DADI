const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { linkScore, selectSubmit, tokens } = require('./explore');

const start = 'https://example.com/rates/2025';
const button = (label, overrides = {}) => ({ label, method: 'GET', action: 'https://example.com/rates', ...overrides });
const form = (buttons, fields = []) => ({ buttons, fields, hasPassword: false });

test('contextual task links outrank global menu entries', () => {
  const task = tokens('daily exchange rates by year');
  const score = (path, text, global, depth = 1) => linkScore(new URL(path, start), { text, global }, start, depth, task);
  assert.ok(score('/rates/2024', 'Daily exchange rates 2024', false) > score('/services', 'Online services', true));
  assert.ok(score('/rates/2024', '2024', false) > score('/rates/2024', '2024', false, 3));
  assert.equal(score('/rates/one', 'Catalog', false), score('/rates/two', 'History', false));
});

test('selects a single safe control rather than treating GET as permission to submit', () => {
  const search = button('Filter results', { method: 'POST' });
  assert.equal(selectSubmit(form([button('Save'), search]), start), search);
  assert.equal(selectSubmit(form([button('Send')]), start), null);
  assert.equal(selectSubmit(form([search, button('Search')]), start), null);
  assert.equal(selectSubmit(form([button('Search', { action: 'https://outside.test/search' })]), start), null);
  assert.equal(selectSubmit(form([button('Search', { target: '_blank' })]), start), null);
  assert.equal(selectSubmit(form([button('Search', { action: 'https://example.com/save' })]), start), null);
  assert.equal(selectSubmit(form([search], [{ name: 'email' }]), start), null);
});

test('a block during page load stops before submitting or visiting another page', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dadi-explorer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/limits') {
      res.writeHead(429).end();
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(
        '<img src="/limits"><a href="/next">Next</a><form action="/query"><input name="q"><button>Search</button></form>');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const child = spawn(process.execPath, [join(__dirname, 'explore.js'), `http://127.0.0.1:${server.address().port}/`, dir],
    { env: { ...process.env, DADI_USER: '', DADI_PASS: '' } });
  t.after(() => child.kill());
  const chunks = [];
  child.stderr.on('data', chunk => chunks.push(chunk));
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 0, Buffer.concat(chunks).toString());
  assert.ok(seen.includes('/limits'));
  assert.ok(!seen.some(url => /^\/(next|query)/.test(url)));
  assert.match(readFileSync(join(dir, 'actions.jsonl'), 'utf8'), /"reason":"HTTP 429"/);
});
