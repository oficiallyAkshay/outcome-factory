// A step's 1Password items (src/secrets.mjs): the run reads only the items it names, from an allowed vault, with no prompt, and
// every value read is masked in what leaves. All values here are made up.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { screened } from '../src/engine.mjs';
import { opReader, guardedReader, secretEnv, secretFaults, mask, forget, MASK, TOKEN_VAR, grantOf, grantedEnv, forgetLimit, onLimit, limitHeld, readCounts } from '../src/secrets.mjs';
import { remoteCall } from '../adapters/agent/remote.mjs';
import { EventEmitter } from 'node:events';

const VALUE = 'made-up-read-key-0000aaaa', ID = 'made-up-project-77';
const ITEM = { env: 'ANALYTICS_KEY', vault: 'Shared', item: 'Analytics (US, project 1)', field: 'read key' };
const PROJECT = { env: 'ANALYTICS_PROJECT', vault: 'Shared', item: 'Analytics (US, project 1)', field: 'project id' };
const fakeOp = { [`${ITEM.item}/${ITEM.field}`]: VALUE, [`${PROJECT.item}/${PROJECT.field}`]: ID, 'Other item/password': 'made-up-other-secret' };
const reader = async ({ item, field }) => fakeOp[`${item}/${field}`];
const result = text => `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0, usage: {} })}\n`;
const ticket = { id: 'T-1', title: 'Watch the numbers' };

beforeEach(() => forget());

test('a named 1Password item reaches the run, and an item that is not named is refused', async () => {
  let env;
  const run = async (cmd, args, opts) => { env = opts.env; return result('RESULT: {"status":"done","result":"read"}'); };
  const agent = cliAgent({ run, secretVaults: ['Shared'] }, { secretReader: reader });
  await agent.run({ step: { id: 'look', secrets: [ITEM, PROJECT] }, index: 'i.md', ticket, outputs: {} });
  assert.equal(env.ANALYTICS_KEY, VALUE);
  assert.equal(env.ANALYTICS_PROJECT, ID);
  // A run asks only for what its step names.
  const get = guardedReader([ITEM], ['Shared'], reader);
  assert.equal(await get(ITEM), VALUE);
  await assert.rejects(get({ vault: 'Shared', item: 'Other item', field: 'password' }), /Other item \/ password is not named/);
  // A vault the config does not allow is refused before anything is read, and the agent never starts.
  let started = false;
  const other = cliAgent({ run: async () => { started = true; return result('x'); }, secretVaults: ['Shared'] }, { secretReader: reader });
  await assert.rejects(other.run({ step: { secrets: [{ ...ITEM, vault: 'Private' }] }, index: 'i.md', ticket, outputs: {} }), /vault "Private", which the config does not allow/);
  assert.equal(started, false);
  assert.deepEqual(secretFaults([{ ...ITEM, env: TOKEN_VAR }], ['Shared']), [`secret 1 may not set ${TOKEN_VAR}`]);
  assert.deepEqual(await secretEnv(undefined, { reader: () => assert.fail('nothing is named, so nothing is read') }), {});
});

