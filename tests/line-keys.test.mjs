// A child ticket ties to one Done-when line of its outcome by the line's key in its title, such as `Linear wins [linear-wins]`.
// The tie is read from the tracker on every read, so a ticket filed by hand ties, and a rebuilt database gets every tie back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { fileChild } from '../src/child.mjs';
import { keyLines, sendKeys } from '../src/outcomes.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { doneWhenDetail, stampKeys, tieOf } from '../src/stage.mjs';

const KEYED = 'Make the tracker the record.\n\n## Done when\n- Linear wins [linear-wins]\n- Rebuilt database recovers ties [rebuilt-ties]\n';
const outcome = (db, body = KEYED, source = 'linear') => db.upsertTicket({ id: 'G', source, title: 'Ticket sync', job: 'review', intent: 'open', body });
const LANES = [{ id: 'l', catchAll: true, slots: 3 }];

test('a ticket filed by hand with a line key in its title is tied to that line on the next read', () => {
  const db = open(':memory:');
  outcome(db);
  db.upsertTicket({ id: 'C-1', source: 'linear', parent: 'G', title: 'Read titles on pull [rebuilt-ties]', job: 'build', intent: 'open' });
  assert.equal(db.ticket('C-1').line, 2);
  assert.equal(db.ticket('C-1').tie, null);
  // The owner moves it to the other line in the tracker: the next read follows.
  db.upsertTicket({ id: 'C-1', source: 'linear', title: 'Read titles on pull [linear-wins]' });
  assert.equal(db.ticket('C-1').line, 1);
});

test('a rebuilt database recovers every tie from the tracker, whichever is read first', () => {
  const db = open(':memory:');
  // The children come before their outcome: they tie once its lines are read.
  db.upsertTicket({ id: 'C-1', source: 'linear', parent: 'G', title: 'One [linear-wins]', job: 'build', intent: 'open' });
  db.upsertTicket({ id: 'C-2', source: 'linear', parent: 'G', title: 'Two [rebuilt-ties]', job: 'build', intent: 'open' });
  assert.equal(db.ticket('C-1').line, null);
  outcome(db);
  assert.deepEqual(['C-1', 'C-2'].map(id => db.ticket(id).line), [1, 2]);
});

test('a key stays with its line when the line is reworded or moved, and so does the tie', () => {
  const db = open(':memory:');
  outcome(db);
  db.upsertTicket({ id: 'C-1', source: 'linear', parent: 'G', title: 'One [linear-wins]', job: 'build', intent: 'open' });
  db.upsertTicket({ id: 'G', source: 'linear', body: 'Goal.\n\n## Done when\n- A new first line [new-first]\n- Rebuilt database recovers ties [rebuilt-ties]\n- The tracker always wins [linear-wins]\n' });
  assert.equal(db.ticket('C-1').line, 3);
  assert.equal(db.lines('G')[2].text, 'The tracker always wins', 'the key is taken off the text the app shows');
});

test('a ticket with no key, an unknown key or two keys is flagged, and still runs', async () => {
  const db = open(':memory:');
  outcome(db, KEYED, 's');
  const built = [];
  const agent = { run: async ({ ticket }) => { built.push(ticket.id); return { status: 'done', result: 'built' }; } };
  const adapters = { agent, tracker: { name: 'fake' } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 3, runbooks: { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }] } }, code, waits, adapters });
  db.upsertTicket({ id: 'C-1', source: 's', parent: 'G', title: 'No key here', job: 'build', intent: 'open' });
  db.upsertTicket({ id: 'C-2', source: 's', parent: 'G', title: 'Wrong key [no-such-line]', job: 'build', intent: 'open' });
  db.upsertTicket({ id: 'C-3', source: 's', parent: 'G', title: 'Both [linear-wins] [rebuilt-ties]', job: 'build', intent: 'open' });
  assert.deepEqual(['C-1', 'C-2', 'C-3'].map(id => db.ticket(id).tie), ['none', 'unknown', 'several']);
  for (let i = 0; i < 6 && built.length < 3; i++) { await c.tick(); await c.settle(); }
  assert.deepEqual(built.sort(), ['C-1', 'C-2', 'C-3']);
});

