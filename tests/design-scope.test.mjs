// What a second review round opens, what stays covered, and what a failed review sends back (src/design-gate.mjs). The shots
// folders are written as the capture writes them (cell/receiver/capture.mjs): <id>-<hash of its files>/ with a facts.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { open } from '../src/db.mjs';
import { keep } from '../src/pictures.mjs';
import { judgeReview, sealReview, roundWords, stalePictures, workHandover, stepsLine } from '../src/design-gate.mjs';
import { sourceOf } from '../cell/receiver/capture.mjs';

const IDS = ['main', 'list', 'about'];
const SCREENS = IDS.map(id => ({ id, name: id, what: `shows ${id}`, states: ['full'] }));
const AREA = { product: IDS.map(id => ({ id })), changes: [{ screen: 'main' }], affects: [{ screen: 'list', because: 'main' }, { screen: 'about', because: 'main' }], requirements: ['the count is visible', 'no new colour'] };
// `list` alone is affected by `main`; `about` is a second changed screen, so a fault of `list` leaves it alone.
const SPLIT = { ...AREA, changes: [{ screen: 'main' }, { screen: 'about' }], affects: [{ screen: 'list', because: 'main' }] };
const RUNBOOK = { steps: [{ id: 'review' }, { id: 'final' }] };

function rig(area = SPLIT) {
  const db = open(':memory:'), dir = mkdtempSync(join(tmpdir(), 'of-scope-'));
  db.upsertTicket({ id: 'D', source: 's', job: 'design' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  const root = join(dir, '.report', 'design');
  const put = (rel, body) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body); };
  for (const id of IDS) put(`${id}/index.html`, `${id} v1`);
  const brief = { design: { screens: SCREENS, area } };
  const from = id => area.affects.filter(a => a.screen === id).map(a => a.because);
  // Takes a screen's picture as the capture does; returns its path in the checkout.
  const shoot = (id, pixels) => {
    const side = join(root, 'shots', `.${id}.tmp`);
    const files = [['facts.json', JSON.stringify({ id, source: sourceOf(root, { id, from: from(id) }), faults: [] })], ['full-390.png', pixels]];
    mkdirSync(side, { recursive: true });
    const h = createHash('sha256');
    for (const [name, body] of files) { writeFileSync(join(side, name), body); h.update(`${name}\0${Buffer.byteLength(body)}\0`).update(body); }
    const name = `${id}-${h.digest('hex').slice(0, 12)}`;
    rmSync(join(root, 'shots', name), { recursive: true, force: true });
    renameSync(side, join(root, 'shots', name));
    return `.report/design/shots/${name}/full-390.png`;
  };
  const draw = (pictures, pages = {}) => ({ design: { direction: 'quiet', pictures, hashes: Object.fromEntries(pictures.map(p => [p, keep(db, dir, p).hash])), pages } });
  const at = outputs => ({ outputs, ticket: { id: 'D' }, run: 'D#1' });
  const judge = outputs => { try { judgeReview(db, at(outputs)); return null; } catch (e) { return e.reask; } };
  const seal = outputs => { try { return sealReview(db, { ...at(outputs), dir, runbook: RUNBOOK }); } catch (e) { return e.reask ?? e.message; } };
  const redo = () => db.addEntry({ ticket: 'D', kind: 'instruction', key: `redo:D#1:design/judged:${db.entries('D', 'instruction').length + 1}`, body: { text: 'x' } });
  const notes = () => db.entries('D', 'note').map(e => e.body);
  return { db, dir, put, shoot, draw, brief, judge, seal, redo, notes };
}
const pass = (reviewed, more = {}) => ({ design: { pass: true, reviewed, ...more } });
const failing = (reviewed, ...faults) => ({ design: { pass: false, reviewed, faults } });
const listFault = { screen: 'list', fault: 'the count is cut' };