test('a secret value is masked in the run log, a commit message, a ticket comment, a question and a release note', async () => {
  await secretEnv([ITEM], { vaults: ['Shared'], reader });
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  // The run log: the agent's transcript and its question, as the engine records them.
  const asks = `RESULT: ${JSON.stringify({ status: 'blocked', result: `Is ${VALUE} the right key?`, suggestion: 'yes', evidence: `read ${VALUE}`, class: 'security' })}`;
  const agent = cliAgent({ run: async () => result(asks), secretVaults: ['Shared'] }, { secretReader: reader });
  const e = await agent.run({ db, run: 'r1', step: { id: 'look' }, index: 'i.md', ticket, outputs: {} }).catch(x => x);
  assert.equal(e.question.text, `Is ${MASK} the right key?`);
  assert.equal(e.question.evidence, `read ${MASK}`);
  const log = db.runInputs('r1').map(i => String(db.blob(i.hash).data)).join('\n');
  assert.match(log, /\[secret\] the right key/);
  assert.doesNotMatch(log, new RegExp(VALUE));
  assert.equal(mask(`job r1: agent stopped with ${VALUE}`), `job r1: agent stopped with ${MASK}`);
  // The ticket comment and the release leave masked.
  const said = [], pushed = [];
  const hub = { diff: async () => `\0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nEngine <e@x>\nEngine <e@x>\nUse key ${VALUE}\n\0\0\ndiff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -0,0 +1 @@\n+const a = 1;`,
    push: async a => { pushed.push(a.branch); return a.branch; }, release: async a => a.notes };
  const out = screened({ tracker: { comment: async (t, text) => { said.push(text); } }, github: hub }, { screen: {}, db });
  await out.tracker.comment('T-1', `The key is ${VALUE}.`, 'k1');
  assert.deepEqual(said, [`The key is ${MASK}.`]);
  assert.equal(await out.github.release({ ticket: 'T-1', tag: 'v1', title: 'One', notes: `Uses ${VALUE}` }), `Uses ${MASK}`);
  // A commit message cannot be written again after the fact: the push is refused, and the refusal shows the message masked.
  const stop = await out.github.push({ ticket: 'T-1', branch: 'of/T-1' }).catch(x => x);
  assert.match(stop.message, /a secret value read for a run is in \(commit message\): Use key \[secret\]/);
  assert.doesNotMatch(stop.message, new RegExp(VALUE));
  assert.deepEqual(pushed, []);
});

test('the read runs with no prompt: with no token it fails with a plain reason and never starts op', async () => {
  const calls = [];
  const run = async (cmd, args, opts) => { calls.push({ cmd, args, opts }); return `${VALUE}\n`; };
  await assert.rejects(opReader({ env: { PATH: '/bin' }, run })(ITEM), /no 1Password service account token is set \(OP_SERVICE_ACCOUNT_TOKEN\); the engine does not open the 1Password app to ask/);
  assert.equal(calls.length, 0);
  // With the token: one read of one field, the token alone in the environment, the app unlock off.
  assert.equal(await opReader({ env: { PATH: '/bin', [TOKEN_VAR]: 'made-up-token', SECRET_OTHER: 'x' }, run })(ITEM), VALUE);
  assert.deepEqual(calls[0].args, ['item', 'get', ITEM.item, '--vault', 'Shared', '--fields', 'label=read key', '--reveal']);
  assert.equal(calls[0].opts.bare, true);
  assert.deepEqual(Object.keys(calls[0].opts.env).sort(), ['HOME', 'OP_BIOMETRIC_UNLOCK_ENABLED', TOKEN_VAR, 'PATH']);
  // A failed read never prints the token.
  const failed = opReader({ env: { [TOKEN_VAR]: 'made-up-token' }, run: async () => { throw new Error('op exited 1: bad token made-up-token'); } });
  await assert.rejects(failed(ITEM), e => /op could not read/.test(e.message) && !e.message.includes('made-up-token'));
});

const GRANT = [{ env: 'SERVICE_KEY', vault: 'Shared', item: 'Test sign-in', field: 'key' }];
const fakeVault = { 'Test sign-in/key': 'made-up-grant-value-9999' };
const grantReader = async ({ item, field }) => { const v = fakeVault[`${item}/${field}`]; if (v === undefined) throw new Error(`"${item}" isn't an item in any vault`); return v; };

