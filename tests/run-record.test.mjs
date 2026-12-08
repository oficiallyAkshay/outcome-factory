// The run record (target architecture RU1, RU5): what each run used and what it cost, kept in the kernel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

const sample = readFileSync(new URL('./fixtures/claude-stream.jsonl', import.meta.url), 'utf8');
const sha = s => createHash('sha256').update(s).digest('hex');
const runbook = { id: 'build', steps: [{ id: 'code', kind: 'agent', index: 'build.md' }] };

function setup() {
  const db = open();
  const home = mkdtempSync(join(tmpdir(), 'of-runrec-'));
  writeFileSync(join(home, 'build.md'), 'Build the change.');
  db.upsertTicket({ id: 'T-1', source: 't', title: 'Do it', body: 'The ask.', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  const agent = cliAgent({ home, run: async () => sample });
  const go = () => agent.run({ db, run: 'T-1#1', runbook, step: runbook.steps[0], index: 'build.md', ticket: db.ticket('T-1'), outputs: {} });
  return { db, home, go };
}

test('run-inputs-fingerprinted: a run records the content hash of each input, each stored once as a blob', async () => {
  const { db, go } = setup();
  await go();
  await go();
  const inputs = db.runInputs('T-1#1');
  assert.deepEqual(inputs.map(i => [i.step, i.role]), [['code', 'runbook'], ['code', 'rules'], ['code', 'brief']]);
  assert.equal(inputs.find(i => i.role === 'rules').hash, sha('Build the change.'));
  for (const i of inputs) assert.ok(db.blob(i.hash), `${i.role} is stored`);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM blobs').get().n, 3);
});
