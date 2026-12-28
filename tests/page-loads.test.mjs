// Each kept page is loaded in a browser once and gets one record; `questions check pages` counts the records (src/page-loads.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { PAGE_TYPE } from '../src/pages.mjs';
import { pageOpens, loadKept, plantPages, hostFault, records, PLANTED_TICKET } from '../src/page-loads.mjs';
import { chromeLoad, findChrome } from '../src/page-chrome.mjs';

const doc = (title, body = '') => Buffer.from(`<!doctype html><title>${title}</title>${body}`);
// A kept page of the question of `ticket`: its files are in the store and its question carries the page record.
function keep(db, ticket, title, { body = '', extra = {}, n = 0 } = {}) {
  const files = { 'index.html': db.putBlob(doc(title, body), 'text/html') };
  for (const [name, data] of Object.entries(extra)) files[name] = db.putBlob(data, 'text/html');
  const id = db.putBlob(Buffer.from(JSON.stringify({ entry: 'index.html', files, n })), PAGE_TYPE);
  if (!db.ticket(ticket)) db.upsertTicket({ id: ticket, source: 't' });
  db.addEntry({ ticket, kind: 'question', round: 1, key: `q-${id}`, body: { text: 'Judge', page: { title, id, entry: 'index.html', files, count: 1, bytes: 1 } } });
  return id;
}
// A browser that shows what each page says of itself; `fail(address, spec)` may return a different answer.
const good = (over = () => ({})) => async (address, spec) => ({ title: spec.title, playing: spec.video, linkTitle: spec.link?.title ?? null, ...over(address, spec) });
const run = (db, load = good()) => loadKept(db, { port: 7420, load });
// Every missing case, filled: a page kept before this rule ran, two pages on a ticket, a 120 character title, no Latin letter, a video, a link.
async function allCases(db) {
  keep(db, 'OLD-1', 'Old page'); await run(db); // kept before the rule first ran
  keep(db, 'A-1', 'x'.repeat(120));
  keep(db, 'A-1', 'ページ');
  keep(db, 'B-1', 'Movie', { body: '<video src="a.wav"></video>' });
  keep(db, 'B-2', 'Links', { body: '<a href="two.html">next</a>', extra: { 'two.html': doc('Two') } });
  await run(db);
}

test('a kept page is loaded once and gets one record: page, address, time, loaded and why not', async () => {
  const db = open(':memory:');
  const id = keep(db, 'A-1', 'Design');
  const made = await run(db);
  assert.equal(made.length, 1);
  const [r] = records(db);
  assert.equal(r.page, id); assert.equal(r.ticket, 'A-1'); assert.equal(r.loaded, true); assert.equal(r.why, ''); assert.ok(r.at > 0);
  assert.match(r.address, /^http:\/\/a-1-design\.page\.localhost:7420\/index\.html$/);
  assert.equal((await run(db)).length, 0); // a page with a record is not loaded again
  assert.equal(records(db).length, 1);
});

test('a run with no new question reads no question rows; a page kept after the cursor is still loaded', async () => {
  const db = open(':memory:');
  keep(db, 'A-1', 'First');
  await run(db);
  let rows = 0;
  const count = new Proxy(db, { get: (t, k) => k === 'entriesAfter' ? (...a) => { const r = t.entriesAfter(...a); rows += r.length; return r; } : t[k] });
  assert.equal((await run(count)).length, 0);
  assert.equal(rows, 0);
  const id = keep(db, 'A-2', 'Second');
  const made = await run(count);
  assert.deepEqual(made.map(r => r.page), [id]);
  assert.equal(rows, 1);
});

test('10 good records print 10', async () => {
  const db = open(':memory:');
  await allCases(db);
  for (let i = 0; i < 5; i++) keep(db, `C-${i}`, `Page ${i}`);
  await run(db);
  assert.equal(records(db).length, 10);
  assert.equal(pageOpens(db).count, 10);
});

