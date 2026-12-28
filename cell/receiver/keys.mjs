// Where a job's keys come from, behind one interface: load(names) -> { NAME: value }. The receiver asks at the start of every
// ticket, so a key that changed reaches the next ticket with no restart. A key is never printed, logged or stored.
//   env      the keys are variables of this process (Railway Variables). Used until the vault is chosen.
//   connect  1Password Connect, on the private network: OP_CONNECT_HOST, OP_CONNECT_TOKEN, OP_VAULT (the vault's id or name). One
//            item per key, titled with the key's name; its `credential` field (else `password`) is the value. With OP_ITEM, one
//            item holds them all, each a field with the key's name. CELL_KEY_ITEMS ({ NAME: title } or { NAME: [titles] }) names the item of a
//            key that has its own; the values of a list are joined by commas, in its order, and one that is missing leaves out the key.
export function envKeys(env = process.env) {
	return { kind: 'env', ping: async () => true, load: async names => Object.fromEntries(names.filter(n => env[n] !== undefined && env[n] !== '').map(n => [n, env[n]])) };
}

export function connectKeys({ host, token, vault, item: shared, items = {}, fetchImpl = fetch, timeoutMs = 10_000 }) {
	const call = async path => {
		const r = await fetchImpl(`${host.replace(/\/$/, '')}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
		if (!r.ok) throw new Error(`the key server answered ${r.status}`);
		return r.json();
	};
	let id = /^[a-z0-9]{26}$/.test(vault) ? vault : null;
	const vaultId = async () => {
		if (!id) id = (await call(`/v1/vaults?filter=${encodeURIComponent(`name eq "${vault.replace(/"/g, '')}"`)}`))[0]?.id ?? vault;
		return id;
	};
	const named = async title => {
		const at = `/v1/vaults/${encodeURIComponent(await vaultId())}/items`;
		const found = await call(`${at}?filter=${encodeURIComponent(`title eq "${title.replace(/"/g, '')}"`)}`);
		return found.length ? call(`${at}/${found[0].id}`) : null;
	};
	const valueOf = i => { const fs = i?.fields ?? []; return (fs.find(x => x.id === 'credential' || x.label === 'credential') ?? fs.find(x => x.purpose === 'PASSWORD'))?.value; };
	return {
		kind: 'connect',
		ping: async () => { try { await call('/health'); return true; } catch { return false; } },
		load: async names => {
			const out = {}, all = shared && names.some(n => !Object.hasOwn(items, n)) ? await named(shared) : null;
			for (const name of names) {
				const own = Object.hasOwn(items, name) ? [items[name]].flat() : null;
				const values = own ? await Promise.all(own.map(async t => valueOf(await named(t)))) : [shared ? (all?.fields ?? []).find(x => x.label === name)?.value : valueOf(await named(name))];
				if (values.length && values.every(Boolean)) out[name] = values.join(',');
			}
			return out;
		},
	};
}

// The names a job may be given: a service lists them in config.service.keys; nothing else is ever read from the store.
export function keyProvider(env = process.env, fetchImpl = fetch) {
	return env.OP_CONNECT_HOST && env.OP_CONNECT_TOKEN && env.OP_VAULT
		? connectKeys({ host: env.OP_CONNECT_HOST, token: env.OP_CONNECT_TOKEN, vault: env.OP_VAULT, item: env.OP_ITEM, items: JSON.parse(env.CELL_KEY_ITEMS || '{}'), fetchImpl })
		: envKeys(env);
}
