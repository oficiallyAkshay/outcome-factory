// A build of something the owner sees ends with screenshots of the built app, and with a mock comparison when the outcome has an
// approved mock. A done without them goes back once with the reason, then the run ends blocked. The images go on the pull request
// and the ticket, never into the repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { github as realGithub, useKernel } from '../adapters/github.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { placeOf, MOVED } from '../adapters/agent/cells.mjs';
import { burstOk } from '../src/place.mjs';
import { diagnose } from '../src/diagnose.mjs';
import { seenChange, seenAsk, seenFiles, hasMock, macSeen } from '../src/seen-build.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);
// The fakes here are written in the words of `gh pr view`: the adapter reads over REST.
const github = opts => realGithub({ ...opts, ...(opts.run && { run: viaPrView(opts.run) }) });

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'push', kind: 'code', run: 'github.push' }, { id: 'open', kind: 'code', run: 'github.pr.open' }] };
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000280000001e0', 'hex'); // 640 x 480

function build(outs, { files = ['site/index.html'], texts = {}, lines, burst, body = 'Make the board page show the count.', parent, attach, added } = {}) {
  const db = open(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'of-seen-'));
  writeFileSync(join(dir, 'board.png'), PNG);
  const source = attach ? 'linear' : 'test';
  if (parent) db.upsertTicket({ id: 'ABC-0', source, title: 'The board', body: parent, intent: 'open' });
  db.upsertTicket({ id: 'ABC-1', source, title: 'Show the count', body, job: 'build', intent: 'open', repo: 'app', ...(parent ? { parent: 'ABC-0' } : {}) });
  db.startRun({ id: 'ABC-1#1', ticket: 'ABC-1', job: 'build' });
  if (burst) db.kv(`${PLACE}ABC-1#1`, `burst:${burst}`);
  const asked = [], bodies = [], uploads = [];
  const hub = { changed: async () => true, changedFiles: async () => files, ...(added ? { addedFiles: async () => added } : {}), ...(lines ? { changedLines: async () => lines } : {}), fileAt: async ({ path }) => texts[path] ?? null, push: async () => 'pushed', openPr: async ({ body: b }) => { bodies.push(b); return 'https://github.com/o/r/pull/7'; } };
  const tracker = { ...local({ db }), ...(attach ? { name: 'linear', attach: async (id, f) => { uploads.push([id, f.name, f.data.length]); return `https://uploads.example/${f.name}`; } } : {}) };
  let n = 0;
  const adapters = { agent: { run: async ({ instructions }) => { asked.push(instructions); return outs[Math.min(n++, outs.length - 1)]; }, dir: async () => dir }, tracker, githubFor: () => hub };
  const go = () => runJob(db, { run: 'ABC-1#1', runbook: BUILD, ticket: db.ticket('ABC-1'), adapters, code: builtins(adapters).code });
  return { db, go, adapters, asked, bodies, uploads, calls: () => n };
}

const SHOT = [{ label: 'Board', image: 'board.png', shows: 'screen' }];

test('a seen build with no images is sent back until its tries are used, then the run ends as an engine fault', async () => {
  const { go, calls, bodies, db } = build([{ status: 'done', result: 'Built.' }]);
  const res = await go();
  assert.equal(calls(), 4, 'sent back three times');
  const sent = db.entries('ABC-1', 'instruction').filter(x => x.key.startsWith('seen-build:'));
  assert.match(sent[0].body.text, /no screenshots of the built app \("images"\)/);
  assert.match(sent[2].body.text, /new try with one job/);
  assert.equal(sent[2].body.session, '', 'the last try is fresh');
  assert.equal(res.state, 'failed');
  assert.match(res.error, /^blocked: the build changes something the owner sees and ended without its pictures/);
  assert.equal(diagnose(db, { ticket: 'ABC-1', run: 'ABC-1#1', sid: 'build/make', error: res.error, kind: res.kind }).where, 'engine', 'an engine fix ticket, no question');
  assert.equal(bodies.length, 0, 'no pull request opens');
});

test('a run placed away that forgets its pictures three times takes its fresh try on this machine and ends done with no question', async () => {
  const none = { status: 'done', result: 'Built.' };
  const { go, calls, db } = build([none, none, none, { ...none, images: SHOT }], { burst: 'c1' });
  const waits = await go();
  assert.equal(waits.state, 'waiting', 'the move to this machine waits for a free local cell');
  assert.equal(waits.movedHere, true);
  assert.equal(calls(), 3);
  db.kvDelete(`${MOVED}ABC-1#1`); // the controller admits it (src/place.mjs goOn)
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 4);
  assert.equal(db.kv(`${PLACE}ABC-1#1`), 'here', 'the fresh try stays on this machine');
  assert.equal(db.openQuestion('ABC-1'), null);
});

