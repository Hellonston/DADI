import { z } from 'zod';

const input = z.object({ applicationId: z.string().min(1) }).strict();

export function outputFor(mapping) {
  return mapping.actionId === 'act_17'
    ? z.object({ applicationId: z.string(), status: z.string() })
    : z.object({ applicationId: z.string(), accepted: z.literal(true) });
}

export function legacyOperation(mapping, executeBinding, resultSchema = outputFor) {
  return {
    inputSchema: input,
    outputSchema: resultSchema(mapping),
    invoke: async ({ applicationId }, { origin }) => {
      if (executeBinding) return executeBinding(mapping, { applicationId });
      const req = mapping.request;
      const url = new URL(req.path, origin);
      if (url.origin !== origin || !['/workflow', '/lookup'].includes(url.pathname)) throw Error('Unrecognized fixture route');
      const params = new URLSearchParams({ [req.field]: applicationId, ...req.constants });
      const options = { method: req.method, headers: { Accept: 'application/json' }, redirect: 'error' };
      if (req.method === 'GET') url.search = params;
      else options.body = params;
      const res = await fetch(url, options);
      if (!res.ok) throw Error('Portal rejected request');
      const data = await res.json();
      if (data.case_no !== applicationId) throw Error('Portal returned another record');
      if (mapping.actionId === 'act_17' && typeof data.state_label === 'string') return { applicationId, status: data.state_label };
      if (mapping.actionId === 'act_42' && data.accepted === true) return { applicationId, accepted: true };
      throw Error('Unexpected portal result');
    }
  };
}
