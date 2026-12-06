// A machine-readable step declares its required request fields independently of the proposed bindings.
export function evidenceGap(mapping) {
  const steps = mapping.request?.steps;
  if (Array.isArray(steps)) {
    if (!steps.length) return 'Which request steps implement this action?';
    const seen = new Map();
    for (const step of steps) {
      if (!step || typeof step.id !== 'string' || !step.id || !Array.isArray(step.required) ||
          !step.required.every(field => typeof field === 'string' && field.length) ||
          !Array.isArray(step.outputs) || !step.outputs.every(field => typeof field === 'string' && field.length)) {
        return 'Which versioned step template declares the required fields?';
      }
      if (mapping.request.recovery && step.method === 'POST') {
        const source = step.headers?.['x-intent']?.context;
        if (!source || !Object.hasOwn(mapping.context ?? {}, source))
          return 'What supplies the stable intent ID on the write and its receipt lookup?';
      }
      for (const field of step.required) {
        const source = step.bind?.[field];
        const question = 'What supplies ' + step.id + '.' + field + '?';
        if (!source || typeof source !== 'object') return question;
        const keys = Object.keys(source);
        if (keys.length !== 1) return question;
        if ('input' in source && Object.hasOwn(mapping.input ?? {}, source.input)) continue;
        if ('context' in source && Object.hasOwn(mapping.context ?? {}, source.context)) continue;
        if ('literal' in source && ['number','boolean','string'].includes(typeof source.literal)) continue;
        if ('previous' in source && Array.isArray(source.previous) && source.previous.length === 2) {
          const [ref, key] = source.previous;
          if (seen.get(ref)?.includes(key)) continue;
        }
        return question;
      }
      if (seen.has(step.id)) return 'Which unique step reference identifies ' + step.id + '?';
      seen.set(step.id, step.outputs ?? []);
    }
  }
  const outcome = typeof mapping.evidence === 'object' ? mapping.evidence?.outcome : mapping.evidence;
  if (typeof outcome !== 'string' || !outcome.trim()) return 'Which independent observation establishes the intended outcome?';
  return null;
}

export function invalidDescriptor(mapping, draft) {
  return draft.requestRef !== mapping.requestRef || !/^[a-z][a-z0-9_]{0,63}$/.test(draft.name) || !draft.description.trim();
}

export function assessDraft(mapping, draft) {
  const gap = evidenceGap(mapping);
  if (gap || draft.decision === 'ask_mapping')
    return { decision: 'insufficient_evidence', draft, question: gap || draft.question };
  if (Object.hasOwn(mapping.request.constants ?? {}, mapping.request.field) || invalidDescriptor(mapping, draft))
    return { decision: 'invalid_proposal', draft };
  return null;
}
