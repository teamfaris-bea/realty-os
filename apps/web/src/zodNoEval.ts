// The app's content security policy has no 'unsafe-eval'. The validation library (zod) decides whether it may compile
// its object parsers by trying `new Function("")` the first time an object schema is built. The policy blocks that
// call and the library falls back by itself, but the browser still reports the attempt as a policy violation, once on
// every page whose code builds a schema from `@realty/core` (the team AI assistant settings page did; the task pages
// did for a while). `jitless` tells the library not to try. It is set here, in a module the entry imports before the
// app, because schemas are built while modules load.
//
// Proof: e2e/security/csp.spec.ts (zero violations on every listed page).
import { config } from 'zod';

config({ jitless: true });
