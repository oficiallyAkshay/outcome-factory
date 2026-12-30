// Every audit files into one fix outcome of its round and checks each finding for a copy first (src/filing-place.mjs, src/audit-copy.mjs):
// a replay of the filings of two audits that each filed a pile of copies, a rerun with one new finding, two faults on one screen, a step that
// runs again after it filed, and the list of every route that files audit findings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileFiling } from '../src/filing-door.mjs';
import { createApi } from '../src/api.mjs';
import { sameFault, AUDIT_ROUTES, FILERS_OF_OTHER_WORK } from '../src/audit-copy.mjs';
import { withKey } from '../src/stage.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REASON = 'A test shows it, and merged code settles it.';

const lanes = [{ id: 'of', key: 'repo', values: ['desk', 'tap'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1 }];
const round = { id: 'R-1', source: 't', title: 'Pool design audit round', body: '## Done when\n\n- Audit fixes land\n      They land.\n', job: 'review', intent: 'open', repo: 'desk', labels: ['stream:of'] };
// The engine's own door over HTTP (POST /api/filing), with one round on the board; the test closes it.
async function world(t) {
  const db = open();
  db.upsertTicket(round);
  const srv = createApi(db, { tracker: local({ db }), lanes, repos: { desk: {}, tap: {} }, token: 'made-up', log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const send = async plan => { const r = await fetch(`${base}/api/filing`, { method: 'POST', headers: { authorization: 'Bearer made-up', 'content-type': 'application/json' }, body: JSON.stringify(plan) }); return await r.json(); };
  return { db, send };
}
// One filing as an audit run sends it: its own outcome title, one line for each ticket, and the tickets.
const filing = (key, title, items, repo = 'desk') => ({ key, outcome: { title: `Parent: ${title}`, parent: 'R-1', goal: 'Fix what the audit found.',
  lines: items.map(title => ({ title, detail: 'The fix lands and a test shows it.' })), reasons: items.map((_, i) => ({ line: i + 1, reason: REASON })) },
  tickets: items.map((t, i) => ({ key: `t${i + 1}`, title: t, body: 'Fix it.', done: ['A test shows it fixed.'], repo, line: i + 1 })) });
const fixOutcomes = db => db.children('R-1').filter(c => c.job === 'review');
const tickets = (db, outcome) => db.children(outcome).filter(t => t.kind !== 'gate').map(t => withKey(t.title, null));

test('the filings of a design audit that filed 8 outcomes give one fix outcome, one Reject button ticket, one Not given ticket, and every other fault', async t => {
  const { db, send } = await world(t);
  const runs = [
    ['Fixes A', ['Reject buttons line up on picture cards', 'Top bar holds one height on every screen']],
    ['Fixes B', ['Picture cards line up']],
    ['Fixes C', ['Reject button sits in the same place on every picture card']],
    ['Fixes D', ['Say Not given when a field has no value']],
    ['Fixes E', ['Not given appears when a field has no value']],
    ['Fixes F', ['Posts label reads too small on the phone']],
    ['Fixes G', ['Phone search box overlaps the header strip']],
    ['Fixes H', ['Zoom slider has no label', 'Reject buttons line up on all picture cards']],
  ];
  for (const [i, [title, items]] of runs.entries()) {
    const r = await send(filing(`run-${i}`, title, items));
    assert.equal(r.status, 'filed', JSON.stringify(r.faults));
  }
  assert.equal(fixOutcomes(db).length, 1, 'one fix outcome');
  const names = tickets(db, fixOutcomes(db)[0].id);
  assert.equal(names.filter(t => /reject/i.test(t)).length, 1, 'one Reject button ticket');
  assert.equal(names.filter(t => /not given/i.test(t)).length, 1, 'one Not given ticket');
  for (const w of [/top bar/i, /posts label/i, /phone search box/i, /zoom slider/i]) assert.equal(names.filter(t => w.test(t)).length, 1, `${w} is kept`);
  assert.equal(names.length, 6);
});

test('the filings of an audit that filed the rate limit wait in 4 of its 5 outcomes give one fix outcome with one ticket for the wait', async t => {
  const { db, send } = await world(t);
  const runs = [
    ['Tap fixes A', ['Rate limit wait shows on the send button', 'Tap count survives a reload']],
    ['Tap fixes B', ['Send button shows the rate limit wait']],
    ['Tap fixes C', ['Show the rate limit wait on the send button']],
    ['Tap fixes D', ['Share link opens the right card', 'Rate limit wait shows on the send button for every tap']],
    ['Tap fixes E', ['Emoji picker keeps its scroll place']],
  ];
  for (const [i, [title, items]] of runs.entries()) assert.equal((await send(filing(`tap-${i}`, title, items, 'tap'))).status, 'filed');
  assert.equal(fixOutcomes(db).length, 1);
  const names = tickets(db, fixOutcomes(db)[0].id);
  assert.equal(names.filter(t => /rate limit wait/i.test(t)).length, 1);
  assert.equal(names.length, 4);
});

test('a rerun with one new finding adds that line and its ticket to the open fix outcome, and makes no second outcome', async t => {
  const { db, send } = await world(t);
  const first = await send(filing('one', 'Pool fixes', ['Reject buttons line up on picture cards']));
  const home = first.receipt.outcome;
  const lines = db.lines(home).length;
  const rerun = await send(filing('two', 'Pool fixes again', ['Reject buttons line up on picture cards', 'Zoom slider has no label']));
  assert.equal(rerun.status, 'filed', JSON.stringify(rerun.faults));
  assert.equal(rerun.receipt.outcome, home);
  assert.equal(fixOutcomes(db).length, 1);
  assert.equal(db.lines(home).length, lines + 1, 'the new line is added');
  const added = db.children(home).find(t => /zoom slider/i.test(t.title));
  assert.ok(added, 'its ticket is filed');
  assert.equal(added.line, lines + 1, 'the ticket serves the new line');
  assert.equal(rerun.receipt.rows.filter(r => r.covered).length, 1, 'the receipt names the ticket that covers the repeated finding');
});

test('two different faults on one screen are both filed', async t => {
  const { db, send } = await world(t);
  const r = await send(filing('screen', 'Phone feed fixes', ['Top bar clips on the phone feed screen', 'Zoom slider clips on the phone feed screen']));
  assert.equal(r.status, 'filed', JSON.stringify(r.faults));
  assert.equal(tickets(db, r.receipt.outcome).length, 2);
  assert.equal(sameFault('Top bar clips on the phone feed screen', 'Zoom slider clips on the phone feed screen'), false);
  assert.equal(sameFault('Reject buttons line up on picture cards', 'Picture cards line up'), true);
});

test('a step that runs again after it filed makes no new ticket, under its key or under another', async t => {
  const { db, send } = await world(t);
  const items = ['Reject buttons line up on picture cards', 'Zoom slider has no label'];
  const first = await send(filing('step', 'Pool fixes', items));
  const before = db.tickets().length;
  const same = await send(filing('step', 'Pool fixes', items));
  assert.equal(same.status, 'filed');
  assert.equal(db.tickets().length, before, 'the same key files nothing');
  const again = await send(filing('step-restarted', 'Pool fixes, restarted', items));
  assert.equal(again.status, 'filed', JSON.stringify(again.faults));
  assert.equal(db.tickets().length, before, 'a restarted step files nothing');
  assert.equal(fixOutcomes(db).length, 1);
  assert.deepEqual(again.receipt.rows.filter(r => r.covered).map(r => r.id).sort(), db.children(first.receipt.outcome).map(t => t.id).sort(), 'the receipt names what was filed');
});

test('a ticket of another repository is no copy, and a ticket finished since the audit started is one', async t => {
  const { db, send } = await world(t);
  const first = await send(filing('desk', 'Pool fixes', ['Reject buttons line up on picture cards']));
  const other = await send(filing('tap', 'Tap fixes', ['Reject buttons line up on picture cards'], 'tap'));
  assert.equal(other.receipt.rows.filter(r => r.covered).length, 0, 'another repository is other work');
  assert.equal(db.children(first.receipt.outcome).length, 2);
  const done = db.children(first.receipt.outcome).find(c => c.repo === 'desk');
  db.setIntent(done.id, 'closed');
  const again = await send(filing('desk-again', 'Pool fixes, again', ['Picture cards line up']));
  assert.deepEqual(again.receipt.rows.filter(r => r.covered).map(r => r.id), [done.id], 'a finished ticket covers it');
  assert.equal(db.children(first.receipt.outcome).length, 2);
});

test('a plan that no check can read files nothing and says why', async t => {
  const { db } = await world(t);
  let reads = 0;
  const away = new Proxy(db, { get: (o, k) => (k === 'tickets' ? () => { if (!reads++) throw new Error('the board is away'); return o.tickets(); } : typeof o[k] === 'function' ? o[k].bind(o) : o[k]) });
  const r = await fileFiling(away, { tracker: local({ db }) }, filing('away', 'Pool fixes', ['Zoom slider has no label']), { repos: ['desk'] });
  assert.equal(r.status, 'refused');
  assert.match(r.faults.map(f => f.text).join('\n'), /the copy check could not run \(the board is away\): nothing is filed/);
  assert.equal(db.children('R-1').length, 0);
});

test('every route that files audit findings runs the copy check, and no other file files tickets unlisted', () => {
  const read = f => readFileSync(join(ROOT, f), 'utf8');
  for (const r of AUDIT_ROUTES) assert.ok(read(r.file).includes(r.call), `${r.route}: ${r.file} does not call ${r.call}`);
  const files = [];
  const walk = dir => { for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) { const p = `${dir}/${e.name}`; if (e.isDirectory()) walk(p); else if (/\.mjs$/.test(e.name)) files.push(p); } };
  for (const d of ['src', 'bin', 'adapters']) walk(d);
  const known = new Set([...AUDIT_ROUTES.map(r => r.file), ...Object.keys(FILERS_OF_OTHER_WORK), 'src/audit-copy.mjs']);
  const filers = files.filter(f => /\b(fileChild|fileFiling|fileTree)\(/.test(read(f)));
  assert.deepEqual(filers.filter(f => !known.has(f)), [], 'a file that files tickets is a route (src/audit-copy.mjs AUDIT_ROUTES) or gives its reason (FILERS_OF_OTHER_WORK)');
});