test('a failed record in the middle prints the count after it, and names the page with --why', async () => {
  const db = open(':memory:');
  await allCases(db);
  await new Promise(r => setTimeout(r, 2)); // records of one millisecond sort by page id: the bad one must come after the good ones
  keep(db, 'C-1', 'Bad one');
  await run(db, good((a, spec) => (spec.title === 'Bad one' ? { title: 'Error' } : {})));
  for (let i = 0; i < 3; i++) { keep(db, `D-${i}`, `After ${i}`); await new Promise(r => setTimeout(r, 2)); await run(db); }
  const r = pageOpens(db);
  assert.equal(r.count, 3);
  assert.equal(r.why.length, 1);
  assert.match(r.why[0], /C-1.*Chrome shows the title "Error"/);
});

test('a kept page with no record prints 0', async () => {
  const db = open(':memory:');
  await allCases(db);
  assert.ok(pageOpens(db).count > 0);
  keep(db, 'E-1', 'Waiting');
  const r = pageOpens(db);
  assert.equal(r.count, 0);
  assert.match(r.why.join('\n'), /missing: no record for the page .* of E-1/);
});

for (const [name, drop] of [
  ['a page kept before the address change', async db => { await run(db); keep(db, 'A-1', 'x'.repeat(120)); keep(db, 'A-1', 'ページ'); keep(db, 'B-1', 'M', { body: '<video></video>' }); keep(db, 'B-2', 'L', { body: '<a href="t.html">n</a>', extra: { 't.html': doc('T') } }); await run(db); }],
  ['two pages on one ticket', async db => { keep(db, 'OLD-1', 'Old'); await run(db); keep(db, 'A-1', 'x'.repeat(120)); keep(db, 'A-2', 'ページ'); keep(db, 'B-1', 'M', { body: '<video></video>' }); keep(db, 'B-2', 'L', { body: '<a href="t.html">n</a>', extra: { 't.html': doc('T') } }); await run(db); }],
  ['a title of 120 characters', async db => { keep(db, 'OLD-1', 'Old'); await run(db); keep(db, 'A-1', 'Short'); keep(db, 'A-1', 'ページ'); keep(db, 'B-1', 'M', { body: '<video></video>' }); keep(db, 'B-2', 'L', { body: '<a href="t.html">n</a>', extra: { 't.html': doc('T') } }); await run(db); }],
  ['a title with no Latin letter', async db => { keep(db, 'OLD-1', 'Old'); await run(db); keep(db, 'A-1', 'x'.repeat(120)); keep(db, 'A-1', 'Plain'); keep(db, 'B-1', 'M', { body: '<video></video>' }); keep(db, 'B-2', 'L', { body: '<a href="t.html">n</a>', extra: { 't.html': doc('T') } }); await run(db); }],
  ['a page with a video', async db => { keep(db, 'OLD-1', 'Old'); await run(db); keep(db, 'A-1', 'x'.repeat(120)); keep(db, 'A-1', 'ページ'); keep(db, 'B-2', 'L', { body: '<a href="t.html">n</a>', extra: { 't.html': doc('T') } }); await run(db); }],
  ['a page that links to a second local page', async db => { keep(db, 'OLD-1', 'Old'); await run(db); keep(db, 'A-1', 'x'.repeat(120)); keep(db, 'A-1', 'ページ'); keep(db, 'B-1', 'M', { body: '<video></video>' }); await run(db); }],
]) {
  test(`without ${name} the count is 0 and --why names the case`, async () => {
    const db = open(':memory:');
    await drop(db);
    const r = pageOpens(db);
    assert.equal(r.count, 0);
    assert.ok(r.why.includes(`missing: no ${name}`), r.why.join('\n'));
    assert.equal(r.why.length, 1);
  });
}

