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
  // Fully filed: a finished session ticket serves each line, so this review is the one after the build.
  for (const line of [1, 2]) db.upsertTicket({ id: `S${line}`, source: 's', parent: 'G', title: `Built line ${line}`, job: 'build', intent: 'closed', line });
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
  const next = db.children('G').find(t => !['C-1', 'S1', 'S2'].includes(t.id));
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
  db.judgeLines('G', 'r1', [{ line: 1, state: 'met' }]);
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

test('a key the tracker stored with escaped brackets is read, and a line that carries its key many times is written back with one', async () => {
  // Linear stores `[key]` in a description as `\[key\]`. Read back, it is the same key: no second key is stamped.
  const escaped = 'Goal.\n\n## Done when\n- [ ] Linear wins \\[linear-wins\\]\n      Detail row.\n- [X] Ties survive \\[ties-survive\\]\n';
  assert.deepEqual(doneWhenDetail(escaped).map(l => [l.text, l.key, l.detail]), [['Linear wins', 'linear-wins', 'Detail row.'], ['Ties survive', 'ties-survive', null]]);
  assert.equal(stampKeys(escaped), escaped, 'an escaped key is a key: nothing is stamped again');
  // An earlier engine appended a key on every pass: the line is cleaned to one key and keeps its checkbox and detail.
  const repeated = 'Goal.\n\n## Done when\n- [ ] Linear wins \\[linear-wins\\] \\[linear-wins\\] \\[linear-wins\\]\n      Detail row.\n- [X] Ties survive [ties-survive] \\[ties-survive\\]\n';
  assert.equal(stampKeys(repeated), 'Goal.\n\n## Done when\n- [ ] Linear wins [linear-wins]\n      Detail row.\n- [X] Ties survive [ties-survive]\n');
  // Through the engine: the outcome is cleaned once, sent once, and stays put when the tracker hands it back escaped.
  const db = open(':memory:');
  outcome(db, repeated);
  keyLines(db);
  const clean = db.ticket('G').body;
  assert.equal(clean, stampKeys(repeated));
  const sent = [];
  const tracker = { name: 'linear', updateBody: async (id, body) => sent.push(body), setTitle: async () => {} };
  await sendKeys(db, tracker);
  assert.equal(sent.length, 1);
  db.upsertTicket({ id: 'G', source: 'linear', body: clean.replace(/\[([a-z0-9-]+)\]/g, '\\[$1\\]') });
  keyLines(db);
  await sendKeys(db, tracker);
  assert.equal(sent.length, 1, 'the escaped copy the tracker hands back is not stamped or sent again');
  assert.deepEqual(db.lines('G').map(l => l.key), ['linear-wins', 'ties-survive']);
});

test('a tracker edit made between two ticks survives: the engine pulls it and never writes its older copy back', async () => {
  // The engine's copy still carries repeated keys; it heals them, but before the send the owner rewrites the text in the tracker.
  const stale = 'Goal.\n\n## Done when\n- Old wording \\[old-wording\\] \\[old-wording\\]\n- Second \\[second\\]\n';
  const edit = 'Goal, rewritten.\n\n## Done when\n- New wording of the first line \\[old-wording\\]\n      How it is checked.\n- New second \\[second\\]\n';
  const keys = s => (s.match(/\[[a-z0-9-]+\\?\]/g) ?? []).length;
  const db = open(':memory:');
  outcome(db, stale);
  const held = { G: stale }, writes = [];
  const tracker = { name: 'linear', read: async id => ({ id, body: held[id] }), updateBody: async (id, body) => { writes.push(body); held[id] = body; }, setTitle: async () => {} };
  keyLines(db);
  assert.notEqual(db.ticket('G').body, stale, 'the engine changed its copy');
  held.G = edit; // the owner's edit lands in the tracker before the engine sends
  await sendKeys(db, tracker);
  assert.deepEqual(writes, [], 'the older copy is not written over the edit');
  assert.equal(db.ticket('G').body, edit, 'the engine pulls the edit');
  // The next tick: the edit already has its keys, so nothing is stamped and nothing is written.
  keyLines(db);
  await sendKeys(db, tracker);
  assert.deepEqual(writes, []);
  assert.equal(held.G, edit, 'the tracker text is unchanged');
  assert.equal(keys(held.G), keys(edit), 'the key count is unchanged');
  assert.deepEqual(db.lines('G').map(l => l.key), ['old-wording', 'second']);
});

test('an edit that adds a line gets that line keyed on top of the edit, not on the older copy', async () => {
  const db = open(':memory:');
  outcome(db, 'Goal.\n\n## Done when\n- One line\n');
  const edit = 'Goal.\n\n## Done when\n- One line, reworded\n- A new line\n';
  const held = { G: 'Goal.\n\n## Done when\n- One line\n' }, writes = [];
  const tracker = { name: 'linear', read: async id => ({ id, body: held[id] }), updateBody: async (id, body) => { writes.push(body); held[id] = body; } };
  keyLines(db);
  held.G = edit;
  await sendKeys(db, tracker);
  assert.deepEqual(writes, []);
  keyLines(db);
  await sendKeys(db, tracker);
  assert.deepEqual(writes, [stampKeys(edit)], 'one write: the edit with its keys');
});

test('a send owed by an older engine, with no copy of what the tracker held, pulls the tracker text and writes nothing', async () => {
  const db = open(':memory:');
  outcome(db, 'Goal.\n\n## Done when\n- One line [one-line]\n');
  db.kv('send:body:G', '1');
  const writes = [], edit = 'Goal.\n\n## Done when\n- One line, edited \\[one-line\\]\n';
  const tracker = { name: 'linear', read: async id => ({ id, body: edit }), updateBody: async (id, body) => writes.push(body) };
  await sendKeys(db, tracker);
  assert.deepEqual(writes, []);
  assert.equal(db.ticket('G').body, edit);
  assert.deepEqual(db.kvKeys('send:'), []);
});

test('keying many outcomes stops after a limit of writes so a save waits for one chunk, and the next call goes on', () => {
  const db = open(':memory:');
  for (let g = 0; g < 7; g++) db.upsertTicket({ id: `G-${g}`, source: 'linear', title: `Outcome ${g}`, job: 'review', intent: 'open', body: 'Goal.\n\n## Done when\n- One line\n' });
  const keyed = () => [0, 1, 2, 3, 4, 5, 6].filter(g => /\[[a-z-]+\]/.test(db.ticket(`G-${g}`).body)).length;
  assert.equal(keyLines(db, { limit: 3 }), 'more');
  assert.equal(keyed(), 3, 'one chunk writes at most 3');
  assert.equal(keyLines(db, { limit: 3 }), 'more');
  assert.equal(keyed(), 6);
  assert.equal(keyLines(db, { limit: 3 }), true, 'the last chunk finds nothing left');
  assert.equal(keyed(), 7);
});
