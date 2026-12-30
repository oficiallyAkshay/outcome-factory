import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actOf } from '../adapters/agent/stream.mjs';
import { toolLine, run } from '../cell/receiver/message-hook.mjs';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LONG = 'cd /home/someone/worktrees/0123456789abcdef0123 && FOO=1 BAR="a b" node --test tests/thing.test.mjs';
const book = { id: 'build', steps: [{ id: 'make', label: 'Writing', kind: 'agent', index: 'b.md' }] };

test('a command that opens with a folder change or a variable setting sends its telling part (stream)', () => {
  assert.equal(actOf('Bash', { command: LONG }), 'Running node --test tests/thing.test.mjs');
  assert.equal(actOf('Bash', { command: 'cd ~/.outcome-factory; git status' }), 'Running git status');
  assert.equal(actOf('Bash', { command: 'cd /x\nnpm run lint' }), 'Running npm run lint');
});

test('a command that opens with a folder change or a variable setting sends its telling part (hook)', () => {
  assert.equal(toolLine('Bash', { command: LONG }), 'Bash: node --test tests/thing.test.mjs');
  assert.equal(toolLine('Bash', { command: 'git status' }), 'Bash: git status');
});

test('a call with a description sends the description, a file sends the end of its path', () => {
  assert.equal(toolLine('Bash', { command: LONG, description: 'Run the thing test' }), 'Bash: Run the thing test');
  assert.equal(actOf('Bash', { command: LONG, description: 'run the thing test' }), 'Run the thing test');
  assert.equal(toolLine('Read', { file_path: '/home/someone/worktrees/abc/src/deep/file.mjs' }), 'Read: deep/file.mjs');
  assert.equal(actOf('Read', { file_path: '/home/someone/worktrees/abc/src/deep/file.mjs' }), 'Reading deep/file.mjs');
});

test('a RESULT record is never sent as an activity', () => {
  const d = mkdtempSync(join(tmpdir(), 'act-')), steps = join(d, 'steps'), tr = join(d, 'tr.jsonl');
  writeFileSync(tr, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'done\nRESULT: {"status":"done"}' }, { type: 'text', text: 'Checking the files' }] } }) + '\n');
  run({ hook_event_name: 'Stop', transcript_path: tr }, [join(d, 'in'), join(d, 'r'), steps, join(d, 's')]);
  assert.deepEqual(readFileSync(steps, 'utf8').trim().split('\n').map(l => JSON.parse(l)), ['Checking the files']);
  const db = open();
  db.upsertTicket({ id: 'R', source: 'test', job: 'build', repo: 'x' });
  db.startRun({ id: 'R#1', ticket: 'R', job: 'build', lane: 'x', ttl: 60_000, runbook: book });
  db.noteAct('R#1', 'Reading a/b.mjs');
  db.noteAct('R#1', 'RESULT: {"status":"done"}');
  assert.equal(db.run('R#1').act, 'Reading a/b.mjs');
});

test('the stored line keeps the telling part, also from an older receiver, and a push keeps the leak guard as holder', async () => {
  const db = open();
  db.upsertTicket({ id: 'P', source: 'test', job: 'build', repo: 'x' });
  db.startRun({ id: 'P#1', ticket: 'P', job: 'build', lane: 'x', ttl: 60_000, runbook: book });
  db.setStep('P#1', 'build/make', 'running');
  db.noteAct('P#1', `Bash: ${LONG}`);
  assert.equal(db.run('P#1').act, 'Bash: node --test tests/thing.test.mjs');
  db.noteAct('P#1', 'Read: /home/someone/worktrees/abc/src/deep/file.mjs');
  assert.equal(db.run('P#1').act, 'Read: deep/file.mjs');
  db.noteAct('P#1', 'Bash: cd /home/someone/worktrees/0123456789abcdef0123 && git push origin HEAD:of/b-1');
  assert.equal(db.run('P#1').act, 'Bash: git push origin HEAD:of/b-1');
  const srv = createApi(db, { token: undefined }).listen(0);
  await new Promise(r => srv.once('listening', r));
  try {
    const t = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/P`)).json();
    assert.equal(t.now.holder, 'spillproof');
  } finally { srv.close(); }
});
