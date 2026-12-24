// A typed proof for a test (src/proof-typed.mjs): a count a session reads from a page, met by one check-in, checked every hour. `more`
// replaces any field.
export const typedProof = (more = {}) => ({ target: { comparison: '>=', number: 1, unit: 'count' }, window: null, trigger: { type: 'clock', every: 1, unit: 'hours' },
  source: { type: 'judged-text', text: 'the count page', question: 'How many are there?' }, readOn: 'anywhere', ...more });
