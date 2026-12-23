// A step's 1Password items (src/secrets.mjs): the run reads only the items it names, from an allowed vault, with no prompt, and
// every value read is masked in what leaves. All values here are made up.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { builtins } from '../src/steps.mjs';
import { screened } from '../src/engine.mjs';
import { opReader, guardedReader, secretEnv, secretFaults, mask, forget, MASK, TOKEN_VAR } from '../src/secrets.mjs';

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

test('a secret value is masked in the run log, a commit message, a ticket comment, a question and a pull request body', async () => {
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
  // The ticket comment and the pull request body leave masked.
  const said = [], opened = [], pushed = [];
  const hub = { diff: async () => `\0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nEngine <e@x>\nEngine <e@x>\nUse key ${VALUE}\n\0\0\ndiff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -0,0 +1 @@\n+const a = 1;`,
    push: async a => { pushed.push(a.branch); return a.branch; }, release: async a => a.notes, openPr: async a => { opened.push(a); return 'https://github.com/o/r/pull/1'; } };
  const out = screened({ tracker: { comment: async (t, text) => { said.push(text); } }, github: hub }, { screen: {}, db });
  await out.tracker.comment('T-1', `The key is ${VALUE}.`, 'k1');
  assert.deepEqual(said, [`The key is ${MASK}.`]);
  const { code } = builtins(out, {});
  await code['github.pr.open']({ db, run: 'r1', ticket, outputs: {}, step: { branch: 'of/T-1', body: `Reads ${VALUE}` } });
  assert.equal(opened[0].body, `Reads ${MASK}\n\nKind: fix`, 'a body with no kind is opened as a fix');
  assert.equal(await out.github.release({ ticket: 'T-1', tag: 'v1', title: 'One', notes: `Uses ${VALUE}` }), `Uses ${MASK}`);
  // A commit message cannot be written again after the fact: the push is refused, and the refusal shows the message masked.
  const stop = await code['github.push']({ db, ticket, outputs: {}, step: { branch: 'of/T-1' } }).catch(x => x);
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
