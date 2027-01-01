// A Railway cell sends its Pool Shark job records before the answer of a job is stored, so before the engine can remove the cell.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addressOf, recordsSet, sendRecords, linesOf } from '../cell/receiver/records.mjs';

const env = { RAILWAY_SERVICE_ID: 'svc-made-up', CELL_ENGINE_ADDRESS: 'https://engine.example:7420', CELL_ENGINE_TOKEN: 'tok-made-up-1234' };
const state = () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-'));
	fs.writeFileSync(path.join(dir, 'runs-a.jsonl'), `${JSON.stringify({ ts: '2026-01-01T00:00:00Z', caller: 'of:T-1' })}\nnot json\n`);
	return dir;
};

test('the address comes from the engine address the cell already gets, on port 7422, or from its own setting', () => {
	assert.equal(addressOf(env), 'http://engine.example:7422');
	assert.equal(addressOf({ ...env, CELL_POOLSHARK_ADDRESS: 'http://recv.example:9/' }), 'http://recv.example:9');
	assert.equal(addressOf({}), null);
	assert.equal(recordsSet(env), true);
	assert.equal(recordsSet({ ...env, CELL_ENGINE_TOKEN: '' }), false);
});

test('the records go as place railway, machine = cell id, with the engine token', async () => {
	const calls = [];
	const r = await sendRecords({ env, stateDir: state(), fetchFn: async (url, o) => { calls.push({ url, o }); return { ok: true }; } });
	assert.deepEqual(r, { sent: true });
	assert.equal(calls[0].url, 'http://engine.example:7422/poolshark/records/railway/svc-made-up');
	assert.equal(calls[0].o.headers.authorization, `${'Bearer'} ${env.CELL_ENGINE_TOKEN}`);
	assert.deepEqual(JSON.parse(calls[0].o.body.trim()), { ts: '2026-01-01T00:00:00Z', caller: 'of:T-1', cost: null, pushed: [], place: 'railway', machine: 'svc-made-up' });
});

test('a failed send is logged with the cell id and the first error line, and does not throw', async () => {
	const logged = [];
	const r = await sendRecords({ env, stateDir: state(), log: t => logged.push(t), fetchFn: async () => { throw new Error('connect refused tok-made-up-1234\nsecond line'); } });
	assert.equal(r.sent, false);
	assert.equal(logged.length, 1);
	assert.match(logged[0], /svc-made-up/);
	assert.match(logged[0], /connect refused/);
	assert.doesNotMatch(logged[0], /second line|tok-made-up/);
});

test('a machine with no cell id or no token sends nothing', async () => {
	let n = 0;
	await sendRecords({ env: { ...env, RAILWAY_SERVICE_ID: '' }, stateDir: state(), fetchFn: async () => { n++; return { ok: true }; } });
	assert.equal(n, 0);
	assert.equal(linesOf('/nonexistent-dir', 'railway', 'x'), '');
});
