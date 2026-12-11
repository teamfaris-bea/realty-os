// The send seam of module 71 (api/cma): the comms functions that queue and dispatch a share's email. Only share.ts
// takes them, from here (b19 second review, F4).
//
// They were re-exported by cma/deps.ts, the seam every file of this module imports. comms/dispatch.ts asks this module
// whether a held CMA share is still client-ready (retap.ts, R-CMA-7), and retap.ts reaches deps.ts, so with dispatch
// re-exported there the check and dispatch imported each other, and dispatch loaded the check with a call-time import()
// through a wrapper file. With the send path here, nothing dispatch loads for that check leads back to dispatch
// (imports/initOrder.architecture.test.ts), and dispatch imports retap.ts statically.
//
// Each from its own module, not the comms/index.ts barrel (see deps.ts on R-GMAIL-14).
export { createHumanEmailInTx, previewHumanMessage } from '../comms/compose.js';
export { dispatchOutbound } from '../comms/dispatch.js';
