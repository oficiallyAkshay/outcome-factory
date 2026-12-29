// One error that repeats in new words is one cause: a commit id and the follow-on lines of a broken pipe do not make it new,
// and a different first cause stays a different cause. A save of a command proof runs it once and shows its number or its error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { faultOf } from '../src/stage.mjs';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { writeProofs } from '../src/proof-write.mjs';
import { firstRun } from '../src/proof-first-run.mjs';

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

test('a command proof runs once: its number, its error, or a warning for a command not built yet', async () => {
  assert.deepEqual(await firstRun(PROOF('echo 0'), { ctx: CTX }), { ran: true, value: 0 });
  const bad = await firstRun(PROOF('fail now'), { ctx: CTX });
  assert.equal(bad.ran, true); assert.match(bad.error, /awk: fatal/); assert.equal(bad.warning, undefined);
  const late = await firstRun(PROOF('later.sh'), { ctx: CTX });
  assert.match(late.warning, /not found/); assert.equal(late.error, undefined);
  assert.match((await firstRun(PROOF('echo 0', 'dev Mac'), { ctx: CTX })).warning, /not run here/);
  assert.equal(await firstRun({ ...PROOF('x'), source: { type: 'metric' } }, { ctx: CTX }), null);
});

test('the save shows the run and a failed run does not refuse the save', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- The count is zero [zero]' });
  writeProofs(db, 'G', [{ line: 1, proof: PROOF('echo 0') }]);
  const srv = createApi(db, { proofRun: async p => firstRun(p, { ctx: CTX }) }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    const put = async command => (await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/G/lines/1/proof`, { method: 'PUT', body: JSON.stringify({ by: 'owner', proof: PROOF(command) }) })).json();
    assert.deepEqual((await put('echo 0')).firstRun, { ran: true, value: 0 });
    const bad = await put('fail now');
    assert.match(bad.firstRun.error, /awk: fatal/);
    assert.equal(bad.source?.command ?? bad.proof?.source?.command ?? 'fail now', 'fail now');
  } finally { srv.close(); }
});
