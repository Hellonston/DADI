import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { listen } from './http-listener.mjs';
import { isVerifiedEntry } from '../build/build.mjs';
import { legacyOperation } from '../../fixtures/legacy/legacy-operation.mjs';

function content(schema) {
  return { 'application/json': { schema: z.toJSONSchema(schema) } };
}

class InvalidOperationInput extends Error {}

function trustedContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) throw Error('Trusted connection context must be an object');
  return context;
}

function assertUniqueNames(entries) {
  const names = new Set();
  for (const entry of entries) {
    if (names.has(entry.draft.name)) throw Error('Duplicate operation name: ' + entry.draft.name);
    names.add(entry.draft.name);
  }
}

function assertCompiledOperation(operation) {
  if (typeof operation?.invoke !== 'function' ||
      typeof operation.inputSchema?.safeParseAsync !== 'function' ||
      typeof operation.outputSchema?.safeParseAsync !== 'function')
    throw Error('Compiled operations require inputSchema, outputSchema and invoke');
}

async function invokeOperation(operation, args, connection) {
  const input = await operation.inputSchema.safeParseAsync(args);
  if (!input.success) throw new InvalidOperationInput('Invalid operation input');
  const result = await operation.invoke(input.data, connection);
  const output = await operation.outputSchema.safeParseAsync(result);
  if (!output.success) throw Error('Operation result does not match its output schema');
  return output.data;
}

function publicError(error) {
  return error.code === 'outcome_unknown'
    ? { error: 'outcome_unknown', retryable: false }
    : { error: 'portal_error' };
}

export async function createCatalog(portalUrl, entries, executeBinding, resultSchema, context = {}) {
  assertUniqueNames(entries);
  const compiled = entries.map(entry => entry.operation ? entry : {
    ...entry, operation: legacyOperation(entry.mapping, executeBinding, resultSchema)
  });
  return createCompiledCatalog(portalUrl, compiled, { context });
}

export function createVerifiedCatalog(portalUrl, results, options) {
  const entries = results.filter(result => result.decision === 'verified' && isVerifiedEntry(result.entry))
    .map(result => result.entry);
  return createCompiledCatalog(portalUrl, entries, options);
}

export async function createCompiledCatalog(portalUrl, entries, { context = {} } = {}) {
  assertUniqueNames(entries);
  const operations = entries.map(({ draft, mapping, operation }) => {
    assertCompiledOperation(operation);
    return { name: draft.name, description: draft.description, actionId: mapping.actionId, revision: mapping.revision, operation };
  });
  const connection = { origin: portalUrl, context: trustedContext(context) };

  const app = express();
  app.use(express.json());
  app.get('/catalog', (_req, res) => res.json(operations.map(({ name, description, actionId, revision }) => ({
    operationId: name, actionId, revision, path: '/api/' + name, method: 'POST', description
  }))));

  const paths = {};
  app.get('/openapi.json', (_req, res) => res.json({ openapi: '3.1.0',
    info: { title: 'Local application catalog', version: '1' }, paths }));
  for (const { name, description, operation } of operations) {
    paths['/api/' + name] = { post: { operationId: name, description,
      requestBody: { required: true, content: content(operation.inputSchema) },
      responses: { 200: { description: 'Portal result', content: content(operation.outputSchema) },
        400: { description: 'Invalid input' }, 502: { description: 'Portal error' } } } };
    app.post('/api/' + name, async (req, res) => {
      try { res.json(await invokeOperation(operation, req.body, connection)); }
      catch (error) {
        if (error instanceof InvalidOperationInput) return res.status(400).json({ error: 'invalid_input' });
        res.status(502).json(publicError(error));
      }
    });
  }

  app.post('/mcp', async (req, res) => {
    const server = new McpServer({ name: 'local-catalog', version: '1' });
    for (const { name, description, operation } of operations) {
      server.registerTool(name, { description, inputSchema: operation.inputSchema, outputSchema: operation.outputSchema }, async args => {
        try {
          const result = await invokeOperation(operation, args, connection);
          return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(publicError(error)) }] };
        }
      });
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  return listen(app);
}
