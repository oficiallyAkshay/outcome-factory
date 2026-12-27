// The receiver reads a job's step file from a byte offset, and stops reading once the step cap is reached.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createService } from '../cell/receiver/index.mjs';

const TOKEN = 'tail-token-for-tests';
const FAKE = `
const fs = require('fs'), path = require('path');
const file = path.join(path.dirname(process.env.CELL_JOB_SETTINGS), 'steps');
const line = i => JSON.stringify('step ' + i) + '\\n';
fs.writeFileSync(file, Array.from({ length: 10000 }, (_, i) => line(i)).join(''));
fs.writeFileSync(process.env.TMPDIR + '/first', String(fs.statSync(file).size));
setTimeout(() => fs.appendFileSync(file, Array.from({ length: 50 }, (_, i) => line('late' + i)).join('')), 1300);
setTimeout(() => process.stdout.write(JSON.stringify({ result: 'ok', lane: 'pool', account: 1, model_run: { main: 'm' } })), 2600);
`;

test('a 10000-line step file is read once, and no byte after the 1000-step cap', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-tail-'));
	const fake = path.join(dir, 'fake.cjs');
	fs.writeFileSync(fake, FAKE);
	const work = path.join(dir, 'work');
	fs.mkdirSync(work);
	const checkouts = { prepare: async () => ({ dir: work, env: {}, brief: 'b\n', finish: async () => ({}) }) };
	const keys = { load: async () => ({}) };
	const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, CELL_TOKEN: TOKEN };
	const config = { stateDir: path.join(dir, 'state'), scratch: path.join(dir, 'scratch'), slots: 1, keys: [], repoKeys: {}, service: { repos: {} } };
	const service = createService({ config, token: TOKEN, checkouts, keys, env, command: [process.execPath, fake], holdMs: 3000, killGraceMs: 200 });
	await new Promise(r => service.server.listen(0, '127.0.0.1', r));
	t.after(async () => { service.stopAll(); await service.drain(); await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
	let bytes = 0;
	const real = fs.readSync, realAll = fs.readFileSync;
	t.mock.method(fs, 'readSync', (fd, buf, ...rest) => { const n = real(fd, buf, ...rest); bytes += n; return n; });
	t.mock.method(fs, 'readFileSync', (p, ...rest) => { const r = realAll(p, ...rest); if (String(p).endsWith(path.sep + 'steps')) bytes += Buffer.byteLength(r); return r; });
	const url = `http://127.0.0.1:${service.server.address().port}`;
	const call = async (route, body) => (await fetch(url + route, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${TOKEN}`, 'x-protocol-version': '1' }, body: body && JSON.stringify(body) })).json();
	const id = (await call('/run', { protocol: 1, kind: 'judgment', prompt: 'x', detach: true, steps: true })).jobId;
	let r;
	do { r = await call(`/jobs/${id}?hold=2&steps=0`); } while (r.status === 'running' || r.status === 'queued' || (r.held && !('result' in r) && r.exitCode === undefined));
	const first = Number(fs.readFileSync(path.join(dir, 'first'), 'utf8'));
	assert.equal(r.steps.length, 1000);
	assert.ok(bytes > 0 && bytes <= first, `read ${bytes} bytes of a file of ${first} at first`);
});
