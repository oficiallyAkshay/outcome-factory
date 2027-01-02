// A review that says wait while its lines are only met or not met has nothing to look at later: it reads more and files its tickets, with no shape fault.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';

test('verdict wait with no wait line passes the shape check and files like more', async () => {
  const db = open(':memory:');
  const { code } = builtins({ tracker: local({ db }) });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: '## Done when\n- first\n- second' });
  db.raw.prepare("UPDATE lines SET proof=NULL WHERE outcome='G'").run(); // old data: only a line with no proof is judged by a review
  for (const n of [1, 2]) db.upsertTicket({ id: `K${n}`, source: 's', parent: 'G', intent: 'closed', line: n });
  const review = { status: 'done', result: 'r', verdict: 'wait', tickets: [{ title: 'Fix the second line', body: 'Make the second line hold.', line: 2 }],
    lines: [{ line: 1, result: 'met' }, { line: 2, result: 'not met', waits: [] }] };
  await assert.doesNotReject(code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { children: db.children('G').map(k => ({ id: k.id })), review } }).catch(e => { assert.doesNotMatch(e.message, /verdict is wait/); }));
  assert.deepEqual(db.lines('G').map(l => l.state), ['met', 'not met']);
});

test('verdict wait with every line met passes the shape check', async () => {
  const db = open(':memory:');
  const { code } = builtins({ tracker: local({ db }) });
  db.upsertTicket({ id: 'H', source: 's', job: 'review', intent: 'open', body: '## Done when\n- first\n- second' });
  db.raw.prepare("UPDATE lines SET proof=NULL WHERE outcome='H'").run();
  for (const n of [1, 2]) db.upsertTicket({ id: `J${n}`, source: 's', parent: 'H', intent: 'closed', line: n });
  const review = { status: 'done', result: 'r', verdict: 'wait', lines: [{ line: 1, result: 'met' }, { line: 2, result: 'met' }] };
  await code['outcome.apply']({ db, run: 'H#1', ticket: db.ticket('H'), step: {}, outputs: { children: db.children('H').map(k => ({ id: k.id })), review } }).catch(e => { assert.doesNotMatch(e.message, /verdict is wait/); });
  assert.deepEqual(db.lines('H').map(l => l.state), ['met', 'met']);
});
