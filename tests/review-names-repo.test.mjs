// A review over an outcome with no repository of its own names a repository on every ticket it files (owner, 2026-12-11: six
// tickets of a two-repository outcome were filed with none, so none could start and each came back as a question).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';

const setup = (fallback = null) => {
  const db = open(':memory:');
  const tracker = { ...local({ db }), ...(fallback ? { repoFallback: () => fallback } : {}) };
  const { code } = builtins({ tracker }, { repos: ['engine', 'app'] });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  const apply = tickets => code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review: { verdict: 'more', tickets } } });
  return { db, apply };
};

test('a ticket with no repository under an outcome with none is sent back, and nothing is filed', async () => {
  const { db, apply } = setup();
  await assert.rejects(apply([{ title: 'Store reports', repo: 'engine' }, { title: 'Show the report' }]),
    e => /Ticket 2 has none/.test(e.reask) && /engine, app/.test(e.reask));
  assert.equal(db.children('G').length, 0);
});

test('a repository named on the ticket, in its "Repository:" line, by the outcome or by the team is enough', async () => {
  const { db, apply } = setup();
  await apply([{ title: 'Store reports', repo: 'engine' }, { title: 'Show the report', body: 'Repository: app, web/views/' }]);
  assert.deepEqual(db.children('G').map(t => t.repo).sort(), ['app', 'engine']);
  const lent = setup('engine');
  await lent.apply([{ title: 'Store reports' }]);
  assert.equal(lent.db.children('G').length, 1);
  const own = setup();
  own.db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', repo: 'app' });
  await own.apply([{ title: 'Show the report' }]);
  assert.equal(own.db.children('G')[0].repo, 'app');
});

test('a gate and an outcome need no repository', async () => {
  const { db, apply } = setup();
  await apply([{ title: 'Owner looks', kind: 'gate' }, { title: 'A sub-outcome', job: 'review' }]);
  assert.equal(db.children('G').length, 2);
});
