// One contract per door: the members the engine calls on an adapter. `required` must be functions at boot (the
// engine may call them with no guard); `optional` may be missing (the engine calls each with ?. or tests for it
// first). `strings` must be non-empty strings. Checked in buildEngine, so an adapter that lacks a member fails at
// boot, not in the middle of a run. tests/adapter-contracts.test.mjs compares this list with the calls in src/.
export const CONTRACTS = {
  tracker: {
    required: ['pull', 'comment', 'create'],
    optional: ['push', 'unblock', 'tick', 'toTicket', 'webhook', 'forDb'],
    strings: ['name'],
  },
  agent: {
    required: ['run', 'dir', 'finish', 'interpret', 'reply', 'complete'],
    optional: ['limitMs'],
  },
  github: {
    required: ['push', 'findPr', 'openPr', 'pr', 'checks', 'merge', 'release', 'conflicts', 'armMerge', 'rerun', 'rerunFailed', 'openPrs', 'closePr'],
    optional: ['diff', 'named', 'deleteBranch', 'updateBranch', 'merged', 'recentMerges', 'before', 'exhausted', 'ciUsage', 'disarmMerge'],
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
  const bare = (c.strings ?? []).filter(m => typeof adapter?.[m] !== 'string' || !adapter[m]);
  if (lacks.length || bare.length) throw new Error(`${door} lacks: ${[...lacks, ...bare].join(', ')}`);
  return adapter;
}

// Check every adapter the engine holds. A door set to null (no tracker) is skipped.
export function assertAdapters(adapters) {
  for (const door of Object.keys(CONTRACTS)) if (adapters[door]) assertAdapter(door, adapters[door]);
  return adapters;
}
