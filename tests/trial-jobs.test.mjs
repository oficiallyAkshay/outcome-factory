import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { trialGuard } from '../src/trial.mjs';
import { runJobsTrial } from '../src/trial-jobs.mjs';
import { parseStream } from '../adapters/agent/stream.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
function setup() { const dir = mkdtempSync(join(tmpdir(), 'trial-jobs-')); return { dir, g: trialGuard({ file: join(dir, 'trial.json'), root }) }; }
let n = 0;
const memory = () => ({ total: 1000 + ++n, agents: 100 });
const good = async () => ({ ok: true, servers: [{ name: 'board', status: 'connected' }, { name: 'heavy', status: 'failed' }] });

test('a passed trial names each kind and server, records memory before and after, and the guard switches on', async () => {
  const { dir, g } = setup();
  try {
    const { record, on } = await runJobsTrial({ guard: g, kinds: ['build', 'review'], denyServers: ['heavy'], run: good, memory });
    assert.equal(record.result, 'passed'); assert.equal(on, true); assert.equal(g.active('jobs'), true);
    assert.deepEqual(record.kinds, ['build', 'review']); assert.deepEqual(record.servers, ['board']);
    for (const j of record.jobs) assert.ok(j.memory.before.total < j.memory.after.total);
    assert.equal(g.check('jobs'), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failed job, a left-out server that started, or no server answering keeps it off', async () => {
  for (const run of [async () => ({ ok: false, servers: [{ name: 'board', status: 'connected' }] }),
    async () => ({ ok: true, servers: [{ name: 'heavy', status: 'connected' }, { name: 'board', status: 'connected' }] }),
    async () => ({ ok: true, servers: [] }), async () => { throw new Error('boom'); }]) {
    const { dir, g } = setup();
    try {
      const { record, on } = await runJobsTrial({ guard: g, kinds: ['build'], denyServers: ['heavy'], run, memory });
      assert.equal(record.result, 'failed'); assert.equal(on, false); assert.equal(g.active('jobs'), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  const { dir, g } = setup();
  try { assert.equal((await runJobsTrial({ guard: g, kinds: [], run: good, memory })).record.result, 'failed'); } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the stream reader keeps the servers the session started', () => {
  const raw = '{"type":"system","subtype":"init","mcp_servers":[{"name":"board","status":"connected"}]}\n{"type":"result","result":"x"}\n';
  assert.deepEqual(parseStream(raw).servers, [{ name: 'board', status: 'connected' }]);
  assert.deepEqual(parseStream('{"type":"result","result":"x"}').servers, []);
});