// Round 1 fails on `list`; round 2 redraws `list` alone.
function twoRounds(w, fault = listFault) {
  const first = IDS.map(id => w.shoot(id, `${id} picture`));
  const r1 = { brief: w.brief, draw: w.draw(first, { main: 'h1', list: 'l1', about: 'a1' }) };
  const msg = w.judge({ ...r1, review: failing(first, fault) });
  w.redo();
  w.put('list/index.html', 'list v2');
  const second = [first[0], w.shoot('list', 'list picture 2'), first[2]];
  return { first, second, msg, r1, r2: { brief: w.brief, draw: w.draw(second, { main: 'h1', list: 'l2', about: 'a1' }) } };
}

test('a send-back that names screens says to edit those alone, and keeps what was seen of the others', () => {
  const w = rig(), { first, msg, r1 } = twoRounds(w);
  assert.match(msg, /^The review failed \(list: the count is cut\)\./);
  assert.match(msg, /Edit only these screens: list\. Leave every other screen as it is\. Then run the capture command again: it retakes only what changed\. Take no picture another way\./);
  const { [first[1]]: _, ...others } = r1.draw.design.hashes;
  assert.deepEqual(w.notes()[0].seen, others);
  assert.deepEqual(w.notes()[0].pages, { main: 'h1', list: 'l1', about: 'a1' });
  assert.doesNotMatch(w.judge({ ...r1, review: failing(first, 'flat all over') }), /Edit only/);
});

test('a dropped direction is not told to edit screens, and what was seen before it no longer counts', () => {
  const w = rig(), { first, r1 } = twoRounds(w);
  w.judge({ ...r1, review: failing(first, listFault) });
  assert.doesNotMatch(w.judge({ ...r1, review: failing(first, listFault) }), /Edit only/);
  assert.equal(w.notes().at(-1).drop, true);
  w.judge({ brief: w.brief, draw: r1.draw, review: failing([first[2]], listFault) });
  assert.deepEqual(Object.keys(w.notes().at(-1).seen), [first[2]]);
});

test('the second review opens only the faulty and affected pictures and says how many stand; the final pass is whole', () => {
  const w = rig(), { second, r2 } = twoRounds(w);
  const review = roundWords(w.db, 'D#1', 'review', r2);
  assert.match(review, /Screens changed since the last failed review: list\./);
  assert.match(review, /Check only that the named faults are fixed/);
  assert.ok(review.includes(`Open these pictures:\n${second[1]}\n`));
  assert.ok(!review.includes(second[0]) && !review.includes(second[2]));
  assert.match(review, /These 2 pictures did not change/);
  assert.match(review, /Earlier rounds named these faults[^\n]*\n- Design review 1[^\n]*list: the count is cut/);
  const final = roundWords(w.db, 'D#1', 'final', r2);
  assert.match(final, /This is the last look[\s\S]*Changed screens: main; about\.[\s\S]*1\. the count is visible/);
  assert.match(final, /Screens changed since the last failed review: list\./);
  assert.doesNotMatch(final, /Open these pictures/);
});

test('a first review, a drop and the owner’s later words are whole', () => {
  const w = rig(), pictures = IDS.map(id => w.shoot(id, id));
  const whole = /Check the whole change area/;
  assert.match(roundWords(w.db, 'D#1', 'review', { brief: w.brief, draw: w.draw(pictures) }), whole);
  const { r2 } = twoRounds(w);
  w.db.addEntry({ ticket: 'D', kind: 'instruction', key: 'look-change:D:1', body: { text: 'bluer' } });
  assert.match(roundWords(w.db, 'D#1', 'review', r2), whole);
  const d = rig(), dropped = twoRounds(d);
  for (const n of [2, 3]) { d.judge({ ...dropped.r2, review: failing(dropped.second, listFault) }); assert.equal(d.notes().length, n); }
  d.redo();
  assert.match(roundWords(d.db, 'D#1', 'review', dropped.r2), whole);
});

