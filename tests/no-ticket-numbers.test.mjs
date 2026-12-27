// A branch, a pull request and a commit carry no ticket number, and the ticket still ends Done by itself after the merge.
// The setting adapters.agent.branchNames "ticket" brings the old names back; both ways run here with open pull requests of both kinds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { pushStages } from '../adapters/tracker/core.mjs';
import { recordPull, ticketOfPull } from '../src/pull-record.mjs';
import { githubHook } from '../adapters/github.mjs';
import { branchFor, useTicketBranches } from '../adapters/agent/worktree.mjs';
import { hasTicketWords, scrubTicketWords } from '../src/ticket-words.mjs';
import { tidyPulls } from '../src/pull-words.mjs';

const ID = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/;

test('ticket words leave a title and a body, and standards stay', () => {
  assert.equal(scrubTicketWords('Land the queue (ABC-123)'), 'Land the queue');
  const body = 'Kind: fix\n\nMoves the queue.\n\nCloses ABC-123\n- Part of ABC-9\nIt uses SHA-256 and TLS-1 and then ABC-77 here.\nOutcome: ABC-5';
  const out = scrubTicketWords(body);
  assert.doesNotMatch(out.replace(/^Outcome:.*$/m, ''), /\bABC-\d+\b/);
  assert.match(out, /SHA-256/);
  assert.match(out, /^Kind: fix/);
  assert.doesNotMatch(out, /Closes|Part of/);
  assert.equal(hasTicketWords('Plain words only. UTF-8, ISO-8601'), false);
  assert.equal(hasTicketWords('Outcome: ABC-5'), false, 'the outcome line is the release notes reader\'s');
  assert.equal(hasTicketWords('Fixes ABC-1'), true);
});

test('an open pull request that names a ticket is written again clean, a clean one is left, and the old-names setting turns the sweep off', async () => {
  const edits = [];
  const hub = { slug: 'acme/app', editPr: async (n, v) => { edits.push([n, v]); },
    openPrTexts: async () => [{ number: 1, head: 'of/b-aaaaaaaaaaaa', title: 'Move it (ABC-1)', body: 'Closes ABC-1\nMoves it.' }, { number: 2, head: 'of/b-bbbbbbbbbbbb', title: 'Plain', body: 'Plain.' }] };
  const db = open(':memory:');
  assert.equal(await tidyPulls(db, [hub], { names: 'ticket' }), 0);
  assert.equal(edits.length, 0);
  assert.equal(await tidyPulls(db, [hub], {}), 1);
  assert.deepEqual(edits, [[1, { title: 'Move it', body: 'Moves it.' }]]);
  assert.doesNotMatch(JSON.stringify(edits), ID);
});

test('the branch name holds no ticket by default and the old name comes back with the setting', () => {
  try {
    assert.equal(branchFor('ABC-123'), branchFor('ABC-123'));
    assert.doesNotMatch(branchFor('ABC-123'), /abc|123/i);
    useTicketBranches(true);
    assert.equal(branchFor('ABC-123'), 'of/ABC-123');
  } finally { useTicketBranches(false); }
  assert.match(branchFor('ABC-123'), /^of\/b-[0-9a-f]{12}$/);
});

for (const mode of ['code', 'ticket']) {
  test(`with names "${mode}", open pull requests of both kinds reach their tickets and a merge writes Done`, async () => {
    const db = open(':memory:');
    for (const id of ['T-1', 'T-2']) { db.upsertTicket({ id, source: 'linear', job: 'build', intent: 'open' }); db.addEntry({ ticket: id, kind: 'stage', body: { stage: 'done' } }); }
    try {
      useTicketBranches(mode === 'ticket');
      const fresh = branchFor('T-1');                 // this mode's name for T-1
      recordPull(db, { ticket: 'T-1', repo: 'acme/app', branch: fresh, number: 7 });
      const lookup = ticketOfPull(db, 'of/');
      assert.equal(lookup(fresh, 'Work', { repo: 'acme/app', number: 7 }), 'T-1');
      assert.equal(lookup('of/T-2', 'Work', { repo: 'acme/app', number: 8 }), 'T-2', 'a pull request an older engine opened on the ticket name');
      assert.equal(lookup('of/b-' + 'f'.repeat(12), 'Work', { repo: 'acme/app', number: 9 }), null);
      if (mode === 'code') assert.doesNotMatch(fresh, ID);
      const pr = { action: 'closed', repository: { full_name: 'acme/app' }, pull_request: { number: 7, merged: true, merged_at: '2026-12-24T10:00:00Z', merge_commit_sha: 'abc', title: scrubTicketWords('Work (T-1)'), body: scrubTicketWords('Closes T-1\nBuilt.'), head: { ref: fresh } } };
      assert.doesNotMatch(`${pr.pull_request.title}\n${pr.pull_request.body}`, mode === 'code' ? ID : /x^/);
      const event = githubHook({ ticketFor: lookup }).event(pr, { headers: { 'x-github-event': 'pull_request' } });
      assert.equal(event.type, 'pr.merged');
      assert.equal(event.ticket, 'T-1');
      const calls = [];
      await pushStages({ db, name: 'linear', out: { ready: 'Todo', running: 'In Progress', done: 'Done', stopped: 'Canceled' }, pushFrom: 'start', moveTo: async (id, s) => { calls.push([id, s]); return true; }, comment: async () => {}, statusOf: async () => 'Done', read: async () => ({ intent: 'open' }) });
      assert.ok(calls.some(c => c[0] === 'T-1' && c[1] === 'Done'), 'the engine writes Done itself');
    } finally { useTicketBranches(false); }
  });
}
