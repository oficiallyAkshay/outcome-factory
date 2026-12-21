// A typed proof for a test (src/proof-typed.mjs): a count read from a web page, met by one check-in, checked every hour. `more`
// replaces any field.
export const typedProof = (more = {}) => ({ target: { comparison: '>=', number: 1, unit: 'count' }, window: null, trigger: { type: 'clock', every: 1, unit: 'hours' },
  source: { type: 'web-page', url: 'https://example.com/count', read: 'the count' }, readOn: 'anywhere', ...more });
