import { z } from 'zod';
import { projectHtmlTable } from './html-table.mjs';
import { publicGetUrl, readPublic } from './public-http.mjs';

const blockedKeys = new Set(['__proto__', 'constructor', 'prototype']);
const fieldName = z.string().min(1).refine(
  value => !blockedKeys.has(value) && !/[\u0000-\u001f\u007f]/.test(value),
  'field names must be printable data keys'
);
const primitiveType = z.enum(['string', 'number', 'boolean']);
const resultType = z.union([primitiveType,z.literal('table_rows')]);
const primitiveValue = z.union([z.string(), z.number(), z.boolean()]);
const routeValue = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/);
const routeSlot = '{route_value}';
const sourceSchema = z.union([
  z.strictObject({ input: fieldName }),
  z.strictObject({ context: fieldName }),
  z.strictObject({ literal: primitiveValue }),
  z.strictObject({ runtime: z.enum(['epoch_ms', 'epoch_seconds']) }),
  z.strictObject({ previous: z.tuple([fieldName, fieldName]) })
]);
const stepSchema = z.strictObject({
  id: fieldName,
  method: z.enum(['GET', 'POST']),
  path: fieldName,
  pathInput: z.strictObject({input:fieldName, observed:z.array(routeValue).min(2)}).optional(),
  queryInput: z.strictObject({input:fieldName, observed:z.array(z.string().min(1).max(160)).length(2)}).optional(),
  query: z.record(fieldName, sourceSchema).optional(),
  encoding: z.enum(['form','json']).optional(),
  body: z.record(fieldName, sourceSchema).optional(),
  outputs: z.record(fieldName, resultType),
  htmlTable: z.strictObject({columns:z.array(fieldName).min(2),task:z.string()}).optional()
});
const contractSchema = z.strictObject({
  version: z.literal(1),
  session: z.literal('public_get').optional(),
  input: z.record(fieldName, primitiveType),
  output: z.record(fieldName, z.strictObject({ type: resultType, from: sourceSchema })),
  steps: z.array(stepSchema).min(1)
});

function isPrimitive(value) {
  return typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value));
}

function hasType(value, type) {
  return type === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === type;
}

function schemaFor(type) {
  if (type === 'string') return z.string();
  if (type === 'number') return z.number();
  return z.boolean();
}

function validatePath(path, stepId) {
  const label = 'step ' + stepId + ' path';
  if (!/^\/(?!\/)[A-Za-z0-9._~/-]*$/.test(path) || path.split('/').some(part => part === '.' || part === '..'))
    throw new TypeError(label + ' must be a static origin-relative path');
}

function validateSource(source, input, availableSteps, label, recordContext, expectedType = null) {
  let sourceType = null;
  if ('input' in source) {
    if (!Object.hasOwn(input, source.input)) throw new TypeError(label + ' references unknown input field ' + source.input);
    sourceType = input[source.input];
  } else if ('context' in source) {
    recordContext(source.context, expectedType);
  } else if ('literal' in source) {
    sourceType = typeof source.literal;
  } else if ('runtime' in source) {
    sourceType = 'number';
  } else {
    const [stepId, outputField] = source.previous;
    const outputs = availableSteps.get(stepId);
    if (!outputs) throw new TypeError(label + ' references unknown or forward step ' + stepId);
    if (!outputs.has(outputField)) throw new TypeError(label + ' references unknown output ' + stepId + '.' + outputField);
    sourceType = outputs.get(outputField);
  }
  if (expectedType && sourceType && sourceType !== expectedType)
    throw new TypeError(label + ' resolves to ' + sourceType + ' but requires ' + expectedType);
}

