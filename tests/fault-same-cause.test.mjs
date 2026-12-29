// One error that repeats in new words is one cause: a commit id and the follow-on lines of a broken pipe do not make it new,
// and a different first cause stays a different cause.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { faultOf } from '../src/stage.mjs';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { writeProofs } from '../src/proof-write.mjs';
import { pressesOf } from '../src/check-presses.mjs';

const read = (sha, file) => `awk: cmd. line:1: (FILENAME=- FNR=3) fatal: invalid multibyte character\ntar: /tmp/repo-archive-${sha}/${file}: Cannot write: Broken pipe\ntar: Error is not recoverable: exiting now`;

test('errors that differ only in a commit id or the broken-pipe follow-on are one cause', () => {
  assert.equal(faultOf(read('3f9a2b1c7d', 'a.png')), faultOf(read('9e8d7c6b5a41', 'docs/b.png')));
  const ids = Array.from({ length: 10 }, (_, i) => faultOf(read(`${i}abcdef12${i}`, `f${i}.png`)));
  assert.equal(new Set(ids).size, 1);
});

test('a different first cause stays a different cause', () => {
  const other = read('3f9a2b1c7d', 'a.png').replace('invalid multibyte character', 'cannot open file');
  assert.notEqual(faultOf(read('3f9a2b1c7d', 'a.png')), faultOf(other));
  assert.notEqual(faultOf('deploy failed at abc1234def'), faultOf('build failed at abc1234def'));
});

test('a word with no digit is not taken for a commit id', () => {
  assert.match(faultOf('the defaced decade'), /defaced decade/);
});

const PROOF = (command, readOn = 'engine Mac') => ({ measure: 'the watcher count', target: { comparison: '<=', number: 0, unit: 'count' }, window: null,
  trigger: { type: 'clock', every: 6, unit: 'hours' }, source: { type: 'command', command, read: 'count', select: 'number' }, readOn });
const CTX = { shell: async c => (c.includes('fail') ? Promise.reject(Object.assign(new Error('awk: fatal'), { code: 2, err: 'awk: fatal' })) : c.includes('later') ? Promise.reject(Object.assign(new Error('sh: later.sh: not found'), { code: 127, err: 'sh: later.sh: not found' })) : '0\n'), machine: 'engine Mac' };


test('a save of a slow command proof is answered at once, and its first reading or error appears afterwards', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- The count is zero [zero]' });
  writeProofs(db, 'G', [{ line: 1, proof: PROOF('echo 0') }]);
  const slow = { ...CTX, shell: async c => { await new Promise(r => setTimeout(r, 1500)); return CTX.shell(c); } };
  const srv = createApi(db, { proofCtx: slow }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}/api/tickets/G/lines/1/proof`;
  try {
    for (const [command, want] of [['echo 0', { kind: 'value' }], ['fail now', { kind: 'unread', reason: /awk: fatal/ }]]) {
      const t0 = Date.now();
      const got = await (await fetch(url, { method: 'PUT', body: JSON.stringify({ by: 'owner', proof: PROOF(command) }) })).json();
      assert.ok(Date.now() - t0 < 1000, 'answered before the command ends');
      assert.equal(got.firstRun.pending, true);
      assert.equal((await (await fetch(url)).json()).proof?.source?.command ?? command, command);
      let end;
      for (let i = 0; i < 60 && !end; i++) { await new Promise(r => setTimeout(r, 100)); end = pressesOf(db).find(r => r.id === got.firstRun.press)?.end; }
      assert.equal(end?.kind, want.kind);
      if (want.reason) assert.match(end.reason, want.reason);
    }
  } finally { srv.close(); }
});
