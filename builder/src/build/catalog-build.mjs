import { assertRevisionKey, buildRevision } from './build.mjs';

// Results retain the requested order. No catalog is exposed while its workers are still verifying.
export async function buildCatalogRevisions(keys, owners, { concurrency = 4 } = {}) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw Error('Concurrency must be a positive integer');
  const requested = structuredClone(keys);
  requested.forEach(assertRevisionKey);
  if (new Set(requested.map(key => key.portalRef)).size > 1)
    throw Error('Build one portal catalog per batch');
  const ids = new Set(requested.map(key => key.actionId));
  if (ids.size !== requested.length) throw Error('Select one revision per action');

  const results = Array(requested.length);
  let next = 0;
  async function worker() {
    while (next < requested.length) {
      const index = next++;
      try {
        results[index] = await buildRevision(requested[index], owners);
      } catch (error) {
        results[index] = { decision:'verification_incomplete', reason:'A build dependency failed', detail:error.message };
      }
    }
  }
  await Promise.all(Array.from({length:Math.min(concurrency,requested.length)}, worker));

  const names = new Map();
  for (const result of results) {
    if (result.entry) names.set(result.draft.name,(names.get(result.draft.name) ?? 0) + 1);
  }
  return results.map((result,index) => {
    if (result.entry && names.get(result.draft.name) > 1) {
      const {entry, ...review} = result;
      return {...review, key:requested[index], decision:'invalid_proposal', reason:'Public operation name collides in this catalog'};
    }
    return {key:requested[index], ...result};
  });
}