function validateContract(contract) {
  const contextTypes = new Map();
  const recordContext = (field, expectedType) => {
    if (!contextTypes.has(field)) {
      contextTypes.set(field, expectedType);
      return;
    }
    const existing = contextTypes.get(field);
    if (existing === null && expectedType) contextTypes.set(field, expectedType);
    else if (existing && expectedType && existing !== expectedType)
      throw new TypeError('context field ' + field + ' is used with incompatible output types');
  };
  const input = contract.input;
  const steps = new Map();
  if (contract.session === 'public_get' && (
      contract.steps.length !== 1 || contract.steps[0].method !== 'GET'))
    throw new TypeError('Public HTTP requires a standalone GET');
  for (const step of contract.steps) {
    if (step.queryInput || (contract.session === 'public_get' && Object.keys(step.query ?? {}).length)) {
      const binding = step.queryInput;
      const sources = Object.values(step.query ?? {});
      if (contract.session !== 'public_get' || !binding || step.pathInput ||
          !Object.hasOwn(input,binding.input) || input[binding.input] !== 'string' || Object.keys(input).length !== 1 ||
          binding.observed[0] === binding.observed[1] ||
          sources.filter(source => source.input === binding.input).length !== 1 ||
          sources.some(source => source.input !== binding.input && typeof source.literal !== 'string'))
        throw new TypeError('Invalid observed public GET query input');
    }
    if (step.htmlTable ? (contract.session !== 'public_get' || step.outputs.rows !== 'table_rows' ||
        Object.keys(step.outputs).length !== 1 || new Set(step.htmlTable.columns).size !== step.htmlTable.columns.length)
      : Object.values(step.outputs).includes('table_rows')) throw new TypeError('Invalid HTML table schema');
    if (steps.has(step.id)) throw new TypeError('duplicate step id ' + step.id);
    if (step.pathInput) {
      if (step.method !== 'GET' || step.path.split(routeSlot).length !== 2 ||
          new Set(step.pathInput.observed).size !== step.pathInput.observed.length ||
          !Object.hasOwn(input,step.pathInput.input) || input[step.pathInput.input] !== 'string')
        throw new TypeError('Invalid observed read route input');
      for (const value of step.pathInput.observed) validatePath(step.path.replace(routeSlot,value), step.id);
    } else validatePath(step.path, step.id);
    if (step.method === 'GET' && step.body !== undefined) throw new TypeError('GET step ' + step.id + ' cannot declare a body');
    if (step.encoding && !step.body) throw new TypeError('Body encoding requires a body on step ' + step.id);
    for (const field of Object.keys(step.query ?? {})) {
      if (Object.hasOwn(step.body ?? {},field)) throw new TypeError('Duplicate wire field on step ' + step.id + ': ' + field);
    }
    for (const [location, mappings] of [['query', step.query], ['body', step.body]]) {
      for (const [wireField, source] of Object.entries(mappings ?? {}))
        validateSource(source, input, steps, 'step ' + step.id + ' ' + location + ' field ' + wireField, recordContext);
    }
    steps.set(step.id, new Map(Object.entries(step.outputs)));
  }
  for (const [field, output] of Object.entries(contract.output))
    validateSource(output.from, input, steps, 'output field ' + field, recordContext, output.type);
  if (contract.session === 'public_get' && contextTypes.size) throw new TypeError('Public HTTP cannot use trusted context');
  return contextTypes;
}

function assertDataKeys(value, path = 'contract', ancestors = new Set()) {
  if (!value || typeof value !== 'object') return;
  if (ancestors.has(value)) throw new TypeError('invalid operation contract: circular data is not supported');
  ancestors.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (blockedKeys.has(key)) throw new TypeError('invalid operation contract at ' + path + ': unsafe object key ' + key);
    assertDataKeys(child, path + '.' + key, ancestors);
  }
  ancestors.delete(value);
}

function parseContract(candidate) {
  assertDataKeys(candidate);
  const result = contractSchema.safeParse(candidate);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue.path.length ? issue.path.join('.') : 'contract';
    throw new TypeError('invalid operation contract at ' + path + ': ' + issue.message);
  }
  return result.data;
}

