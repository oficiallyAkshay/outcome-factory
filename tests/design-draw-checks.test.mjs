// The end checks of a design run (src/end-checks.mjs): what the drawing, the brief and the judges owe before the run goes on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { open } from '../src/db.mjs';
import { END_CHECKS, walkEndChecks, GO } from '../src/end-checks.mjs';

const entry = name => { const f = END_CHECKS.find(x => x.name === name); assert.ok(f, `no end check ${name}`); return f; };
const RUNBOOK = { id: 'design', steps: ['brief', 'draw', 'review', 'final'].map(id => ({ id, kind: 'agent' })) };
const SCREENS = ['main', 'list', 'settings'].map(id => ({ id, name: id, what: `shows ${id}`, states: ['full'] }));
const AREA = { product: [{ id: 'main', name: 'Home' }], changes: [{ screen: 'list', parts: [] }], affects: [{ screen: 'main', parts: [], because: 'list' }, { screen: 'settings', parts: [], because: 'list' }], requirements: ['the count shows', 'the list scrolls'] };
const BRIEF = { design: { brief: {}, screens: SCREENS, area: AREA } };

function mk(step, design = {}, { outputs = { brief: BRIEF }, files = {} } = {}) {
  const db = open(':memory:'), dir = mkdtempSync(join(tmpdir(), 'of-draw-'));
  const put = (path, data) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), data); };
  for (const [path, data] of Object.entries(files)) put(path, data);
  db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look', job: 'design', intent: 'open' });
  db.startRun({ id: 'r1', ticket: 'D', job: 'design' });
  const sent = [];
  const c = {
    db, run: 'r1', sid: step, at: `r1:${step}`, step: { id: step, kind: 'agent' }, runbook: RUNBOOK, ticket: db.ticket('D'), outputs, dirOf: async () => dir,
    out: { status: 'done', result: 'ok', design },
    refuse: (key, text) => (sent.includes(key) ? false : (sent.push(key), db.addEntry({ ticket: 'D', kind: 'instruction', key, body: { text } }), true)),
  };
  return { c, db, dir, put, sent };
}
const failed = (db, body, n = 1) => db.addEntry({ ticket: 'D', kind: 'note', key: `design-fail:r1:quiet:${n}`, body: { text: 'failed', ...body } });
const judged = (db, n = 1) => db.addEntry({ ticket: 'D', kind: 'instruction', key: `redo:r1:judged:${n}`, body: { text: 'again' } });

test('drawnKept records each picture by content and each screen folder by its own files', async () => {
  const w = mk('draw', { pictures: ['.report/design/a.png'] }, { files: { '.report/design/a.png': 'pic', '.report/design/main/index.html': '<p>1</p>', '.report/design/shared/s.css': 'a{}' } });
  assert.deepEqual(await entry('drawnKept')(w.c), GO);
  const first = w.c.out.design;
  assert.equal(first.hashes['.report/design/a.png'], createHash('sha256').update('pic').digest('hex'));
  assert.deepEqual(Object.keys(first.pages), ['main']);
  assert.match(first.pages.main, /^[0-9a-f]{16}$/);
  w.put('.report/design/shared/s.css', 'a{color:red}');
  await entry('drawnKept')(w.c);
  assert.equal(w.c.out.design.pages.main, first.pages.main, 'the shared style is not a screen folder');
  w.put('.report/design/main/index.html', '<p>2</p>');
  await entry('drawnKept')(w.c);
  assert.notEqual(w.c.out.design.pages.main, first.pages.main);
});

test('drawnKept asks for missing pictures twice at most in a round, and a new capture folder name is no new set', async () => {
  const w = mk('draw'), walk = path => { w.c.out.design = { pictures: [path] }; return walkEndChecks(w.c, [entry('drawnKept')]); };
  assert.deepEqual(await walk('.report/design/shots/main-0123456789ab/full.png'), { again: true });
  assert.deepEqual(await walk('.report/design/shots/main-ba9876543210/full.png'), { done: true }, 'the same picture, taken again');
  assert.deepEqual(await walk('.report/design/a.png'), { again: true });
  assert.deepEqual(await walk('.report/design/b.png'), { done: true }, 'the review and the seal say what is missing');
  failed(w.db, {});
  assert.deepEqual(await walk('.report/design/b.png'), { again: true }, 'a new round has its own');
});

test('drawnStale sends back the pictures older than their page, once for each set', async () => {
  const picture = '.report/design/shots/main-0123456789ab/full.png';
  const w = mk('draw', { pictures: [picture] }, { files: { '.report/design/main/index.html': '<p>1</p>', '.report/design/shots/main-0123456789ab/facts.json': '{"source":"of an older page"}' } });
  const a = await entry('drawnStale')(w.c);
  assert.match(a.back?.key ?? '', /^drawn-stale:r1:draw:[0-9a-f]{16}$/);
  assert.match(a.back.text, /main-0123456789ab\/full\.png.*capture command again/);
});

