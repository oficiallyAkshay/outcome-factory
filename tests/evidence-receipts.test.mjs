import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { failedReceipts } from '../src/evidence-files.mjs';

const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-receipt-'));
  writeFileSync(join(dir, 'bad.json'), JSON.stringify({ is_error: true, exit_code: 3, result: null }));
  writeFileSync(join(dir, 'empty.json'), JSON.stringify({ is_error: false, result: '  ' }));
  writeFileSync(join(dir, 'good.json'), JSON.stringify({ is_error: false, exit_code: 0, result: 'no findings' }));
  return dir;
};

test('a receipt with an error or no result is named, one with a result is not', () => {
  const dir = folder();
  const got = failedReceipts(dir, ['review: bad.json', 'empty.json', 'good.json', '../outside.json']);
  assert.equal(got.length, 2);
  assert.match(got[0], /bad\.json \(the job failed, exit 3\)/);
  assert.match(got[1], /empty\.json \(it holds no result\)/);
  assert.deepEqual(failedReceipts(dir, 'good.json'), []);
});

async function ask(evidence, dir) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'R-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'R-1#1', ticket: 'R-1', job: 'build' });
  const seen = [];
  const agent = { dir: async () => dir, run: async ({ instructions }) => { seen.push(instructions ?? []); throw Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Is it good?', suggestion: 'Yes', evidence } }); } };
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  const res = await runJob(db, { run: 'R-1#1', runbook, ticket: db.ticket('R-1'), adapters: { agent } });
  return { res, seen, db };
}

test('a question that names a failed receipt goes back to the step and never reaches the owner', async () => {
  const { res, seen, db } = await ask(['bad.json'], folder());
  assert.equal(res.state, 'failed');
  assert.equal(seen.length, 2, 'one send-back');
  assert.match(seen[1].join('\n'), /bad\.json/);
  assert.match(seen[1].join('\n'), /no review ran/);
  assert.equal(db.entries('R-1', 'question').length, 0);
});

test('a question whose evidence is a receipt with a result is asked', async () => {
  const { res, db } = await ask(['good.json'], folder());
  assert.equal(res.state, 'waiting');
  assert.equal(db.entries('R-1', 'question').length, 1);
});

test('the build text says what to do after exit 3', () => {
  const text = readFileSync(new URL('../template/index/build.md', import.meta.url), 'utf8');
  assert.match(text, /exit code 3[\s\S]*built-in helper tool[\s\S]*no review ran/);
});
