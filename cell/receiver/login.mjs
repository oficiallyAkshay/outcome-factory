// The cell's Claude logins, handed to the account switcher at start. CELL_CLAUDE_TOKENS: one or more `claude setup-token` values,
// split by spaces or commas, each in its own slot. Else CELL_ACCOUNT_EXPORT: claude-swap's export of one account. A token goes on
// standard input or in a private file, never in an argument, an error or a log.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec as run } from './lib.mjs';

export async function importLogins({ env = process.env, exec = run, tmp = os.tmpdir() } = {}) {
	const tokens = String(env.CELL_CLAUDE_TOKENS ?? '').split(/[\s,]+/).filter(Boolean);
	const exported = env.CELL_ACCOUNT_EXPORT;
	const clean = Object.fromEntries(Object.entries(env).filter(([k]) => k !== 'CELL_CLAUDE_TOKENS' && k !== 'CELL_ACCOUNT_EXPORT'));
	const fail = (why, accounts = 0) => ({ ok: false, accounts, why });
	// Only the step's name and exit code are reported: the program's own words could repeat what it was given.
	const cswap = async (args, input) => (await exec('cswap', args, { env: clean, input, timeoutMs: 60_000 }).catch(() => null))?.code ?? null;

	if (tokens.length) {
		for (const [i, token] of tokens.entries()) {
			const code = await cswap(['add-token', '-', '--slot', String(i + 1)], `${token}\n`);
			if (code !== 0) return fail(`cswap add-token exit ${code} for token ${i + 1} of ${tokens.length}`, i);
		}
		const switched = await cswap(['switch', '1']);
		if (switched !== 0) return fail(`cswap switch exit ${switched}`, tokens.length);
		// A setup token cannot read the usage endpoint; without these readings the pool counts each account as full.
		for (const key of ['usage.headerProbe', 'usage.fableProbe']) {
			const code = await cswap(['config', 'set', key, 'true']);
			if (code !== 0) return fail(`cswap config exit ${code}`, tokens.length);
		}
		return { ok: true, accounts: tokens.length };
	}
	if (!exported) return { ok: true, accounts: 0, why: 'no login was handed in: the cell runs with the login it has' };
	let accounts;
	try { accounts = JSON.parse(exported).accounts; } catch { return fail("CELL_ACCOUNT_EXPORT is not claude-swap's export"); }
	if (!Array.isArray(accounts) || accounts.length !== 1 || !Number.isInteger(accounts[0]?.number)) return fail('CELL_ACCOUNT_EXPORT must hold exactly one account');
	let dir = null;
	try {
		dir = fs.mkdtempSync(path.join(tmp, 'cell-login-'));
		const file = path.join(dir, 'account.json');
		fs.writeFileSync(file, exported, { mode: 0o600 });
		const imported = await cswap(['import', file]);
		if (imported !== 0) return fail(`cswap import exit ${imported}`);
		const switched = await cswap(['switch', String(accounts[0].number)]);
		return switched === 0 ? { ok: true, accounts: 1 } : fail(`cswap switch exit ${switched}`, 1);
	} catch {
		return fail('the export could not be written');
	} finally {
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	}
}
