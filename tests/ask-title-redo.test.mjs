// A redo of a run (a failed check sends the build again) opens the ask-title send-back again: a long title in the redo goes back
// once, not straight to a refusal because an earlier round used the send-back up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';

const LONG = 'Which of the many fixes for the top bar do you want built first, given that each one changes the page in its own way and all of them touch the same tabs?';

test('a redo gets its own ask-title send-back after an earlier round used the first one', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Fix the bar', job: 'build', intent: 'open' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'build' });
  db.addEntry({ ticket: 'A', kind: 'instruction', key: 'ask-title:A#1:build/make', body: { text: 'Shorten it.' } });
  db.addEntry({ ticket: 'A', kind: 'instruction', key: 'redo:A#1:build/make:1', body: { text: 'The review failed.' } });
  const dir = mkdtempSync(join(tmpdir(), 'title-'));
  const agent = { dir: async () => dir, run: async () => { throw Object.assign(new Error('blocked'), { blocked: true, question: { text: LONG, suggestion: 'A', evidence: ['e'], files: [], choices: [{ label: 'A', description: 'Build the first fix.' }] } }); } };
  await runJob(db, { run: 'A#1', runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] }, ticket: db.ticket('A'), adapters: { agent, tracker: local({ db }) }, code: {} });
  assert.ok(db.entries('A', 'instruction').some(x => x.key === 'ask-title:A#1:build/make:redo1'), 'the redo was sent back once for its title');
});
