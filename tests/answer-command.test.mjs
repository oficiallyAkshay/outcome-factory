// `outcome-factory answer` (docs/reference/answer.md): the command against a scratch engine home and a scratch API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { ask, repost } from '../src/questions.mjs';
import { createController } from '../src/controller.mjs';
import { fromOwner } from '../src/inputs.mjs';
import { claim, keepOwnerToken, newToken } from '../src/claim.mjs';
import { jobToken } from '../adapters/agent/write-turn.mjs';

const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));

// The command's environment holds only what is given, so no token and no run id of the machine that runs the test reaches it.
const run = (home, args, env = {}) => new Promise(ok => execFile(process.execPath, [bin, ...args], { cwd: home, env: { PATH: process.env.PATH, HOME: home, OF_HOME: home, ...env } },
  (e, stdout, stderr) => ok({ code: e?.code ?? 0, out: stdout, err: stderr })));

// keep: whether the engine home holds owner.token, as on the engine's machine.
async function scratch(t, { keep = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'of-answer-')), owner = newToken();
  const db = open();
  db.upsertTicket({ id: 'A-1', source: 't' });
  ask(db, 'A-1', { need: { kind: 'ticket' }, suggestion: 'Blue', evidence: 'a test', text: 'Which colour?', choices: ['Blue', 'Green'] });
  const posts = [];
  const srv = createApi(db, { lanes: [], token: owner, log: () => {} }).listen(0, '127.0.0.1');
  srv.prependListener('request', req => { if (req.method === 'POST') posts.push(req.url); });
  await new Promise(r => srv.once('listening', r));
  if (keep) keepOwnerToken({ home, token: owner, env: {} });
  claim({ home, port: srv.address().port, version: '1', token: owner });
  t.after(() => { srv.close(); rmSync(home, { recursive: true, force: true }); });
  const stored = () => db.event('ui:answer:A-1:1')?.payload;
  return { home, db, owner, posts, stored };
}

test('with neither flag it prints the open question and its choices and sends nothing', async t => {
  const s = await scratch(t);
  const r = await run(s.home, ['answer', 'A-1']);
  assert.equal(r.code, 0, r.err);
  for (const part of ['A-1 round 1: Which colour?', '"Blue"', '"Green"', 'nothing sent']) assert.ok(r.out.includes(part), `output lacks ${part}: ${r.out}`);
  assert.deepEqual(s.posts, []);
});

test('a choice is stored and posted as the owner\'s, through the command', async t => {
  const s = await scratch(t);
  const r = await run(s.home, ['answer', 'A-1', '--choice', 'Green']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /A-1 round 1 answered: Green/);
  assert.deepEqual(s.stored(), { round: 1, choice: 'Green', text: '', by: 'owner', via: 'command' });
  const ctl = createController(s.db, {});
  await ctl.tick(); await ctl.settle();
  const entry = s.db.entries('A-1', 'answer')[0];
  assert.deepEqual(entry.body, { choice: 'Green', text: '', by: 'owner', via: 'command' });
  assert.equal(fromOwner(entry), true);
  const posted = [];
  await repost(s.db, { tracker: { comment: async (id, text, key) => { if (key === 'a:A-1:1') posted.push(text); } } });
  assert.deepEqual(posted, ['Answer to question 1 on A-1: Green (sent with outcome-factory answer)']);
});

test('words are sent alone or beside a choice', async t => {
  const s = await scratch(t);
  const r = await run(s.home, ['answer', 'A-1', '--text', 'the darker one', '--round', '1']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.stored(), { round: 1, choice: null, text: 'the darker one', by: 'owner', via: 'command' });
});

test('a choice the question does not offer, an empty text and another round are refused and send nothing', async t => {
  const s = await scratch(t);
  const bad = await run(s.home, ['answer', 'A-1', '--choice', 'Red']);
  assert.equal(bad.code, 1);
  for (const part of ['"Red" is not a choice', '"Blue"', '"Green"']) assert.ok(bad.err.includes(part), `refusal lacks ${part}: ${bad.err}`);
  const empty = await run(s.home, ['answer', 'A-1', '--text', ' ']);
  assert.equal(empty.code, 1);
  assert.match(empty.err, /--text is empty/);
  const round = await run(s.home, ['answer', 'A-1', '--choice', 'Blue', '--round', '2']);
  assert.equal(round.code, 1);
  assert.match(round.err, /is round 1, not 2/);
  const none = await run(s.home, ['answer', 'B-2', '--choice', 'Blue']);
  assert.equal(none.code, 1);
  assert.match(none.err, /B-2 has no open question/);
  assert.deepEqual(s.posts, []);
});

test('inside a build run the command is refused before anything is sent, and the engine refuses that process too', async t => {
  const s = await scratch(t);
  for (const args of [['answer', 'A-1'], ['answer', 'A-1', '--choice', 'Blue']]) {
    const r = await run(s.home, args, { OF_RUN: 'run-7' });
    assert.equal(r.code, 1);
    assert.match(r.err, /a build session may not \(run run-7\)/);
  }
  assert.deepEqual(s.posts, []);
  // Past the command's own check: the same process sends the request itself, with the owner credential. The engine's real look at
  // the process on the other end of the connection refuses it.
  const post = `const { ownerToken, running } = await import(${JSON.stringify(new URL('../src/claim.mjs', import.meta.url).href)});
    const r = await fetch((await running()).url + '/api/tickets/A-1/answer', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + ownerToken() },
      body: JSON.stringify({ round: 1, choice: 'Blue', by: 'owner', via: 'command' }) });
    console.log(r.status, (await r.json()).error);`;
  const direct = await new Promise(ok => execFile(process.execPath, ['--input-type=module', '-e', post], { env: { PATH: process.env.PATH, HOME: s.home, OF_HOME: s.home, OF_RUN: 'run-7' } }, (e, out, err) => ok(out + err)));
  assert.match(direct, /^403 .*a build session may not \(run run-7\)/);
  assert.equal(s.stored(), undefined);
});

// A job on a cell or another machine has no owner.token: what it has is at most the engine's address and a job token.
test('without the owner credential the command answers nothing: the file token and a job token are refused', async t => {
  const s = await scratch(t, { keep: false });
  for (const env of [{}, { OF_TOKEN: jobToken(s.owner) }]) {
    const r = await run(s.home, ['answer', 'A-1', '--choice', 'Blue'], env);
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, /token/);
  }
  assert.equal(s.stored(), undefined);
});

test('with no engine serving here, as on a cell, nothing is sent', async t => {
  const home = mkdtempSync(join(tmpdir(), 'of-answer-none-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const r = await run(home, ['answer', 'A-1', '--choice', 'Blue']);
  assert.equal(r.code, 1);
  assert.match(r.err, /no engine serves here/);
});

test('the help gives the flags and says when it may be run', async t => {
  const home = mkdtempSync(join(tmpdir(), 'of-answer-help-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const args of [['help', 'answer'], ['answer', '--help']]) {
    const r = await run(home, args);
    assert.equal(r.code, 0, r.err);
    for (const part of ['--choice', '--text', 'only when the owner said in this session what to answer', 'another session']) assert.ok(r.out.includes(part), `help lacks ${part}: ${r.out}`);
  }
});
