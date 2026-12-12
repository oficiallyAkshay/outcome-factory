// Owner, 2026-12-09: "Each individual before-after pair should be a individually selectable multoption in a multi-select list!" and
// "god awful long unredable question title".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { CONTRACT } from '../adapters/agent/result.mjs';
import { answer } from '../src/questions.mjs';
import { pairsIn } from '../src/choice-rules.mjs';

const dir = mkdtempSync(join(tmpdir(), 'of-pairs-'));
for (const f of ['pair-1.png', 'pair-2.png']) writeFileSync(join(dir, f), 'picture');

const LONG = 'Do you want the pictures of both changes kept on the earlier ticket? This run may not push. '
  + 'There are two commits, one for each finding, and nothing is merged. I took the pictures in a browser at two widths.';
const asks = (over = {}) => ({ status: 'blocked', result: 'Which fixes do you want?', suggestion: 'Both', evidence: 'two commits', attachments: ['pair-1.png', 'pair-2.png'], ...over });
const LOOSE = asks({ choices: ['Push', 'Hold'] });
const PAIRED = asks({ multi: true, choices: [1, 2].map(n => ({ label: `Fix ${n}`, description: `A visitor sees change ${n}.`, image: `pair-${n}.png` })) });

async function build(replies) {
  const db = open();
  const seen = [];
  const base = cliAgent({ preset: 'codex', cwd: dir, run: async () => `RESULT: ${JSON.stringify(replies[Math.min(seen.length, replies.length) - 1])}` });
  const agent = { run: async ctx => { seen.push(ctx.instructions ?? []); return base.run(ctx); } };
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: runbook }, adapters: { agent } });
  db.addEvent({ key: 'e1', source: 'tracker', type: 'ticket.upsert', payload: { id: 'L-1', source: 'test', job: 'build', outcome: 'a' } });
  await c.tick(); await c.settle();
  return { db, seen };
}

test('a paragraph from a blocked agent is sent back once, then becomes a short title, with the rest as its body', async () => {
  const { db, seen } = await build([asks({ result: LONG, attachments: [], choices: ['Push', 'Hold'] })]);
  const q = db.openQuestion('L-1').body;
  assert.equal(q.text, 'Do you want the pictures of both changes kept on the earlier ticket?');
  assert.equal(seen.length, 2, 'the long title went back to the agent once');
  assert.match(q.body, /^This run may not push\. .*two widths\.$/);
  assert.equal(q.evidence, 'two commits');
  answer(db, 'L-1', { round: 1, choice: 'Push' });
  assert.match(db.entries('L-1', 'instruction').at(-1).body.text, /two widths/, 'the agent reads its whole question with the answer');
});

test('pairs attached with no choice for each are sent back once, and the paired question reaches the owner', async () => {
  const { db, seen } = await build([LOOSE, PAIRED]);
  assert.equal(seen.length, 2);
  assert.match(seen[1].join('\n'), /2 before and after pairs.*one choice for each pair/);
  const q = db.openQuestion('L-1').body;
  assert.equal(q.multi, true);
  assert.deepEqual(q.choices.map(c => c.image), ['pair-1.png', 'pair-2.png']);
  assert.deepEqual(q.attachments.map(a => a.name), ['pair-1.png', 'pair-2.png']);
});

test('a question still loose after one send back reaches the owner', async () => {
  const { db, seen } = await build([LOOSE]);
  assert.equal(seen.length, 2);
  assert.equal(db.entries('L-1', 'question').length, 1);
});

test('pairs are counted by file name, and the contract asks for one choice per pair', () => {
  assert.equal(pairsIn(['1-390-before.png', '1-390-after.png', '1-1500-before.png', '2-390-after.png']), 2);
  assert.equal(pairsIn(['before.png', 'after.png']), 1);
  assert.equal(pairsIn(['log.txt', 'screen.png']), 0);
  assert.match(CONTRACT, /one choice for each before and after pair/);
});
