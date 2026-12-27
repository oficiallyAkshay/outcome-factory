import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { CONTRACT } from '../adapters/agent/result.mjs';
import { changeFaults } from '../src/page-changes.mjs';

// A grey 8-bit PNG of w by h, with the boxes [x, y, w, h] drawn dark.
const shot = (w, h, boxes = []) => {
  const rows = [];
  for (let y = 0; y < h; y++) { const r = Buffer.alloc(w + 1); for (let x = 0; x < w; x++) r[x + 1] = boxes.some(([bx, by, bw, bh]) => x >= bx && x < bx + bw && y >= by && y < by + bh) ? 30 : 235; rows.push(r); }
  const chunk = (tag, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length, 0); b.write(tag, 4, 'latin1'); d.copy(b, 8); return b; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
};
const HEAD = [20, 20, 200, 40], FOOT = [20, 340, 200, 40];
const FILES = {
  'base.png': shot(400, 400), 'head.png': shot(400, 400, [HEAD]), 'foot.png': shot(400, 400, [FOOT]), 'both.png': shot(400, 400, [HEAD, FOOT]),
  'base-m.png': shot(200, 400), 'head-m.png': shot(200, 400, [[10, 20, 100, 40]]), 'foot-m.png': shot(200, 400, [[10, 340, 100, 40]]), 'wide.png': shot(500, 400),
};
const change = (name, before, after, more = {}) => ({ name, text: `The ${name} changes.`, page: '/settings', pairs: [{ label: 'Desktop', size: '400x400', before, after }], ...more });
const bytesOf = ref => FILES[ref] ?? null;

test('each kind of bad pair is a fault with its reason', () => {
  assert.deepEqual(changeFaults([change('header', 'base.png', 'head.png'), change('footer', 'base.png', 'foot.png')], bytesOf), [], 'two clean changes');
  const bad = changes => changeFaults(changes, bytesOf).join('; ');
  assert.match(bad([change('header', 'base.png', 'wide.png')]), /the before picture is 400x400 and the after picture is 500x400/);
  assert.match(bad([change('header', 'base.png', 'base.png')]), /the before and after pictures are the same picture/);
  assert.match(bad([change('header', 'base.png', 'head.png'), change('footer', 'base-m.png', 'head.png')]), /"footer".*its after picture is also the after picture of "header"/);
  assert.match(bad([change('header', 'base.png', 'head.png', { pairs: [{ size: '500x500', before: 'base.png', after: 'head.png' }] })]), /window size says 500x500 and the pictures are 400x400/);
  assert.match(bad([change('header', 'base.png', null)]), /needs both a before and an after picture/);
  assert.match(bad([{ name: '', text: '', page: '', pairs: [{ size: '400x400', before: 'base.png', after: 'head.png' }] }]), /no short name.*no sentence.*no page address/);
});

test('an after picture that also shows another change is refused, unless both are one change', () => {
  const two = [change('header', 'base.png', 'both.png'), change('footer', 'base.png', 'foot.png')];
  const faults = changeFaults(two, bytesOf);
  assert.equal(faults.length, 1);
  assert.match(faults[0], /"header" and the one of "footer" both change the same part of \/settings at 400x400.*one change that names both/);
  assert.deepEqual(changeFaults([change('header and footer', 'base.png', 'both.png')], bytesOf), [], 'given as one change');
  assert.deepEqual(changeFaults([change('header', 'base.png', 'both.png'), change('footer', 'base.png', 'foot.png', { page: '/other' })], bytesOf), [], 'another page is not compared');
});

const RUNBOOK = { id: 'audit', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
function setup(rules, ...turns) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Look at the page', labels: ['role:audit-pick'], job: 'audit', intent: 'open' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'audit' });
  const dir = mkdtempSync(join(tmpdir(), 'chg-'));
  for (const [f, b] of Object.entries(FILES)) writeFileSync(join(dir, f), b);
  const heard = [];
  const agent = { dir: async () => dir, run: async ({ instructions }) => { heard.push(instructions.join('\n')); const t = turns[Math.min(heard.length, turns.length) - 1]; if (t instanceof Error) throw t; return t; } };
  const go = () => runJob(db, { run: 'A#1', runbook: RUNBOOK, ticket: db.ticket('A'), adapters: { agent, tracker: local({ db }) }, code: {}, rules });
  return { db, go, heard };
}
const blocked = (changes, choices = []) => Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Which page changes do you want?', suggestion: 'Both', evidence: ['e'], choices, ...(changes ? { changes } : {}) } });
const ON = { cards: { reviews: true } };
const pick = [{ label: 'Both', description: 'Keep both changes.' }];

