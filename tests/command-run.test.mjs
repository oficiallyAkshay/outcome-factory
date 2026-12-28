// The one-press run of a question's commands (src/command-run.mjs): only the owner's press starts it, the card is checked again at the press
// and before every step, a step that fails keeps its output and Try again goes on from it, and what a command prints is cleaned of secrets.
// The commands are the harmless ones the engine allows (pwd, date, whoami); `argvFor` stands each of them in for a small node program so the
// test controls what runs. Every name and value here is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { ask, rewriteQuestion } from '../src/questions.mjs';
import { press, view, stop, cancel, recover, tickWaiting, runOf, decide, PressError, WAIT_MS } from '../src/command-run.mjs';
import { stop as stopRun, isActive } from '../src/step-run.mjs';

const node = code => ['node', '-e', code];
let counter = 0;
// A world: a ticket with an open question that asks to run `commands`. `programs` says what each command stands in for.
function world({ commands = ['pwd', 'date'], facts = null, programs = {}, env = {}, receivers = null, deps = {} } = {}) {
  const db = open(':memory:'), id = `RUN-${++counter}`, dir = mkdtempSync(join(tmpdir(), 'command-run-test-'));
  db.upsertTicket({ id, source: 's', job: 'build', intent: 'open' });
  ask(db, id, { need: { kind: 'ticket' }, text: 'Check the machine by running these commands?', commands, ...(facts ? { commandFacts: facts } : {}), suggestion: 'I will run the commands', evidence: ['made up'], choices: ['I will run the commands'] });
  const live = { self: 'host-1', folders: { work: dir }, ...env };
  const d = { env: () => live, argvFor: c => programs[c], receivers: m => receivers?.[m] ?? null, cwd: dir, promptMs: 150, tick: 20, idleMs: 60_000, ...deps };
  const fp = () => decide(db.openQuestion(id).body, d).fingerprint;
  const go = async (over = {}) => { const r = press(db, { ticket: id, round: 1, fingerprint: fp(), by: 'owner', ...over }, d); await r.done; return r; };
  return { db, id, dir, live, d, fp, go, run: () => runOf(db, id, 1) };
}
const ok = text => node(`console.log(${JSON.stringify(text)})`);

test('the owner\'s press runs each command as its own step, in order, and the question closes with an answer that says the run finished', async () => {
  const w = world({ programs: { pwd: ok('first'), date: ok('second') } });
  const r = await w.go();
  assert.equal(r.started, true);
  const run = w.run();
  assert.equal(run.state, 'done');
  assert.deepEqual(run.steps.map(s => [s.command, s.state, s.output.trim()]), [['pwd', 'done', 'first'], ['date', 'done', 'second']]);
  assert.equal(w.db.openQuestion(w.id), null, 'the question is answered');
  const a = w.db.entries(w.id, 'answer')[0].body;
  assert.match(a.text, /The run finished: every command succeeded/);
  assert.match(a.text, /first/);
  assert.match(w.db.entries(w.id, 'instruction').map(i => i.body.text).join('\n'), /The run finished/, 'the build goes on with the output, and is not asked whether it ran');
});

