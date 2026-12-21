// The line links pass: once over the outcomes of every work stream, one model call each writes the After rows between Done-when
// lines and adds the blockers between open tickets, checks both, and lists on the outcome what it added, kept and dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { lineLinksStep, LINKS_KEY } from '../src/line-links.mjs';
import { createController } from '../src/controller.mjs';
import { local } from '../adapters/tracker/local.mjs';

const DAY = 24 * 3600 * 1000, T0 = Date.UTC(2026, 11, 20, 9);

function board(now = () => T0) {
  const db = open(':memory:', { now });
  const posted = [], blocks = [], base = local({ db });
  const tracker = { ...base, comment: async (id, text, key) => { posted.push({ id, text, key }); }, block: async (b, w) => { blocks.push([w, b]); await base.block(b, w); } };
  return { db, posted, blocks, tracker };
}
const outcome = (db, id, lines, tickets = lines.map((_, i) => i + 1)) => {
  db.upsertTicket({ id, source: 'local', job: 'review', intent: 'open', title: `Outcome ${id}`, body: `## Done when\n${lines.map(l => `- ${l}`).join('\n')}` });
  for (const n of tickets) db.upsertTicket({ id: `${id}-${n}`, source: 'local', parent: id, outcome: id, intent: 'open', line: n, title: `Build line ${n}` });
};
const answer = a => ({ complete: async () => JSON.stringify(a) });

test('an outcome with 3 lines gets its After rows and one blocker, and the comment lists both', async () => {
  const { db, posted, tracker } = board();
  outcome(db, 'A', ['One shape in the API [api]', 'The card shows it [card]', 'The docs name it [docs]']);
  const prompts = [];
  const agent = { complete: async p => { prompts.push(p); return JSON.stringify({ after: [{ line: 2, after: ['api'], why: 'the card reads the API' }, { line: 3, after: ['card'] }], blockers: [{ ticket: 'A-2', waitsOn: 'A-1', why: 'the card needs the API' }] }); } };
  const r = await lineLinksStep(db, { agent, tracker });
  assert.match(prompts[0], /"key":"api"/);
  assert.match(prompts[0], /"tickets":\[\{"id":"A-1","title":"Build line 1","blockers":\[\]\}\]/);
  assert.match(db.ticket('A').body, /- The card shows it \[card\]\n {6}After: api\n- The docs name it \[docs\]\n {6}After: card/);
  assert.deepEqual(db.lines('A').map(l => l.after), [null, ['api'], ['card']]);
  assert.deepEqual(db.ticket('A-2').blockers, ['A-1']);
  assert.deepEqual(r.after.added.map(x => [x.line, x.keys]), [[2, ['api']], [3, ['card']]]);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].key, 'line-links:A');
  assert.match(posted[0].text, /After rows added:\n- Line 2: After api \(the card reads the API\)\n- Line 3: After card/);
  assert.match(posted[0].text, /Blockers added:\n- A-2 waits on A-1 \(the card needs the API\)/);
});

test('a ring of After rows and a ring of blockers are dropped and listed; an existing After row and blocker are kept', async () => {
  const { db, posted, blocks, tracker } = board();
  outcome(db, 'R', ['First [first]\n      After: second', 'Second [second]', 'Third [third]']);
  db.upsertTicket({ id: 'R-2', source: 'local', blockers: ['R-1'] });
  const agent = answer({
    after: [{ line: 1, after: ['third'] }, { line: 2, after: ['first'] }, { line: 3, after: ['nope'] }],
    blockers: [{ ticket: 'R-1', waitsOn: 'R-2' }, { ticket: 'R-2', waitsOn: 'R-1' }, { ticket: 'R-3', waitsOn: 'X-9' }],
  });
  const r = await lineLinksStep(db, { agent, tracker });
  assert.deepEqual(db.lines('R').map(l => l.after), [['second'], null, null], 'the existing row is kept and nothing else written');
  assert.deepEqual(r.after.kept, [{ line: 1, keys: ['second'] }]);
  assert.deepEqual(r.after.dropped.map(x => x.line), [1, 2, 3]);
  assert.match(r.after.dropped[1].why, /cycle/);
  assert.match(r.after.dropped[2].why, /"nope" is not the key/);
  assert.deepEqual(blocks, [], 'no blocker added');
  assert.deepEqual(db.ticket('R-2').blockers, ['R-1'], 'the existing blocker is kept');
  assert.deepEqual(db.ticket('R-1').blockers, []);
  assert.deepEqual(r.blockers.kept, [{ ticket: 'R-2', waitsOn: 'R-1' }]);
  assert.match(r.blockers.dropped[0].why, /ring/);
  assert.match(r.blockers.dropped[1].why, /X-9 is not an open ticket of this outcome/);
  const c = posted[0].text;
  assert.match(c, /After rows kept:\n- Line 1: After second/);
  assert.match(c, /After rows dropped:\n- Line 1: After third, because the line has an After row already[^\n]*\n- Line 2: After first, because the After rows make a cycle/);
  assert.match(c, /Blockers kept:\n- R-2 waits on R-1/);
  assert.match(c, /Blockers dropped:\n- R-1 waits on R-2, because it makes a ring/);
});