test('a step gets the item its repository is allowed, is refused any other, and a step on a cell gets the value in the job environment only', async () => {
  assert.deepEqual(grantOf({ site: GRANT }, 'site'), GRANT);
  assert.deepEqual(grantOf({ site: GRANT }, 'other'), [], 'a repository with no entry is allowed nothing');
  assert.deepEqual(grantOf({ site: GRANT }, 'constructor'), []);
  const got = await grantedEnv(GRANT, { vaults: ['Shared'], reader: grantReader, repo: 'site' });
  assert.deepEqual(got, { SERVICE_KEY: 'made-up-grant-value-9999' });
  const get = guardedReader(GRANT, ['Shared'], grantReader);
  await assert.rejects(get({ vault: 'Shared', item: 'Other item', field: 'key' }), /is not named/);
  // A step on a Railway cell: the job command gets the value in its environment and the variable name in its arguments.
  const spawned = [];
  const spawner = (cmd, args, opts) => {
    spawned.push({ args, env: opts.env });
    const c = new EventEmitter(); c.pid = 0; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.stdin = Object.assign(new EventEmitter(), { end: () => setImmediate(() => { c.stdout.emit('data', 'ok'); c.emit('close', 0); }) });
    return c;
  };
  const out = await remoteCall({ cmd: ['jobs'], repo: 'site', branch: 'b', prompt: 'do the work', timeoutMs: 60_000, host: 'https://cell.example', secrets: got, spawner });
  assert.equal(out, 'ok');
  assert.equal(spawned[0].env.SERVICE_KEY, 'made-up-grant-value-9999');
  assert.ok(spawned[0].args.includes('--secret-env') && spawned[0].args.includes('SERVICE_KEY'));
  assert.ok(!spawned[0].args.some(a => a.includes('made-up-grant-value')), 'the value is in no argument');
});

test('the value is in no prompt, log, board row or commit, and the missing item asks once by name without a value', async () => {
  const prompts = [];
  const run = async (cmd, args) => { prompts.push(args.join(' ')); return result('RESULT: {"status":"done","result":"read"}'); };
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  const agent = cliAgent({ run, secretVaults: ['Shared'] }, { secretReader: grantReader, grant: GRANT, repoName: 'site' });
  await agent.run({ db, run: 'r2', step: { id: 'a' }, index: 'i.md', ticket, outputs: {} });
  const stored = db.runInputs('r2').map(i => String(db.blob(i.hash).data)).join('\n');
  assert.ok(!prompts.join('\n').includes('made-up-grant-value'), 'no prompt or argument holds the value');
  assert.ok(!stored.includes('made-up-grant-value'));
  assert.equal(mask('log made-up-grant-value-9999'), `log ${MASK}`, 'the value is masked in a log line, a comment and a commit message');
  const gone = cliAgent({ run: async () => assert.fail('the agent never starts'), secretVaults: ['Shared'] }, { secretReader: grantReader, grant: [{ ...GRANT[0], item: 'Absent' }], repoName: 'site' });
  const e = await gone.run({ db, run: 'r3', step: { id: 'a' }, index: 'i.md', ticket, outputs: {} }).catch(x => x);
  assert.equal(e.blocked, true);
  assert.equal(e.noMove, true);
  assert.match(e.question.text, /"Absent"/);
  assert.equal(e.question.class, 'accounts');
  assert.ok(e.question.text.length <= 120);
});

test('after a refusal for the read limit, ten more reads make no call to 1Password and one alarm shows it', async () => {
  forgetLimit();
  const alarms = [], calls = [];
  onLimit(a => alarms.push(a));
  let t = 1_000_000;
  const run = async (cmd, args) => { calls.push(args[2]); throw new Error('[ERROR] Too many requests. Your client has been rate-limited. Try again in  seconds.'); };
  const read = opReader({ env: { [TOKEN_VAR]: 'made-up-service-token-1' }, run, now: () => t });
  const ref = { vault: 'Shared', item: 'Railway token', field: 'credential' };
  await assert.rejects(read(ref), e => e.limited && e.retryAt > t);
  for (let i = 0; i < 10; i++) await assert.rejects(read(ref), e => e.limited && e.retryAt > t);
  assert.equal(calls.length, 1);
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /is tried before 1970-01-01T01:16:40/);
  assert.ok(limitHeld(t));
  t += 2 * 3600_000; // after the end, one read is tried again
  await assert.rejects(read(ref), e => e.limited);
  assert.equal(calls.length, 2);
  onLimit(null); forgetLimit();
});

