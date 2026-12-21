import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { createApi } from '../src/api.mjs';
import { CONTRACT, parseResult } from '../adapters/agent/result.mjs';
import { lookFaults } from '../src/pictures.mjs';

const RUNBOOK = { id: 'audit', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
const finding = more => ({ key: 'footer-gap', title: 'The footer overlaps the text', problem: 'Impact: a line is hidden on a phone.', ...more });

function setup(...turns) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Look at the page', job: 'audit', intent: 'open' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'audit' });
  const dir = mkdtempSync(join(tmpdir(), 'pics-'));
  writeFileSync(join(dir, 'gap.png'), 'png bytes');
  const heard = [];
  const agent = { dir: async () => dir, run: async ({ instructions }) => { heard.push(instructions.join('\n')); const t = turns[Math.min(heard.length, turns.length) - 1]; if (t instanceof Error) throw t; return t; } };
  const go = () => runJob(db, { run: 'A#1', runbook: RUNBOOK, ticket: db.ticket('A'), adapters: { agent, tracker: local({ db }) }, code: {} });
  return { db, go, heard, dir };
}
const done = (...findings) => ({ status: 'done', result: 'found', findings });

test('a finding carries its picture into the pick question', async () => {
  const { db, go, heard } = setup(done(finding({ image: 'gap.png' })));
  assert.equal((await go()).state, 'waiting');
  const q = db.openQuestion('A').body;
  assert.equal(heard.length, 2, 'sent back once for its Before and After, then asked as it is');
  assert.equal(q.attachments[0].name, 'gap.png');
  assert.equal(q.choices[0].image, q.attachments[0].hash);
  assert.equal(Buffer.from(db.blob(q.choices[0].image).data).toString(), 'png bytes');
});

test('a seen finding with no picture is sent back to the agent once, then asked as it is', async () => {
  const { db, go, heard } = setup(done(finding()));
  assert.equal((await go()).state, 'waiting');
  assert.equal(heard.length, 2);
  assert.match(heard[1], /no picture: The footer overlaps the text/);
  assert.equal(db.openQuestion('A').body.picks.length, 1);
});

test('the picture the second pass takes is shown; a finding that cannot be seen is not sent back', async () => {
  const second = setup(done(finding()), done(finding({ image: 'gap.png' })));
  await second.go();
  assert.ok(second.db.openQuestion('A').body.choices[0].image);
  const hidden = setup(done(finding({ visible: false })));
  await hidden.go();
  assert.equal(hidden.heard.length, 1);
});

test('a code finding is asked with no picture of code: it is not sent back for one, and the ask says never to picture code', async () => {
  // Owner, 2026-12-16: never show pictures of lines of code. "header" and "width" read as screen words, the file and line say code.
  const code = { key: 'header-retry', title: 'The header check retries forever', problem: 'Impact: a run waits 10 minutes before it fails.', detail: 'src/runner.mjs:368 parses the header width again on each turn.' };
  const { db, go, heard } = setup(done(code));
  assert.equal((await go()).state, 'waiting');
  assert.equal(heard.length, 1);
  const q = db.openQuestion('A').body;
  assert.equal(q.picks[0].key, 'header-retry');
  assert.ok(!q.choices[0].image && !q.attachments?.length);
  const seenToo = setup(done(code, finding()));
  await seenToo.go();
  assert.equal(seenToo.heard.length, 2);
  assert.doesNotMatch(seenToo.heard[1], /no picture: [^.]*header check/);
  assert.match(seenToo.heard[1], /Never picture code, a query or a file excerpt/);
});

test('a second pass that fails or reports nothing never loses the findings', async () => {
  for (const turn of [new Error('agent stopped'), done()]) {
    const { db, go } = setup(done(finding()), turn);
    assert.equal((await go()).state, 'waiting');
    assert.equal(db.openQuestion('A').body.picks[0].key, 'footer-gap');
  }
});

test('a blocked pick keeps its several choices and draws the picture each names by path', async () => {
  const ask = Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Which fixes?', multi: true, suggestion: 'Footer', evidence: ['e'], choices: [{ label: 'Footer', description: 'The page shows all lines.', image: 'gap.png' }] } });
  const { db, go } = setup(ask);
  await go();
  const q = db.openQuestion('A').body;
  assert.equal(q.multi, true);
  assert.equal(q.choices[0].image, q.attachments[0].hash);
});