test('an unmet requirement is a fault even when the reviewer passed', () => {
  const w = rig(), pictures = IDS.map(id => w.shoot(id, id)), o = { brief: w.brief, draw: w.draw(pictures) };
  const checked = [{ requirement: 1, result: 'met' }, { requirement: 2, result: 'not met' }];
  assert.match(w.judge({ ...o, review: pass(pictures, { checked }) }), /requirement 2 is not met: no new colour/);
  assert.match(w.seal({ ...o, review: pass(pictures), final: pass(pictures, { checked }) }), /requirement 2 is not met/);
  w.judge({ ...o, review: pass(pictures, { checked, faults: [listFault] }) });
  // It stands beside a fault the reviewer named.
  assert.deepEqual(w.notes().at(-1).faults, [{ screen: 'list', text: 'the count is cut' }, { screen: null, text: 'requirement 2 is not met: no new colour' }]);
  assert.equal(w.notes().at(-1).screens, undefined);
});

test('a faulty picture sent again unchanged needs a new review before it seals', () => {
  const w = rig(), first = IDS.map(id => w.shoot(id, `${id} picture`)), o = { brief: w.brief, draw: w.draw(first) };
  w.judge({ ...o, review: failing(first, listFault) });
  assert.doesNotMatch(roundWords(w.db, 'D#1', 'final', o), /Screens changed since/);
  assert.match(w.seal({ ...o, review: pass([first[0]]), final: pass([first[0]]) }), /did not cover: \S*list-[0-9a-f]{12}\/full-390\.png\)/);
  // The engine sent that one back, so what the reviews covered stands.
  assert.deepEqual(Object.keys(w.notes().at(-1).seen).sort(), [first[0], first[2]].sort());
  assert.equal(w.seal({ ...o, review: pass([first[1]]), final: pass([first[1]]) }).pass, true);
});

test('a fault that names no screen leaves no picture covered, also none of an earlier round', () => {
  const w = rig(), { second, r2 } = twoRounds(w);
  assert.equal(Object.keys(w.notes()[0].seen).length, 2);
  w.judge({ ...r2, review: failing([second[1]], listFault, 'flat all over') });
  assert.deepEqual(w.notes()[1].seen, {});
  w.redo();
  assert.match(roundWords(w.db, 'D#1', 'review', r2), /Check the whole change area against each requirement/);
  assert.match(w.seal({ ...r2, review: pass([second[1]]), final: pass([second[1]]) }), /did not cover: .*main-.*about-/);
});

test('each named picture is judged by its own folder, so one in an older folder of a changed screen is stale', () => {
  const w = rig(), old = w.shoot('list', 'before'), main = w.shoot('main', 'main');
  w.put('list/index.html', 'list v2');
  const now = w.shoot('list', 'after');
  // The capture removes an older folder; a pictures commit from another machine brings the new one beside it.
  assert.deepEqual(stalePictures(w.dir, { brief: w.brief }, [old, main, now]), [old]);
  writeFileSync(join(w.dir, now), 'edited');
  assert.deepEqual(stalePictures(w.dir, { brief: w.brief }, [main, now]), [now]);
  w.put('shots/main-0123456789ab/facts.json', '{}');
  assert.deepEqual(stalePictures(w.dir, { brief: w.brief }, ['.report/design/shots/main-0123456789ab/full-390.png', '.report/design/main/own.png']), []);
});

test('a reused picture seals on an earlier pass, and a picture no pass saw does not', () => {
  const w = rig(), { second, r2 } = twoRounds(w);
  const got = w.seal({ ...r2, review: pass([second[1]]), final: pass([second[1]]) });
  assert.equal(got.pass, true, String(got));
  assert.deepEqual([...got.sealed].sort(), Object.values(r2.draw.design.hashes).sort());
  assert.deepEqual(got.names, ['full-390.png']);
  const fresh = [second[0], second[1], w.shoot('about', 'never reviewed')];
  assert.match(w.seal({ brief: w.brief, draw: w.draw(fresh), review: pass([second[1]]), final: pass([second[1]]) }), /did not cover: .*about-/);
});

