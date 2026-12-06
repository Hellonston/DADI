import { listen } from '../../src/catalog/http-listener.mjs';
import { applicationSnapshot, reviewApplicationEvidence } from './fixture-evidence.mjs';
import express from 'express';

export const ids = ['00142', '00143'];
export async function createPortal({ saveAlsoSubmits = false, reference = false, submittedId } = {}) {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  let cases;
  function reset() {
    cases = new Map(ids.map(id => [id, { id, status: id === submittedId ? 'submitted' : 'draft', submissions: Number(id === submittedId) }]));
  }
  reset();
  if (reference) app.get('/reference-state', (_req,res) => res.json([...cases.values()]));
  app.get('/', (_req, res) => res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>Applications · Local portal</title>
    <style>body{font:18px/1.6 system-ui;background:#f5f4ef;color:#192d32;max-width:48rem;margin:7vh auto;padding:1rem}
    article{border-top:1px solid #b7c5bd;padding:1.2rem 0}button{padding:.65rem 1rem;margin-right:.6rem;cursor:pointer}
    button:last-child{background:#154d42;color:white;border:1px solid #154d42}h1{font-size:3rem;margin:0}</style>
    <main><h1>Applications</h1>${[...cases.values()].map(c => `<article data-case="${c.id}"><h2>Application ${c.id}</h2>
    <p>Status: <strong>${c.status}</strong> · Receipts: ${c.submissions}</p><form action="/workflow" method="post">
    <input type="hidden" name="case_no" value="${c.id}"><button name="command" value="keep">Save draft</button>
    <button name="command" value="file">Submit</button></form></article>`).join('')}</main></html>`));
  app.post('/workflow', (req, res) => {
    const c = cases.get(req.body.case_no);
    if (!c || !['file', 'keep'].includes(req.body.command)) return res.sendStatus(400);
    if (req.body.command === 'file' || saveAlsoSubmits) { c.status = 'submitted'; c.submissions++; }
    if (req.accepts(['json', 'html']) === 'html') return res.redirect(303, '/');
    res.json({ case_no: c.id, accepted: true });
  });
  app.get('/lookup', (req, res) => {
    const c = cases.get(req.query.case_no);
    if (!c) return res.sendStatus(404);
    res.json({ case_no: c.id, state_label: c.status });
  });
  return { ...await listen(app), reviewEvidence: reviewApplicationEvidence, sourceSnapshot:applicationSnapshot, reset, snapshot: () => structuredClone([...cases.values()]) };
}
