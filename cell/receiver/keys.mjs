// Where a job's keys come from. Every job gets every key of the one vault the cell reads: there is no list of names and no map of
// which repository or job may have which key. The receiver asks at the start of every ticket, so a key that changed reaches the
// next ticket with no restart. A key is never printed, logged or stored.
//   connect  1Password Connect, on the private network: OP_CONNECT_HOST, OP_CONNECT_TOKEN, OP_VAULT (the vault's id or name). Each
//            item whose title is a variable name (capitals, digits and _, not first a digit) is one key of that name; its
//            `credential` field (else `password`) is the value. With OP_ITEM, each field of that one item whose label is a variable
//            name is a key too. An item with another title (a login, a GitHub App, a note) is not a key.
//   env      the three settings are not all set: the cell reads no vault, and a job gets no key. Its logins (login-items.mjs)
//            may still be variables of this process, read by name.
// Never a key: a name that starts CELL_, OP_, ANTHROPIC_ or CLAUDE_CODE_OAUTH; GH_TOKEN and GITHUB_TOKEN (a job pushes with the
// machine's own GitHub sign-in, and one from the vault would take its place); the cell's logins (CELL_LOGIN_ITEMS), its GitHub
// Apps (CELL_GH_READ_APPS), and a value that is the cell's own token or the key server's sign-in.
// The engine uses the same rule for a step on its own machine (adapters/agent/vault-keys.mjs): isKey and keyValue are the one rule.
const NAME = /^[A-Z_][A-Z0-9_]*$/;
export const NEVER_A_KEY = /^(CELL_|OP_|ANTHROPIC_|CLAUDE_CODE_OAUTH|(GH|GITHUB)_TOKEN$)/;
export const isKey = n => typeof n === 'string' && NAME.test(n) && !NEVER_A_KEY.test(n);
// The value of a key item: its `credential` field, else its password field.
export const keyValue = i => { const fs = i?.fields ?? []; return (fs.find(x => x.id === 'credential' || x.label === 'credential') ?? fs.find(x => x.purpose === 'PASSWORD'))?.value; };

export function envKeys(env = process.env) {
	return { kind: 'env', ping: async () => true, load: async names => Object.fromEntries(names.filter(n => env[n] !== undefined && env[n] !== '').map(n => [n, env[n]])), all: async () => ({}), readable: async () => false };
}

// A Login item as a sign-in reads it: the user name, the password, when it has a one-time code field the code of now, and the item's version
// (a refused password is held for that version only). null: no item.
export const loginOf = i => {
	if (!i) return null;
	const fs = i.fields ?? [], of = purpose => fs.find(f => f.purpose === purpose)?.value ?? '';
	const version = i.version ?? i.updatedAt ?? i.updated_at;
	return { username: of('USERNAME'), password: of('PASSWORD'), totp: fs.find(f => f.type === 'OTP')?.totp ?? null, ...(version != null && { version }) };
};

// The HTTP calls to a 1Password Connect server, one set for the cell's key reader (connectKeys) and the engine's reader
// (src/secrets.mjs connectReader). host: its address; token: its bearer token, never logged. A call that fails throws a plain
// sentence that names the status, never the token or a value.
export function connectApi({ host, token, fetchImpl = fetch, timeoutMs = 10_000 }) {
	const call = async path => {
		const r = await fetchImpl(`${host.replace(/\/$/, '')}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
		if (!r.ok) throw new Error(`the key server answered ${r.status}`);
		return r.json();
	};
	const ids = new Map(); // vault name -> id
	const vaultId = async vault => {
		if (/^[a-z0-9]{26}$/.test(vault)) return vault;
		if (!ids.has(vault)) ids.set(vault, (await call(`/v1/vaults?filter=${encodeURIComponent(`name eq "${vault.replace(/"/g, '')}"`)}`))[0]?.id ?? vault);
		return ids.get(vault);
	};
	const items = async vault => `/v1/vaults/${encodeURIComponent(await vaultId(vault))}/items`;
	// The full item of that title in the vault, or null.
	const named = async (vault, title) => {
		const at = await items(vault);
		const found = await call(`${at}?filter=${encodeURIComponent(`title eq "${title.replace(/"/g, '')}"`)}`);
		return found.length ? call(`${at}/${found[0].id}`) : null;
	};
	return { call, items, named, health: () => call('/health') };
}

export function connectKeys({ host, token, vault, item: shared, skip = {}, fetchImpl = fetch, timeoutMs = 10_000 }) {
	const api = connectApi({ host, token, fetchImpl, timeoutMs }), { call } = api;
	const items = () => api.items(vault);
	const named = title => api.named(vault, title);
	const valueOf = keyValue;
	const titles = new Set(skip.titles ?? []), values = new Set((skip.values ?? []).filter(Boolean));
	let lastOk = null; // the last read of the vault: true it worked, false it failed, null none yet
	return {
		kind: 'connect',
		ping: async () => { try { await call('/health'); return true; } catch { return false; } },
		// Named items, for the Mac's own start (its token and GitHub token): a name with no item is left out.
		load: async names => {
			const out = {}, all = shared ? await named(shared) : null;
			for (const name of names) {
				const value = shared ? (all?.fields ?? []).find(x => x.label === name)?.value : valueOf(await named(name));
				if (value) out[name] = value;
			}
			return out;
		},
		// The Login item of that title, for the sign-in of an app (src/password-sign-in.mjs).
		login: async title => loginOf(await named(title)),
		// Every key of the vault. A read that fails throws with the reason, never a value.
		all: async () => {
			try {
				const at = await items();
				const list = (await call(at)).filter(i => typeof i?.title === 'string' && (isKey(i.title) || i.title === shared) && !titles.has(i.title));
				const read = await Promise.all(list.map(async i => [i.title, await call(`${at}/${encodeURIComponent(i.id)}`)]));
				const out = {};
				for (const [title, item] of read) {
					if (title === shared) { for (const f of item?.fields ?? []) if (typeof f.label === 'string' && isKey(f.label) && f.value) out[f.label] ??= f.value; continue; }
					const v = valueOf(item);
					if (v) out[title] = v;
				}
				for (const [k, v] of Object.entries(out)) if (values.has(v) || titles.has(k)) delete out[k];
				lastOk = true;
				return out;
			} catch (e) {
				lastOk = false;
				throw new Error(`the vault ${vault} could not be read: ${String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 200)}`);
			}
		},
		// For the sheet: true when a read worked last time, else when a read of the vault's list works now.
		readable: async () => {
			if (lastOk) return true;
			try { await call(await items()); return true; } catch { return false; }
		},
	};
}

const listOf = text => { const t = String(text ?? ''); return t.split(t.includes(',') ? ',' : /\s+/).map(n => n.trim()).filter(Boolean); }; // as login-items.mjs reads it
const appTitles = text => { try { return Object.values(JSON.parse(text || '{}')).filter(v => typeof v === 'string'); } catch { return []; } };

export function keyProvider(env = process.env, fetchImpl = fetch) {
	if (!(env.OP_CONNECT_HOST && env.OP_CONNECT_TOKEN && env.OP_VAULT)) return envKeys(env);
	const skip = { titles: [...listOf(env.CELL_LOGIN_ITEMS), ...appTitles(env.CELL_GH_READ_APPS)], values: [env.CELL_TOKEN, env.OP_CONNECT_TOKEN] };
	return connectKeys({ host: env.OP_CONNECT_HOST, token: env.OP_CONNECT_TOKEN, vault: env.OP_VAULT, item: env.OP_ITEM, skip, fetchImpl });
}