test('a video that never plays is not loaded', async () => {
  const db = open(':memory:');
  keep(db, 'B-1', 'Movie', { body: '<video src="a.mp4"></video>' });
  await run(db, good(() => ({ playing: false })));
  const [r] = records(db);
  assert.equal(r.loaded, false);
  assert.match(r.why, /video never reaches the playing state/);
});

test('a link that opens a page with another title is not loaded', async () => {
  const db = open(':memory:');
  keep(db, 'B-2', 'Links', { body: '<a href="two.html">next</a>', extra: { 'two.html': doc('Two') } });
  await run(db, good(() => ({ linkTitle: 'Not found' })));
  const [r] = records(db);
  assert.equal(r.loaded, false);
  assert.match(r.why, /two\.html opens a page titled "Not found", not "Two"/);
});

test('a browser that throws, or a page that is not in the store, gives a failed record with its reason', async () => {
  const db = open(':memory:');
  keep(db, 'A-1', 'Slow');
  await run(db, async () => { throw new Error('the page did not finish loading'); });
  assert.match(records(db)[0].why, /Chrome did not load it: the page did not finish loading/);
});

test('a host part over 63 characters or against the name rules is refused', () => {
  assert.equal(hostFault(`http://${'a'.repeat(63)}.page.localhost:1/x`), '');
  assert.match(hostFault(`http://${'a'.repeat(64)}.page.localhost:1/x`), /over 63/);
  assert.match(hostFault('http://-a.page.localhost/'), /name rules/);
});

test('the planted ticket keeps its pages once, loads them and fills the six cases without a real question', async () => {
  const db = open(':memory:');
  plantPages(db); plantPages(db);
  await run(db);
  const recs = records(db);
  assert.equal(recs.length, 5);
  assert.ok(recs.every(r => r.ticket === PLANTED_TICKET && r.planted && r.loaded));
  assert.equal(pageOpens(db).count, 5);
  assert.equal(db.ticket(PLANTED_TICKET), undefined); // no ticket: no list shows it
});

test('an unreadable store, or no Chrome, exits with an error; a readable store prints one number', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pagel-'));
  const cfg = join(dir, 'of.json');
  writeFileSync(cfg, JSON.stringify({ db: 'missing.db' }));
  const go = (env, ...a) => spawnSync(process.execPath, ['bin/of.mjs', 'questions', 'check', 'pages', '--config', cfg, ...a], { encoding: 'utf8', env: { ...process.env, ...env } });
  const bad = go({ CHROME: process.execPath });
  assert.notEqual(bad.status, 0); assert.equal(bad.stdout, '');
  open(join(dir, 'missing.db')).close();
  // A Chrome for Testing in /Applications (a Mac runner may hold one) is found whatever HOME and PATH say: then no machine lacks Chrome.
  if (!existsSync('/Applications/Google Chrome for Testing.app')) {
    const none = go({ CHROME: '', PATH: '/nonexistent', HOME: dir });
    assert.notEqual(none.status, 0); assert.equal(none.stdout, ''); assert.match(none.stderr, /no Chrome/);
  }
  const ok = go({ CHROME: process.execPath });
  assert.equal(ok.status, 0); assert.equal(ok.stdout, '0\n');
  const why = go({ CHROME: process.execPath }, '--why');
  assert.equal(why.stdout.split('\n').filter(l => l.startsWith('missing:')).length, 6);
});

const chrome = findChrome();
test('the real Chrome loads the planted pages (title, a playing video, a link to a second page)', { skip: chrome ? false : 'no Chrome on this machine', timeout: 150_000 }, async () => {
  const db = open(':memory:');
  plantPages(db);
  const { createApi } = await import('../src/api.mjs');
  const srv = createApi(db, {}).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    await loadKept(db, { port: srv.address().port, load: chromeLoad(chrome, { ms: 60_000 }) });
    const recs = records(db);
    assert.equal(recs.length, 5);
    assert.deepEqual(recs.filter(r => !r.loaded).map(r => r.why), []);
    assert.equal(pageOpens(db).count, 5);
  } finally { srv.close(); }
});
