import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { createApi } from '../src/api.mjs';
import { CONTRACT, parseResult } from '../adapters/agent/result.mjs';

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
