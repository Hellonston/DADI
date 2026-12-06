// Synthetic mapping producer. Request IDs have no business meaning.
const requests = {
  r11: { method: 'POST', path: '/workflow', field: 'case_no', constants: { command: 'keep' } },
  r12: { method: 'POST', path: '/workflow', field: 'case_no', constants: { command: 'file' } },
  r13: { method: 'GET', path: '/lookup', field: 'case_no' }
};
export function fixture(scenario) {
  if (!['submit', 'read', 'wrong', 'partial'].includes(scenario)) throw Error('Unknown fixture');
  const read = scenario === 'read';
  const ref = read ? 'r13' : scenario === 'wrong' ? 'r11' : 'r12';
  return {
    portalRef: 'local-cases', actionId: read ? 'act_17' : 'act_42', revision: 1,
    intent: read ? 'Read application status' : 'Submit application',
    input: { applicationId: { type: 'string', description: 'Application identifier, including leading zeros.' } },
    policy: 'local-fixture-account', requestRef: ref, request: structuredClone(requests[ref]),
    evidence: scenario === 'partial' ? null : read ? 'UI status for the identified application' :
      'The application shows submitted and its receipt count increases by one.'
  };
}