test('a done outcome gets After rows and no blockers; one done more than 30 days ago is skipped', async () => {
  let t = T0 - 40 * DAY;
  const { db, posted, blocks, tracker } = board(() => t);
  outcome(db, 'OLD', ['Old one [old-one]', 'Old two [old-two]']);
  db.upsertTicket({ id: 'OLD', source: 'local', intent: 'closed' });
  t = T0 - 10 * DAY;
  outcome(db, 'D', ['Done one [done-one]', 'Done two [done-two]']);
  db.upsertTicket({ id: 'D-2', source: 'local', intent: 'open' });
  db.upsertTicket({ id: 'D', source: 'local', intent: 'closed' });
  t = T0;
  assert.equal(db.ticket('D').stage, 'done');
  const prompts = [];
  const agent = { complete: async p => { prompts.push(p); return JSON.stringify({ after: [{ line: 2, after: ['done-one'] }], blockers: [{ ticket: 'D-2', waitsOn: 'D-1' }] }); } };
  const r = await lineLinksStep(db, { agent, tracker });
  assert.equal(r.id, 'D');
  assert.match(prompts[0], /the outcome is done, so give an empty list/);
  assert.deepEqual(db.lines('D').map(l => l.after), [null, ['done-one']]);
  assert.deepEqual(blocks, []);
  assert.match(r.blockers.dropped[0].why, /the outcome is done: it gets no blockers/);
  assert.equal(await lineLinksStep(db, { agent, tracker }), null);
  assert.equal(prompts.length, 1, 'the outcome done 40 days ago is never read');
  assert.deepEqual(db.lines('OLD').map(l => l.after), [null, null]);
  assert.deepEqual(posted.map(p => p.id), ['D']);
  assert.match(db.kv(LINKS_KEY), /1 outcomes: 1 After rows added, 0 dropped; 0 blockers added, 1 dropped; 0 not linked/);
});

test('the pass runs once; a failed call is tried again up to 3 times, then listed', async () => {
  const { db, posted, tracker } = board();
  outcome(db, 'F', ['Fails [fails]', 'Also [also]']);
  outcome(db, 'G', ['Good [good]', 'Later [later]']);
  let calls = 0;
  const agent = { complete: async p => { calls++; if (/Outcome F/.test(p)) throw new Error('no model'); return JSON.stringify({ after: [{ line: 2, after: ['good'] }] }); } };
  await assert.rejects(lineLinksStep(db, { agent, tracker }), /no model/);
  await assert.rejects(lineLinksStep(db, { agent, tracker }), /no model/);
  const f = await lineLinksStep(db, { agent, tracker });
  assert.match(f.failed, /the call failed 3 times: no model/);
  assert.match(posted[0].text, /were not made: the call failed 3 times/);
  assert.equal((await lineLinksStep(db, { agent, tracker })).id, 'G');
  assert.equal(await lineLinksStep(db, { agent, tracker }), null);
  assert.equal(calls, 4);
  const report = db.kv(LINKS_KEY);
  assert.match(report, /2 outcomes: 1 After rows added, 0 dropped; 0 blockers added, 0 dropped; 1 not linked/);
  assert.match(report, /## Not linked\n\n- F: the call failed 3 times: no model/);
  assert.equal(await lineLinksStep(db, { agent, tracker }), null, 'the pass runs once');
  assert.equal(calls, 4);
});

test('the engine tick runs the line links pass beside its work until every outcome is linked', async () => {
  const { db } = board();
  outcome(db, 'A', ['One [one]', 'Two [two]']);
  const logs = [];
  let fail = true;
  const agent = { complete: async p => { if (/You link the Done-when lines/.test(p) && fail) { fail = false; throw new Error('no model'); } return /You link/.test(p) ? JSON.stringify({ after: [{ line: 2, after: ['one'] }] }) : JSON.stringify({ lines: [] }); } };
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 1 }], slots: 1, runbooks: {}, adapters: { tracker: local({ db }), agent }, log: m => logs.push(m) });
  for (let i = 0; i < 6 && db.kv(LINKS_KEY) === null; i++) { await c.tick(); await c.settle(); }
  assert.ok(logs.some(m => /line links not made: no model/.test(m)));
  assert.match(db.kv(LINKS_KEY), /1 After rows added/);
  assert.deepEqual(db.lines('A')[1].after, ['one']);
});
