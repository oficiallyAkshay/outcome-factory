// The job engine of the serve-idle tests (tests/fixtures/serve-idle.mjs): its board's runbooks, each held on a wait that never ends. The engine
// process starts each job with it, as the live engine starts a job with src/engine.mjs.
export const runbooks = {
  build: { id: 'build', steps: [{ id: 'merged', kind: 'wait', until: 'never' }] },
  review: { id: 'review', steps: [] },
  report: { id: 'report', steps: [{ id: 'report', kind: 'wait', until: 'never' }] },
};
export const waits = { never: async () => false };
export default async function engine() { return { runbooks, waits, code: {} }; }