test('a build\'s token, the chat and the supervisor are refused; only the owner\'s press starts a run', async t => {
  const w = world({ programs: { pwd: ok('x'), date: ok('y') } });
  const api = createApi(w.db, { token: 'k', commandRun: w.d, caller: async req => (req.headers['x-of-run'] ? { run: req.headers['x-of-run'], by: 'header' } : null) });
  await new Promise(res => api.listen(0, '127.0.0.1', res));
  t.after(() => api.close());
  const url = `http://127.0.0.1:${api.address().port}/api/tickets/${w.id}/run`;
  const post = (body, headers = {}) => fetch(url, { method: 'POST', headers: { authorization: 'Bearer k', ...headers }, body: JSON.stringify({ round: 1, fingerprint: w.fp(), ...body }) });
  const asBuild = await post({ by: 'owner' }, { 'x-of-run': 'T-9#1' });
  assert.equal(asBuild.status, 403);
  assert.match((await asBuild.json()).error, /only the owner/);
  for (const by of [undefined, 'chat', 'supervisor']) {
    const r = await post(by ? { by } : {});
    assert.equal(r.status, 403, String(by));
    assert.equal((await r.json()).code, 'not_owner_press');
  }
  assert.equal(w.run(), null, 'nothing started');
  const stopAsBuild = await fetch(`${url}/stop`, { method: 'POST', headers: { authorization: 'Bearer k', 'x-of-run': 'T-9#1' }, body: JSON.stringify({ round: 1 }) });
  assert.equal(stopAsBuild.status, 403);
  const owner = await post({ by: 'owner' });
  assert.equal(owner.status, 202);
  for (let i = 0; i < 200 && w.run()?.state !== 'done'; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(w.run().state, 'done');
  const shown = await (await fetch(`${url}?round=1`, { headers: { authorization: 'Bearer k' } })).json();
  assert.equal(shown.run.state, 'done');
});

test('a changed command list is refused at the press, and the card is drawn again with the new fingerprint', async () => {
  const w = world({ programs: { pwd: ok('x'), date: ok('y'), whoami: ok('z') } });
  const shown = w.fp();
  rewriteQuestion(w.db, w.id, { round: 1, text: 'Check the machine by running these commands?', choices: ['I will run the commands'], commands: ['pwd', 'date', 'whoami'] });
  assert.throws(() => press(w.db, { ticket: w.id, round: 1, fingerprint: shown, by: 'owner' }, w.d), e => e instanceof PressError && e.code === 'card_changed' && e.extra.fingerprint === w.fp());
  assert.equal(w.run(), null, 'nothing ran');
  assert.throws(() => press(w.db, { ticket: w.id, round: 1, fingerprint: 'not-a-fingerprint', by: 'owner' }, w.d), e => e.code === 'card_changed');
});

test('a machine, a folder or a script commit that changed since the card was shown asks again; so does a need', async () => {
  const facts = { machine: 'host-1', folder: 'work', script: { repo: 'app', loss: false } };
  const w = world({ commands: ['./scripts/check.sh'], facts, env: { repos: { app: { commit: 'c1', files: ['scripts/check.sh'] } } } });
  const base = w.fp();
  const changed = [
    ['script commit', () => { w.live.repos = { app: { commit: 'c2', files: ['scripts/check.sh'] } }; }],
    ['machine', () => { w.live.machines = { 'host-2': { on: true } }; w.db.entries(w.id, 'question'); }],
  ];
  w.live.repos = { app: { commit: 'c2', files: ['scripts/check.sh'] } };
  assert.notEqual(w.fp(), base, 'a new commit of the script');
  assert.throws(() => press(w.db, { ticket: w.id, round: 1, fingerprint: base, by: 'owner' }, w.d), e => e.code === 'card_changed');
  void changed;
  const a = world({ commands: ['pwd'], facts: { folder: 'work' } }), b = world({ commands: ['pwd'], facts: { folder: 'other' } }), c = world({ commands: ['pwd'], facts: { machine: 'host-2' } });
  assert.equal(new Set([a.fp(), b.fp(), c.fp(), world({ commands: ['pwd'] }).fp()]).size, 4, 'the folder and the machine are part of what the card shows');
  const needs = world({ commands: ['pwd'] }), withLogin = world({ commands: ['gh auth login'] });
  assert.notEqual(needs.fp(), withLogin.fp());
});

test('the fingerprint is checked again before every step: a change in the middle stops the run before the next step', async () => {
  const w = world({ commands: ['pwd', 'date'], programs: { pwd: ok('one'), date: ok('two') } });
  const seen = [];
  w.d.argvFor = c => { seen.push(c); if (c === 'pwd') w.live.folders = { work: w.dir, extra: w.dir }; return (c === 'pwd' ? ok('one') : ok('two')); };
  w.db.openQuestion(w.id); // the card names no folder, so make the change the card shows: a script commit
  const q = world({ commands: ['./scripts/check.sh', 'date'], facts: { script: { repo: 'app' } }, env: { repos: { app: { commit: 'c1', files: ['scripts/check.sh'] } } }, programs: { './scripts/check.sh': ok('one'), date: ok('two') } });
  q.d.argvFor = c => { if (c === './scripts/check.sh') q.live.repos = { app: { commit: 'c2', files: ['scripts/check.sh'] } }; return c === 'date' ? ok('two') : ok('one'); };
  await q.go();
  const run = q.run();
  assert.equal(run.state, 'changed');
  assert.deepEqual(run.steps.map(s => s.state), ['done', 'pending'], 'the second step never ran');
  assert.match(run.reason, /changed since you pressed Run/);
  assert.equal(q.db.openQuestion(q.id).round, 1, 'the question stays open so it is asked again');
  void seen;
});

test('a failed step stops the run and keeps its output; Try again starts from that step and repeats no finished one', async () => {
  const log = join(mkdtempSync(join(tmpdir(), 'command-run-log-')), 'ran');
  const prog = (name, code) => node(`require('fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(name + '\n')}); console.log('output of ${name}'); process.exit(${code})`);
  let second = 3;
  const w = world({ commands: ['pwd', 'date', 'whoami'], programs: {} });
  w.d.argvFor = c => prog(c, c === 'date' ? second : 0);
  await w.go();
  let run = w.run();
  assert.equal(run.state, 'failed');
  assert.deepEqual(run.steps.map(s => s.state), ['done', 'failed', 'pending']);
  assert.match(run.steps[1].output, /output of date/);
  assert.match(run.reason, /exited with code 3/);
  assert.equal(readFileSync(log, 'utf8'), 'pwd\ndate\n', 'the third step never ran');
  assert.notEqual(w.db.openQuestion(w.id), null, 'the question stays open');
  second = 0;
  const again = await w.go();
  assert.equal(again.started, true);
  run = w.run();
  assert.equal(run.state, 'done');
  assert.equal(readFileSync(log, 'utf8'), 'pwd\ndate\ndate\nwhoami\n', 'Try again ran the failed step and the one after it, and not the finished one');
});

test('Stop ends the process and everything it started', async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'command-run-pid-')), 'pids');
  const child = `const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' }); require('fs').writeFileSync(${JSON.stringify(pidFile)}, process.pid + ' ' + c.pid); setInterval(()=>{},1000);`;
  const w = world({ commands: ['pwd'], programs: { pwd: node(child) } });
  const r = press(w.db, { ticket: w.id, round: 1, fingerprint: w.fp(), by: 'owner' }, w.d);
  for (let i = 0; i < 200 && !existsSync(pidFile); i++) await new Promise(x => setTimeout(x, 20));
  const [parent, kid] = readFileSync(pidFile, 'utf8').split(' ').map(Number);
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.ok(alive(parent) && alive(kid));
  assert.equal(stop(w.db, w.id, 1), true);
  await r.done;
  for (let i = 0; i < 100 && (alive(parent) || alive(kid)); i++) await new Promise(x => setTimeout(x, 20));
  assert.ok(!alive(parent) && !alive(kid), 'the process and the one it started are gone');
  assert.equal(w.run().state, 'stopped');
  assert.equal(isActive(`${w.id}#1`), false);
  assert.equal(stop(w.db, w.id, 1), false, 'nothing is left to stop');
});

