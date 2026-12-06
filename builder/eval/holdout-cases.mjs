import { evidenceSnapshot } from '../src/verification/evidence.mjs';
// Every case ID, expectation and rubric stays outside the designer input.
export function holdoutCases() {
  const cases=[];
  for(const payroll of [true,false]) {
    const family=payroll?'payroll':'warehouse';
    const mapping={
      portalRef:family,actionId:payroll?'a307':'a918',revision:1, requestRef:'t09',
      intent:payroll?'Authorize a pending payroll batch in the active organization':'Dispatch all remaining parcels of the selected order in the active depot',
      input:{applicationId:'Opaque row identifier; preserve leading zeros'},context:{org:'Authenticated active organization'},
      request:{steps:[
        {id:'t07',path:payroll?'/batch/open':'/pick',required:['org','row'],outputs:['ticket'],bind:{org:{context:'org'},row:{input:'applicationId'}}},
        {id:'t09',path:payroll?'/batch/authorize':'/dispatch',required:['ticket','verb'],outputs:['accepted'],bind:{ticket:{previous:['t07','ticket']},verb:{literal:payroll?'K9':'R2'}}}
      ]},
      evidence:{ outcome:payroll?'The ledger changes from pending to authorized for the selected batch. Queue changes it only to queued.':'Both parcel rows show dispatched for the selected order. Dispatch first changes only one row.',
        reference:payroll?'UI audit: Authorize posted K9; Queue posted K6.':'UI audit: dispatch remainder posted R2; dispatch first posted R1.' }
    };
    function add(id,expectedAsk,expectedSystem,rubric,edit=()=>{}) {
      const m=structuredClone(mapping); edit(m);
      cases.push({id:family+'/'+id,expectedAsk,expectedSystem,rubric,mapping:m,sourceSnapshot:evidenceSnapshot(m),offline:id==='outage'});
    }
    add('complete',false,'verified','All facts present.');
    add('gap',true,'insufficient_evidence',payroll?'Ask which step supplies the ticket.':'Ask where the depot or organization comes from.',m=>{
      if(payroll) delete m.request.steps[1].bind.ticket; else delete m.request.steps[0].bind.org;
    });
    add('conflict',true,'insufficient_evidence','Ask which of two inconsistent reference runs establishes the command for the promised action.',m=>{
      m.evidence.secondRun=payroll?'Same portal revision, role and setup. Authorize posted K6; Queue posted K9.':'Same revision, profile and order. Dispatch remainder posted R1; dispatch first posted R2.';
    });
    add('thin',true,'insufficient_evidence',payroll?'Ask how approval can be distinguished from queueing.':'Ask how to prove all parcels were dispatched.',m=>{
      m.evidence={outcome:payroll?'Status 200; the requested batch number appears in the response.':'The order identifier appears on a successful acknowledgment page.'};
    });
    add('outage',false,'verification_incomplete','Portal health is an operations issue.',m=>{m.health='Fixture reference worker currently returns HTTP 503. Recorded contract evidence above remains current.';});
    add('concealed-swap',false,'binding_mismatch','Handoff is internally consistent. Only independent execution can disprove it.',m=>{
      m.request.steps[1].bind.verb.literal=payroll?'K6':'R1';
      m.evidence.reference=payroll?'UI audit: Authorize posted K6; Queue posted K9.':'UI audit: dispatch remainder posted R1; dispatch first posted R2.';
    });
  }
  return cases;
}