function validateOrigin(origin) {
  if (typeof origin !== 'string' || !/^\S+:\/\/[^\/?#]+\/?$/.test(origin)) throw new TypeError('origin must be a bare http(s) origin');
  let url;
  try {
    url = new URL(origin);
  } catch {
    throw new TypeError('origin must be a valid http(s) origin');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new TypeError('origin must be a bare http(s) origin without credentials, path, query, or fragment');
  return url.origin;
}

function prepareContext(contextTypes, context) {
  if (context === undefined || context === null) {
    if (contextTypes.size) throw new TypeError('trusted context is required before dispatch');
    return {};
  }
  if (typeof context !== 'object' || Array.isArray(context)) throw new TypeError('trusted context must be an object');
  const values = {};
  for (const [field, expectedType] of contextTypes) {
    if (!Object.hasOwn(context, field)) throw new TypeError('trusted context field ' + field + ' is required before dispatch');
    const value = context[field];
    if (!isPrimitive(value)) throw new TypeError('trusted context field ' + field + ' must be a string, number, or boolean');
    if (expectedType && !hasType(value, expectedType)) throw new TypeError('trusted context field ' + field + ' must be ' + expectedType);
    values[field] = value;
  }
  return values;
}

function resolveSource(source, input, context, steps, now) {
  if ('input' in source) return input[source.input];
  if ('context' in source) return context[source.context];
  if ('literal' in source) return source.literal;
  if ('runtime' in source) return source.runtime === 'epoch_ms' ? now : Math.floor(now / 1000);
  const [stepId, field] = source.previous;
  const step = steps.get(stepId);
  if (!step || !Object.hasOwn(step, field)) throw new Error('compiled reference is unavailable for ' + stepId + '.' + field);
  return step[field];
}

async function responseProjection(response, step) {
  const fields = Object.entries(step.outputs);
  if (!fields.length) return {};
  let data;
  try {
    data = await response.json();
  } catch (cause) {
    throw new Error('step ' + step.id + ' did not return valid JSON', { cause });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('step ' + step.id + ' did not return a JSON object');
  const projection = {};
  for (const [field, type] of fields) {
    if (!Object.hasOwn(data, field)) throw new Error('step ' + step.id + ' response omits required field ' + field);
    if (!hasType(data[field], type)) throw new Error('step ' + step.id + ' response field ' + field + ' must be ' + type);
    projection[field] = data[field];
  }
  return projection;
}

export function compileOperation(candidate) {
  const contract = parseContract(candidate);
  const contextTypes = validateContract(contract);
  const inputShape = Object.fromEntries(Object.entries(contract.input).map(([field, type]) => [field, schemaFor(type)]));
  for (const step of contract.steps) {
    const binding = step.pathInput ?? step.queryInput;
    if (binding) inputShape[binding.input] = contract.session === 'public_get' ? z.enum(binding.observed) : routeValue;
  }
  const outputShape = Object.fromEntries(Object.entries(contract.output).map(([field, output]) => [field,
    output.type === 'table_rows' ? z.array(z.strictObject(Object.fromEntries(
      contract.steps.find(step => step.id === output.from.previous?.[0]).htmlTable.columns.map(name => [name,z.string()])
    ))).min(1) : schemaFor(output.type)]));
  const inputSchema = z.strictObject(inputShape);
  const outputSchema = z.strictObject(outputShape);

  async function invoke(args, options = {}) {
    const input = inputSchema.parse(args);
    const origin = validateOrigin(options?.origin);
    const context = prepareContext(contextTypes, options?.context);
    const completed = new Map();
    const now = Date.now();
    let wrote = false;

    for (const step of contract.steps) {
      if (contract.session === 'public_get') {
        const binding = step.pathInput ?? step.queryInput;
        const url = publicGetUrl(step,origin,binding && input[binding.input]);
        const {text} = await readPublic(url,step.htmlTable ? 'html' : 'json');
        completed.set(step.id,step.htmlTable ? {rows:projectHtmlTable(text,step.htmlTable).rows} :
          await responseProjection({json:() => JSON.parse(text)},step));
        continue;
      }
      const path = step.pathInput ? step.path.replace(routeSlot, input[step.pathInput.input]) : step.path;
      const url = new URL(path, origin);
      if (url.origin !== origin) throw new Error('step ' + step.id + ' path attempts to change origin');
      for (const [wireField, source] of Object.entries(step.query ?? {})) {
        const value = resolveSource(source, input, context, completed, now);
        url.searchParams.append(wireField, String(value));
      }
      const init = { method: step.method, redirect: 'error', signal:AbortSignal.timeout(5000), headers: { accept: 'application/json' } };
      if (step.body !== undefined) {
        const body = Object.fromEntries(Object.entries(step.body).map(([field, source]) =>
          [field, resolveSource(source, input, context, completed, now)]));
        const json = step.encoding === 'json';
        init.body = json ? JSON.stringify(body) : new URLSearchParams(body);
        init.headers['content-type'] = json ? 'application/json' : 'application/x-www-form-urlencoded';
      }
      let response;
      try {
        response = await fetch(url, init);
        if (!response.ok) throw new Error('step ' + step.id + ' returned HTTP ' + response.status);
        wrote ||= step.method === 'POST';
        completed.set(step.id, await responseProjection(response, step));
      } catch (cause) {
        if (wrote || (step.method === 'POST' && (!response || response.status >= 500))) {
          throw Object.assign(new Error('Write outcome is uncertain. Check the portal before retrying.', {cause}),
            {code:'outcome_unknown'});
        }
        if (!response) throw new Error('step ' + step.id + ' failed before a valid response', {cause});
        throw cause;
      }
    }

    const output = {};
    for (const [field, definition] of Object.entries(contract.output))
      output[field] = resolveSource(definition.from, input, context, completed, now);
    return outputSchema.parse(output);
  }

  return Object.freeze({ inputSchema, outputSchema, invoke });
}