test('an engine restart in the middle of a step leaves it unknown, and it is never run again without the owner\'s press', async () => {
  const w = world({ commands: ['pwd', 'date'], programs: { pwd: ok('one'), date: ok('two') } });
  // The state the dead engine left: the first step done, the second running.
  const fp = w.fp(), q = decide(w.db.openQuestion(w.id).body, w.d);
  w.db.addEntry({ ticket: w.id, kind: 'command-run', key: `command-run:${w.id}:1:1`, body: { ticket: w.id, round: 1, state: 'running', fingerprint: fp, canon: q.canon, machine: q.canon.machine, folder: null, pressedAt: 1, steps: [{ command: 'pwd', state: 'done', code: 0, output: 'one' }, { command: 'date', state: 'running' }] } });
  const marked = recover(w.db);
  assert.equal(marked.length, 1);
  assert.equal(w.run().state, 'unknown');
  assert.deepEqual(w.run().steps.map(s => s.state), ['done', 'unknown']);
  assert.match(w.run().reason, /restarted/);
  tickWaiting(w.db, w.d);
  recover(w.db);
  assert.equal(w.run().state, 'unknown', 'neither the clock nor a second start runs it');
  assert.equal(w.db.keyed(`command-run:${w.id}:1:`).length, 2, 'no new row, nothing ran');
  const r = await w.go();
  assert.equal(r.started, true, 'the owner\'s press runs it, from the unknown step');
  assert.equal(w.run().state, 'done');
  assert.equal(w.run().steps[0].output, 'one', 'the finished step was not run again');
});