test('a build that forgets its pictures twice and then gives them ends done with no question', async () => {
  const { go, calls, db, bodies } = build([{ status: 'done', result: 'Built.' }, { status: 'done', result: 'Built.' }, { status: 'done', result: 'Built.', images: SHOT }]);
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 3);
  assert.equal(db.openQuestion('ABC-1'), null);
  assert.equal(bodies.length, 1);
});

test('a build that says "seen": true needs images even when its diff touches no screen', async () => {
  const { go, calls } = build([{ status: 'done', result: 'Built.', seen: true }], { files: ['src/count.mjs'] });
  const res = await go();
  assert.equal(calls(), 4);
  assert.equal(res.state, 'failed');
});

test('a seen build sent back gives its images and passes, and they reach the pull request body', async () => {
  const { go, calls, bodies } = build([{ status: 'done', result: 'Built.' }, { status: 'done', result: 'Built.', images: SHOT }]);
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 2);
  assert.match(bodies[0], /Screens:\n- Board \(board\.png\)/);
});

test('a seen build with images and a mock comparison passes; the images go on the ticket and in the pull request body', async () => {
  const { go, calls, bodies, uploads } = build([{ status: 'done', result: 'Built.', images: SHOT, mock: ['The count sits left of the title, the mock has it right'] }], { parent: 'Mock: the approved board mock in the design folder', attach: true });
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 1, 'nothing sent back');
  assert.deepEqual(uploads, [['ABC-1', 'board.png', PNG.length]]);
  assert.match(bodies[0], /Screens:\n!\[Board\]\(https:\/\/uploads\.example\/board\.png\)/);
  assert.match(bodies[0], /Mock:\n- The count sits left of the title, the mock has it right/);
});

test('an outcome with an approved mock sends back a seen build with images and no mock line', async () => {
  const { go, calls, db } = build([{ status: 'done', result: 'Built.', images: SHOT }, { status: 'done', result: 'Built.', images: SHOT, mock: ['matches'] }], { body: 'Show the count.\n\nMock: figma board frame' });
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 2);
  assert.match(db.entries('ABC-1', 'instruction').find(x => x.key.startsWith('seen-build:')).body.text, /"mock": one line for each difference/);
});

test('an image the engine cannot read is no image', async () => {
  const { go, calls } = build([{ status: 'done', result: 'Built.', images: [{ label: 'Board', image: 'gone.png' }] }]);
  assert.equal((await go()).state, 'failed');
  assert.equal(calls(), 4);
});

test('a build that changes nothing seen needs no images', async () => {
  const { go, calls, bodies } = build([{ status: 'done', result: 'Built.' }], { files: ['src/count.mjs', 'tests/count.test.mjs', 'site/docs/notes.md'] });
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 1);
  assert.doesNotMatch(bodies[0], /Screens:/);
});

test('a file list that cannot be read sends nothing back', () => {
  assert.equal(seenChange({}, null), false);
  assert.equal(seenChange({ seen: true }, null), true);
  assert.equal(seenChange({}, ['web/app.css']), true);
});

test('a mock is approved by a "Mock:" line on the ticket or an outcome above it', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A-0', source: 'test', title: 'o', body: '- **Mock:** the board frame', intent: 'open' });
  db.upsertTicket({ id: 'A-1', source: 'test', title: 't', body: 'No mock here; mocked tests only.', parent: 'A-0', intent: 'open' });
  db.upsertTicket({ id: 'B-1', source: 'test', title: 't', body: 'No mock here.', intent: 'open' });
  assert.equal(hasMock(db, db.ticket('A-1')), true);
  assert.equal(hasMock(db, db.ticket('B-1')), false);
});

test('the RESULT line takes "seen": true, "images" and "mock", and a watch\'s "seen" list still parses', () => {
  const r = parseResult('RESULT: {"status":"done","result":"Built.","seen":true,"images":[{"label":"Board","image":"board.png","shows":"screen"}],"mock":"matches"}');
  assert.equal(r.seen, true);
  assert.deepEqual(r.mock, ['matches']);
  assert.equal(r.images.length, 1);
  assert.equal(parseResult('RESULT: {"status":"done","seen":[{"fingerprint":"f"}]}').seen.length, 1);
});

