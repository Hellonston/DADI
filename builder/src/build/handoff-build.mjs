import { buildCatalogRevisions } from './catalog-build.mjs';
import { documentDigest } from '../verification/evidence.mjs';
import { projectHtmlTable } from './html-table.mjs';
import { capturedPublicBody } from './public-http.mjs';

const part = value => value.replace(/~/g,'~0').replace(/\//g,'~1');
const primitive = value => ['string','number','boolean'].includes(typeof value);
const unbound = target => 'Which supported extraction or runtime context supplies ' + target + '?';

function recipe(action, replay, projection, handoff, captures) {
  const fail = question => ({question});
  if (action.status !== 'complete' || !action.outcome_evidence?.response?.ref)
    return fail(action.gaps?.[0] || 'Which executed request establishes the result of this action?');

  const op = replay.operations?.[action.action_id];
  if (op?.action_id !== action.action_id || op.revision !== action.revision || op.effect !== action.meaning.effect)
    return fail('Which replay recipe matches this exact mapped revision?');
  const mime = action.outcome_evidence.response.mime ?? '';
  const publicFormat = /^text\/html(?:\s*;|$)/i.test(mime) ? 'html' :
    /^application\/(?:json|[\w.+-]+\+json)(?:\s*;|$)/i.test(mime) ? 'json' : null;
  const publicRead = !handoff.connection?.login && !handoff.connection?.credential && action.meaning.effect === 'read' &&
    action.requests?.length === 1 && action.requests[0].method === 'GET' && !action.requests[0].query?.length &&
    (publicFormat === 'html' || (publicFormat === 'json' && (captures?.length || handoff.connection?.cookies?.length)));
  if (handoff.connection?.login || (!publicRead && handoff.connection?.cookies?.length))
    return fail('Which supported runtime session supplies this action?');
  if ((!publicRead || publicFormat !== 'html') && (!projection || !Object.keys(projection).length))
    return fail('Which reviewed response fields and types establish the result?');

  const input = Object.create(null), output = Object.create(null), steps = [];
  const completed = new Map(), consumed = new Set(), publicProofs = [];
  const effectRef = action.outcome_evidence.response.ref;
  for (const request of action.requests ?? []) {
    const prefix = 'replay.json#/operations/' + part(action.action_id) + '/steps/';
    const pointer = request.template?.startsWith(prefix) && request.template.slice(prefix.length);
    const recorded = /^\d+$/.test(pointer) && op.steps?.[Number(pointer)];
    if (!recorded || !Number.isInteger(recorded.har_index) || recorded.har_index !== request.har_index ||
        recorded.method !== request.method || recorded.status < 200 || recorded.status >= 300 || !recorded.status)
      return fail('Which successfully executed replay step defines ' + request.ref + '?');
    const url = new URL(request.url);
    const captured = new URL(recorded.url);
    const path = url.pathname.replace('%7Broute_value%7D','{route_value}');
    if (url.origin !== new URL(handoff.origin).origin || url.origin !== captured.origin ||
        path !== recorded.path_template || url.search || url.hash || url.username || url.password)
      return fail('Which original same-origin request defines ' + request.ref + '?');
    if (new Set(captured.searchParams.keys()).size !== [...captured.searchParams].length ||
        Object.keys(recorded.headers ?? {}).some(header => header.toLowerCase() !== 'accept'))
      return fail('Which supported wire recipe preserves the query and headers of ' + request.ref + '?');

    const step = {id:request.ref, method:request.method, path,
      query:Object.create(null), outputs:Object.create(null)};
    if (recorded.body_kind && recorded.body_kind !== 'none') {
      if (!['form','json'].includes(recorded.body_kind)) return fail(unbound(request.ref + '.body'));
      step.encoding = recorded.body_kind;
      step.body = Object.create(null);
    }
    const columns = new Set(recorded.response?.json_keys ?? []);
    const fields = Object.entries(recorded.fields ?? {});
    if ([...captured.searchParams.keys()].some(key => !Object.hasOwn(recorded.fields ?? {},'query.' + key)))
      return fail('Which binding supplies the captured query of ' + request.ref + '?');
    for (const [wireKey, field] of fields) {
      const target = request.ref + '.' + wireKey;
      const bindings = action.bindings?.filter(binding => binding.target === target);
      const b = bindings?.[0], destination = field.location === 'query' ? step.query : field.location === 'body' ? step.body : null;
      if (field.location === 'path' && typeof field.path_prefix === 'string' && typeof field.path_suffix === 'string') {
        const segment = step.path.split('/')[field.position];
        if (action.meaning.effect !== 'read' || step.method !== 'GET' || step.pathInput ||
            bindings?.length !== 1 || b.source !== 'caller' || b.question || !b.input || b.type !== 'string' ||
            segment !== field.path_prefix + '{route_value}' + field.path_suffix ||
            !Array.isArray(field.values) || new Set(field.values).size < 2 || !field.values.includes(field.sample) ||
            step.path.replace('{route_value}', field.sample) !== captured.pathname)
          return fail('Which observed sibling routes support ' + target + '?');
        input[b.input] = 'string';
        step.pathInput = {input:b.input,observed:field.values};
        consumed.add(b);
        continue;
      }
      if (bindings?.length !== 1 || !destination || b.question) return fail(b?.question || unbound(target));
      consumed.add(b);
      let source;
      if (b.source === 'caller' && b.input && b.type === 'string' && !b.accepts?.length) {
        const type = step.encoding === 'json' && field.location === 'body' && primitive(field.sample) ? typeof field.sample : 'string';
        if (input[b.input] && input[b.input] !== type) return fail(unbound(target));
        input[b.input] = type;
        source = {input:b.input};
      } else if (b.source === 'fixed_rule' && ['constant','button'].includes(field.kind) &&
          primitive(field.sample) && !/^<[^>]+>$/.test(String(field.sample))) {
        source = {literal:field.sample};
      } else if (b.source === 'runtime_state' && b.generator === 'timestamp' && field.kind === 'timestamp') {
        source = {runtime:/^\d{10}$/.test(String(field.sample)) ? 'epoch_seconds' : 'epoch_ms'};
      } else if (b.source === 'earlier_response' && b.from?.endsWith('.response')) {
        const earlier = completed.get(b.from.slice(0,-'.response'.length));
        const column = b.response_path;
        if (!earlier?.columns.has(column) || !/^\w+$/.test(column) || (earlier.step.outputs[column] && earlier.step.outputs[column] !== 'string'))
          return fail(unbound(target));
        earlier.step.outputs[column] = 'string';
        source = {previous:[earlier.step.id,column]};
      } else return fail(unbound(target));
      destination[field.field] = source;
    }
    if (step.id === effectRef) {
      if (publicRead) {
        if (captured.search || captured.hash || captured.username || captured.password || step.body ||
            (!step.pathInput && path !== captured.pathname))
          return fail('Which standalone public GET needs no session state?');
        const paths = step.pathInput ? step.pathInput.observed.map(value => path.replace('{route_value}',value)) : [path];
        const task = action.meaning.name;
        let table;
        for (const pathname of paths) {
          const target = new URL(pathname,url.origin);
          const body = target.origin === url.origin && capturedPublicBody(captures,target.href,publicFormat);
          if (typeof body !== 'string') return fail('Which captured public GETs establish success without cookies or session headers?');
          try {
            if (publicFormat === 'html') table = projectHtmlTable(body,{task,columns:table?.columns});
            else {
              const data = JSON.parse(body);
              if (!data || typeof data !== 'object' || Array.isArray(data) ||
                  Object.entries(projection).some(([key,type]) => !Object.hasOwn(data,key) || typeof data[key] !== type))
                throw Error('Invalid recorded JSON');
            }
          } catch {
            return fail('Which public result has a consistent schema across the captured routes?');
          }
          publicProofs.push(documentDigest({url:target.href,format:publicFormat,body}));
        }
        if (table) {
          step.htmlTable = {columns:table.columns,task};
          step.outputs.rows = 'table_rows';
          output.rows = {type:'table_rows',from:{previous:[step.id,'rows']}};
        }
      }
      if (!step.htmlTable) for (const [column,type] of Object.entries(projection)) {
        if (!columns.has(column)) return fail('Which recorded response contains ' + column + '?');
        step.outputs[column] = type;
        output[column] = {type,from:{previous:[step.id,column]}};
      }
    }
    completed.set(step.id,{step,columns});
    steps.push(step);
  }
  if (!Object.keys(output).length || action.bindings?.some(b => !consumed.has(b) &&
      !(b.target === 'req.*.header.Cookie' && b.source === 'portal_session')))
    return fail('Which complete request bindings and output belong to this revision?');
  return {request:{version:1,...(publicRead ? {session:'public_get'} : {}),input,output,steps},publicProofs};
}

export function handoffPacket(handoff, replay, action, projection, captures) {
  const {publicProofs,...result} = recipe(action,replay,projection,handoff,captures);
  return {portalRef:handoff.site,actionId:action.action_id,revision:action.revision,
    intent:action.meaning.name,effect:action.meaning.effect,
    requestRef:'replay.json#/operations/' + part(action.action_id),
    evidence:{capture:documentDigest(action),...(publicProofs?.length ? {publicGets:documentDigest(publicProofs)} : {})},
    ...result};
}

export async function buildHandoff(handoff, replay, owners = {}) {
  if (handoff.format !== 'dadi.handoff/1' || handoff.site !== replay.site)
    throw Error('A DADI handoff and replay for the same portal are required');
  const actions = new Map(handoff.actions.map(action => [action.action_id,action]));
  const keys = handoff.actions.map(action => ({portalRef:handoff.site,actionId:action.action_id,revision:action.revision}));
  return buildCatalogRevisions(keys,{
    async loadMapping(key) {
      const action = actions.get(key.actionId);
      const projection = action.status === 'complete' ? await owners.loadProjection?.(key) : null;
      return handoffPacket(handoff,replay,action,projection,owners.captureEntries);
    },
    sourceSnapshot:owners.sourceSnapshot ?? (() => null),
    reviewEvidence:owners.reviewEvidence ?? (() => 'Which independent review supports this mapped revision?'),
    loadReference:owners.loadReference ?? (() => null),
    designer:owners.designer ?? (() => ({decision:'ask_mapping',name:'',description:'',requestRef:'',
      question:'Which catalog descriptor has been reviewed for this revision?'}))
  });
}
