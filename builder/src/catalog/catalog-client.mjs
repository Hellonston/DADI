import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export async function invokeCatalog(catalog, name, args, surface) {
  if (surface === 'http') {
    const requestOptions = {signal:AbortSignal.timeout(5000),redirect:'error'};
    const discovery = await fetch(catalog.url + '/openapi.json',requestOptions);
    if (!discovery.ok) throw Error('OpenAPI discovery failed with ' + discovery.status);
    const spec = await discovery.json();
    const route = Object.entries(spec.paths).find(([, op]) => op.post?.operationId === name)?.[0];
    if (!route) throw Error('Missing OpenAPI operation');
    const res = await fetch(catalog.url + route, { ...requestOptions, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
    if (!res.ok) throw Error('HTTP candidate failed with ' + res.status);
    return res.json();
  }
  const client = new Client({ name: 'fixture-verifier', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', catalog.url), {
      requestInit:{signal:AbortSignal.timeout(5000),redirect:'error'}
    }));
    const list = await client.listTools();
    if (!list.tools.some(tool => tool.name === name)) throw Error('Missing MCP tool');
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw Error('MCP candidate returned an error');
    return result.structuredContent;
  } finally { await client.close(); }
}