test('a question with two changes, one with a phone and a desktop pair, is stored as two changes', async () => {
  const header = change('header', 'base.png', 'head.png', { pairs: [{ label: 'Desktop', size: '400x400', before: 'base.png', after: 'head.png' }, { label: 'Phone', size: '200x400', before: 'base-m.png', after: 'head-m.png' }] });
  const { db, go, heard } = setup(ON, blocked([header, change('footer', 'base.png', 'foot.png')], pick));
  assert.equal((await go()).state, 'waiting');
  assert.equal(heard.length, 1, 'not sent back');
  const q = db.openQuestion('A').body;
  assert.equal(q.changes.length, 2);
  assert.deepEqual(q.changes.map(c => [c.name, c.pairs.length]), [['header', 2], ['footer', 1]]);
  assert.deepEqual(q.changes[0].pairs.map(p => p.label), ['Desktop', 'Phone']);
  for (const p of q.changes.flatMap(c => c.pairs)) for (const r of [p.before, p.after]) assert.ok(db.blob(r), 'each picture is kept');
  assert.ok(q.attachments.length >= 5, 'the page can draw the pictures');
});

test('a question whose first after picture also shows the second change goes back to the build with the reason', async () => {
  const bad = blocked([change('header', 'base.png', 'both.png'), change('footer', 'base.png', 'foot.png')], pick);
  const good = blocked([change('header', 'base.png', 'head.png'), change('footer', 'base.png', 'foot.png')], pick);
  const { db, go, heard } = setup(ON, bad, good);
  assert.equal((await go()).state, 'waiting');
  assert.equal(heard.length, 2);
  assert.match(heard[1], /cannot be told apart: .*"header" and the one of "footer" both change the same part of \/settings/);
  assert.equal(db.entries('A', 'question').length, 1, 'only the good one reached the owner');
});

test('the same picture twice and an after picture of another change go back to the build', async () => {
  const same = blocked([change('header', 'base.png', 'base.png')], pick);
  const reused = blocked([change('header', 'base.png', 'head.png'), change('footer', 'base-m.png', 'head.png', { pairs: [{ size: '200x400', before: 'base-m.png', after: 'head.png' }] })], pick);
  const a = setup(ON, same, blocked([change('header', 'base.png', 'head.png')], pick));
  await a.go();
  assert.match(a.heard[1], /the before and after pictures are the same picture/);
  const b = setup(ON, reused, blocked([change('header', 'base.png', 'head.png')], pick));
  await b.go();
  assert.match(b.heard[1], /its after picture is also the after picture of "header"/);
});

test('switched off, no question is refused for its changes and none are kept', async () => {
  const { db, go, heard } = setup({}, blocked([change('header', 'base.png', 'both.png'), change('footer', 'base.png', 'foot.png')], pick));
  assert.equal((await go()).state, 'waiting');
  assert.equal(heard.length, 1);
  assert.equal(db.openQuestion('A').body.changes, undefined);
});

test('an old question with pictures on its choices still opens, switched on', async () => {
  const { db, go, heard } = setup(ON, blocked(null, [{ label: 'Header', description: 'A new header.', image: 'head.png' }, { label: 'Footer', description: 'A new footer.', image: 'foot.png' }]));
  assert.equal((await go()).state, 'waiting');
  assert.equal(heard.length, 1);
  const q = db.openQuestion('A').body;
  assert.equal(q.choices.length, 2);
  assert.equal(q.changes, undefined);
});

test('the contract tells builds how to ask with changes', () => {
  assert.match(CONTRACT, /"changes", a list with one entry for each change/);
  assert.match(CONTRACT, /A phone and a desktop picture of one change are two pairs of that one change, not two changes/);
  assert.match(CONTRACT, /give them as one change and name both in its sentence/);
});
