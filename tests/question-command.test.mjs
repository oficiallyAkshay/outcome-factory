// A question line is never cut (the page wraps it), and a command the owner must run is its own field, stored as written and served by
// GET /api/questions as `command` (owner, 2026-12-09: OSS-1941's npm command was cut mid-word).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask, tidyQuestion } from '../src/questions.mjs';
import { createApi } from '../src/api.mjs';

const CMD = 'npm dist-tag rm trashpanda@latest next && npm dist-tag rm trashpanda placeholder --registry https://registry.npmjs.org/ --otp=$(op item get npm --otp) --no-fund --no-audit --loglevel=warn';

test('a question line longer than 160 characters is kept whole, and a very long text drops whole lines, never part of one', () => {
  const long = `Run this on your machine: ${'word '.repeat(60)}end`;
  assert.equal(tidyQuestion(long), long.replace(/\s+/g, ' '));
  const many = Array.from({ length: 40 }, (_, i) => `Line ${i} says something plain.`).join('\n');
  const out = tidyQuestion(many).split('\n');
  assert.ok(out.length <= 25 && out.at(-1).startsWith('...and '), 'the cap drops whole lines');
  assert.ok(out.slice(0, -1).every(l => /^Line \d+ says something plain\.$/.test(l)));
});

test('ask keeps a command verbatim in its own field, not tidied and not screened for symbols', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build', intent: 'open' });
  ask(db, 'T-1', { text: 'Please run the command below, then say so.', command: CMD, choices: ['I will run the command', 'Leave the tags'], suggestion: 'I will run the command', evidence: ['npm needs his login'] });
  // A command joined with && is stored as one entry each (owner, 2026-12-09: never joined with &&); `command` keeps them one to a line.
  const ONE = CMD.split(' && ').join('\n');
  assert.equal(db.openQuestion('T-1').body.command, ONE);
  assert.deepEqual(db.openQuestion('T-1').body.commands, CMD.split(' && '));
  const srv = createApi(db).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    const rows = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/questions?state=open`)).json();
    assert.equal(rows[0].command, ONE, 'GET /api/questions returns it');
    assert.deepEqual(rows[0].commands, CMD.split(' && '), 'and the list');
  } finally { srv.close(); }
});
