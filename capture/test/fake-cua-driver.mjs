#!/usr/bin/env node
// A stand-in for Cua Driver in tests (the real one needs macOS accessibility). Same CLI and JSON shapes as
// cua-driver 0.56: `status`, `serve`, `stop`, `call <tool> '<json>'`. It reads and acts on the page through the
// browser's DevTools port (FAKE_CUA_CDP), the way the real driver does through the accessibility tree.
// Every call is appended to FAKE_CUA_LOG so tests can check what the driver was asked to do.
import fs from 'node:fs';

const [cmd, tool, raw] = process.argv.slice(2);
const log = process.env.FAKE_CUA_LOG;
const state = (process.env.FAKE_CUA_LOG || '/tmp/fake-cua') + '.daemon';
const out = (o, code = 0) => { process.stdout.write(JSON.stringify(o, null, 2) + '\n'); process.exit(code); };

if (cmd === 'status') { process.stdout.write(fs.existsSync(state) ? 'running\n' : 'cua-driver daemon: not running\n'); process.exit(0); }
if (cmd === 'serve') { fs.writeFileSync(state, String(process.pid)); setTimeout(() => {}, 1); process.exit(0); }
if (cmd === 'stop') { fs.rmSync(state, { force: true }); process.exit(0); }
if (cmd !== 'call') { process.stderr.write(`unknown command ${cmd}\n`); process.exit(64); }
let args;
try { args = JSON.parse(raw || '{}'); } catch { process.stderr.write("error: positional JSON arg to 'cua-driver call' did not parse\n"); process.exit(2); }
if (log) fs.appendFileSync(log, JSON.stringify({ tool, args }) + '\n');
if (!fs.existsSync(state)) out({ code: 'daemon_not_running' }, 1);

async function cdp(expression) {
  const targets = await (await fetch(`http://127.0.0.1:${process.env.FAKE_CUA_CDP}/json`)).json();
  const page = targets.find(t => t.type === 'page' && !t.url.startsWith('devtools'));
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const result = await new Promise(res => {
    ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id === 1) res(d.result?.result?.value); };
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
  });
  ws.close();
  return { result, url: page.url, title: page.title };
}

const READ = `(() => {
  let n = 1; const els = [];
  const vis = el => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
  const lab = el => { const l = el.id && document.querySelector('label[for="' + el.id + '"]'); return (l ? l.innerText : el.getAttribute('aria-label') || '').trim(); };
  for (const el of document.querySelectorAll('h1,h2,h3,p,a,button,input,select,textarea')) {
    if (!vis(el) || el.closest('dadi-toolbar') || el.type === 'hidden') continue;
    const i = n++; el.setAttribute('data-fake-ax', i);
    const t = el.tagName.toLowerCase(), type = (el.type || '').toLowerCase();
    const e = { element_index: i, depth: 3, in_web_content: true, enabled: !el.disabled, actions: ['AXPress'] };
    if (/^h\\d$/.test(t)) Object.assign(e, { role: 'AXHeading', label: el.innerText.trim() });
    else if (t === 'p') Object.assign(e, { role: 'AXStaticText', value: el.innerText.trim() });
    else if (t === 'a') Object.assign(e, { role: 'AXLink', label: el.innerText.trim() });
    else if (t === 'button' || /^(submit|button)$/.test(type)) Object.assign(e, { role: 'AXButton', label: (el.innerText || el.value || '').trim() });
    else if (t === 'select') Object.assign(e, { role: 'AXPopUpButton', label: lab(el), value: el.selectedOptions[0] ? el.selectedOptions[0].text : '' });
    else if (type === 'checkbox') Object.assign(e, { role: 'AXCheckBox', label: lab(el), value: el.checked ? '1' : '0' });
    else Object.assign(e, { role: 'AXTextField', subrole: type === 'password' ? 'AXSecureTextField' : undefined, label: lab(el),
      placeholder: el.placeholder || undefined, value: type === 'password' ? (el.value ? '••••' : el.placeholder) : (el.value || el.placeholder || '') });
    els.push(e);
  }
  return els;
})()`;

const el = token => `document.querySelector('[data-fake-ax="${String(token).split(':')[1]}"]')`;
const snapFile = state + '.snap';

(async () => {
  switch (tool) {
    case 'list_windows': {
      const { title } = await cdp('1');
      out({ current_space_id: 1, windows: [{ app_name: 'Google Chrome for Testing', pid: args.pid ?? 1, window_id: 7, title, z_index: 0, on_current_space: true, is_on_screen: true }] });
    }
    case 'get_window_state': {
      const { result, url } = await cdp(READ);
      const snap = 's' + String(Number(fs.existsSync(snapFile) ? fs.readFileSync(snapFile, 'utf8') : 0) + 1).padStart(8, '0');
      fs.writeFileSync(snapFile, String(Number(snap.slice(1))));
      const chrome = [{ element_index: 0, role: 'AXTextField', label: 'Barra de direcciones', value: url, in_web_content: false, depth: 2 }];
      const elements = [...chrome, ...result].map(e => ({ ...e, element_token: `${snap}:${e.element_index}` }));
      out({ snapshot_id: snap, pid: args.pid, window_id: args.window_id, tree_format: 'elements', elements, truncated: false });
    }
    case 'click': {
      await cdp(`${el(args.element_token)}.click()`);
      out({ delivery: { mode: 'background' }, effect: 'unverifiable', route: 'accessibility', summary: 'Sent' });
    }
    case 'type_text': {
      await cdp(`(() => { const e = ${el(args.element_token)}; e.focus(); e.value += ${JSON.stringify(args.text)}; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      out({ delivery: { delivered_count: args.text.length, mode: 'background' }, effect: 'unverifiable', route: 'synthetic_events' });
    }
    case 'set_value': {
      await cdp(`(() => { const e = ${el(args.element_token)}; if (e.tagName === 'SELECT') { const o = [...e.options].find(o => o.text === ${JSON.stringify(args.value)}); if (o) e.value = o.value; } else e.value = ${JSON.stringify(args.value)}; e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      out({ effect: 'verified', route: 'accessibility' });
    }
    case 'press_key': {
      if (args.key === 'return' && args.element_token) await cdp(`(() => { const e = ${el(args.element_token)}; e.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); if (e.form) e.form.requestSubmit(); })()`);
      out({ delivery: { mode: 'background' }, effect: 'unverifiable', escalation: { reason: 'delivery_failed', target: 'foreground' }, route: 'synthetic_events' });
    }
    case 'scroll': out({ delivery: { mode: 'background' }, effect: 'unverifiable' });
    default: process.stderr.write(`Unknown tool: ${tool}\n`); process.exit(64);
  }
})().catch(e => out({ status: 'refused', refusal: { code: 'fake_error', message: String(e) } }, 1));
