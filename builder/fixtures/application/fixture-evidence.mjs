import { evidenceRegistry, evidenceSnapshot } from '../../src/verification/evidence.mjs';

export const reviewApplicationEvidence = evidenceRegistry([
  { portalRef:'local-cases',actionId:'act_42',revision:1,required:['submission receipt'],
    records:[['The application shows submitted and its receipt count increases by one.',{'submission receipt':'new receipt for target'}]] },
  { portalRef:'local-cases',actionId:'act_17',revision:1,required:['target status'],
    records:[['UI status for the identified application',{'target status':'register row'}]] }
]);

const sourceSnapshots = new Map([
  ['act_42','The application shows submitted and its receipt count increases by one.'],
  ['act_17','UI status for the identified application']
].map(([actionId,evidence])=>[actionId,evidenceSnapshot({portalRef:'local-cases',actionId,revision:1,evidence})]));
export function applicationSnapshot(mapping) {return sourceSnapshots.get(mapping.actionId);}
