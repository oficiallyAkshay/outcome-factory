// A Railway cell's Pool Shark records are read from the cell and posted to the local receiver before the Railway delete.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linesOf, notePushed } from '../cell/receiver/records.mjs';
import { recordsRescue, removalRecord } from '../adapters/agent/cell-records.mjs';
import { createService } from '../cell/receiver/index.mjs';

const CELL = { id: 'svc-made-up', url: 'https://cell.example.invalid' };
const mk = () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-'));
	fs.writeFileSync(path.join(dir, 'runs-a.jsonl'), `${JSON.stringify({ caller: 'of:T-1' })}\n${JSON.stringify({ caller: 'of:T-2' })}\n`);
	return dir;
};

test('a record carries pushed: exactly the branches that job pushed, and an empty list when it pushed none', () => {
	const dir = mk();
	notePushed(dir, 'of:T-1', ['of/b-abc']);
	notePushed(dir, 'of:T-2', []);
	const rows = linesOf(dir, 'railway', 'svc').split('\n').map(l => JSON.parse(l));
	assert.deepEqual(rows.map(r => r.pushed), [['of/b-abc'], []]);
});

test('the engine reads the records, then posts them as machine = cell id, place railway, before the delete', async () => {
	const order = [];
	const fetchFn = async (url, o) => {
		order.push(url);
		if (url.startsWith('https://cell')) { assert.equal(o.headers.authorization, 'Bearer cell-tok-1234'); return { ok: true, json: async () => ({ records: '{"a":1}\n{"a":2}' }) }; }
		assert.equal(o.headers.authorization, 'Bearer eng-tok-1234');
		assert.equal(o.body, '{"a":1}\n{"a":2}\n');
		return { ok: true };
	};
	const r = await recordsRescue({ cellToken: async () => 'cell-tok-1234', engineToken: async () => 'eng-tok-1234', fetchFn })(CELL);
	order.push('railway delete');
	assert.deepEqual(r, { sent: true, count: 2 });
	assert.deepEqual(order, ['https://cell.example.invalid/poolshark/records', 'http://127.0.0.1:7422/poolshark/records/railway/svc-made-up', 'railway delete']);
});

test('a failed read is logged with the cell id and never throws, so the removal goes on', async () => {
	const said = [];
	const r = await recordsRescue({ cellToken: async () => 'cell-tok-1234', engineToken: async () => 'eng-tok-1234', say: t => said.push(t), fetchFn: async () => { throw new Error('reset cell-tok-1234\nmore'); } })(CELL);
	assert.equal(r.sent, false);
	assert.match(said[0], /svc-made-up/);
	assert.match(said[0], /reset \[token\]/);
	assert.doesNotMatch(said[0], /more|tok-1234/);
});

test('the cell route refuses a request without CELL_TOKEN and serves the records with it', async () => {
	const stateDir = mk(), own = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-'));
	const svc = createService({ config: { stateDir: path.join(own, 'state'), scratch: path.join(own, 'scratch'), slots: 1, service: { repos: {} } }, token: 'service-token', checkouts: {}, keys: {}, env: { POOLSHARK_STATE_DIR: stateDir, RAILWAY_SERVICE_ID: 'svc-made-up' } });
	await new Promise(r => svc.server.listen(0, '127.0.0.1', r));
	try {
		const url = `http://127.0.0.1:${svc.server.address().port}/poolshark/records`;
		assert.equal((await fetch(url)).status, 401);
		assert.equal((await fetch(url, { headers: { authorization: 'Bearer wrong' } })).status, 401);
		const ok = await fetch(url, { headers: { authorization: 'Bearer service-token' } });
		assert.equal(ok.status, 200);
		assert.equal((await ok.json()).records.split('\n').length, 2);
	} finally { await svc.close?.(); svc.server.close(); }
});

test('a removal is posted as one removed line under the cell id, and a fault never throws', async () => {
	const sent = [];
	const ok = await removalRecord({ engineToken: async () => 'eng-tok-1234', fetchFn: async (u, o) => { sent.push([u, JSON.parse(o.body)]); return { ok: true }; } })({ id: 'svc-made-up', why: 'job done' }, 5);
	assert.deepEqual(ok, { sent: true });
	assert.equal(sent[0][0], 'http://127.0.0.1:7422/poolshark/records/railway/svc-made-up');
	assert.deepEqual(sent[0][1], { event: 'removed', cell: 'svc-made-up', why: 'job done', removedAt: 5, place: 'railway', machine: 'svc-made-up' });
	const bad = await removalRecord({ engineToken: async () => 'eng-tok-1234', say: () => {}, fetchFn: async () => { throw new Error('down'); } })({ id: 'svc-made-up' });
	assert.equal(bad.sent, false);
});

test('a record carries cost, null when the job did not report one', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-'));
	fs.writeFileSync(path.join(dir, 'runs-a.jsonl'), `${JSON.stringify({ caller: 'a', cost: 0.5 })}\n${JSON.stringify({ caller: 'b' })}\n`);
	assert.deepEqual(linesOf(dir, 'railway', 's').split('\n').map(l => JSON.parse(l).cost), [0.5, null]);
});
