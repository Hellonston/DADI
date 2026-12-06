// Script que se inyecta en cada página para registrar lo que hace la persona o el explorador.
const INIT = `(() => {
  const label = el => {
    if (!el) return '';
    const t = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.name || el.id || '').trim();
    return t.replace(/\\s+/g, ' ').slice(0, 80);
  };
  const desc = el => {
    if (!el || !el.tagName) return {};
    const lbl = el.id && document.querySelector('label[for="' + el.id + '"]');
    return { tag: el.tagName.toLowerCase(), type: el.type || null, text: label(el),
             name: el.name || null, id: el.id || null, field_label: lbl ? label(lbl) : null,
             form: el.form ? (el.form.getAttribute('action') || el.form.id || null) : null };
  };
  const send = (kind, el, extra) => { try { window.__dadiLog({ kind, t: Date.now(), page: location.href, el: desc(el), ...(extra||{}) }); } catch (e) {} };
  document.addEventListener('click', e => {
    const el = e.target.closest('button,a,input,select,[role=button],[onclick],td,li') || e.target;
    send('click', el);
  }, true);
  document.addEventListener('submit', e => send('submit', e.target), true);
  document.addEventListener('change', e => {
    const el = e.target; const sensitive = el.type === 'password';
    send('change', el, { value: sensitive ? '***' : String(el.value).slice(0, 60) });
  }, true);
  window.__dadiMark = intent => send('intent', null, { intent });
})();`;
module.exports = { INIT };
