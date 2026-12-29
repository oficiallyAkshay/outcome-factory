// What the engine knows of a kind of job, as data (src/job-kinds.json), so no code asks for a kind by its name:
//   needs     what every run of the kind needs of a place, by name, beside what its runbook declares (src/needs.mjs)
//   side      it runs on this machine beside the slots: it holds no slot, and the limit `sideJobs` counts it (src/place.mjs, src/router.mjs)
//   here      it reads the board data: it goes to a place whose own sheet says it has what the kind needs, else it runs on the engine
//             machine, where it holds one slot of it and one of its work stream from start to end (src/place.mjs placesOf)
//   skills    it needs the skills of the job's Claude: it never goes to a place whose own sheet says it lacks them (src/place.mjs placesOf)
//   ownClock  it starts by its own clock, not by the plan: the restart rule never judges it (src/restart-gate.mjs)
import { readFileSync } from 'node:fs';
import { SCHEMAS } from './schema.mjs';

export const KINDS = JSON.parse(readFileSync(new URL('./job-kinds.json', import.meta.url), 'utf8'));
const having = field => new Set(Object.keys(KINDS).filter(k => KINDS[k][field]));
export const SIDE_JOBS = having('side'), HERE_JOBS = having('here'), OWN_CLOCK = having('ownClock'), SKILLED_JOBS = having('skills');
export const SKILLS = 'skills'; // the name a sheet's `lacks` gives for the skills of a cell
export const kindNeeds = id => (Object.hasOwn(KINDS, id) ? KINDS[id].needs ?? [] : []);
export const SIDE_LIMIT = SCHEMAS.config.properties.sideJobs.default; // the setting `sideJobs` when none is given
// The note a line review leaves on its outcome (src/steps.mjs): a run with none was a review of the whole outcome.
export const lineReviewKey = run => `linereview:${run}`;