test('the branch\'s changed files are read against the base', async () => {
  const ID = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid'];
  const root = mkdtempSync(join(tmpdir(), 'of-seen-git-')), origin = join(root, 'o.git'), work = join(root, 'w');
  const git = (...a) => execFileSync('git', [...ID, ...a], { cwd: work, encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work]);
  git('checkout', '-q', '-b', 'main');
  writeFileSync(join(work, 'a.txt'), '1'); git('add', 'a.txt'); git('commit', '-q', '-m', 'first'); git('push', '-q', 'origin', 'main');
  git('checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  execFileSync('mkdir', ['-p', join(work, 'site')]);
  writeFileSync(join(work, 'site/index.html'), '<p>'); git('add', 'site/index.html'); git('commit', '-q', '-m', 'page');
  const run = async (cmd, args, o) => execFileSync(cmd, cmd === 'git' ? [...ID, ...args] : args, { ...o, encoding: 'utf8' });
  const g = github({ repo: 'o/r', run, cwd: work, base: 'main' });
  assert.deepEqual(await g.changedFiles({ branch: 'of/b-cd4a8a25abc2', base: 'main' }), ['site/index.html']);
});

test('a redo of a seen build that gave its images earlier in the run goes on to push without giving them again', async () => {
  const runbook = { id: 'build', steps: [...BUILD.steps, { id: 'checks', kind: 'wait', until: 'c', onConflict: 'make' }] };
  let ci = 0;
  const waits = { c: () => { if (++ci === 1) throw Object.assign(new Error('checks failed on pull request 7: changeset'), { checksFailed: true, kind: 'checks-failed', pr: 7 }); return true; } };
  const { db, adapters, calls, bodies } = build([{ status: 'done', result: 'Built.', images: SHOT }, { status: 'done', result: 'Fixed the changeset summary.' }]);
  const go = () => runJob(db, { run: 'ABC-1#1', runbook, ticket: db.ticket('ABC-1'), adapters, code: builtins(adapters).code, waits });
  assert.equal((await go()).redo, 'make', 'CI fails and the build gets a fix round');
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 2, 'the redo is not sent back for images');
  assert.equal(db.entries('ABC-1', 'instruction').filter(x => x.key.startsWith('seen-build:')).length, 0);
  assert.match(bodies.at(-1), /Screens:\n- Board \(board\.png\)/);
});

const READER = 'struct LedgerReader {\n  func rows(at url: URL) throws -> [Row] { try JSONDecoder().decode([Row].self, from: Data(contentsOf: url)) }\n}\n';
const VIEW = 'import SwiftUI\nstruct CountView: View {\n  var body: some View { Text("count") }\n}\n';

test('a branch that adds a Swift data reader and its comparison ends done with no pictures and no question', async () => {
  const files = ['mac/Sources/LedgerReader.swift', 'mac/Sources/ReaderComparison.swift', 'mac/Tests/ReaderComparisonTests.swift'];
  const texts = { [files[0]]: READER, [files[1]]: 'enum ReaderComparison {\n  static func same(_ a: [Row], _ b: [Row]) -> Bool { a == b }\n}\n' };
  const { go, calls, db } = build([{ status: 'done', result: 'Built.' }], { files, texts });
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 1, 'nothing sent back');
  assert.equal(db.entries('ABC-1', 'instruction').filter(x => x.key.startsWith('seen-build:')).length, 0);
});

test('a branch that changes a Swift view with no pictures goes back three times, naming the file, then ends blocked', async () => {
  const files = ['mac/Sources/CountView.swift', 'mac/Sources/LedgerReader.swift'];
  const { go, calls, db } = build([{ status: 'done', result: 'Built.' }], { files, texts: { [files[0]]: VIEW, [files[1]]: READER } });
  const res = await go();
  assert.equal(calls(), 4, "sent back three times");
  const back = db.entries('ABC-1', 'instruction').find(x => x.key.startsWith('seen-build:')).body.text;
  assert.match(back, /These changed files made the engine ask: mac\/Sources\/CountView\.swift\. /);
  assert.doesNotMatch(back, /LedgerReader|"seen": false/, 'a file that draws nothing is not named, and no way out is offered');
  assert.equal(res.state, 'failed');
  assert.match(res.error, /^blocked: the build changes something the owner sees/);
});

