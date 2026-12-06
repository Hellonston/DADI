// Script injected into every page and frame. It logs what the person does (clicks, submits, changes) and, in the top frame,
// shows a small DADI toolbar to move between passes and to finish. Password fields never send their value.
export const INIT_SCRIPT = `(() => {
  if (window.__dadiInit) return; window.__dadiInit = true;
  const isButton = el => el.tagName === 'BUTTON' || (el.tagName === 'INPUT' && /^(submit|button|reset|image)$/i.test(el.type || ''));
  const clean = s => (s || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
  const label = el => {
    if (!el) return '';
    const value = isButton(el) ? el.value : '';
    return clean(el.innerText || value || el.getAttribute('aria-label') || el.getAttribute('title') || el.name || el.id || '');
  };
  const fieldLabel = el => {
    try {
      if (el.labels && el.labels.length) return clean(el.labels[0].innerText);
      const lbl = el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lbl) return clean(lbl.innerText);
      const cell = el.closest('td'); const prev = cell && cell.previousElementSibling;
      return prev ? clean(prev.innerText) : null;
    } catch (e) { return null; }
  };
  const desc = el => {
    if (!el || !el.tagName) return {};
    const field = /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName);
    return { tag: el.tagName.toLowerCase(), type: el.type || null, text: field && !isButton(el) ? '' : label(el),
             name: el.name || null, id: el.id || null, field_label: field ? fieldLabel(el) : null,
             placeholder: el.getAttribute && el.getAttribute('placeholder') || null,
             form: el.form ? (el.form.getAttribute('action') || el.form.id || null) : null };
  };
  const fromToolbar = e => (e.composedPath ? e.composedPath() : []).some(n => n && n.tagName === 'DADI-TOOLBAR');
  const send = (kind, el, extra) => { try { window.__dadiLog({ kind, t: Date.now(), page: location.href, el: desc(el), ...(extra || {}) }); } catch (e) {} };
  document.addEventListener('click', e => {
    if (fromToolbar(e)) return;
    const el = e.target.closest && e.target.closest('button,a,input,select,label,[role=button],[onclick],td,li') || e.target;
    send('click', el);
  }, true);
  document.addEventListener('submit', e => send('submit', e.target), true);
  // Enter in a field often submits through JavaScript with no submit event: log it as its own step.
  document.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || fromToolbar(e) || e.isComposing) return;
    const el = e.target;
    if (el && /^(INPUT|SELECT)$/.test(el.tagName || '')) send('key', el, { key: 'Enter' });
  }, true);
  document.addEventListener('change', e => {
    if (fromToolbar(e)) return;
    const el = e.target;
    if (el.type === 'password') { send('change', el, { value: '***' }); return; }
    let v = el.tagName === 'SELECT' ? (el.selectedOptions[0] ? el.selectedOptions[0].text : el.value) : (el.type === 'checkbox' || el.type === 'radio') ? String(el.checked) : el.value;
    send('change', el, { value: String(v).slice(0, 200) });
  }, true);
  window.__dadiMark = intent => send('intent', null, { intent: String(intent) });

  if (window.top !== window) return;
  const mount = () => {
    if (!document.body || document.querySelector('dadi-toolbar')) return;
    const host = document.createElement('dadi-toolbar');
    host.setAttribute('style', 'all:initial;position:fixed;left:8px;bottom:8px;z-index:2147483647;');
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = '<style>' +
      '.b{font:12px -apple-system,system-ui,sans-serif;display:flex;gap:6px;align-items:center;background:#111;color:#fff;padding:6px 8px;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,.35);opacity:.92}' +
      '.d{width:8px;height:8px;border-radius:50%;background:#e33;animation:p 1.2s infinite}@keyframes p{50%{opacity:.3}}' +
      'button{font:12px -apple-system,system-ui,sans-serif;border:0;border-radius:5px;padding:4px 8px;cursor:pointer;background:#333;color:#fff}' +
      'button:hover{background:#555}button.f{background:#0a7}</style>' +
      '<div class="b"><span class="d"></span><span>DADI rec <b class="p">...</b></span>' +
      '<button data-c="next-pass">Next pass</button><button data-c="error-pass">Error pass</button><button data-c="mark">Mark step</button><button class="f" data-c="finish">Finish</button></div>';
    const pass = root.querySelector('.p');
    const upd = s => { if (s && pass) pass.textContent = s; };
    root.addEventListener('click', e => {
      const b = e.target.closest && e.target.closest('button'); if (!b) return;
      e.preventDefault(); e.stopPropagation();
      try { window.__dadiControl(b.dataset.c).then(upd); } catch (err) {}
    });
    document.body.appendChild(host);
    try { window.__dadiControl('status').then(upd); } catch (err) {}
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
  setInterval(mount, 2000);
})();`;

// Run inside the page (and each frame) at snapshot time: visible text runs and form fields, with their boxes.
// Only the boxes of sensitive ones are blacked out later; the text itself never leaves memory unanonymized.
export const COLLECT_SCRIPT = `() => {
  const vw = innerWidth, vh = innerHeight, texts = [], inputs = [];
  const vis = b => b.width > 0 && b.height > 0 && b.bottom > 0 && b.right > 0 && b.top < vh && b.left < vw;
  const R = b => ({ x: b.x, y: b.y, w: b.width, h: b.height });
  const root = document.body || document.documentElement;
  if (root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n, count = 0;
    while ((n = walker.nextNode()) && count < 12000) {
      const t = n.nodeValue; if (!t || !t.trim()) continue;
      const p = n.parentElement; if (!p || p.closest('script,style,noscript,dadi-toolbar,option')) continue;
      const r = document.createRange(); r.selectNodeContents(n);
      const rects = [...r.getClientRects()].filter(vis).map(R);
      if (rects.length) { texts.push({ t: t.slice(0, 1000), r: rects }); count++; }
    }
  }
  for (const el of document.querySelectorAll('input,textarea,select')) {
    const type = el.tagName === 'SELECT' ? 'select' : el.tagName === 'TEXTAREA' ? 'textarea' : (el.type || 'text').toLowerCase();
    if (/^(hidden|submit|button|reset|image|checkbox|radio)$/.test(type)) continue;
    const b = el.getBoundingClientRect(); if (!vis(b)) continue;
    let label = '';
    try { label = el.labels && el.labels[0] ? el.labels[0].innerText : ''; } catch (e) {}
    const v = type === 'password' ? '' : type === 'select' ? (el.selectedOptions[0] ? el.selectedOptions[0].text : '') : (el.value || '');
    inputs.push({ name: el.name || '', id: el.id || '', type, ph: el.getAttribute('placeholder') || '', label: (label || '').slice(0, 80), v: v.slice(0, 300), r: R(b) });
  }
  return { texts, inputs, dpr: devicePixelRatio || 1 };
}`;

export const HIDE_TOOLBAR_CSS = 'dadi-toolbar{display:none!important}';
