// The outcome review of a conductor that holds an audit, as a stub review agent returns it: `out` is the review agent's result
// (default: a verdict with no plan, so the engine files the owner's waiting picks by its deterministic fallback).
import { builtins } from '../../src/steps.mjs';
import { pendingPicks } from '../../src/filing.mjs';

export const reviewApply = (db, adapters, rules = {}, id, out = { verdict: 'more', tickets: [] }, outputs = {}, run = `${id}#review`) =>
  builtins(adapters, rules).code['outcome.apply']({ db, run, ticket: db.ticket(id), outputs: { review: out, ...outputs }, step: {} });

// Run that review only when picks wait on it (a test that never picked has nothing to settle).
export const settle = async (db, adapters, rules, id) => { if (pendingPicks(db, id).length) await reviewApply(db, adapters, rules, id); };
