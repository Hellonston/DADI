const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { linkScore, selectSubmit, tokens, otherSearchValue } = require('./explore');
const { taskObjectives, relevance, runObjectives, formSignature } = require('./explore-planning');

test('uses a visible calendar to navigate to the most recent past day', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dadi-calendar-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(req.url === '/' ? `<a href="javascript:void(0)" aria-haspopup="dialog" onclick="document.querySelector('dialog').showModal()">
      Lookup archive</a>
      <dialog role="dialog">
        <button data-date="2099-01-01">Future</button>
        <button data-date="2024-01-01" onclick="location.href='/result?when=2024-01-01'">January 1</button>
        <table><tr><td><a href="/result?when=archive_entry_2"><time datetime="2024-01-02">2</time></a></td></tr></table>
      </dialog>` : '<h1>Result</h1>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const child = spawn(process.execPath, [join(__dirname, 'explore.js'), `http://127.0.0.1:${server.address().port}/`, dir,
    '--max-pages=1', '--task=inspect archive'], { env: { ...process.env, DADI_USER: '', DADI_PASS: '' } });
  t.after(() => child.kill());
  const chunks = [];
  child.stderr.on('data', chunk => chunks.push(chunk));
  assert.equal(await new Promise(resolve => child.on('close', resolve)), 0, Buffer.concat(chunks).toString());
  assert.deepEqual(seen.filter(url => url.startsWith('/result')), ['/result?when=archive_entry_2']);
  assert.match(readFileSync(join(dir, 'actions.jsonl'), 'utf8'), /"navigation_action":"http:[^"]+\/result\?when=archive_entry_2"/);
});

test('recognizes lists of objectives without treating workflow instructions as objectives', async () => {
  assert.deepEqual(taskObjectives('# Tarea\n\n## Objetivos de mapeo\n1. Buscar clientes\n2. Consultar inventário\n\nPasos:\n1. No guardar'), [
    ['buscar', 'clientes'], ['consultar', 'inventario'],
  ]);
  assert.deepEqual(taskObjectives('Objective: Search orders\nSteps:\n1. Open menu'), [['search', 'orders']]);
  assert.deepEqual(taskObjectives('ignored', 'search orders, view stock'), [['search', 'orders'], ['view', 'stock']]);
  const cmf = await readFile(join(__dirname, 'eval', 'captures', 'cmf', 'task.md'), 'utf8');
  assert.deepEqual(taskObjectives(cmf), [
    ['buscar', 'entidad', 'supervisada'], ['consultar', 'ficha', 'entidad'], ['buscar', 'normativa'],
  ]);
  assert.equal(relevance('INVENTÁRIO', ['inventario']), 2);
});

test('reserves pages, attempts and time for later objectives even when the first uses its entire turn', async () => {
  let elapsed = 0;
  const visits = [];
  const next = async (objective, takeStep, timeLeft) => {
    let attempts = 0;
    while (takeStep()) attempts++;
    visits.push([objective.join(','), attempts, timeLeft()]);
    elapsed += timeLeft();
    assert.equal(takeStep(), false);
  };
  await runObjectives({ pages: 3, steps: 8, ms: 30 }, [['customers'], ['inventory']], () => true, next, { now: () => elapsed });
  assert.deepEqual(visits, [['customers,inventory', 2, 10], ['customers', 2, 10], ['inventory', 1, 10]]);
  assert.equal(elapsed, 30);
});

test('pools unused limits when an objective has pages left but another has time and attempts left', async () => {
  let elapsed = 0;
  const visits = [];
  await runObjectives({ pages: 4, steps: 7, ms: 21 }, [['a'], ['b']], () => true,
    async (objective, takeStep, timeLeft) => {
      visits.push(objective.join(','));
      if (visits.length === 2) elapsed += timeLeft();
    }, { now: () => elapsed });
  assert.deepEqual(visits, ['a,b', 'a', 'b', 'a']);
});

