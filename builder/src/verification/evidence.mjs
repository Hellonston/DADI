import { createHash } from 'node:crypto';

// The verifier owns the registry. The mapping and model can cite records but cannot assign facts.
function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

// Canonicalize JSON object keys so storage adapters can reorder fields without changing the receipt.
export function documentDigest(value) {
  return digest(JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
      : item));
}

function citations(evidence) {
  return typeof evidence === 'string' ? [evidence] : Object.values(evidence ?? {});
}

export function evidenceRegistry(profiles) {
  const catalog = new Map(profiles.map(profile => [
    JSON.stringify([profile.portalRef, profile.actionId, profile.revision]),
    { required: profile.required, records: new Map(profile.records.map(([document, facts]) => [digest(document), facts])) }
  ]));
  return mapping => {
    const key = JSON.stringify([mapping.portalRef, mapping.actionId, mapping.revision]);
    const profile = catalog.get(key);
    if (!profile) return 'Which evidence profile covers this portal, action and revision?';
    const observed = new Map();
    for (const citation of citations(mapping.evidence)) {
      const facts = typeof citation === 'string' && profile.records.get(digest(citation));
      if (!facts) return 'Which reviewed observation supports this evidence citation?';
      for (const [fact, value] of Object.entries(facts)) {
        if (observed.has(fact) && observed.get(fact) !== value) {
          return 'Which independent observation resolves the conflicting values for ' + fact + '?';
        }
        observed.set(fact, value);
      }
    }
    for (const fact of profile.required) {
      if (!observed.has(fact)) return 'Which independent observation establishes ' + fact + '?';
    }
    return null;
  };
}

// Capture once at trusted source ingestion. Store independently of the mutable builder handoff.
export function evidenceSnapshot(mapping) {
  return { portalRef:mapping.portalRef, actionId:mapping.actionId, revision:mapping.revision,
    ...(mapping.request?.version === 1 ? {mappingDigest:documentDigest(mapping)} : {}),
    digests:citations(mapping.evidence).map(digest).sort() };
}

export function checkSnapshot(mapping, snapshot) {
  if (!snapshot) return 'Which trusted source snapshot pins the evidence for this revision?';
  if (mapping.portalRef!==snapshot.portalRef || mapping.actionId!==snapshot.actionId || mapping.revision!==snapshot.revision)
    return 'Which source snapshot matches the portal, action and revision?';
  const values=citations(mapping.evidence);
  if (!values.every(value=>typeof value==='string')) return 'Which source documents support the observations?';
  const digests=values.map(value=>digest(value)).sort();
  if (!Array.isArray(snapshot.digests) || digests.length!==snapshot.digests.length || digests.some((d,i)=>d!==snapshot.digests[i]))
    return 'Which complete source evidence set belongs to this revision?';
  if (mapping.request?.version === 1 && snapshot.mappingDigest !== documentDigest(mapping))
    return 'Which original request and intent belong to this mapped revision?';
  return null;
}