test('"seen": false on a branch that changes a view is refused', async () => {
  const files = ['mac/Sources/CountView.swift'];
  const { go, calls, db } = build([{ status: 'done', result: 'Built.', seen: false, seenWhy: 'Only a data reader changes.' }], { files, texts: { [files[0]]: VIEW } });
  const res = await go();
  assert.equal(calls(), 4);
  assert.match(db.entries('ABC-1', 'instruction').find(x => x.key.startsWith('seen-build:')).body.text, /"seen": false is refused: these files draw a view or a window/);
  assert.equal(res.state, 'failed');
  assert.equal(db.entries('ABC-1', 'note').filter(x => x.key.startsWith('seen-why:')).length, 0);
});

test('an app file that may be seen offers "seen": false, and a reason given for it is kept on the ticket', async () => {
  const { go, calls, db } = build([{ status: 'done', result: 'Built.' }, { status: 'done', result: 'Built.', seen: false, seenWhy: 'The file only loads saved rows.' }], { files: ['web/load.js'] });
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 2);
  assert.match(db.entries('ABC-1', 'instruction').find(x => x.key.startsWith('seen-build:')).body.text, /"seen": false and "seenWhy": one line on why/);
  assert.match(db.entries('ABC-1', 'note').find(x => x.key.startsWith('seen-why:')).body.text, /Nothing the owner sees changes: The file only loads saved rows\./);
});

test('a Swift file draws when it holds a view or a window, or sits in a folder of views', () => {
  const texts = { 'a/Reader.swift': READER, 'a/CountView.swift': VIEW, 'a/Shell.swift': 'final class Shell: NSObject, NSWindowDelegate { let w = NSWindow() }',
    'a/Bar.swift': 'struct Bar: App { var body: some Scene { MenuBarExtra("b") { } } }', 'a/Panel.swift': 'let p = NSPanel()' };
  const { draws, maybe } = seenFiles([...Object.keys(texts), 'a/views/Row.swift', 'a/Gone.swift', 'src/x.mjs'], f => texts[f] ?? null);
  assert.deepEqual(draws, ['a/CountView.swift', 'a/Shell.swift', 'a/Bar.swift', 'a/Panel.swift', 'a/views/Row.swift']);
  assert.deepEqual(maybe, ['a/Gone.swift'], 'a Swift file that cannot be read may be seen');
  assert.equal(parseResult('RESULT: {"status":"done","seen":false,"seenWhy":"Only a reader."}').seenWhy, 'Only a reader.');
});

