// A fix that ends while its proof's source still cannot be read files no copy (src/proof-unread.mjs fileUnreadFix): the proof check
// looks at the line with the earlier results, and two finished fixes lead to one redesign ticket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileUnreadFix } from '../src/proof-unread.mjs';
import { remember, forget } from '../src/secrets.mjs';
import { redOf, explainRed } from '../src/proof-why.mjs';

const MIN = 60_000, T0 = Date.UTC(2026, 11, 27, 12);
const OLD = 'https://raw.example.test/acme/site/main/assets/hero.capture.json', NEW = 'https://acme.example.test/site/hero.capture.json';
const key = ['tok', 'en'].join(''), SECRET = ['abc', 'def', 'ghi', 'jkl'].join('-');
const proof = url => ({ target: { comparison: '>=', number: 1, unit: 'count' }, window: null, trigger: { type: 'clock', every: 1, unit: 'hours' },
  source: { type: 'web-page', url, read: 'count of frames', select: 'field:frames' }, readOn: 'anywhere' });

function world(clock = { now: T0 }) {
  remember(SECRET); // each world: another test file run in this process may have called forget()
  const db = open(':memory:', { now: () => clock.now });
  const adapters = { tracker: local({ db }), repos: ['engine'], repoInfo: { engine: { github: 'acme/outcome-factory' } } };
  db.upsertTicket({ id: 'P', source: 's', job: 'review', intent: 'open', title: 'P', body: '## Done when\n- The hero picture proof [l]' });
  db.setTypedProof('P', 1, proof(OLD));
  const unread = (code = 'http-404', n = 6, from = 0) => { for (let m = from; m < from + n; m++) db.addCheckIns('P', 1, [{ unread: true, code, reason: `the page answered 404 ${key}=${SECRET}`, made: T0 + m * MIN, began: T0 + m * MIN }]); };
  const l = () => db.lines('P')[0], file = (run = 'r') => fileUnreadFix(db, adapters, 'P', l(), run, 'anywhere');
  const closed = (id, title) => db.upsertTicket({ id, source: 's', job: 'build', intent: 'closed', title, parent: 'P', line: 1 });
  const fixes = () => db.tickets().filter(t => /^(Fix|Redesign at the cause): .*cannot be read/.test(t.title ?? ''));
  return { db, adapters, unread, l, file, closed, fixes, clock };
}
const TITLE = 'Fix: The hero picture proof: its source cannot be read on anywhere';

test('the fix ticket names the address, the machine and the newest error, and no key', async () => {
  const w = world(); w.unread();
  const id = await w.file(), body = w.db.ticket(id).body;
  assert.match(body, new RegExp(OLD.replace(/[.]/g, '\\.')));
  assert.match(body, /on anywhere/);
  assert.match(body, /newest error: the page answered 404/);
  assert.match(body, /source itself can be wrong or moved/);
  assert.doesNotMatch(body, new RegExp(SECRET), 'the key value is scrubbed');
});

test('README case: a fix that ends with no change files no copy; the proof check corrects the proof', async () => {
  const w = world(); w.unread();
  const first = await w.file();
  assert.ok(first);
  // the fix ends with no change and the source still answers 404
  w.clock.now += 30 * MIN; w.closed(first, TITLE);
  w.clock.now += 5 * MIN; w.unread('http-404', 1, 400);
  assert.equal(await w.file('r2'), null, 'no second plain fix');
  assert.equal(w.fixes().length, 1);
  // the next look gets the earlier results
  const got = new Map([[1, w.db.checkIns('P', 1).at(-1)]]);
  const red = redOf(w.db, 'P', got);
  assert.equal(red.length, 1);
  assert.deepEqual(red[0].earlier.map(x => x.id), [first]);
  assert.match(red[0].reason, new RegExp(`${first} finished`));
  assert.equal(redOf(w.db, 'P', got).length, 0, 'it goes once');
  // the correct source is elsewhere: the proof check saves the corrected proof
  const out = await explainRed(w.db, 'r2', w.db.ticket('P'), { count: { red: red }, why: { why: [{ line: 1, pick: 'wrong', reason: 'the site moved the file', proof: proof(NEW) }] } }, w.adapters, {}, 0);
  assert.equal(out.explained[0].edited, true);
  assert.equal(w.l().proof.source.url, NEW);
  assert.equal(w.fixes().filter(t => t.intent !== 'closed').length, 0);
});

test('two finished fixes lead to one redesign ticket, also when both were filed before, and never a third plain fix', async () => {
  const w = world(); w.unread();
  w.closed('OLD1', TITLE); w.closed('OLD2', TITLE);
  w.clock.now += 5 * MIN; w.unread('http-404', 1, 300);
  const id = await w.file();
  assert.match(w.db.ticket(id).title, /^Redesign at the cause: /);
  assert.match(w.db.ticket(id).body, /OLD1, OLD2/);
  assert.equal(await w.file('r3'), id, 'the open redesign is reused, never a copy');
  assert.equal(w.fixes().filter(t => t.intent !== 'closed').length, 1);
  assert.equal(w.fixes().filter(t => /^Fix:/.test(t.title) && t.intent !== 'closed').length, 0);
});

test('a new cause, and a source that gave a value since, start fresh', async () => {
  const w = world(); w.unread();
  w.closed('OLD1', TITLE); w.closed('OLD2', TITLE);
  w.db.kvJson('proofunread:fixes:P:1', [{ id: 'OLD1', cause: 'script-missing' }, { id: 'OLD2', cause: 'script-missing' }]);
  w.clock.now += 5 * MIN; w.unread('http-404', 1, 300);
  assert.match(w.db.ticket(await w.file()).title, /^Fix: /, 'another cause: a plain fix');
  const v = world(); v.clock.now += 90 * MIN;
  v.db.addCheckIns('P', 1, [{ value: 2, made: T0 + 100 * MIN, began: T0 + 100 * MIN }]);
  v.closed('OLD1', TITLE); v.closed('OLD2', TITLE);
  v.clock.now += 1; v.db.addCheckIns('P', 1, [{ value: 2, made: T0 + 10 * MIN }]);
  v.unread('http-404', 6, 200);
  assert.match(v.db.ticket(await v.file()).title, /^Fix: /, 'a value since the fixes: a plain fix');
});