test('drawnTaken names the pictures taken by hand and the states with one picture, once for each set', async () => {
  const shot = f => `.report/design/shots/main-0123456789ab/${f}.png`;
  const own = '.report/design/main/error-390.png';
  const w = mk('draw', { pictures: [shot('full-390'), shot('gap-390'), shot('full-1500'), own], hashes: { [shot('full-390')]: 'a', [shot('gap-390')]: 'a', [shot('full-1500')]: 'b', [own]: 'c' } });
  const walk = () => walkEndChecks(w.c, [entry('drawnTaken')]);
  assert.deepEqual(await walk(), { again: true });
  const text = w.db.entries('D', 'instruction').at(-1).body.text;
  assert.match(text, /not taken by the capture command: \.report\/design\/main\/error-390\.png\./);
  assert.match(text, /one and the same picture: full-390\.png = gap-390\.png\./);
  assert.deepEqual(await walk(), { done: true }, 'asked once: the answer may say why');
  w.c.out.design = { pictures: [shot('full-390'), shot('full-1500')], hashes: { [shot('full-390')]: 'a', [shot('full-1500')]: 'b' } };
  assert.deepEqual(await entry('drawnTaken')(w.c), GO);
  assert.deepEqual(await entry('drawnTaken')(mk('draw', { pictures: ['.report/design/a.png'], hashes: {} }).c), GO, 'a picture of no listed screen is not judged');
});

const MOCK = { '.report/design/main/index.html': '<img src="made.png">', '.report/design/main/made.png': 'made picture' };

test('drawnReal sends a made-up drawing back twice for each round, then fails the step', async () => {
  const w = mk('draw', {}, { files: MOCK });
  const walk = () => walkEndChecks(w.c, [entry('drawnReal')]);
  assert.deepEqual(await walk(), { again: true });
  assert.deepEqual(await walk(), { again: true });
  const third = await walk();
  assert.match(third.fail?.message ?? '', /holds made-up parts: main: .*made\.png/);
  assert.equal(third.fail?.faultCause, 'made-up-drawing');
  assert.equal(third.ask, undefined);
  assert.deepEqual(w.sent, ['drawn-real:r1:draw:0:1', 'drawn-real:r1:draw:0:2']);
  failed(w.db, {});
  assert.deepEqual(await walk(), { again: true }, 'a new round of drawing has its own send-backs');
  assert.match(w.sent.at(-1), /^drawn-real:r1:draw:1:1$/);
});

test('drawnReal takes a picture the repository tracks or the person attached', async () => {
  const w = mk('draw', {}, { files: MOCK });
  assert.ok((await entry('drawnReal')(w.c)).back, 'a folder that is no repository tracks nothing');
  execFileSync('git', ['init', '-q'], { cwd: w.dir });
  execFileSync('git', ['add', '.report/design/main/made.png'], { cwd: w.dir });
  assert.deepEqual(await entry('drawnReal')(w.c), GO);
  const v = mk('draw', {}, { files: MOCK });
  v.db.addEntry({ ticket: 'D', kind: 'attachment', key: 'att:1', body: { name: 'made.png', type: 'image/png', size: 12, hash: v.db.putBlob(Buffer.from('made picture'), 'image/png') } });
  assert.deepEqual(await entry('drawnReal')(v.c), GO);
});

test('drawnOnly names a changed screen that no fault touches, once', async () => {
  const pages = { main: 'a', list: 'b', settings: 'c', other: 'd' };
  const screens = [...SCREENS, { id: 'other', name: 'other', what: 'x' }];
  const outputs = { brief: { design: { ...BRIEF.design, screens, area: { ...AREA, changes: [...AREA.changes, { screen: 'other', parts: [] }] } } } };
  const w = mk('draw', { pages: { main: 'x', list: 'x', settings: 'x', other: 'x' } }, { outputs });
  assert.deepEqual(entry('drawnOnly')(w.c), GO, 'the first drawing');
  failed(w.db, { screens: ['list'], pages });
  judged(w.db);
  const walk = () => walkEndChecks(w.c, [entry('drawnOnly')]);
  const a = entry('drawnOnly')(w.c);
  assert.match(a.back?.text ?? '', /affects: other\. Undo/);
  assert.deepEqual(await walk(), { again: true });
  assert.deepEqual(await walk(), { done: true });
});

