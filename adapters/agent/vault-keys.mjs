// The keys a step on the engine machine gets: every key of each vault the config allows (adapters.agent.secretVaults), by the same
// rule as a cell job (cell/receiver/keys.mjs isKey and keyValue). There is no list of names and no map of which repository may have
// which key. A step on another machine gets the keys of that machine's vault instead, so the engine reads none for it.
// - A run lists the vaults once at most: its later steps get the same keys. Runs within VAULT_TTL share one listing.
// - A vault that cannot be read fails the step with the vault named; the failure is not kept, so the next try reads again.
// - The first vault named wins a name two vaults hold. A value that is the engine's own 1Password token never goes to a step, and
//   one shorter than 4 characters is left out, as it is too short to mask. Each value is masked from then on; none is logged.
import { isKey, keyValue } from '../../cell/receiver/keys.mjs';
import { remember, isEngineToken } from '../../src/secrets.mjs';

export const VAULT_TTL = 5 * 60_000;
const MIN = 4; // as src/secrets.mjs: a shorter value cannot be masked by its text
const RUNS_KEPT = 200; // the runs whose keys are held; an older run lists again

// vaults: the allowed vault names. read(vault, want): the reader's vault listing (src/secrets.mjs opReader), [{ title, fields }].
// Returns keysOf(runId): a promise of { NAME: value }.
export function vaultKeys({ vaults = [], read, ttlMs = VAULT_TTL, now = Date.now } = {}) {
  const shared = new Map(); // vault -> { at, keys }
  const runs = new Map(); // run -> keys
  const one = vault => {
    const was = shared.get(vault);
    if (was && now() - was.at < ttlMs) return was.keys;
    const keys = Promise.resolve().then(() => read(vault, isKey)).then(items => {
      const out = {};
      for (const i of items ?? []) {
        const v = isKey(i?.title) ? keyValue(i) : undefined;
        if (typeof v !== 'string' || v.length < MIN || isEngineToken(v) || Object.hasOwn(out, i.title)) continue;
        remember(v);
        out[i.title] = v;
      }
      return out;
    }, e => {
      if (shared.get(vault)?.keys === keys) shared.delete(vault);
      if (e?.limited) throw e; // the read limit: it names when to try again
      throw Object.assign(new Error(`the 1Password vault "${vault}" could not be read, so this step has none of its keys: ${String(e?.message ?? e).replace(/^1Password read refused: /, '').slice(0, 300)}`), { kind: e?.kind ?? 'transient' });
    });
    shared.set(vault, { at: now(), keys });
    return keys;
  };
  const all = async () => {
    const out = {};
    for (const v of vaults) for (const [k, val] of Object.entries(await one(v))) out[k] ??= val;
    return out;
  };
  return runId => {
    if (!read || !vaults.length) return Promise.resolve({});
    if (runId == null) return all();
    if (!runs.has(runId)) {
      const keys = all().catch(e => { if (runs.get(runId) === keys) runs.delete(runId); throw e; });
      runs.set(runId, keys);
      while (runs.size > RUNS_KEPT) runs.delete(runs.keys().next().value);
    }
    return runs.get(runId);
  };
}
