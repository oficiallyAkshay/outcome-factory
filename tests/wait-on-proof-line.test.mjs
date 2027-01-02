// A review that waits on a line with a proof keeps its verdict: the entry is dropped (the proof check reads that line), yet the wait is no shape fault.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';

test('verdict wait on a proof line while the proof lines read met gives no shape fault', async () => {
  const db = open(':memory:');
  const { code } = builtins({ tracker: local({ db }) });
  db.upsertTicket({ id: 'P', source: 's', job: 'review', intent: 'open', body: '## Done when\n- first\n- second' });
  db.raw.prepare("UPDATE lines SET proof='{}', state='met' WHERE outcome='P'").run(); // every line has a proof, all read met: the review's only entry is the wait on line 2
  for (const n of [1, 2]) db.upsertTicket({ id: `Q${n}`, source: 's', parent: 'P', intent: 'closed', line: n });
  const review = { status: 'done', result: 'r', verdict: 'wait', lines: [{ line: 1, look: 0 }, { line: 2, result: 'wait', value: 'unread', method: 'read it', next: 240 }] };
  let err = null;
  await code['outcome.apply']({ db, run: 'P#1', ticket: db.ticket('P'), step: {}, outputs: { children: db.children('P').map(k => ({ id: k.id })), review } }).catch(e => { err = e; });
  assert.doesNotMatch(String(err?.message ?? ''), /verdict is wait|wrong shape/);
});
