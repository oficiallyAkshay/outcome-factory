// Where a job's keys come from, behind one interface: load(names) -> { NAME: value }. The receiver asks at the start of every
// ticket, so a key that changed reaches the next ticket with no restart. A key is never printed, logged or stored.
//   env      the keys are variables of this process (Railway Variables). Used until the vault is chosen.
//   connect  1Password Connect, on the private network: OP_CONNECT_HOST, OP_CONNECT_TOKEN, OP_VAULT (the vault id). One item per
//            key, titled with the key's name; its `credential` field (else `password`) is the value.
export function envKeys(env = process.env) {
	return { kind: 'env', ping: async () => true, load: async names => Object.fromEntries(names.filter(n => env[n] !== undefined && env[n] !== '').map(n => [n, env[n]])) };
}

export function connectKeys({ host, token, vault, fetchImpl = fetch, timeoutMs = 10_000 }) {
	const call = async path => {
		const r = await fetchImpl(`${host.replace(/\/$/, '')}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
		if (!r.ok) throw new Error(`the key server answered ${r.status}`);
		return r.json();
	};
	return {
		kind: 'connect',
		ping: async () => { try { await call('/health'); return true; } catch { return false; } },
		load: async names => {
			const out = {};
			for (const name of names) {
				const found = await call(`/v1/vaults/${encodeURIComponent(vault)}/items?filter=${encodeURIComponent(`title eq "${name.replace(/"/g, '')}"`)}`);
				if (!found.length) continue;
				const item = await call(`/v1/vaults/${encodeURIComponent(vault)}/items/${found[0].id}`);
				const f = (item.fields ?? []).find(x => x.id === 'credential' || x.label === 'credential') ?? (item.fields ?? []).find(x => x.purpose === 'PASSWORD');
				if (f?.value) out[name] = f.value;
			}
			return out;
		},
	};
}

// The names a job may be given: a service lists them in config.service.keys; nothing else is ever read from the store.
export function keyProvider(env = process.env, fetchImpl = fetch) {
	return env.OP_CONNECT_HOST && env.OP_CONNECT_TOKEN && env.OP_VAULT
		? connectKeys({ host: env.OP_CONNECT_HOST, token: env.OP_CONNECT_TOKEN, vault: env.OP_VAULT, fetchImpl })
		: envKeys(env);
}