test('a picture the passed review saw stays covered when the final pass names another', () => {
  const w = rig(), pictures = IDS.map(id => w.shoot(id, id));
  const got = w.seal({ brief: w.brief, draw: w.draw(pictures), review: pass(pictures), final: pass([pictures[0]]) });
  assert.equal(got.pass, true, String(got));
  assert.equal(got.sealed.length, 3);
});

test('a reused picture whose page changed after it was taken does not seal', () => {
  const w = rig(), { second, r2 } = twoRounds(w);
  w.put('about/index.html', 'about edited, not taken again');
  const got = w.seal({ ...r2, review: pass([second[1]]), final: pass([second[1]]) });
  assert.match(got, /page or style of these pictures changed after they were taken: \.report\/design\/shots\/about-[0-9a-f]{12}\/full-390\.png\. Run the capture command again/);
});

test('a new session of a working step is told where the work stands', () => {
  const w = rig(), { r2 } = twoRounds(w);
  assert.equal(workHandover(w.db, 'D#1', 'D', r2, 'brief'), '');
  // The redo of the draw step holds no draw output.
  const text = workHandover(w.db, 'D#1', 'D', { brief: w.brief }, 'draw');
  assert.match(text, /Direction: "quiet"\./);
  assert.match(text, /\.report\/design\/<screen id>\//);
  assert.match(text, /- list: the count is cut/);
  assert.match(text, /Screens to edit: list\./);
  assert.match(text, /2 reviewed pictures stand\./);
  assert.match(text, /Changed screens: main, about\.\nAffected screens: list\./);
  assert.ok(text.split('\n').length < 25);
  const built = workHandover(w.db, 'D#1', 'D', { brief: w.brief, seal: { pass: true, sealed: ['a', 'b', 'c'] } }, 'build');
  assert.doesNotMatch(built, /count is cut|Screens to edit/);
  assert.match(built, /3 reviewed pictures stand/);
});

// The lines four live tickets had, reworded: each needs the owner or a later step, so each round failed on them (2026-12-30).
const LATER = ['The design review of these screens has no blocking fault', 'The owner says yes, shown as pictures', 'The owner picks a look for the space under the card', 'Get his yes before the merge'];
test('requirements only the owner or a later step can settle never fail a drawing, and the owner reads them under his question', () => {
  const w = rig({ ...SPLIT, requirements: ['the count is visible', ...LATER] }), pictures = IDS.map(id => w.shoot(id, id)), o = { brief: w.brief, draw: w.draw(pictures) };
  const say = first => ({ checked: [{ requirement: 1, result: first }, ...LATER.map((_, i) => ({ requirement: i + 2, result: 'later' }))] });
  assert.equal(w.judge({ ...o, review: pass(pictures, say('met')) }), null);
  const seal = w.seal({ ...o, review: pass(pictures, say('met')), final: pass(pictures, say('met')) });
  assert.deepEqual([seal.pass, seal.later], [true, LATER]);
  assert.match(stepsLine({ seal }), /The review left these to you or a later step: The design review .*; The owner says yes, shown as pictures; .*Get his yes before the merge\.$/);
  // A requirement the drawing can meet still stops it.
  assert.match(w.judge({ ...o, review: pass(pictures, say('not met')) }), /requirement 1 is not met: the count is visible/);
});

test('the reviewer of a redesign is told that a new layout is no fault; any other reviewer is not', () => {
  const w = rig(), o = { brief: w.brief, draw: w.draw([w.shoot('main', 'm')]) };
  assert.doesNotMatch(roundWords(w.db, 'D#1', 'review', o), /is a redesign/);
  w.db.upsertTicket({ id: 'D', source: 's', job: 'design', body: 'Redesign: yes' });
  for (const step of ['review', 'final']) assert.match(roundWords(w.db, 'D#1', step, o), /This ticket is a redesign/);
});
