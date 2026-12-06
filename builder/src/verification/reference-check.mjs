import { isDeepStrictEqual } from 'node:util';
import { createCompiledCatalog } from '../catalog/catalog.mjs';
import { invokeCatalog } from '../catalog/catalog-client.mjs';
import { documentDigest } from './evidence.mjs';

const activeOrigins = new Map();

function sandboxURL(origin, path) {
  const base = new URL(origin);
  const url = new URL(path, base);
  if (!['127.0.0.1', '[::1]'].includes(base.hostname) || base.protocol !== 'http:' ||
      url.origin !== base.origin || base.username || base.password || url.username || url.password) {
    throw Error('Acceptance checks require an isolated loopback origin');
  }
  return url;
}

async function observe(origin, path) {
  const response = await fetch(sandboxURL(origin, path), { redirect:'error', signal:AbortSignal.timeout(5000) });
  if (!response.ok) throw Error('Reference observation is unavailable');
  return response.json();
}

function variesIndependently(cases, fields, field, observations, requiredValue) {
  return cases.some((left, index) => cases.slice(index + 1).some(right =>
    observations.every(values => values.includes(left.args[field]) && values.includes(right.args[field])) &&
    (requiredValue === undefined || [left.args[field],right.args[field]].includes(requiredValue)) &&
    !isDeepStrictEqual(left.args[field], right.args[field]) &&
    fields.every(other => other === field || isDeepStrictEqual(left.args[other], right.args[other])) &&
    !isDeepStrictEqual(left.expected, right.expected)));
}

function resultMatches(request, value, {type,from}) {
  if (type !== 'table_rows') return typeof value === type;
  const columns = request.steps.find(step => step.id === from.previous?.[0])?.htmlTable?.columns;
  return Boolean(columns && Array.isArray(value) && value.length && value.every(row =>
    row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).length === columns.length &&
    columns.every(column => Object.hasOwn(row,column) && typeof row[column] === 'string')));
}

export function referenceGap(reference, request, mappedEffect) {
  const { cases, effect } = reference;
  if (!['read','write'].includes(effect)) return 'Which effect does the independent reference establish?';
  if (mappedEffect && effect !== mappedEffect) return 'Which independent observation resolves the conflicting action effects?';
  if (!Array.isArray(cases) || !cases.length) return 'Which independent case establishes the result?';
  const inputs = new Set();
  for (const item of cases) {
    if (!item || !Object.hasOwn(item,'expected') || !item.args || typeof item.args !== 'object' || Array.isArray(item.args))
      return 'Which input and result define the reference case?';
    inputs.add(documentDigest(item.args));
    const o = item.observation;
    if (typeof o?.path !== 'string' || !o.path.startsWith('/') || o.path.startsWith('//') ||
        !Object.hasOwn(o,'before') || !Object.hasOwn(o,'after'))
      return 'Which independent readback establishes initial and final state, including control records?';
    if (isDeepStrictEqual(o.before,o.after) !== (effect === 'read'))
      return 'Which reference case distinguishes the expected effect from a wrong or missing mutation?';
  }
  const fields = Object.keys(request.input);
  if (fields.length && inputs.size < 2)
    return 'Which second distinct input rules out a binding fixed to the first target?';
  if (effect === 'read' && fields.length) {
    const outputs = Object.entries(request.output);
    if (cases.some(({args, expected}) =>
      Object.keys(args).length !== fields.length ||
      fields.some(field => !Object.hasOwn(args, field) || typeof args[field] !== request.input[field]) ||
      !expected || typeof expected !== 'object' || Array.isArray(expected) ||
      Object.keys(expected).length !== outputs.length ||
      outputs.some(([field, definition]) => !Object.hasOwn(expected, field) || !resultMatches(request,expected[field],definition))))
      return 'Which two-input references use the same declared input and result schemas?';
    const unverified = fields.filter(field => {
      const observed = request.steps.map(step => step.pathInput ?? step.queryInput)
        .filter(binding => binding?.input === field).map(binding => binding.observed);
      const bound = observed.length || request.steps.some(step => [...Object.values(step.query ?? {}), ...Object.values(step.body ?? {})]
        .some(source => source.input === field));
      const published = request.session === 'public_get' ? observed.flat() : [];
      return !bound || (published.length
        ? !published.every(value => variesIndependently(cases, fields, field, observed, value))
        : !variesIndependently(cases, fields, field, observed));
    });
    if (unverified.length)
      return 'Which independent read cases vary each unverified input and change the result: ' + unverified.join(', ') + '?';
  }
  return null;
}

async function runCase(entry, reference, item, surface, usedOrigins) {
  const sandbox = await reference.open();
  let catalog, origin, lease;
  try {
    origin = sandboxURL(sandbox.url, '/').origin;
    const other = activeOrigins.get(origin);
    if (other) other.shared = true;
    if (other || usedOrigins.has(origin)) throw Error('Reference reused an acceptance sandbox');
    lease = {shared:false};
    activeOrigins.set(origin, lease);
    usedOrigins.add(origin);
    const { path, before, after } = item.observation;
    if (!isDeepStrictEqual(await observe(origin,path),before))
      return {decision:'verification_incomplete', reason:'Reference initial state did not match'};
    catalog = await createCompiledCatalog(origin,[entry],{context:sandbox.context});
    const actual = await invokeCatalog(catalog,entry.draft.name,item.args,surface);
    if (!isDeepStrictEqual(actual,item.expected))
      return {decision:'binding_mismatch', reason:'Returned values differ'};
    if (!isDeepStrictEqual(await observe(origin,path),after))
      return {decision:'binding_mismatch', reason:'Observed effect differs'};
    return {decision:'verified'};
  } finally {
    try {
      try { await catalog?.close(); } finally { await sandbox.close(); }
    } finally {
      if (lease) activeOrigins.delete(origin);
      if (lease?.shared) throw Error('Concurrent acceptance cases shared a sandbox');
    }
  }
}

export async function checkReference(entry, reference) {
  const checks = [];
  const usedOrigins = new Set();
  for (const [index,item] of reference.cases.entries()) {
    for (const surface of ['http','mcp']) {
      let report;
      try {
        report = await runCase(entry,reference,item,surface,usedOrigins);
      } catch (error) {
        report = {decision:'verification_incomplete',reason:error.message};
      }
      checks.push({case:index,surface,...report});
      if (report.decision !== 'verified') return {...report, checks};
    }
  }
  return {decision:'verified',checks};
}