test('the count of reads names the reader and the item, never a value', async () => {
  forgetLimit();
  const run = async () => 'made-up-secret-value-9';
  const a = opReader({ env: { [TOKEN_VAR]: 'made-up-service-token-1' }, run, by: 'step-grants' });
  const b = opReader({ env: { [TOKEN_VAR]: 'made-up-service-token-1' }, run, by: 'railway-token' });
  await a(ITEM); await a(ITEM); await b({ vault: 'Shared', item: 'Railway token', field: 'credential' });
  const counts = readCounts();
  assert.deepEqual(counts, { 'step-grants | Shared / Analytics (US, project 1)': 2, 'railway-token | Shared / Railway token': 1 });
  assert.ok(!JSON.stringify(counts).includes('made-up-secret-value-9'));
  forgetLimit();
});

// A job command that takes no --secret-env (the cell client) and a repository whose grant gives every step a sign-in: live, 2026-12-27,
// each such step was refused on a cell and then kept on the engine machine, 46 runs in line for one slot while 4 slots stood free.
const refusing = spawned => (cmd, args, opts) => {
  spawned.push({ args, env: opts.env });
  const c = new EventEmitter(); c.pid = 0; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
  const no = args.includes('--secret-env');
  c.stdin = Object.assign(new EventEmitter(), { end: () => setImmediate(() => { if (no) c.stderr.emit('data', '[cell] unknown argument --secret-env\n'); else c.stdout.emit('data', 'ok'); c.emit('close', no ? 2 : 0); }) });
  return c;
};

test('a command that refuses --secret-env gets the same job again without the granted sign-ins, and the step runs there', async () => {
  const spawned = [];
  const out = await remoteCall({ cmd: ['jobs-no-secrets-a'], repo: 'site', branch: 'b', prompt: 'do the work', timeoutMs: 60_000, host: 'https://cell.example', secrets: { SERVICE_KEY: 'made-up-grant-value-9999' }, spawner: refusing(spawned) });
  assert.equal(out, 'ok');
  assert.equal(spawned.length, 2, 'the job goes again once');
  assert.ok(!spawned[1].args.includes('--secret-env') && !spawned[1].args.includes('SERVICE_KEY'), 'the second call names no sign-in');
  assert.equal(spawned[1].env.SERVICE_KEY, undefined, 'and carries no value');
  // The next job to that command goes without the flag at once: no refusal for each step.
  await remoteCall({ cmd: ['jobs-no-secrets-a'], repo: 'site', branch: 'b', prompt: 'more work', timeoutMs: 60_000, host: 'https://cell.example', secrets: { SERVICE_KEY: 'made-up-grant-value-9999' }, spawner: refusing(spawned) });
  assert.equal(spawned.length, 3);
  assert.equal(spawned[2].env.SERVICE_KEY, undefined);
});

test('a step that names its own sign-ins is not sent without them: the refusal stands and the step runs on the engine machine', async () => {
  const spawned = [];
  await assert.rejects(remoteCall({ cmd: ['jobs-no-secrets-b'], repo: 'site', branch: 'b', prompt: 'do the work', timeoutMs: 60_000, host: 'https://cell.example', secrets: { SERVICE_KEY: 'made-up-grant-value-9999' }, secretsNeeded: true, spawner: refusing(spawned) }),
    e => /unknown argument --secret-env/.test(String(e.refused)));
  assert.equal(spawned.length, 1, 'no second call');
  // A refusal the command gave a job with granted sign-ins only does not drop the flag for a step that needs them.
  const more = [];
  await remoteCall({ cmd: ['jobs-no-secrets-c'], repo: 'site', branch: 'b', prompt: 'p', timeoutMs: 60_000, host: 'https://cell.example', secrets: { SERVICE_KEY: 'v-9999-made-up' }, spawner: refusing(more) });
  await assert.rejects(remoteCall({ cmd: ['jobs-no-secrets-c'], repo: 'site', branch: 'b', prompt: 'p', timeoutMs: 60_000, host: 'https://cell.example', secrets: { SERVICE_KEY: 'v-9999-made-up' }, secretsNeeded: true, spawner: refusing(more) }));
  assert.ok(more.at(-1).args.includes('--secret-env'), 'the step that needs them is sent with them and refused');
});