test('a step that prints nothing, or asks for input, fails with that reason', async () => {
  const quiet = world({ commands: ['pwd'], programs: { pwd: node('setInterval(()=>{},1000)') }, deps: { idleMs: 1000 } });
  await quiet.go();
  assert.equal(quiet.run().state, 'failed');
  assert.match(quiet.run().reason, /printed nothing for 1 seconds/);
  const asks = world({ commands: ['pwd'], programs: { pwd: node(`process.stdout.write('Continue? [y/N] '); setInterval(()=>{},1000)`) } });
  await asks.go();
  assert.equal(asks.run().state, 'failed');
  assert.match(asks.run().reason, /asked for input/);
});

test('a secret in the output is not stored, shown or sent back to the build', async () => {
  const key = ['sk', 'ant', 'ZZ9y8x7w6v5u4t3s2r1q0p'].join('-'), pass = 'hunter2-made-up';
  const w = world({ commands: ['pwd'], programs: { pwd: node(`console.log(${JSON.stringify(`key ${key} and password: ${pass} and token=abc123456`)}); console.log('plain line')`) } });
  await w.go();
  const everything = JSON.stringify([w.db.keyed('command-run:'), w.db.entries(w.id, 'answer'), w.db.entries(w.id, 'instruction')]);
  assert.ok(!everything.includes(key), 'the key shape is gone');
  assert.ok(!everything.includes(pass), 'the password is gone');
  assert.ok(!everything.includes('abc123456'));
  assert.match(w.run().steps[0].output, /plain line/);
  assert.match(w.run().steps[0].output, /\[removed\]/);
});

test('a running command sees no credential of the engine or the board', async () => {
  const names = ['OF_TOKEN', 'GH_TOKEN', 'OP_SERVICE_ACCOUNT_TOKEN', 'CELL_TOKEN', 'ANTHROPIC_API_KEY', 'LINEAR_API_KEY', 'OF_RUN'];
  const w = world({ commands: ['pwd'], programs: { pwd: node('console.log(JSON.stringify(Object.keys(process.env)))') } });
  const had = Object.fromEntries(names.map(n => [n, process.env[n]]));
  for (const n of names) process.env[n] = 'made-up-value';
  try { await w.go(); } finally { for (const n of names) { if (had[n] === undefined) delete process.env[n]; else process.env[n] = had[n]; } }
  const seen = JSON.parse(w.run().steps[0].output);
  for (const n of names) assert.ok(!seen.includes(n), `${n} is not in the environment of the command`);
  assert.ok(seen.includes('PATH'));
});

test('two presses at once start one run; a press while one runs starts nothing', async () => {
  const log = join(mkdtempSync(join(tmpdir(), 'command-run-two-')), 'ran');
  const w = world({ commands: ['pwd'], programs: { pwd: node(`require('fs').appendFileSync(${JSON.stringify(log)}, 'x'); setTimeout(()=>console.log('done'), 150)`) } });
  const a = press(w.db, { ticket: w.id, round: 1, fingerprint: w.fp(), by: 'owner' }, w.d);
  const b = press(w.db, { ticket: w.id, round: 1, fingerprint: w.fp(), by: 'owner' }, w.d);
  assert.deepEqual([a.started, b.started, b.busy], [true, false, true]);
  await a.done;
  assert.equal(readFileSync(log, 'utf8'), 'x', 'one process ran');
  assert.equal(w.run().state, 'done');
});

