import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { methodOf, kindOf, pathOf, methodFaults, runBody, filesCheck } from '../src/design-method.mjs';

const RUNBOOK = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'template', 'runbooks', 'design.json'), 'utf8'));
const SETTING = { designMethod: { version: '3', full: ['brief', 'draw', 'review'], short: ['review'], extra: { site: ['responsive'] }, kinds: { site: { words: ['site'], paths: ['site/'] } } } };
const BRIEF = { brief: { rules: ['r.md'], approved: ['x'], platform: 'web' }, board: [{ source: 'https://example.com/ref', note: 'quiet' }] };
const step = (name, more = {}) => ({ name, ok: true, file: `${name}.md`, ...more });
const method = (kind, path, steps) => ({ design: { method: { version: '3', kind, path, steps } } });
const ok = x => ({ status: 'done', result: 'ok', ...x });
const ASK = Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Which look do you pick?', suggestion: 'Quiet', evidence: ['review passed'], choices: [
  { label: 'Quiet', description: 'A calm board with few lines.', image: 'a.png' }, { label: 'Loud', description: 'A dense board with bold bands.', image: 'b.png' }] } });

function setup(title, rules, report) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'D', source: 's', title, job: 'design', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  const dir = mkdtempSync(join(tmpdir(), 'method-'));
  for (const f of ['a.png', 'b.png', 'brief.md', 'draw.md', 'review.md', 'responsive.md']) writeFileSync(join(dir, f), `file ${f}`);
  writeFileSync(join(dir, 'empty.md'), '');
  const heard = [], draw = { design: { direction: 'quiet', pictures: ['a.png', 'b.png'] } }, pass = { design: { pass: true, reviewed: ['a.png', 'b.png'] } };
  const turns = { brief: ok({ design: BRIEF }), draw: ok(draw), review: ok(pass), final: ok(pass), ask: ASK };
  const agent = { dir: async () => dir, run: async ({ step: s, instructions }) => { heard.push(instructions.join('\n')); if (s.id === 'brief') return ok({ design: { ...BRIEF, ...report.design } }); if (turns[s.id] instanceof Error) throw turns[s.id]; return turns[s.id]; } };
  const adapters = { agent, tracker: local({ db }) };
  const go = async () => { let r; for (let i = 0; i < 12; i++) { r = await runJob(db, { run: 'D#1', runbook: RUNBOOK, ticket: db.ticket('D'), adapters, rules, code: builtins(adapters, rules).code }); if (db.openQuestion('D') || r.state !== 'waiting') break; } return r; };
  return { db, go, heard };
}

test('the engine sets the kind from the text and the paths, and the path short only for a change that adds nothing', () => {
  const m = methodOf(SETTING);
  assert.equal(kindOf(m, { text: 'Redraw the site header' }), 'site');
  assert.equal(kindOf(m, { text: 'x', files: ['site/a.css'] }), 'site');
  assert.equal(kindOf(m, { text: 'Fix a retry' }), 'other');
  assert.equal(pathOf({ files: ['site/a.css'], added: [], known: true }), 'short');
  assert.equal(pathOf({ files: ['site/a.css'], added: ['site/new.html'], known: true }), 'full');
  assert.equal(pathOf(), 'full');
});

test('a look with a missing, failed or empty required step is refused and the step is named', () => {
  const m = methodOf(SETTING), work = { kind: 'other', path: 'full' }, fileOk = filesCheck(mkdtempSync(join(tmpdir(), 'mf-')));
  assert.match(methodFaults(m, {}, work, () => true).join(';'), /required step "brief" is missing/);
  const out = { s: method('other', 'full', [step('brief'), step('draw', { ok: false }), step('review')]) };
  assert.deepEqual(methodFaults(m, out, work, () => true), ['the required step "draw" failed']);
  assert.match(methodFaults(m, out, work, fileOk)[0], /required step "brief" shows no file/);
});

test('a site without its extra step is refused, also when the steps call it another kind or a short path', () => {
  const m = methodOf(SETTING), site = { kind: 'site', path: 'full' }, all = [step('brief'), step('draw'), step('review')];
  assert.deepEqual(methodFaults(m, { s: method('site', 'full', [...all, step('responsive')]) }, site, () => true), []);
  assert.deepEqual(methodFaults(m, { s: method('site', 'full', all) }, site, () => true), ['the required step "responsive" is missing']);
  assert.match(methodFaults(m, { s: method('other', 'full', [...all, step('responsive')]) }, site, () => true)[0], /report the kind "other" but the engine sets "site"/);
  assert.match(methodFaults(m, { s: method('site', 'short', [step('review')]) }, site, () => true)[0], /short path but the engine sets the full path/);
  assert.match(methodFaults(m, { s: method('weird', 'full', all) }, site, () => true)[0], /kind "weird", which is not one of/);
  assert.deepEqual(methodFaults(null, {}, site), [], 'no setting, no faults');
});

test('the entry says complete only for the whole full path, and a short look is complete false', () => {
  const m = methodOf(SETTING), steps = [step('brief'), step('draw'), step('review'), step('responsive')];
  assert.equal(runBody(m, { s: method('site', 'full', steps) }, { kind: 'site', path: 'full' }).complete, true);
  const short = runBody(m, { s: method('site', 'short', [step('review')]) }, { kind: 'site', path: 'short' }, 'box');
  assert.deepEqual([short.complete, short.path, short.machine, short.version], [false, 'short', 'box', '3']);
});

test('a look question with a missing required step is refused, names it and writes no design-run entry', async () => {
  const { db, go, heard } = setup('Pick a look for the board', SETTING, method('other', 'full', [step('brief'), step('draw')]));
  await go();
  assert.equal(db.openQuestion('D'), null);
  assert.ok(heard.some(h => /required step "review" is missing/.test(h)));
  assert.equal(db.entries('D', 'design-run').length, 0);
});

test('a site look without its extra step is refused', async () => {
  const steps = [step('brief'), step('draw'), step('review')];
  const { db, go, heard } = setup('Pick a look for the site', SETTING, method('site', 'full', steps));
  await go();
  assert.equal(db.openQuestion('D'), null);
  assert.ok(heard.some(h => /required step "responsive" is missing/.test(h)));
});

test('a look with every step is asked with look true, and one design-run entry is written before it', async () => {
  const steps = ['brief', 'draw', 'review', 'responsive'].map(n => step(n));
  const { db, go } = setup('Pick a look for the site', SETTING, method('site', 'full', steps));
  await go();
  const q = db.openQuestion('D');
  assert.equal(q.body.look, true);
  const runs = db.entries('D', 'design-run');
  assert.equal(runs.length, 1);
  assert.ok(runs[0].at <= q.at);
  assert.deepEqual([runs[0].body.complete, runs[0].body.kind, runs[0].body.path, runs[0].body.version], [true, 'site', 'full', '3']);
});

test('a board without the setting behaves as before: the look is asked and no design-run entry is written', async () => {
  const { db, go } = setup('Pick a look for the board', {}, {});
  await go();
  assert.equal(db.openQuestion('D').body.look, true);
  assert.equal(db.entries('D', 'design-run').length, 0);
});

test('a question with no picture, page or preview carries no look mark', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T', source: 's', title: 'x', job: 'build', intent: 'open' });
  const { raise } = await import('../src/questions.mjs');
  await raise(db, 'T', { need: { kind: 'ticket' }, text: 'Skip the check?', suggestion: 'No', evidence: ['x'], choices: [{ label: 'Yes', description: 'It skips.' }, { label: 'No', description: 'It keeps.' }] }, {}, {});
  assert.equal(db.openQuestion('T').body.look, undefined);
});