test('the merge question keeps the pictures of an earlier run when the redo names none', async () => {
  const { db, go } = setup({ status: 'done', result: 'built', findings: [], attachments: ['gap.png'] });
  await go();
  db.startRun({ id: 'A#2', ticket: 'A', job: 'build' });
  db.setPr('A#2', 7);
  const { code } = builtins({ github: { armMerge: async () => 'armed' } });
  await assert.rejects(() => code['github.pr.arm']({ db, run: 'A#2', ticket: { ...db.ticket('A'), roles: ['owner-review'] }, outputs: {} }), e => e.question.attachments?.[0].name === 'gap.png');
});

// A choice with several screens carries each as its own labeled picture, in order; a stitched strip goes back once to be split.
const png = (w, h) => { const b = Buffer.alloc(33); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
const SCREENS = ['Add', 'Signed', 'Held', 'Needs you'];
const screens = () => SCREENS.map(label => ({ label, image: `${label.replace(' ', '-').toLowerCase()}.png` }));
const blocked = choices => Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Which stop sign design?', suggestion: 'Badge', evidence: ['e'], choices } });

test('a choice with four screens stores and serves four labeled pictures, in order', async () => {
  const { db, go, dir } = setup(blocked([{ label: 'Badge', description: 'A small badge on each node.', images: screens() }, { label: 'Border', description: 'A red border on each node.', image: 'gap.png' }]));
  for (const [i, s] of screens().entries()) writeFileSync(join(dir, s.image), Buffer.concat([png(390, 844), Buffer.from(String(i))]));
  assert.equal((await go()).state, 'waiting');
  const q = db.openQuestion('A').body;
  const shots = q.choices[0].images;
  assert.deepEqual(shots.map(s => s.label), SCREENS);
  assert.ok(shots.every(s => /^[0-9a-f]{64}$/.test(s.image)) && new Set(shots.map(s => s.image)).size === 4);
  assert.equal(q.choices[1].image, q.attachments.find(a => a.name === 'gap.png').hash, 'a single image still works');
  assert.deepEqual(shots.map(s => q.attachments.find(a => a.hash === s.image)?.name), screens().map(s => s.image));
  const srv = createApi(db).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const rows = await (await fetch(`${base}/api/questions?state=open`)).json();
    assert.deepEqual(rows[0].choices[0].images, shots, 'GET /api/questions returns the four, labeled and in order');
    const third = await fetch(`${base}/api/blobs/${shots[2].image}`);
    assert.equal(Buffer.from(await third.arrayBuffer()).at(-1), '2'.charCodeAt(0), 'each picture is served from its blob');
  } finally { srv.close(); }
});

test('a stitched strip on a choice is sent back once, to be split into one file for each screen', async () => {
  const strip = blocked([{ label: 'Badge', description: 'A small badge on each node.', image: 'strip.png' }, { label: 'Border', description: 'A red border on each node.' }]);
  const split = blocked([{ label: 'Badge', description: 'A small badge on each node.', images: screens() }, { label: 'Border', description: 'A red border on each node.' }]);
  const { db, go, dir, heard } = setup(strip, split);
  writeFileSync(join(dir, 'strip.png'), png(4 * 1560 + 1, 844 / 2));
  for (const s of screens()) writeFileSync(join(dir, s.image), png(1560, 844));
  assert.equal((await go()).state, 'waiting');
  assert.equal(heard.length, 2);
  assert.match(heard[1], /strip\.png is more than 4 times wider than high.*one file for each screen or state, never a contact sheet or a stitched strip/);
  assert.equal(db.openQuestion('A').body.choices[0].images.length, 4);
  const again = setup(strip, strip);
  writeFileSync(join(again.dir, 'strip.png'), png(8000, 400));
  assert.equal((await again.go()).state, 'waiting', 'a second strip is asked as it is');
  assert.equal(again.heard.length, 2);
});

