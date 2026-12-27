// No picture of code reaches the owner, whatever the agent sends (owner, 2026-12-18: "why is it still showing me goddamn code
// pictures !"). Diagrams and pictures of screens stay. Open questions asked before the check lose theirs once, at engine start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { pickQuestion } from '../src/picks.mjs';
import { ask } from '../src/questions.mjs';
import { sweepCodePictures } from '../src/pictures.mjs';

const RUNBOOK = { id: 'audit', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
const pasted = more => ({ key: 'boot-copies', title: 'Move the copied page boot block into the shared helper', problem: 'Five test files paste the same boot block.', image: 'boot-copies.png', ...more });
const security = more => ({ key: 'page-unsigned', title: 'Sign the front-end page the app downloads', problem: 'Anyone who can publish a release can swap the page.', detail: 'mac/pagestore.swift checks only a checksum.', image: 'trust.png', ...more });
const layout = more => ({ key: 'footer-gap', title: 'The footer overlaps the text', problem: 'A line is hidden on a phone.', image: 'gap.png', ...more });

function setup(...turns) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Audit the app', labels: ['role:audit-pick'], job: 'audit', intent: 'open' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'audit' });
  const dir = mkdtempSync(join(tmpdir(), 'codepics-'));
  for (const f of ['boot-copies.png', 'trust.png', 'gap.png']) writeFileSync(join(dir, f), `${f} bytes`);
  const heard = [];
  const agent = { dir: async () => dir, run: async ({ instructions }) => { heard.push(instructions.join('\n')); const t = turns[Math.min(heard.length, turns.length) - 1]; if (t instanceof Error) throw t; return t; } };
  const go = () => runJob(db, { run: 'A#1', runbook: RUNBOOK, ticket: db.ticket('A'), adapters: { agent, tracker: local({ db }) }, code: {} });
  return { db, go, heard };
}
const done = (...findings) => ({ status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'found', findings, attachments: findings.map(f => f.image) });
const choiceOf = (q, start) => q.choices.find(c => c.label.startsWith(start));
const named = (q, name) => (q.attachments ?? []).some(a => a.name === name);

test('a finding about pasted test code comes with a picture; the question the owner reads has none, and the diagram and screen stay', async () => {
  const { db, go, heard } = setup(done(pasted(), security({ shows: 'diagram' }), layout()), done(pasted(), security({ shows: 'diagram' }), layout()));
  assert.equal((await go()).state, 'waiting');
  assert.equal(heard.length, 2, 'the undeclared picture on a finding that names a test goes back once');
  assert.match(heard[1], /names a source file or a test: Move the copied page boot block.*"shows":"screen"/);
  const q = db.openQuestion('A').body;
  assert.ok(!choiceOf(q, 'Move the copied').image, 'the picture of test code is not on its choice');
  assert.ok(!named(q, 'boot-copies.png'), 'nor among the attached pictures');
  assert.ok(!q.picks.find(p => p.key === 'boot-copies').image);
  assert.equal(choiceOf(q, 'Sign the front-end').image, q.attachments.find(a => a.name === 'trust.png').hash, 'the diagram on the security finding stays');
  assert.equal(choiceOf(q, 'The footer').image, q.attachments.find(a => a.name === 'gap.png').hash, 'the screen on the layout finding stays');
});

test('a picture the agent says shows code is dropped with no send-back', async () => {
  const { db, go, heard } = setup(done(pasted({ shows: 'code' }), layout({ shows: 'screen' })));
  await go();
  assert.ok(heard.slice(1).every(h => !/Move the copied/.test(h.split('Your list was')[0])), 'the code picture is not sent back');
  const q = db.openQuestion('A').body;
  assert.ok(!choiceOf(q, 'Move the copied').image && !named(q, 'boot-copies.png'));
  assert.ok(choiceOf(q, 'The footer').image);
});

test('a blocked question\'s choice with a picture of code reaches the owner without it', async () => {
  const blocked = Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Which fixes?', multi: true, suggestion: 'Footer', evidence: ['e'], attachments: [], choices: [
    { label: 'Share the boot block', description: 'Five test files stop pasting it.', image: 'boot-copies.png', shows: 'code' },
    { label: 'Sign the page', description: 'A swapped page is refused.', image: 'trust.png', shows: 'diagram' },
    { label: 'Footer', description: 'The page shows all lines.', image: 'gap.png' }] } });
  const { db, go } = setup(blocked);
  assert.equal((await go()).state, 'waiting');
  const q = db.openQuestion('A').body;
  assert.ok(!choiceOf(q, 'Share').image && !named(q, 'boot-copies.png'));
  assert.ok(choiceOf(q, 'Sign').image && choiceOf(q, 'Footer').image);
});

test('a question already open when the engine starts loses its picture of code once; the diagram and the screen stay', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'B', source: 's', title: 'Audit the app', labels: ['role:audit-pick'], job: 'audit', intent: 'open' });
  const kept = (name, type = 'image/png') => ({ hash: db.putBlob(Buffer.from(name), type), name, type });
  const shot = { boot: kept('test-boot-copies.png'), trust: kept('trust.svg', 'image/svg+xml'), gap: kept('gap.png') };
  const found = [
    { ...pasted(), plain: 'Five test files paste the same boot block.', text: 'Five test files paste the same boot block.', image: shot.boot.hash, picture: shot.boot },
    { ...security(), plain: 'Anyone who can publish a release can swap the page.', text: 'Evidence: mac/pagestore.swift checks only a checksum.', image: shot.trust.hash, picture: shot.trust },
    { ...layout(), plain: 'A line is hidden on a phone.', text: 'Evidence: site/app.css sets the footer fixed.', image: shot.gap.hash, picture: shot.gap }];
  ask(db, 'B', pickQuestion(found));
  assert.ok(choiceOf(db.openQuestion('B').body, 'Move the copied').image, 'asked before the check, it carries the picture');
  assert.equal(sweepCodePictures(db), 1);
  const q = db.openQuestion('B').body;
  assert.ok(!choiceOf(q, 'Move the copied').image && !named(q, 'test-boot-copies.png'));
  assert.ok(!q.picks.find(p => p.key === 'boot-copies').image);
  assert.equal(choiceOf(q, 'Sign the front-end').image, shot.trust.hash, 'the diagram stays');
  assert.equal(choiceOf(q, 'The footer').image, shot.gap.hash, 'the screen stays');
  assert.ok(named(q, 'trust.svg') && named(q, 'gap.png'));
  assert.equal(sweepCodePictures(db), 0, 'it runs once');
});
