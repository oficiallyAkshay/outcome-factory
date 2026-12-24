// The timed calls of the engine (src/outbound.mjs) with the engine's own refusal test and command runner given to it. Import this file,
// never the leaf, to make a call: the leaf logs a refused answer only when it has them. The rest of the leaf is passed on as it is.
import { isStopFault } from '../src/error-kind.mjs';
import { exec } from './exec.mjs';
import { use } from '../src/outbound.mjs';

use({ isStopFault, exec });
export * from '../src/outbound.mjs';
