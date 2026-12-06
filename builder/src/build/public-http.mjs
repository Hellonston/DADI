import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { challengePage } from './html-table.mjs';

const portals = new Map();
const limit = 2 * 1024 * 1024;
const mimePattern = {html:/^text\/html(?:\s*;|$)/i,json:/^application\/(?:json|[\w.+-]+\+json)(?:\s*;|$)/i};
const accepted = {html:'text/html',json:'application/json'};

export function publicGetUrl(step, origin, value) {
  const url = new URL(step.pathInput ? step.path.replace('{route_value}',value) : step.path,origin);
  if (url.origin !== new URL(origin).origin) throw Error('Public GET path attempts to change origin');
  for (const [field,source] of Object.entries(step.query ?? {}))
    url.searchParams.append(field,String('input' in source ? value : source.literal));
  return url;
}

export async function readPublic(url, format) {
  if (!['https:','http:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw Error('Public GET requires an HTTP URL without credentials or fragments');
  const state = portals.get(url.origin) ?? {queue:Promise.resolve(), next:0};
  portals.set(url.origin,state);
  const request = state.queue.then(async () => {
    if (state.stopped) throw Error(state.stopped);
    if (Date.now() < state.next) await wait(state.next - Date.now());
    try {
      const startedAt = new Date().toISOString();
      const response = await fetch(url,{method:'GET',credentials:'omit',redirect:'manual',
        signal:AbortSignal.timeout(8000),headers:{accept:accepted[format]}});
      if ([401,403,429].includes(response.status)) state.stopped = 'Public GET stopped at HTTP ' + response.status;
      if (response.headers.get('cf-mitigated') === 'challenge') state.stopped = 'Public GET stopped at a challenge page';
      const mime = response.headers.get('content-type') ?? '';
      const html = mimePattern.html.test(mime);
      const invalid = () => Error('Public GET requires a successful ' + format + ' response (HTTP ' + response.status + ')');
      if (state.stopped || (response.status >= 300 && response.status < 400) ||
          (!html && (!response.ok || !mimePattern[format].test(mime)))) {
        await response.body?.cancel();
        throw state.stopped ? Error(state.stopped) : invalid();
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit) throw Error('Public GET response exceeds the size limit');
        chunks.push(chunk);
      }
      const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(response.headers.get('content-type'))?.[1] ?? 'utf-8';
      const bytes = Buffer.concat(chunks);
      const text = new TextDecoder(charset).decode(bytes);
      if (html && challengePage(text)) {
        state.stopped = 'Public GET stopped at a challenge page';
        throw Error(state.stopped);
      }
      if (!response.ok) throw invalid();
      if (!mimePattern[format].test(mime)) throw Error('Public GET returned an unexpected response format');
      const headers = Object.fromEntries(['content-type','date','etag','last-modified','cache-control']
        .filter(name => response.headers.has(name)).map(name => [name,response.headers.get(name)]));
      return {text,status:response.status,startedAt,headers,sha256:createHash('sha256').update(bytes).digest('hex')};
    } finally {
      state.next = Date.now() + 1000;
    }
  });
  state.queue = request.catch(() => {});
  return request;
}

const safeHeader = /^(?:accept(?:-language|-encoding)?|user-agent|host|connection|cache-control|pragma|upgrade-insecure-requests|sec-(?:ch-ua|fetch-)[\w-]*|sec-ch-ua)$/i;

export function* capturedReadBodies(entries, url, format, {stateless = false} = {}) {
  for (const {request,response} of entries ?? []) {
    if (request?.url !== url || request.method !== 'GET' || request.postData ||
        (stateless && (request.cookies?.length || !Array.isArray(request.headers) ||
          !request.headers.every(({name}) => safeHeader.test(name)))) ||
        response?.status < 200 || response?.status >= 300 || !Number.isInteger(response?.status) ||
        response.redirectURL || !mimePattern[format].test(response.content?.mimeType ?? '') ||
        response.headers?.some(({name,value}) => name.toLowerCase() === 'cf-mitigated' && value === 'challenge')) continue;
    const {text,encoding} = response.content;
    if (typeof text !== 'string' || text.length > limit || (encoding && encoding !== 'base64')) continue;
    const body = encoding === 'base64' ? Buffer.from(text,'base64').toString('utf8') : text;
    if (format !== 'html' || !challengePage(body)) yield body;
  }
}

export function capturedPublicBody(entries, url, format) {
  return capturedReadBodies(entries,url,format,{stateless:true}).next().value ?? null;
}
