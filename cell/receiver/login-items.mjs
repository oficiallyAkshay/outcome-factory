// The cell's Claude logins, read by name from the key provider (keys.mjs) at start. CELL_LOGIN_ITEMS: the names in order, split by
// commas (or by spaces when there is no comma, so a title may hold spaces); each holds one `claude setup-token` value. They go to the same import as CELL_CLAUDE_TOKENS, in that order: a
// caller names a login by its position, so the cell never runs with fewer. Until every one is read it is unfit, says which name is
// missing, and reads again. Not set: login.mjs decides, as before. A value is never in a reason or a log line.
import { importLogins } from './login.mjs';
import { keyProvider } from './keys.mjs';
import { redact } from './index.mjs';
import { exec as run } from './lib.mjs';

export const FIRST_WAIT_MS = 2000;
export const MAX_WAIT_MS = 60_000;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms).unref());

// A login goes over https, or over plain http only on Railway's private network or inside the machine.
export function hostAllowed(host) {
	let url;
	try { url = new URL(host); } catch { return false; }
	return url.protocol === 'https:' || (url.protocol === 'http:' && (/\.railway\.internal$/.test(url.hostname) || url.hostname === '127.0.0.1'));
}

/** { ok, accounts, why, secrets }. With CELL_LOGIN_ITEMS the object is live: it turns ok when a later read finds every login. */
export async function startLogins({ env = process.env, exec = run, provider = keyProvider({ ...env, OP_ITEM: '' }), log = () => {}, wait = pause } = {}) {
	const list = String(env.CELL_LOGIN_ITEMS ?? ''), names = list.split(list.includes(',') ? ',' : /\s+/).map(n => n.trim()).filter(Boolean); // each login is its own item, with OP_ITEM set too
	if (!names.length) return { ...await importLogins({ env, exec }), secrets: [] };
	const login = { ok: false, accounts: names.length, why: '', secrets: [] };
	if (provider.kind === 'connect' && !hostAllowed(env.OP_CONNECT_HOST)) {
		login.why = 'OP_CONNECT_HOST must be https, or http on Railway\'s private network';
		return login;
	}

	// Each name is read on its own, so a failure names its item. The error's own words could hold a value, so they are dropped.
	const read = async name => {
		try { return String((await provider.load([name]))[name] ?? '').trim(); } catch { return null; }
	};
	const fault = (name, value) => {
		if (value === null) return `login ${name} could not be read`;
		if (!value) return `login ${name} is missing`;
		return /[\s,]/.test(value) ? `login ${name} must hold exactly one login` : null;
	};
	// True once every login was read and handed over; a failed import is final, as with CELL_CLAUDE_TOKENS.
	const attempt = async () => {
		const values = await Promise.all(names.map(read));
		login.secrets.splice(0, Infinity, ...values.filter(Boolean));
		const faults = names.map((name, i) => fault(name, values[i])).filter(Boolean);
		if (faults.length) {
			// Masked too: a token put here by mistake in place of a name must not be shown.
			login.why = redact([...new Set(faults)].join('; '));
			return false;
		}
		login.why = 'the logins are being imported';
		const rest = Object.fromEntries(Object.entries(env).filter(([k]) => !names.includes(k)));
		const done = await importLogins({ env: { ...rest, CELL_CLAUDE_TOKENS: values.join(' ') }, exec });
		for (const name of names) delete env[name];
		Object.assign(login, { ok: done.ok, why: done.why });
		log(done.ok ? `${names.length} logins read` : `the login import failed: ${done.why}`);
		return true;
	};
	const again = async () => {
		for (let ms = FIRST_WAIT_MS, done = false; !done; ms = Math.min(ms * 2, MAX_WAIT_MS)) {
			log(`${login.why}; the next read is in ${ms / 1000} s`);
			await wait(ms);
			done = await attempt();
		}
	};
	if (!await attempt()) void again();
	return login;
}
