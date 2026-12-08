// One contract per door: the members the engine calls on an adapter. `required` must be functions at boot;
// `optional` may be missing (the engine calls them with ?.). Checked in buildEngine, so an adapter that lacks
// a member fails at boot, not in the middle of a run.
export const CONTRACTS = {
  tracker: {
    required: ['pull', 'comment', 'create'],
    optional: ['push', 'unblock', 'tick', 'toTicket', 'webhook'],
  },
  agent: {
    required: ['run', 'dir', 'finish', 'interpret', 'reply', 'complete'],
    optional: [],
  },
  github: {
    required: ['push', 'findPr', 'openPr', 'pr', 'checks', 'merge', 'release'],
    optional: ['diff', 'named', 'deleteBranch', 'conflicts', 'armMerge', 'updateBranch', 'merged', 'recentMerges', 'before', 'exhausted'],
  },
  chat: {
    required: ['post'],
    optional: [],
  },
};

export function assertAdapter(door, adapter) {
  const c = CONTRACTS[door];
  if (!c) throw new Error(`no contract for adapter door: ${door}`);
  const lacks = c.required.filter(m => typeof adapter?.[m] !== 'function');
  if (lacks.length) throw new Error(`${door} lacks: ${lacks.join(', ')}`);
  return adapter;
}

// Check every adapter the engine holds. A door set to null (no tracker) is skipped.
export function assertAdapters(adapters) {
  for (const door of Object.keys(CONTRACTS)) if (adapters[door]) assertAdapter(door, adapters[door]);
  return adapters;
}