test('the result line keeps a choice\'s images, and the contract tells agents never to stitch screens', () => {
  const r = parseResult(`RESULT: ${JSON.stringify({ status: 'blocked', result: 'q', choices: [{ label: 'Badge', images: [{ label: 'Add', image: 'add.png' }] }] })}`);
  assert.deepEqual(r.choices[0].images, [{ label: 'Add', image: 'add.png' }]);
  assert.match(CONTRACT, /one file for each screen or state, never a contact sheet or a stitched strip/);
});

// The three rounds of one layout question of 2026-12-20, each option's picture made gray and 192 px wide (no text can be read in
// them): round 1 drew one layout three times as unlabeled before and after pairs, round 2 drew two options that look the same, and
// round 3 drew three different layouts with Before and After written on each side. A pixel comparison tells all three apart.
const ROUNDS = join(import.meta.dirname, 'fixtures', 'look-rounds');
const round = n => [1, 2, 3].map(i => `round${n}-option${i}${n === 3 ? '-pair' : ''}.png`);
const asLook = files => files.map((image, i) => ({ label: `Option ${i + 1}`, description: `Layout ${i + 1}: the posts of the day show in a new place.`, image }));
const fromRounds = ref => readFileSync(join(ROUNDS, ref));

test('the pictures of the 2026-12-20 layout question: rounds 1 and 2 are refused, round 3 passes', () => {
  const one = lookFaults(asLook(round(1)), fromRounds, ref => ref);
  assert.ok(one.includes('the pictures of "Option 1" and "Option 2" show the same thing'), one.join('; '));
  assert.ok(one.includes('the before and after picture of "Option 1" does not say which side is which'), 'an unlabeled pair is found by its pixels, whatever its file is called');
  assert.deepEqual(lookFaults(asLook(round(2)), fromRounds, ref => ref), ['the pictures of "Option 1" and "Option 2" show the same thing']);
  assert.deepEqual(lookFaults(asLook(round(3)), fromRounds, ref => ref), []);
  assert.deepEqual(lookFaults([{ label: 'A', image: 'x.png' }, { label: 'B', image: 'x.png' }], () => null), ['the pictures of "A" and "B" show the same thing'], 'one file on two options');
  assert.deepEqual(lookFaults(asLook(round(3)), () => Buffer.from('no picture')), [], 'a picture that cannot be read is not compared');
  const twice = [{ label: 'A', images: [{ label: 'Before', image: round(2)[0] }, { label: 'After', image: round(2)[1] }] }];
  assert.deepEqual(lookFaults(twice, fromRounds), ['the Before and After of "A" show the same thing']);
});

test('a look question whose options look the same goes back to the build, and the owner sees only the different one', async () => {
  const look = n => blocked(asLook(round(n)));
  const { db, go, dir, heard } = setup(look(1), look(2), look(3));
  for (const n of [1, 2, 3]) for (const f of round(n)) copyFileSync(join(ROUNDS, f), join(dir, f));
  assert.equal((await go()).state, 'waiting');
  assert.deepEqual(db.entries('A', 'instruction').filter(x => x.key.startsWith('ask-alike:')).map(x => x.key.split(':').at(-1)), ['0', '1'], 'rounds 1 and 2 went back to the build; round 3 did not');
  assert.match(heard[1], /cannot tell the pictures of your look question apart: the pictures of "Option 1" and "Option 2" show the same thing.*does not say which side is which/);
  assert.match(heard[2], /the pictures of "Option 1" and "Option 2" show the same thing/);
  assert.equal(db.entries('A', 'question').length, 1, 'only round 3 reached the owner');
  assert.equal(db.openQuestion('A').body.choices.length, 3);
  const stuck = setup(look(2), look(2), look(2));
  for (const f of round(2)) copyFileSync(join(ROUNDS, f), join(stuck.dir, f));
  const r = await stuck.go();
  assert.equal(r.state, 'failed', 'a third alike question fails the step, never reaches the owner');
  assert.equal(stuck.db.entries('A', 'question').length, 0);
});

test('the contract tells agents to label each side of a before and after and to draw different options', () => {
  assert.match(CONTRACT, /"Before: <what it shows>" and "After: <the option>" written above each side inside the picture/);
  assert.match(CONTRACT, /compares the option pictures and sends back/);
});