test('a file\'s text is read on the branch, and a file the branch lacks reads as null', async () => {
  const ID = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid'];
  const work = mkdtempSync(join(tmpdir(), 'of-seen-at-'));
  const git = (...a) => execFileSync('git', [...ID, ...a], { cwd: work, encoding: 'utf8' });
  git('init', '-q', '-b', 'of/b-4ed39c7bac26');
  writeFileSync(join(work, 'Reader.swift'), READER); git('add', 'Reader.swift'); git('commit', '-q', '-m', 'reader');
  const run = async (cmd, args, o) => execFileSync(cmd, args, { ...o, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const g = github({ repo: 'o/r', run, cwd: work, base: 'main' });
  assert.equal(await g.fileAt({ branch: 'of/b-4ed39c7bac26', path: 'Reader.swift' }), READER);
  assert.equal(await g.fileAt({ branch: 'of/b-4ed39c7bac26', path: 'Gone.swift' }), null);
});

// The run record of a stopped build: sent back for pictures, it answered that nothing seen changes; then its checks failed, and the
// fix round ended done without that answer again. The send-back was used up, so the run stopped blocked.
test('a redo of a build that said nothing seen changes keeps that answer and goes on to push', async () => {
  const runbook = { id: 'build', steps: [...BUILD.steps, { id: 'checks', kind: 'wait', until: 'c', onConflict: 'make' }] };
  let ci = 0;
  const waits = { c: () => { if (++ci === 1) throw Object.assign(new Error('checks failed on pull request 7: stored keys'), { checksFailed: true, kind: 'checks-failed', pr: 7 }); return true; } };
  const { db, adapters, calls, bodies } = build([{ status: 'done', result: 'Built.' }, { status: 'done', result: 'Built.', seen: false, seenWhy: 'The file only loads saved rows.' }, { status: 'done', result: 'Fixed the stored keys test.' }], { files: ['web/load.js'] });
  const go = () => runJob(db, { run: 'ABC-1#1', runbook, ticket: db.ticket('ABC-1'), adapters, code: builtins(adapters).code, waits });
  assert.equal((await go()).redo, 'make', 'CI fails and the build gets a fix round');
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 3, 'the redo is not sent back again');
  assert.equal(db.entries('ABC-1', 'instruction').filter(x => x.key.startsWith('seen-build:')).length, 1);
  assert.equal(db.openQuestion('ABC-1'), null, 'no question for the owner');
  assert.equal(bodies.length, 2);
});

test('a redo that changes a new app file after the earlier answer is asked about it', async () => {
  const runbook = { id: 'build', steps: [...BUILD.steps, { id: 'checks', kind: 'wait', until: 'c', onConflict: 'make' }] };
  let ci = 0, files = ['web/load.js'];
  const waits = { c: () => { if (++ci === 1) { files = ['web/load.js', 'web/count.js']; throw Object.assign(new Error('checks failed on pull request 7: x'), { checksFailed: true, kind: 'checks-failed', pr: 7 }); } return true; } };
  const { db, adapters, calls } = build([{ status: 'done', result: 'Built.' }, { status: 'done', result: 'Built.', seen: false, seenWhy: 'The file only loads saved rows.' }, { status: 'done', result: 'Fixed.' }]);
  adapters.githubFor = () => ({ changed: async () => true, changedFiles: async () => files, push: async () => 'pushed', openPr: async () => 'https://github.com/o/r/pull/7' });
  const go = () => runJob(db, { run: 'ABC-1#1', runbook, ticket: db.ticket('ABC-1'), adapters, code: builtins(adapters).code, waits });
  assert.equal((await go()).redo, 'make');
  const res = await go();
  assert.equal(res.state, 'failed');
  assert.match(res.error, /^blocked: the build changes something the owner sees/);
  assert.equal(calls(), 5);
});

const SETTINGS = 'import SwiftUI\nstruct Settings {\n  var loud = false\n  var quiet = false\n}\nstruct CountView: View {\n  var body: some View { Text("count") }\n}\n';

test('a new default in a Swift file that also holds a view asks for no picture once the build says "seen": false with a reason', async () => {
  const files = ['mac/Sources/Settings.swift'], texts = { [files[0]]: SETTINGS }, lines = { [files[0]]: [4] };
  const { go, calls, db } = build([{ status: 'done', result: 'Built.' }, { status: 'done', result: 'Built.', seen: false, seenWhy: 'A new setting that is off by default.' }], { files, texts, lines });
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 2, 'it may answer, so it is asked once');
  assert.match(db.entries('ABC-1', 'instruction').find(x => x.key.startsWith('seen-build:')).body.text, /"seen": false and "seenWhy"/);
  assert.match(db.entries('ABC-1', 'note').find(x => x.key.startsWith('seen-why:')).body.text, /off by default/);
});

test('a changed line inside a view in the same file still asks, and "seen": false is refused', async () => {
  const files = ['mac/Sources/Settings.swift'], texts = { [files[0]]: SETTINGS }, lines = { [files[0]]: [4, 7] };
  const { go, calls, db } = build([{ status: 'done', result: 'Built.', seen: false, seenWhy: 'Only a setting.' }], { files, texts, lines });
  const res = await go();
  assert.equal(calls(), 4);
  assert.match(db.entries('ABC-1', 'instruction').find(x => x.key.startsWith('seen-build:')).body.text, /"seen": false is refused/);
  assert.equal(res.state, 'failed');
  assert.deepEqual(seenFiles(files, f => texts[f], () => [3]), { draws: [], maybe: files });
  assert.deepEqual(seenFiles(files, f => texts[f], () => [6]), { draws: files, maybe: [] }, 'a view declaration line counts');
});

test('a build on a Linux cell that owes a Mac picture runs its next try on a Mac', async () => {
  const files = ['mac/Sources/CountView.swift'];
  const { go, calls, db, asked } = build([{ status: 'done', result: 'Built.' }, { status: 'done', result: 'Built.', images: SHOT }], { files, texts: { [files[0]]: VIEW }, burst: 'c1' });
  const waits = await go();
  assert.equal(waits.state, 'waiting', 'the move to a Mac waits for a free local cell');
  assert.equal(calls(), 1);
  db.kvDelete(`${MOVED}ABC-1#1`); // the controller admits it (src/place.mjs goOn)
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 2);
  assert.equal(db.kv(`${PLACE}ABC-1#1`), 'here', 'the run stays on this machine from now on');
  assert.match(String(asked[1]), /ran on a Linux cell.*runs again on a Mac/);
  assert.equal(db.entries('ABC-1', 'instruction').filter(x => x.key.startsWith('seen-build:')).length, 0, 'it is not the plain send-back');
});

