import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { importLogins } from '../cell/receiver/login.mjs';
import { sheet } from '../cell/receiver/sheet.mjs';
import { checkSheet } from '../src/needs.mjs';

const fake = (fail = () => false) => {
	const calls = [];
	return { calls, exec: async (cmd, args, o) => {
		calls.push({ cmd, args, input: o.input, env: o.env, file: args[0] === 'import' ? readFileSync(args[1], 'utf8') : undefined });
		return { code: fail(args) ? 2 : 0, stdout: '', stderr: `echo ${o.input}` };
	} };
};

test('each token goes to its own slot on standard input, never in an argument or the environment', async () => {
	const f = fake();
	assert.deepEqual(await importLogins({ env: { CELL_CLAUDE_TOKENS: 'tok-one, tok-two\n' }, exec: f.exec }), { ok: true, accounts: 2 });
	assert.deepEqual(f.calls.map(c => c.args.join(' ')), ['add-token - --slot 1', 'add-token - --slot 2', 'switch 1', 'config set usage.headerProbe true', 'config set usage.fableProbe true']);
	assert.deepEqual(f.calls.slice(0, 2).map(c => c.input), ['tok-one\n', 'tok-two\n']);
	assert.ok(!JSON.stringify(f.calls.map(c => [c.args, c.env])).includes('tok-'));
});

test('a failure names the step, not the token', async () => {
	const r = await importLogins({ env: { CELL_CLAUDE_TOKENS: 'tok-one tok-two' }, exec: fake(a => a.includes('2')).exec });
	assert.equal(r.ok, false);
	assert.match(r.why, /exit 2 for token 2 of 2/);
	assert.ok(!r.why.includes('tok-'));
});

test('an export is imported from a private file that is then removed', async () => {
	const f = fake();
	const text = JSON.stringify({ accounts: [{ number: 3, token: 'tok-x' }] });
	assert.deepEqual(await importLogins({ env: { CELL_ACCOUNT_EXPORT: text }, exec: f.exec }), { ok: true, accounts: 1 });
	assert.equal(f.calls[0].file, text);
	assert.throws(() => readFileSync(f.calls[0].args[1]));
	assert.deepEqual(f.calls[1].args, ['switch', '3']);
	assert.equal((await importLogins({ env: { CELL_ACCOUNT_EXPORT: 'tok-bad' }, exec: f.exec })).ok, false);
	assert.equal((await importLogins({ env: {}, exec: f.exec })).accounts, 0);
});

test('the sheet passes the engine check', () => {
	const s = sheet({ config: { service: { repos: { web: 'a/web', app: 'a/app' } } }, env: { CELL_VERSION: '3' }, platform: 'linux' });
	assert.equal(checkSheet(s, { repos: ['app', 'web'] }), s);
	assert.deepEqual([s.os, s.repos, s.minutes, s.build, s.rewrite], ['linux', ['app', 'web'], 120, 'cell-3', false]);
});
