// Where the job service's Pool Shark reads its credit keys (the setting `creditKeys` of a Mac, or CELL_POOL_CREDIT on a Railway cell).
// The setting holds references and names only, never a key and never the key server's token:
//   { adapter: "1password", keyPattern: "^ANTHROPIC_API_KEY_", onePassword: { connectUrl?, cacheSeconds?, refs: { NAME: { vault, item, field } } },
//     sources?, columns?, kindColumns? }   (the last three go to Pool Shark as they are: the credit orgs and the tier order)
// Each place reads 1Password by itself, with the token of its own receiver (OP_CONNECT_TOKEN), which reaches only the Pool Shark
// process under POOL_TOKEN_ENV. Pool Shark takes that name out of the environment of the agent it starts, so a job's own process has none.
// With nothing set, the Pool Shark settings stay as they were: its keys come from no place.
export const POOL_TOKEN_ENV = 'POOLSHARK_CONNECT_TOKEN';
export const DEFAULT_KEY_PATTERN = '^ANTHROPIC_API_KEY_';
const NAME = /^[A-Z][A-Z0-9_]*$/;
const PART = /^[^/\s][^/]*$/;

/** The settings of the Pool Shark file that name the credit keys' place, or null with none set. Throws a plain sentence on a fault. */
export function creditSettings(raw, env = {}) {
	if (raw === undefined || raw === null || raw === '') return null;
	let c = raw;
	if (typeof raw === 'string') { try { c = JSON.parse(raw); } catch { throw new Error('creditKeys is not JSON'); } }
	if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('creditKeys must be an object');
	const adapter = c.adapter ?? '1password';
	if (adapter !== '1password') throw new Error('creditKeys.adapter must be 1password: the keys are read only from 1Password Connect');
	let pattern;
	try { pattern = new RegExp(c.keyPattern ?? DEFAULT_KEY_PATTERN); } catch { throw new Error('creditKeys.keyPattern is not a pattern'); }
	const one = c.onePassword;
	if (!one || typeof one !== 'object' || Array.isArray(one) || !one.refs || typeof one.refs !== 'object' || Array.isArray(one.refs)) throw new Error('creditKeys.onePassword.refs must be an object of name to { vault, item, field }');
	const refs = {};
	for (const [name, ref] of Object.entries(one.refs)) {
		if (!NAME.test(name)) throw new Error(`creditKeys reference ${name}: the name must be an environment name`);
		for (const part of ['vault', 'item', 'field']) if (typeof ref?.[part] !== 'string' || !PART.test(ref[part])) throw new Error(`creditKeys reference ${name}: ${part} must be a name with no slash`);
		if (pattern.test(name)) refs[name] = { vault: ref.vault, item: ref.item, field: ref.field };
	}
	if (!Object.keys(refs).length) throw new Error('creditKeys: no reference name matches keyPattern');
	const connectUrl = one.connectUrl ?? env.OP_CONNECT_HOST;
	if (typeof connectUrl !== 'string' || !/^https?:\/\/[^\s/@]+(\/[^\s?#]*)?$/.test(connectUrl)) throw new Error('creditKeys needs a Connect address with no credential in it (onePassword.connectUrl or OP_CONNECT_HOST)');
	const block = { mode: 'connect', connectUrl, tokenEnv: POOL_TOKEN_ENV, ...(one.cacheSeconds !== undefined && { cacheSeconds: one.cacheSeconds }), refs };
	const pass = Object.fromEntries(['sources', 'columns', 'kindColumns'].filter(k => c[k] !== undefined).map(k => [k, c[k]]));
	return { secrets: { adapter, onePassword: block }, ...pass };
}

/** The variable that carries the receiver's own Connect token to the Pool Shark process: only when credit keys are set. */
export const poolTokenEnv = env => (env?.CELL_POOL_CREDIT && env?.OP_CONNECT_TOKEN ? { [POOL_TOKEN_ENV]: env.OP_CONNECT_TOKEN } : {});
