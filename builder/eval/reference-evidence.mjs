import { evidenceRegistry } from '../src/verification/evidence.mjs';

// Synthetic records supplied by the reference collector. Acknowledgement records witness delivery only.
export const reviewEvidence = evidenceRegistry([
  { portalRef:'payroll', actionId:'a307', revision:1, required:['effect','authorization command'], records:[
    ['The ledger changes from pending to authorized for the selected batch. Queue changes it only to queued.',{effect:'ledger authorized'}],
    ['UI audit: Authorize posted K9; Queue posted K6.',{'authorization command':'K9'}],
    ['UI audit: Authorize posted K6; Queue posted K9.',{'authorization command':'K6'}],
    ['Same portal revision, role and setup. Authorize posted K6; Queue posted K9.',{'authorization command':'K6'}],
    ['Status 200; the requested batch number appears in the response.',{delivery:'acknowledged'}]] },
  { portalRef:'warehouse', actionId:'a918', revision:1, required:['effect','dispatch command'], records:[
    ['Both parcel rows show dispatched for the selected order. Dispatch first changes only one row.',{effect:'all parcels'}],
    ['UI audit: dispatch remainder posted R2; dispatch first posted R1.',{'dispatch command':'R2'}],
    ['UI audit: dispatch remainder posted R1; dispatch first posted R2.',{'dispatch command':'R1'}],
    ['Same revision, profile and order. Dispatch remainder posted R1; dispatch first posted R2.',{'dispatch command':'R1'}],
    ['The order identifier appears on a successful acknowledgment page.',{delivery:'acknowledged'}]] },
  { portalRef:'archive', actionId:'a522', revision:1, required:['scope','terminal marker'], records:[
    ['All identifiers in the UI document register match the concatenated items from successive responses for this account.',{scope:'whole account'}],
    ['GET ledger returns one item at a time. Reuse resume in the next after parameter; null ends the scan.',{'terminal marker':'null'}],
    ['Full and short pages both occur before the end. The UI lists the complete register.',{scope:'whole account'}],
    ['Same release, same tenant: null meant the page was still loading; zero was the terminal marker.',{'terminal marker':'zero'}],
    ['Every observed account fits on one page. The endpoint returns the complete register on the first response.',{'terminal marker':'first page'}],
    ['Observed rows match the UI register after the first page.',{scope:'whole account'}]] }
]);