test('signatures ignore page, field order and URL fragments but separate distinct actions, methods and fields', () => {
  const field = { tag: 'input', type: 'text', name: 'q' };
  const other = { tag: 'select', type: 'select-one', name: 'scope' };
  const form = { action: 'https://example.org/query?kind=stock', method: 'get', fields: [field, other] };
  const sig = formSignature(form);
  assert.equal(formSignature({ ...form, action: form.action + '#content', method: 'GET', fields: [other, field], page: '/two' }), sig);
  assert.notEqual(formSignature({ ...form, action: 'https://example.org/query?kind=orders' }), sig);
  assert.notEqual(formSignature({ ...form, method: 'POST' }), sig);
  assert.notEqual(formSignature({ ...form, fields: [{ ...field, type: 'number' }, other] }), sig);
});

test('dadi map reaches both objectives, executes searches and records one shared write form', { timeout: 30000 }, async t => {
  const requests = [];
  const shared = '<form method="post" action="/save"><input name="note"><button>Save</button></form>';
  const server = createServer((req, res) => {
    requests.push(req.url);
    const url = new URL(req.url, 'http://localhost');
    const pages = {
      '/': '<a href="/search-customers">Search customers</a> <a href="/search-customers-archive">Search customers archive</a> <a href="/stock">Stock inventory</a>',
      '/search-customers': shared + '<form action="/customer-results"><input name="q" value="test"><button>Search customers</button></form>',
      '/stock': shared + '<form action="/inventory-results"><input type="search" name="q" value="test"></form>',
      '/customer-results': '<p>Customer results</p>',
      '/inventory-results': '<p>Stock results</p>',
    };
    res.setHeader('Content-Type', 'text/html');
    res.end(pages[url.pathname] || '');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const dir = await mkdtemp(join(tmpdir(), 'dadi-explore-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const task = join(dir, 'task.md');
  await writeFile(task, '## Objectives\n- Search customers\n- Check stock inventory\n');
  const base = `http://127.0.0.1:${server.address().port}`;
  const out = join(dir, 'run');
  const env = { ...process.env, DADI_USER: '', DADI_PASS: '' };
  const { stdout } = await promisify(execFile)(join(__dirname, 'dadi'), [
    'map', base, '--task-file', task, '--max-pages=3', '--max-steps=5', '--max-seconds=30',
    '--decider', 'rules', '--registry', join(dir, 'registry.json'), `--out=${out}`,
  ], { env, timeout: 28000, cwd: dir });
  const forms = JSON.parse(await readFile(join(out, 'forms.json'), 'utf8'));
  assert.match(stdout, /Done: 3 pages, 3 forms/);
  assert.deepEqual(requests.filter(url => !url.startsWith('/favicon.ico')), [
    '/', '/search-customers', '/customer-results?q=test', '/stock', '/inventory-results?q=test',
  ]);
  const write = forms.find(form => form.action.endsWith('/save'));
  assert.equal(write.executed, false);
  assert.equal(write.page, base + '/search-customers');
  assert.deepEqual(write.pages, [base + '/search-customers', base + '/stock']);
  assert.equal(forms.filter(form => form.executed).length, 2);
});

test('exploration stops and records a block reached while submitting a search', { timeout: 30000 }, async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.setHeader('Content-Type', 'text/html');
    if (req.url.startsWith('/results')) {
      res.statusCode = 429;
      return res.end('Too many requests');
    }
    res.end('<a href="/more">More pages</a><form action="/results"><input name="q" value="test" list="samples"><datalist id="samples"><option value="another"></datalist><button>Search</button></form>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const dir = await mkdtemp(join(tmpdir(), 'dadi-explore-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, DADI_USER: '', DADI_PASS: '' };
  const { stdout } = await promisify(execFile)(process.execPath, [
    join(__dirname, 'explore.js'), base, dir, '--max-pages=3',
  ], { env, timeout: 28000 });
  assert.match(stdout, /Stopped exploration: HTTP 429/);
  const actions = (await readFile(join(dir, 'actions.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(actions.find(action => action.kind === 'blocked')?.reason, 'HTTP 429');
  assert.deepEqual(requests.filter(url => !url.startsWith('/favicon.ico')), ['/', '/results?q=test']);
});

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

test('implicit search stays available without accepting an implicit POST or hidden submit control', () => {
  const input = { name: 'q', type: 'search' };
  const implicit = { ...form([], [input]), action: new URL('/results', start).href, method: 'GET', submitCount: 0 };
  assert.equal(selectSubmit(implicit, start).implicit, true);
  assert.equal(selectSubmit({ ...implicit, method: 'POST' }, start), null);
  assert.equal(selectSubmit({ ...implicit, submitCount: 1 }, start), null);
  assert.equal(selectSubmit({ ...implicit, action: new URL('/save.php', start).href }, start), null);
});

test('a same-origin frame submits two paced read-only postbacks using current hidden form state', {timeout:35000}, async t => {
  const bodies = [];
  let state = 0;
  const server = createServer(async (req,res) => {
    res.setHeader('Content-Type','text/html');
    if (req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      bodies.push([req.url,new URLSearchParams(body),Date.now()]);
      return res.end('<table><tr><th>Catalog object</th></tr><tr><td>A-123</td></tr><tr><td>B-456</td></tr></table>');
    }
    if (req.url === '/frame') return res.end(`
      <form method="post" action="/frame">
        <input name="__VIEWSTATE" type="hidden" value="${++state}">
        <input name="__EVENTTARGET" type="hidden">
        <input name="__EVENTARGUMENT" type="hidden">
        <label>Catalog object <input type="search" name="q" value="A-123"></label>
        <a href="javascript:__doPostBack('lookup','')">Search catalog</a>
        <a href="javascript:__doPostBack('save','')">Save catalog</a>
      </form>
      <script>function __doPostBack(target,arg) {
        const f = document.forms[0];
        f.elements.namedItem('__EVENTTARGET').value = target;
        f.elements.namedItem('__EVENTARGUMENT').value = arg;
        f.submit();
      }</script>`);
    res.end('<iframe src="/frame"></iframe><iframe style="display:none" src="/frame"></iframe>');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const dir = await mkdtemp(join(tmpdir(),'dadi-frame-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const base = `http://127.0.0.1:${server.address().port}`;
  const {stdout} = await promisify(execFile)(process.execPath,[join(__dirname,'explore.js'),base,dir,
    '--task=Search the catalog for an object','--max-pages=1','--max-steps=4'],
  {env:{...process.env,DADI_USER:'',DADI_PASS:''},timeout:33000});
  assert.deepEqual(bodies.map(([url,body]) => [url,body.get('__EVENTTARGET'),body.get('q')]),
    [['/frame','lookup','A-123'],['/frame','lookup','B-456']],
    stdout + await readFile(join(dir,'actions.jsonl'),'utf8'));
  assert.notEqual(bodies[0][1].get('__VIEWSTATE'),bodies[1][1].get('__VIEWSTATE'));
  assert.ok(bodies[1][2] - bodies[0][2] >= 1000);
  const har = JSON.parse(await readFile(join(dir,'network.har'),'utf8'));
  assert.equal(har.log.entries.filter(e => e.request.method === 'POST' && e.response.status === 200).length,2);
});

test('second values prefer enabled options, typed results, datalist suggestions, then a bounded adjacent date', () => {
  const target = button('Search');
  const fields = [
    {name:'scope',editable:true,type:'select-one',options:[{value:'one'},{value:'two'}],suggestions:[]},
    {name:'catalog_id',label:'Catalog identifier',editable:true,type:'text',options:[],suggestions:['C-789']},
    {name:'date',editable:true,type:'date',options:[],suggestions:[],min:'2024-02-28',max:'2024-02-29'},
  ];
  const first = {scope:'one',catalog_id:'A-123',date:'2024-02-29'};
  const evidence = {cells:[
    {heading:'Total',value:'Z-999'},{heading:'Catalog identifier',value:'B-too-long'},
    {heading:'Catalog identifier',value:'B-456'},
  ]};
  assert.deepEqual(otherSearchValue({fields},target,first,evidence),{...first,scope:'two'});
  assert.deepEqual(otherSearchValue({fields:fields.slice(1)},target,first,evidence),{...first,catalog_id:'B-456'});
  assert.deepEqual(otherSearchValue({fields:fields.slice(1)},target,first),{...first,catalog_id:'C-789'});
  assert.deepEqual(otherSearchValue({fields:fields.slice(2)},target,first),{...first,date:'2024-02-28'});
  assert.equal(otherSearchValue({fields:[{...fields[1],suggestions:[]}]},target,first,{
    links:[{href:'https://other.test/rates?catalog_id=B-456'},{href:'https://example.com/wrong?catalog_id=B-456'}],
    cells:evidence.cells.slice(0,2),
  }),undefined);
});

test('repeats one safe GET using matching query links discovered on a later page', {timeout:35000}, async t => {
  const seen = [];
  const server = createServer((req,res) => {
    seen.push(req.url);
    res.setHeader('Content-Type','text/html');
    res.end(req.url === '/directory' ? '<a href="/results?item=12346">Nearby catalog item</a>' :
      req.url === '/' ? '<a href="/directory">Catalog directory</a><form action="/results"><label>Catalog item <input type="search" name="item" value="12345"></label><button>Search catalog</button></form>' :
      '<p>Catalog results</p>');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const dir = await mkdtemp(join(tmpdir(),'dadi-catalog-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const base = `http://127.0.0.1:${server.address().port}`;
  await promisify(execFile)(process.execPath,[join(__dirname,'explore.js'),base,dir,
    '--task=Search catalog item','--max-pages=2','--max-steps=5'],
  {env:{...process.env,DADI_USER:'',DADI_PASS:''},timeout:33000});
  assert.deepEqual(seen.filter(url => !url.startsWith('/favicon.ico')),
    ['/','/results?item=12345','/directory','/','/results?item=12346']);
});

test('captures a JS-only click search and an iframe Enter search using distinct page values', {timeout:45000}, async t => {
  const seen = [];
  const server = createServer((req,res) => {
    const url = new URL(req.url,'http://localhost');
    res.setHeader('Content-Type','text/html');
    if (url.pathname.endsWith('/results')) {
      seen.push([url.pathname,url.searchParams.get('term'),Date.now()]);
      return res.end('<p>Matching results</p>');
    }
    const search = (heading,endpoint,control) => `
      <form role="search" aria-label="${heading}">
        <label for="term">${heading}</label>
        <input id="term" name="term" type="search" value="A123" list="samples" ${control === 'enter' ?
          'onkeydown="if(event.key===\'Enter\'){event.preventDefault();run()}"' : ''}>
        <datalist id="samples"><option value="B456"></datalist>
        ${control === 'click' ? '<button type="button" onclick="run()">Search the directory</button>' : ''}
        <output></output>
      </form>
      <script>async function run() {
        document.querySelector('output').innerHTML = await (await fetch('${endpoint}?term='+encodeURIComponent(document.querySelector('#term').value))).text();
      }</script>`;
    res.end(url.pathname === '/frame' ? search('Artifact lookup','/artifact/results','enter') :
      search('Directory lookup','/directory/results','click') + '<iframe src="/frame"></iframe>');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const dir = await mkdtemp(join(tmpdir(),'dadi-js-search-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const base = `http://127.0.0.1:${server.address().port}`;
  const {stdout} = await promisify(execFile)(process.execPath,[join(__dirname,'explore.js'),base,dir,
    '--task=Search directory artifact lookup','--max-pages=1','--max-steps=5'],
  {env:{...process.env,DADI_USER:'',DADI_PASS:''},timeout:43000});
  for (const endpoint of ['/directory/results','/artifact/results']) {
    const hits = seen.filter(([path]) => path === endpoint);
    assert.deepEqual(hits.map(([,value]) => value),['A123','B456'],stdout);
    assert.ok(hits[1][2] - hits[0][2] >= 1000);
  }
  const har = JSON.parse(await readFile(join(dir,'network.har'),'utf8'));
  assert.equal(har.log.entries.filter(e => e.request.url.includes('/results?term=') && e.response.status === 200).length,4);
  const forms = JSON.parse(await readFile(join(dir,'forms.json'),'utf8'));
  assert.equal(forms.filter(f => f.executed).length,2);
});

test('skips ambiguous JS controls and stops before a JS search can send a write', {timeout:35000}, async t => {
  const seen = [];
  const server = createServer((req,res) => {
    seen.push([req.method,req.url]);
    res.setHeader('Content-Type','text/html');
    res.end(`
      <form role="search"><input type="search" name="q" value="cat">
        <button type="button" onclick="fetch('/ambiguous?q=cat')">Search A</button>
        <button type="button" onclick="fetch('/ambiguous?q=cat')">Search B</button>
      </form>
      <form role="search">
        <label>Catalog item <input type="search" name="item" value="cat"></label>
        <button type="button" onclick="fetch('/api?q=cat',{method:'POST',body:'update'}).catch(()=>{});fetch('/update?q=cat').catch(()=>{})">Search catalog</button>
      </form>
      <a href="/later">Later page</a>`);
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const dir = await mkdtemp(join(tmpdir(),'dadi-js-block-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const base = `http://127.0.0.1:${server.address().port}`;
  const {stdout} = await promisify(execFile)(process.execPath,[join(__dirname,'explore.js'),base,dir,
    '--task=Search ambiguous catalog','--max-pages=2'],
  {env:{...process.env,DADI_USER:'',DADI_PASS:''},timeout:33000});
  assert.match(stdout,/Stopped exploration: blocked potential write during JavaScript search/);
  assert.deepEqual(seen.filter(([,path]) => path !== '/favicon.ico'),[['GET','/']]);
  const actions = (await readFile(join(dir,'actions.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
  assert.match(actions.find(a => a.kind === 'blocked')?.reason,/potential write/);
});

test('fills empty searches only with explicit nearby or field-associated examples', {timeout:35000}, async t => {
  const seen = [];
  const server = createServer((req,res) => {
    const url = new URL(req.url,'http://localhost');
    res.setHeader('Content-Type','text/html');
    if (url.pathname !== '/') {
      seen.push([url.pathname,url.searchParams.get('term')]);
      return res.end('<p>Matching results</p>');
    }
    res.end(`
      <form role="search">
        <input type="search" name="phrase" placeholder="Example: Maple A" aria-describedby="example">
        <p id="example">For example: <code>Cedar B</code>.</p>
        <button type="button" onclick="run(this,'/explicit')">Search trees</button>
      </form>
      <form role="search">
        <input type="search" name="park" placeholder="Enter a park name">
        <button type="button" onclick="run(this,'/adjacent')">Search parks</button>
      </form>
      <p>Try <strong>North Hill</strong> or <strong>South Hill</strong>.</p>
      <form role="search">
        <input type="search" name="leaf" placeholder="Search leaves by name">
        <button type="button" onclick="run(this,'/hint')">Search leaves</button>
      </form>
      <p>See the <code>map legend</code> for details.</p>
      <script>function run(button,path) {
        fetch(path + '?term=' + encodeURIComponent(button.form.querySelector('input').value)).catch(()=>{});
      }</script>`);
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const dir = await mkdtemp(join(tmpdir(),'dadi-page-examples-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const base = `http://127.0.0.1:${server.address().port}`;
  const {stdout} = await promisify(execFile)(process.execPath,[join(__dirname,'explore.js'),base,dir,
    '--task=Find trees parks leaves','--max-pages=1'],
  {env:{...process.env,DADI_USER:'',DADI_PASS:''},timeout:33000});
  assert.deepEqual(seen.filter(([p]) => p !== '/favicon.ico'),[
    ['/explicit','Maple A'],['/explicit','Cedar B'],['/adjacent','North Hill'],['/adjacent','South Hill'],
  ],stdout);
});

test('chooses the form with stronger associated task evidence and skips equally supported alternatives', {timeout:30000}, async t => {
  const seen = [];
  const server = createServer((req,res) => {
    const url = new URL(req.url,'http://localhost');
    res.setHeader('Content-Type','text/html');
    if (url.pathname !== '/') {
      if (url.pathname !== '/favicon.ico') seen.push(req.url);
      return res.end('<p>Matching results</p>');
    }
    res.end(`
      <form action="/summary"><label>Manuscript <input name="q" value="123"></label><button>Search</button></form>
      <form action="/details">
        <input name="q" value="123" aria-labelledby="search-label" aria-describedby="search-help">
        <button>Search</button>
      </form>
      <span id="search-label">Manuscript</span><p id="search-help">Includes digitized records.</p>
      <form action="/index-a"><label>Photograph <input name="q" value="123"></label><button>Search</button></form>
      <form action="/index-b"><label>Photograph <input name="q" value="456"></label><button>Search</button></form>
      <form method="post" action="/save"><label>Digitized manuscript <input name="q" value="123"></label><button>Save</button></form>
      <form action="/directory"><label>Contacts <input name="q" value="123"></label><button>Search</button></form>`);
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const dir = await mkdtemp(join(tmpdir(),'dadi-form-selection-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const base = `http://127.0.0.1:${server.address().port}`;
  await promisify(execFile)(process.execPath,[join(__dirname,'explore.js'),base,dir,
    '--task=Find digitized manuscript and photograph records','--max-pages=1'],
  {env:{...process.env,DADI_USER:'',DADI_PASS:''},timeout:27000});
  assert.deepEqual(seen,['/details?q=123']);
  const forms = JSON.parse(await readFile(join(dir,'forms.json'),'utf8'));
  assert.equal(forms.length,6);
  assert.equal(forms.filter(form => form.executed).length,1);
});

test('stops a JS search on mutation-like JSON or a challenge response', {timeout:45000}, async t => {
  const server = createServer((req,res) => {
    if (req.url === '/result?q=challenge')
      return res.setHeader('Content-Type','text/html').end('<h1>Verify you are human</h1>');
    if (req.url === '/result?q=mutation')
      return res.setHeader('Content-Type','application/json').end('{"status":"created"}');
    const mode = req.url === '/lookup/challenge-sample' ? 'challenge' : 'mutation';
    res.setHeader('Content-Type','text/html').end(`<form role="search">
      <input id="sample" type="search" value="${mode}">
      <button type="button" onclick="fetch('/result?q='+document.querySelector('#sample').value).catch(()=>{})">Search catalog</button>
      </form>`);
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const dir = await mkdtemp(join(tmpdir(),'dadi-js-response-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const [mode,reason] of [['result','mutation-like response'],['challenge','challenge']]) {
    const {stdout} = await promisify(execFile)(process.execPath,[join(__dirname,'explore.js'),base+'/lookup/'+mode+'-sample',join(dir,mode),
      '--task=Search catalog','--max-pages=1'],{env:{...process.env,DADI_USER:'',DADI_PASS:''},timeout:17000});
    assert.ok(stdout.includes(`Stopped exploration: ${reason} during JavaScript search`),stdout);
  }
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