test('drawnOnly says nothing on a dropped direction', () => {
  const w = mk('draw', { pages: { settings: 'x' } });
  failed(w.db, { screens: ['main'], pages: { settings: 'c' }, drop: true });
  judged(w.db);
  assert.deepEqual(entry('drawnOnly')(w.c), GO);
});

test('briefWhole asks for every missing part at once, and a screen added later is a new request', async () => {
  const w = mk('brief', { path: 'change', brief: {}, screens: SCREENS });
  const text = (await entry('briefWhole')(w.c)).back.text;
  for (const part of [/Missing: main, list, settings/, /the brief lacks the design rules it read/, /no real reference/, /The design area of the brief has gaps/]) assert.match(text, part);
  const walk = () => walkEndChecks(w.c, [entry('briefWhole')]);
  assert.deepEqual(await walk(), { again: true });
  w.c.out.design.screens = [...SCREENS, { id: 'graph', name: 'graph', what: 'x' }];
  assert.deepEqual(await walk(), { again: true }, 'the lack is a new one');
  assert.match((await walk()).fail?.message ?? '', /main, list, settings, graph/);
});

test('briefWhole: a second brief without today\'s app fails the run', async () => {
  const w = mk('brief', { path: 'change', brief: {}, screens: SCREENS });
  assert.deepEqual(await walkEndChecks(w.c, [entry('briefWhole')]), { again: true });
  const a = await walkEndChecks(w.c, [entry('briefWhole')]);
  assert.match(a.fail?.message ?? '', /today's app was not saved, so nothing can be drawn on it: main, list, settings/);
});

test('areaKept asks once for the gaps, then goes on and stores nothing', async () => {
  const w = mk('brief', { path: 'new', screens: SCREENS });
  const a = entry('areaKept')(w.c);
  assert.match(a.back?.text ?? '', /The brief has no design area\..*"requirements":\["\.\.\."\]/);
  assert.deepEqual(await walkEndChecks(w.c, [entry('areaKept')]), { again: true });
  assert.deepEqual(await walkEndChecks(w.c, [entry('areaKept')]), { done: true });
  assert.equal(w.db.entries('D', 'note').length, 0);
  assert.deepEqual(entry('areaKept')(mk('brief', { path: 'audit' }).c), GO);
});

test('areaKept sets the area once for a run', () => {
  const w = mk('brief', { screens: SCREENS, area: AREA });
  assert.deepEqual(entry('areaKept')(w.c), GO);
  assert.deepEqual(w.db.entries('D', 'note').map(e => [e.key, e.body.area]), [['design-area:r1', AREA]]);
  w.c.out = { status: 'done', design: { screens: SCREENS, area: { ...AREA, requirements: ['another'] } } };
  assert.deepEqual(entry('areaKept')(w.c), GO);
  assert.deepEqual(w.c.out.design.area, AREA);
});

test('requirementsKept asks a whole pass once for the requirements it left out', async () => {
  for (const step of ['review', 'final']) {
    const w = mk(step, { checked: [{ requirement: 1, result: 'met' }] });
    assert.match(entry('requirementsKept')(w.c).back?.text ?? '', /requirements: 2\./, step);
    assert.deepEqual(await walkEndChecks(w.c, [entry('requirementsKept')]), { again: true });
    assert.deepEqual(await walkEndChecks(w.c, [entry('requirementsKept')]), { done: true });
  }
});

test('requirementsKept: a review of named faults is not asked, the final and a dropped direction are', () => {
  const scoped = step => { const w = mk(step); failed(w.db, { screens: ['list'] }); judged(w.db); return w; };
  assert.deepEqual(entry('requirementsKept')(scoped('review').c), GO);
  assert.ok(entry('requirementsKept')(scoped('final').c).back);
  const dropped = mk('review');
  failed(dropped.db, { drop: true });
  judged(dropped.db);
  assert.ok(entry('requirementsKept')(dropped.c).back);
});

test('briefWhole: the fault after the send-back carries its own cause, today-not-saved, and no question reaches the owner', async () => {
  const { CODES } = await import('../src/fault-record.mjs');
  const w = mk('brief', { path: 'change', brief: {}, screens: [{ id: 'outcomes', name: 'outcomes', what: 'shows outcomes', states: ['full'] }] });
  assert.deepEqual(await walkEndChecks(w.c, [entry('briefWhole')]), { again: true });
  const a = await walkEndChecks(w.c, [entry('briefWhole')]);
  assert.equal(a.fail?.kind, 'fatal');
  assert.equal(a.fail?.faultCause, 'today-not-saved');
  assert.match(a.fail?.message ?? '', /nothing can be drawn on it: outcomes/);
  assert.equal(CODES['today-not-saved'].engine, true);
  assert.equal(a.ask, undefined);
});