test('the outcome review sees the flags and heals one by naming its line: the key goes in the title', async () => {
  const db = open(':memory:');
  outcome(db, KEYED, 's');
  db.upsertTicket({ id: 'C-1', source: 's', parent: 'G', title: 'Both [linear-wins] [rebuilt-ties]', job: 'build', intent: 'closed' });
  let seen;
  const agent = { run: async ({ outputs }) => { seen = outputs.children; return { status: 'done', result: 'healed', verdict: 'more', ties: [{ ticket: 'C-1', line: 2 }], tickets: [{ title: 'Next piece', line: 1 }] }; } };
  const tracker = local({ db });
  const adapters = { agent, tracker };
  const { code, waits } = builtins(adapters);
  const REVIEW = { id: 'review', steps: [{ id: 'children', kind: 'code', run: 'outcome.children' }, { id: 'review', kind: 'agent', index: '/review.md' }, { id: 'apply', kind: 'code', run: 'outcome.apply' }] };
  const c = createController(db, { lanes: LANES, slots: 3, runbooks: { review: REVIEW }, code, waits, adapters });
  for (let i = 0; i < 6 && !seen; i++) { await c.tick(); await c.settle(); }
  assert.equal(seen.find(x => x.id === 'C-1').tie, 'several');
  assert.equal(db.ticket('C-1').title, 'Both [rebuilt-ties]');
  assert.equal(db.ticket('C-1').line, 2);
  assert.equal(db.ticket('C-1').tie, null);
  const next = db.children('G').find(t => t.id !== 'C-1');
  assert.equal(next.title, 'Next piece [linear-wins]', 'a ticket the review files carries its line key');
  assert.equal(next.line, 1);
});

test('engine filing puts the line key in the child title', async () => {
  const db = open(':memory:');
  outcome(db, KEYED, 'local');
  const id = await fileChild(db, { tracker: local({ db }) }, 'G', { title: 'Wire the pull', body: 'x', line: 2, job: 'build' });
  assert.equal(db.ticket(id).title, 'Wire the pull [rebuilt-ties]');
  assert.equal(db.ticket(id).tie, null);
});

test('lines with no key get one written to the tracker, and ties that exist today get their key in the title once', async () => {
  const db = open(':memory:');
  outcome(db, 'Goal.\n\n## Done when\n- [ ] Linear wins\n- Rebuilt database recovers ties\n  How it is checked.\n');
  db.upsertTicket({ id: 'C-1', source: 'linear', parent: 'G', title: 'Old tie', job: 'build', intent: 'open', line: 2 });
  db.upsertTicket({ id: 'C-2', source: 'linear', parent: 'G', title: 'Never tied', job: 'build', intent: 'open' });
  db.judgeLines('G', 'r1', [{ line: 1, met: true }]);
  keyLines(db);
  const g = db.ticket('G');
  assert.deepEqual(doneWhenDetail(g.body).map(l => [l.text, l.key, l.detail]), [['Linear wins', 'linear-wins', null], ['Rebuilt database recovers ties', 'rebuilt-database', 'How it is checked.']]);
  assert.equal(db.lines('G')[0].state, 'met', 'a line that gains its key keeps its verdict');
  assert.equal(db.ticket('C-1').title, 'Old tie [rebuilt-database]');
  assert.equal(db.ticket('C-1').line, 2);
  assert.equal(db.ticket('C-2').tie, 'none', 'a ticket that was never tied is flagged, not guessed');
  const sent = [];
  const tracker = { name: 'linear', updateBody: async (id, body) => sent.push(['body', id, body]), setTitle: async (id, title) => sent.push(['title', id, title]) };
  await sendKeys(db, tracker);
  assert.deepEqual(sent.map(s => s.slice(0, 2)).sort(), [['body', 'G'], ['title', 'C-1']]);
  assert.equal(sent.find(s => s[0] === 'body')[2], g.body);
  await sendKeys(db, tracker);
  assert.equal(sent.length, 2, 'each change is sent once');
  // Once: the owner takes the key off by hand, and it is not put back.
  db.upsertTicket({ id: 'C-1', source: 'linear', title: 'Old tie' });
  keyLines(db);
  assert.equal(db.ticket('C-1').title, 'Old tie');
});

