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

test('the grant helpers still read only what a list names, and a step on a cell is sent no key at all', async () => {
  assert.deepEqual(grantOf({ site: GRANT }, 'site'), GRANT);
  assert.deepEqual(grantOf({ site: GRANT }, 'other'), [], 'a repository with no entry is allowed nothing');
  assert.deepEqual(grantOf({ site: GRANT }, 'constructor'), []);
  const got = await grantedEnv(GRANT, { vaults: ['Shared'], reader: grantReader, repo: 'site' });
  assert.deepEqual(got, { SERVICE_KEY: 'made-up-grant-value-9999' });
  const get = guardedReader(GRANT, ['Shared'], grantReader);
  await assert.rejects(get({ vault: 'Shared', item: 'Other item', field: 'key' }), /is not named/);
  // A step on a cell: the engine sends no key. The cell gives the job every key of its own vault (cell/receiver/keys.mjs).
  const spawned = [];
  const spawner = (cmd, args, opts) => {
    spawned.push({ args, env: opts.env });
    const c = new EventEmitter(); c.pid = 0; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.stdin = Object.assign(new EventEmitter(), { end: () => setImmediate(() => { c.stdout.emit('data', 'ok'); c.emit('close', 0); }) });
    return c;
  };
  const out = await remoteCall({ cmd: ['jobs'], repo: 'site', branch: 'b', prompt: 'do the work', timeoutMs: 60_000, host: 'https://cell.example', secrets: got, spawner });
  assert.equal(out, 'ok');
  assert.equal(spawned[0].env.SERVICE_KEY, undefined, 'no value goes along');
  assert.ok(!spawned[0].args.includes('--secret-env') && !spawned[0].args.includes('SERVICE_KEY'), 'and no name');
});

test('a repository grant (adapters.agent.repoSecrets) is read no more: nothing is read for it and no question asks for its item', async () => {
  const prompts = [];
  const run = async (cmd, args) => { prompts.push(args.join(' ')); return result('RESULT: {"status":"done","result":"read"}'); };
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  let reads = 0;
  const counting = async ref => { reads++; return grantReader(ref); };
  const agent = cliAgent({ run, secretVaults: ['Shared'] }, { secretReader: counting, grant: GRANT, repoName: 'site' });
  await agent.run({ db, run: 'r2', step: { id: 'a' }, index: 'i.md', ticket, outputs: {} });
  assert.equal(reads, 0);
  const stored = db.runInputs('r2').map(i => String(db.blob(i.hash).data)).join('\n');
  assert.ok(!prompts.join('\n').includes('made-up-grant-value'));
  assert.ok(!stored.includes('made-up-grant-value'));
  // An item the grant names that the vault lacks asks nothing: the agent starts.
  let started = false;
  const gone = cliAgent({ run: async (...a) => { started = true; return run(...a); }, secretVaults: ['Shared'] }, { secretReader: counting, grant: [{ ...GRANT[0], item: 'Absent' }], repoName: 'site' });
  await gone.run({ db, run: 'r3', step: { id: 'a' }, index: 'i.md', ticket, outputs: {} });
  assert.equal(started, true);
  assert.equal(reads, 0);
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

// A job command that refuses unknown flags (the cell client): the engine never sends --secret-env, so a step is sent once and runs there.
test('a job command is sent no --secret-env: one call, no key name and no key value', async () => {
  const spawned = [];
  const refusing = (cmd, args, opts) => {
    spawned.push({ args, env: opts.env });
    const c = new EventEmitter(); c.pid = 0; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    const no = args.includes('--secret-env');
    c.stdin = Object.assign(new EventEmitter(), { end: () => setImmediate(() => { if (no) c.stderr.emit('data', '[cell] unknown argument --secret-env\n'); else c.stdout.emit('data', 'ok'); c.emit('close', no ? 2 : 0); }) });
    return c;
  };
  const out = await remoteCall({ cmd: ['jobs-no-secrets-a'], repo: 'site', branch: 'b', prompt: 'do the work', timeoutMs: 60_000, host: 'https://cell.example', secrets: { SERVICE_KEY: 'made-up-grant-value-9999' }, secretsNeeded: true, spawner: refusing });
  assert.equal(out, 'ok');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].env.SERVICE_KEY, undefined);
});
