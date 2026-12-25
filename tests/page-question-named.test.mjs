// A question that asks the owner to judge a page or a site names a page or a preview; one that does not goes back once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { pageLack } from '../src/pages.mjs';

const choices = [{ label: 'Take the dark look', description: 'The page turns dark.', image: 'a.png' }, { label: 'Keep the light look', description: 'The page stays light.', image: 'b.png' }];

async function ask(...questions) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Look', labels: [], job: 'build', intent: 'open' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'build' });
  const dir = mkdtempSync(join(tmpdir(), 'page-ask-'));
  for (const f of ['a.png', 'b.png']) writeFileSync(join(dir, f), f);
  writeFileSync(join(dir, 'index.html'), '<html><body>hello</body></html>');
  let n = 0;
  const agent = { dir: async () => dir, run: async () => {
    const q = questions[Math.min(n++, questions.length - 1)];
    throw Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Which look do you want for the page?', suggestion: 'Take the dark look', evidence: ['e'], files: [], choices, ...q } });
  } };
  await runJob(db, { run: 'A#1', runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] }, ticket: db.ticket('A'), adapters: { agent, tracker: local({ db }) }, code: {} });
  return { db, asked: n, back: db.entries('A', 'instruction').find(x => x.key.startsWith('ask-pictures:'))?.body.text };
}

test('a pick question about a page with only pictures goes back once and is accepted with the page', async () => {
  const { db, asked, back } = await ask({ text: 'Which look do you want for the index.html page?' }, { text: 'Which look do you want for the index.html page?', page: { path: 'index.html', title: 'The page' } });
  assert.equal(asked, 2);
  assert.match(back, /names no page and no preview/);
  assert.ok(db.openQuestion('A').body.page);
});

test('a question that gives a localhost address goes back', async () => {
  const { back } = await ask({ text: 'Which look do you want? Open http://localhost:4173/ to see it.', page: { path: 'index.html', title: 'The page' } }, { text: 'Which look do you want?', page: { path: 'index.html', title: 'The page' } });
  assert.match(back, /localhost/);
});

test('a question about something else is left alone', async () => {
  const { db, asked, back } = await ask({ text: 'Which retry limit do you want?', choices: [{ label: 'Three tries', description: 'A job stops after three tries.' }, { label: 'Five tries', description: 'A job stops after five tries.' }] });
  assert.equal(asked, 1);
  assert.equal(back, undefined);
  assert.ok(db.openQuestion('A'));
});

test('pageLack: a branch HTML file the question does not mention leaves it alone', () => {
  assert.deepEqual(pageLack({ text: 'Which retry limit do you want?' }, { html: true }), []);
  assert.equal(pageLack({ text: 'Which look do you want for the page?' }, { html: true }).length, 1);
  assert.equal(pageLack({ text: 'Which look do you want for the page?', preview: { commit: 'abc1234' } }, { html: true }).length, 0);
  assert.equal(pageLack({ text: 'See /tmp/someone/work/out.html' }).length, 2);
});