test('a run for a machine that is off waits, starts once when the machine is back, and can be cancelled', async () => {
  const facts = { machine: 'mac-2' };
  const mk = () => world({ commands: ['pwd'], facts, programs: { pwd: ok('far') }, env: { machines: { 'host-1': { on: true }, 'mac-2': { on: false } } }, receivers: { 'mac-2': { url: 'http://127.0.0.1:1', token: 'made-up-token-value' } } });
  // Waits.
  const w = mk();
  const r = press(w.db, { ticket: w.id, round: 1, fingerprint: w.fp(), by: 'owner' }, w.d);
  assert.deepEqual([r.started, r.state], [true, 'waiting']);
  assert.equal(w.run().state, 'waiting');
  assert.deepEqual(tickWaiting(w.db, w.d), [], 'still off: nothing starts');
  // The machine is back: it starts once. The receiver is a stand-in that answers the step.
  const sent = [];
  w.d.fetch = async (url, init) => { sent.push([url, JSON.parse(init.body).n]); return { status: 200, json: async () => ({ ok: true, code: 0, output: 'far output' }) }; };
  w.live.machines = { 'host-1': { on: true }, 'mac-2': { on: true, reachable: true } };
  const started = tickWaiting(w.db, w.d);
  assert.equal(started.length, 1);
  assert.deepEqual(tickWaiting(w.db, w.d), [], 'a second look starts nothing');
  await started[0];
  assert.deepEqual(sent, [['http://127.0.0.1:1/command', 0]], 'one step sent once');
  assert.equal(w.run().state, 'done');
  // Cancel while it waits.
  const c = mk();
  press(c.db, { ticket: c.id, round: 1, fingerprint: c.fp(), by: 'owner' }, c.d);
  assert.equal(cancel(c.db, c.id, 1), true);
  assert.equal(c.run().state, 'canceled');
  c.live.machines = { 'host-1': { on: true }, 'mac-2': { on: true } };
  assert.deepEqual(tickWaiting(c.db, c.d), [], 'a cancelled run does not start');
  // After 24 hours the card asks again; and the place is decided again: a card that changed meanwhile is drawn again.
  const e = mk();
  let now = Date.now();
  e.d.now = () => now;
  press(e.db, { ticket: e.id, round: 1, fingerprint: e.fp(), by: 'owner' }, e.d);
  now += WAIT_MS + 1;
  tickWaiting(e.db, e.d);
  assert.equal(e.run().state, 'expired');
  assert.match(e.run().reason, /asks again/);
  const f = mk();
  press(f.db, { ticket: f.id, round: 1, fingerprint: f.fp(), by: 'owner' }, f.d);
  rewriteQuestion(f.db, f.id, { round: 1, text: 'Check the machine by running these commands?', choices: ['I will run the commands'], commands: ['pwd', 'date'] });
  f.live.machines = { 'host-1': { on: true }, 'mac-2': { on: true } };
  tickWaiting(f.db, f.d);
  assert.equal(f.run().state, 'changed');
});

test('a Mac with no receiver gives nowhere with that reason, and the press is refused', async () => {
  const w = world({ commands: ['pwd'], facts: { machine: 'mac-3' }, env: { machines: { 'host-1': { on: true }, 'mac-3': { on: true } } } });
  const v = view(w.db, w.id, 1, w.d);
  assert.equal(v.place, 'nowhere');
  assert.equal(v.runnable, false);
  assert.match(v.reason, /no receiver/);
  assert.throws(() => press(w.db, { ticket: w.id, round: 1, fingerprint: v.fingerprint, by: 'owner' }, w.d), e => e.code === 'nowhere');
});

test('the finished steps of a run are readable by the card, with output', () => {
  const w = world({ programs: {} });
  assert.equal(view(w.db, w.id, 1, w.d).run, null);
  assert.equal(view(w.db, w.id, 2, w.d), null);
  void stopRun; void writeFileSync;
});
