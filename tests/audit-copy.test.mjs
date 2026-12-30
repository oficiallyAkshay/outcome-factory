// Every audit files into one fix outcome of its round and checks each finding for a copy first (src/filing-place.mjs, src/audit-copy.mjs):
// a replay of the real filings of two audits that each filed a pile of copies (tests/fixtures/audit-copy-replay.json: real titles and body
// starts, with the answer of a model read of each near pair recorded, so no test needs a network), a rerun with one new finding, two faults
// on one screen, a step that runs again after it filed, and the list of every route that files audit findings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileFiling } from '../src/filing-door.mjs';
import { createApi } from '../src/api.mjs';
import { sameFault, nearOf, pairKey, AUDIT_ROUTES, FILERS_OF_OTHER_WORK } from '../src/audit-copy.mjs';
import { withKey } from '../src/stage.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REASON = 'A test shows it, and merged code settles it.';
const replay = JSON.parse(readFileSync(new URL('./fixtures/audit-copy-replay.json', import.meta.url), 'utf8'));

const lanes = [{ id: 'of', key: 'repo', values: ['desk', 'tap'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1 }];
const round = { id: 'R-1', source: 't', title: 'Pool design audit round', body: '## Done when\n\n- Audit fixes land\n      They land.\n', job: 'review', intent: 'open', repo: 'desk', labels: ['stream:of'] };
const asksOf = prompt => ({ a: JSON.parse(/^A: (.*)$/m.exec(prompt)[1]), b: JSON.parse(/^B: (.*)$/m.exec(prompt)[1]) });
// The model read of a pair as the fixture recorded it; a pair it did not record fails the test.
const recorded = calls => async prompt => {
  const { a, b } = asksOf(prompt), got = replay.reads[pairKey(a, b)];
  calls.push([a.title, b.title]);
  if (!got) throw new Error(`no recorded read of "${a.title}" and "${b.title}"`);
  return JSON.stringify({ same: got.same, why: got.why });
};
// A model read for invented titles: the titles of one list are one fault.
const grouped = (groups, calls = []) => async prompt => {
  const { a, b } = asksOf(prompt);
  calls.push([a.title, b.title]);
  return JSON.stringify({ same: groups.some(g => g.includes(a.title) && g.includes(b.title)), why: 'A test read.' });
};
// The engine's own door over HTTP (POST /api/filing), with one round on the board; the test closes it. complete: the model read it has.
async function world(t, complete = grouped([])) {
  const db = open();
  db.upsertTicket(round);
  const srv = createApi(db, { tracker: local({ db }), agent: complete ? { complete } : null, lanes, repos: { desk: {}, tap: {} }, token: 'made-up', log: () => {} }).listen(0, '127.0.0.1');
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
// A filing of a real outcome of the fixture: its real lines and its tickets, each with the start of its real body.
const real = (name, i) => { const o = replay.audits[name][i]; return { key: `${name}-${i}`, outcome: { title: `Parent: ${name} part ${i + 1}`, parent: 'R-1', goal: 'Fix what the audit found.',
  lines: o.lines.map(t => ({ title: t, detail: 'The fix lands and a test shows it.' })), reasons: o.lines.map((_, j) => ({ line: j + 1, reason: REASON })) },
  tickets: o.tickets.map((t, j) => ({ key: `t${j + 1}`, title: t.title, body: t.body || 'Fix it.', done: ['A test shows it fixed.'], repo: 'desk', line: t.line })) }; };
async function replayOf(t, name) {
  const calls = [], { db, send } = await world(t, recorded(calls));
  for (const i of replay.audits[name].keys()) { const r = await send(real(name, i)); assert.equal(r.status, 'filed', `${name} ${i}: ${JSON.stringify(r.faults)}`); }
  return { db, calls, names: tickets(db, fixOutcomes(db)[0].id) };
}

test('the 8 real filings of a design audit give one fix outcome, one Reject button ticket, one Not given ticket, and every other fault', async t => {
  const { db, names } = await replayOf(t, 'design');
  assert.equal(fixOutcomes(db).length, 1, 'one fix outcome');
  assert.equal(names.filter(x => /reject/i.test(x)).length, 1, 'one Reject button ticket');
  assert.equal(names.filter(x => /not given/i.test(x)).length, 1, 'one Not given ticket');
  for (const w of [/top bar/i, /posts label/i, /phone/i, /zoom slider/i]) assert.equal(names.filter(x => w.test(x)).length, 1, `${w} is kept`);
  assert.equal(names.length, 12);
  // The words alone did not stop them: the three Reject button titles share too few words.
  assert.equal(sameFault('Reject buttons sit at different heights', 'Line up Reject buttons on picture cards'), false);
});

test('the 5 real filings of an audit that filed the rate limit wait in every outcome give one fix outcome with one ticket for the wait', async t => {
  const { db, calls, names } = await replayOf(t, 'limit');
  assert.equal(fixOutcomes(db).length, 1);
  const wait = ['Wait and resync on a GitHub rate limit', 'Bound the wait after a rate-limit reply', 'Cap 429 retries when Retry-After is missing', 'Bound the 429 retry loop and the Slack cache', 'Bound the 429 retry loop in the adapters',
    'Give rate-limited retries a real wait and bound the Slack cache', 'Stop adapter retries when no wait is given', 'End rate-limit retries when Retry-After is missing'];
  assert.equal(names.filter(x => wait.includes(x)).length, 1, 'one ticket for the rate limit wait');
  assert.equal(names.filter(x => /rate-limit comments/i.test(x)).length, 1, 'the comment fix is another fault and stays');
  assert.ok(calls.length > 0 && calls.length < 1000, `the reads: ${calls.length}`);
});

test('words only find the tickets that are near: two real titles with no word in common are near by the start of their bodies', () => {
  const all = [...replay.audits.limit, ...replay.audits.design].flatMap(o => o.tickets), by = title => all.find(x => x.title === title);
  const a = { ...by('Wait and resync on a GitHub rate limit'), repo: 'desk' };
  const b = { id: 'T-1', ...by('Bound the 429 retry loop and the Slack cache'), repo: 'desk' };
  const c = { id: 'T-2', ...by("Make the editor Preview's Zoom slider 44 px high"), repo: 'desk' };
  assert.equal(sameFault(a.title, b.title), false);
  assert.deepEqual(nearOf(a, [c, b]).map(x => x.id), ['T-1']);
});

test('a rerun with one new finding adds that line and its ticket to the open fix outcome, and makes no second outcome', async t => {
  const { db, send } = await world(t, grouped([['Reject buttons line up on picture cards', 'Reject buttons sit at one height on every card']]));
  const first = await send(filing('one', 'Pool fixes', ['Reject buttons line up on picture cards']));
  const home = first.receipt.outcome;
  const lines = db.lines(home).length;
  const rerun = await send(filing('two', 'Pool fixes again', ['Reject buttons sit at one height on every card', 'Zoom slider has no label']));
  assert.equal(rerun.status, 'filed', JSON.stringify(rerun.faults));
  assert.equal(rerun.receipt.outcome, home);
  assert.equal(fixOutcomes(db).length, 1);
  assert.equal(db.lines(home).length, lines + 1, 'the new line is added');
  const added = db.children(home).find(x => /zoom slider/i.test(x.title));
  assert.ok(added, 'its ticket is filed');
  assert.equal(added.line, lines + 1, 'the ticket serves the new line');
  assert.equal(rerun.receipt.rows.filter(r => r.covered).length, 1, 'the receipt names the ticket that covers the repeated finding');
});

test('two different faults on one screen are both filed, each read against the other', async t => {
  const calls = [], { db, send } = await world(t, grouped([], calls));
  const r = await send(filing('screen', 'Phone feed fixes', ['Top bar clips on the phone feed screen', 'Zoom slider clips on the phone feed screen']));
  assert.equal(r.status, 'filed', JSON.stringify(r.faults));
  assert.equal(tickets(db, r.receipt.outcome).length, 2);
  assert.equal(calls.length, 1, 'the two were read, and the read said two faults');
});

test('a step that runs again after it filed makes no new ticket, under its key or under another', async t => {
  const items = ['Reject buttons line up on picture cards', 'Zoom slider has no label'];
  const { db, send } = await world(t, grouped([]));
  const first = await send(filing('step', 'Pool fixes', items));
  const before = db.tickets().length;
  const same = await send(filing('step', 'Pool fixes', items));
  assert.equal(same.status, 'filed');
  assert.equal(db.tickets().length, before, 'the same key files nothing');
  const again = await send(filing('step-restarted', 'Pool fixes, restarted', items));
  assert.equal(again.status, 'filed', JSON.stringify(again.faults));
  assert.equal(db.tickets().length, before, 'a restarted step files nothing');
  assert.equal(fixOutcomes(db).length, 1);
  assert.deepEqual(again.receipt.rows.filter(r => r.covered).map(r => r.id).sort(), db.children(first.receipt.outcome).map(x => x.id).sort(), 'the receipt names what was filed');
});

test('a ticket of another repository is no copy, and a ticket finished since the audit started is one', async t => {
  const { db, send } = await world(t, grouped([['Reject buttons line up on picture cards', 'Picture cards line up']]));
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

test('a model that cannot answer files nothing and says why', async t => {
  for (const complete of [null, async () => 'no json here']) {
    const { db, send } = await world(t, complete);
    await send(filing('first', 'Pool fixes', ['Reject buttons line up on picture cards']));
    const r = await send(filing('second', 'Pool fixes again', ['Reject buttons line up on all picture cards']));
    assert.equal(r.status, 'refused');
    assert.match(r.faults.map(f => f.text).join('\n'), /the copy check could not run \(.*(no model is set|no readable answer).*\): nothing is filed/);
    assert.equal(db.children('R-1').flatMap(c => db.children(c.id)).length, 1);
  }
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
