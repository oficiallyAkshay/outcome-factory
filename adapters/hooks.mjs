// The webhook doors the engine serves at /hooks/<name>: one for the tracker, one for the code host. A door is
// { name, signature(headers), event(body, { db, headers, now }) }, owned by its adapter; src/intake.mjs serves them.
import { linear } from './tracker/linear.mjs';
import { githubHook } from './github.mjs';

// The tracker's own door when it has one; with none (the local board) the Linear door on its defaults, so the route exists.
export const hookSources = ({ tracker, prefix, ticketFor } = {}) => [(tracker?.hook ? tracker : linear({})).hook, githubHook({ prefix, ...(ticketFor && { ticketFor }) })];