test('a ticket with a line about something seen in the Mac app is not placed on a Linux cell', () => {
  const remote = { repos: ['app'], timeoutMin: 60 };
  const db = open(':memory:');
  const t = body => ({ id: 'T-1', repo: 'app', job: 'build', body });
  assert.equal(burstOk(db, t('Add a setting.'), remote), true);
  assert.equal(burstOk(db, t('Add a setting.\nTake a screenshot of the Mac app window with the new toggle.'), remote), false);
  assert.equal(macSeen('Done when: a screenshot of the Mac menu bar shows the count'), true);
  assert.equal(macSeen('Fix the Mac build script.'), false);
});

test('a ticket that only speaks of a Mac, a screen and a word like shows may take a burst cell; a review is never held', () => {
  const remote = { repos: ['app'], timeoutMin: 60 };
  const db = open(':memory:');
  const t = (body, job = 'build') => ({ id: 'T-1', repo: 'app', job, body });
  const spec = 'Write a spec for the settings screen of the Mac app.\nThe report shows counts on the Mac and a screen of numbers looks the same.';
  const report = 'The numbers in the weekly report show on the Mac app screen as totals.';
  const audit = 'Audit the code. The Mac app view shows what each module does, and the screen looks small.';
  for (const body of [spec, report, audit]) assert.equal(burstOk(db, t(body), remote), true, body);
  assert.equal(burstOk(db, t('Photograph the Mac app window and run the Mac app.'), remote), false);
  assert.equal(burstOk(db, t('Photograph the Mac app window.', 'review'), remote), true, 'a review is not held');
});

test('the changed lines of a Swift file are read against the base, a deletion included', async () => {
  const ID = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid'];
  const root = mkdtempSync(join(tmpdir(), 'of-seen-lines-')), origin = join(root, 'o.git'), work = join(root, 'w');
  const git = (...a) => execFileSync('git', [...ID, ...a], { cwd: work, encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work]);
  git('checkout', '-q', '-b', 'main');
  writeFileSync(join(work, 'S.swift'), 'a\nb\nc\nd\n'); git('add', 'S.swift'); git('commit', '-q', '-m', 'first');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-q', '-b', 'of/b-ad567e4e8cd1');
  writeFileSync(join(work, 'S.swift'), 'a\nB\nc\nx\ny\n'); git('add', 'S.swift'); git('commit', '-q', '-m', 'edit');
  const run = async (cmd, args, o) => (args[0] === 'fetch' ? '' : execFileSync(cmd, cmd === 'git' ? [...ID, ...args] : args, { ...o, encoding: 'utf8' }));
  const g = github({ repo: 'o/r', run, cwd: work, base: 'main' });
  assert.deepEqual(await g.changedLines({ branch: 'of/b-ad567e4e8cd1', base: 'main' }), { 'S.swift': [2, 4, 5] });
});

test('a change that only deletes or adds files under .proof or .report never asks for screenshots, and a real screen file still does', () => {
  const own = ['.proof/dom.html', '.proof/card.png', '.report/page.html', './.proof/x.css'];
  assert.equal(seenChange({}, own), false);
  assert.deepEqual(seenFiles(own), { draws: [], maybe: [] });
  assert.deepEqual(seenAsk({}, own), { ask: false, why: '' });
  assert.equal(seenChange({}, [...own, 'web/app.css']), true);
  assert.deepEqual(seenFiles([...own, 'site/index.html']).draws, ['site/index.html']);
});

test('a build whose branch adds a review picture is sent back to take it off, and a branch that holds none goes on', async () => {
  const shot = ['site/index.html', 'docs/screenshots/board.png'];
  const { go, calls, db } = build([{ status: 'done', result: 'Built.', images: SHOT }], { files: shot, added: ['docs/screenshots/board.png'] });
  const res = await go();
  const sent = db.entries('ABC-1', 'instruction').filter(x => x.key.startsWith('picture-files:'));
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.text, /docs\/screenshots\/board\.png.*never in the repository/);
  assert.equal(res.state, 'failed', 'the same file again fails the step');
  assert.equal(calls(), 2);
  const ok = build([{ status: 'done', result: 'Built.', images: SHOT }], { added: ['.github/notes/run.svg', 'site/hero.png'] });
  assert.equal((await ok.go()).state, 'done', 'a release note picture and a product asset stay');
  assert.equal(ok.calls(), 1);
});