test('a send that fails is an alarm and is tried again', async () => {
  const db = open(':memory:');
  outcome(db, 'Goal.\n\n## Done when\n- One line\n');
  db.upsertTicket({ id: 'C-1', source: 'linear', parent: 'G', title: 'Child', job: 'build', intent: 'open' });
  keyLines(db);
  let fail = true;
  const tracker = { name: 'linear', updateBody: async () => { if (fail) throw new Error('rate limited'); } };
  await sendKeys(db, tracker);
  assert.match(db.alarms('G')[0].text, /rate limited/);
  fail = false;
  await sendKeys(db, tracker);
  assert.equal(db.alarms('G').length, 0);
});

test('setting a line through the app writes its key into the title, and clearing it takes the key off', () => {
  const db = open(':memory:');
  outcome(db);
  db.upsertTicket({ id: 'C-1', source: 'linear', parent: 'G', title: 'Piece', job: 'build', intent: 'open' });
  db.setLine('C-1', 2);
  assert.equal(db.ticket('C-1').title, 'Piece [rebuilt-ties]');
  assert.equal(db.ticket('C-1').line, 2);
  db.setLine('C-1', null);
  assert.equal(db.ticket('C-1').title, 'Piece');
  assert.equal(db.ticket('C-1').tie, 'none');
});

test('keys are made from the first words, unique in the text, and a title key is read only in its key shape', () => {
  assert.equal(stampKeys('## Done when\n- Same words here\n- Same words here too\n'), '## Done when\n- Same words here [same-words-here]\n- Same words here too [same-words-here-2]\n');
  assert.deepEqual(tieOf('Fix [x] thing', [{ line: 1, key: 'fix' }]), { line: null, flag: 'none' }, 'a one-letter bracket is no key');
  assert.deepEqual(tieOf('Anything', [{ line: 1, key: null }]), { line: null, flag: null }, 'an outcome with no keys yet flags nothing');
});

test('a key the tracker stored escaped is the same key, so no second key is stamped (live 2026-12-11: Linear wrote \\[key\\] and each tick added one)', () => {
  const body = 'Goal.\n\n## Done when\n- [ ] Linear wins \\[linear-wins\\]\n      Your change in Linear is kept.\n- [ ] Plain [plain-key]\n';
  assert.deepEqual(doneWhenDetail(body).map(l => [l.text, l.key]), [['Linear wins', 'linear-wins'], ['Plain', 'plain-key']]);
  assert.equal(stampKeys(body), body, 'nothing to write');
});

test('a line that carries its key several times is written back with one, and the result is stable when the tracker escapes it again', () => {
  const body = 'Goal.\n\n## Done when\n- [ ] Versions pick themselves \\[versions-pick\\] \\[versions-pick\\] \\[versions-pick\\]\n      Detail.\n- [ ] No key yet\n';
  assert.deepEqual(doneWhenDetail(body).map(l => [l.text, l.key]), [['Versions pick themselves', 'versions-pick'], ['No key yet', null]]);
  const once = stampKeys(body);
  assert.equal(once, 'Goal.\n\n## Done when\n- [ ] Versions pick themselves [versions-pick]\n      Detail.\n- [ ] No key yet [no-key-yet]\n');
  const escaped = once.replace(/\[([a-z0-9-]+)\]/g, '\\[$1\\]');
  assert.equal(stampKeys(escaped), escaped, 'the escaped text the tracker sends back needs no write');
});

test('keyLines heals an outcome whose lines all have keys but one carries it twice', () => {
  const db = open(':memory:');
  outcome(db, 'Goal.\n\n## Done when\n- Linear wins \\[linear-wins\\] \\[linear-wins\\]\n- Rebuilt database recovers ties \\[rebuilt-ties\\]\n');
  db.upsertTicket({ id: 'C-1', source: 'linear', parent: 'G', title: 'Read titles on pull [rebuilt-ties]', job: 'build', intent: 'open' });
  keyLines(db);
  assert.equal(db.ticket('G').body, 'Goal.\n\n## Done when\n- Linear wins [linear-wins]\n- Rebuilt database recovers ties \\[rebuilt-ties\\]\n');
  keyLines(db);
  assert.equal(db.ticket('G').body, 'Goal.\n\n## Done when\n- Linear wins [linear-wins]\n- Rebuilt database recovers ties \\[rebuilt-ties\\]\n', 'a second pass writes nothing');
});
