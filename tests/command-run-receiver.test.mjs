// A run for another Mac goes through the receiver that machine already has for its jobs (cell/receiver, POST /command): the same listener and the
// same token. The engine signs each step with the fingerprint of the card the owner pressed; the receiver refuses a request without that press.
// The receiver here is a second, real service on a port of its own; the token and every value are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService } from '../cell/receiver/index.mjs';
import { signPress, fingerprintOf, pressFault, runStep, childEnv, argvOf, cleanText } from '../cell/receiver/command.mjs';
import { open } from '../src/db.mjs';
import { ask } from '../src/questions.mjs';
import { press, decide, runOf } from '../src/command-run.mjs';

const TOKEN = 'receiver-token-for-tests';
async function receiver(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'receiver-command-'));
  const config = { stateDir: join(dir, 'state'), scratch: dir, slots: 1, keys: [], repoKeys: {}, service: { repos: {} }, commandFolders: { work: dir }, ...extra };
  const service = createService({ config, token: TOKEN, checkouts: { prepare: async () => ({}) }, keys: { load: async () => ({}) }, env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, CELL_TOKEN: TOKEN, GH_TOKEN: 'made-up-gh', ...extra.env }, command: [process.execPath, '-e', ''], cellVersion: '7.2.1' });
  await new Promise(r => service.server.listen(0, '127.0.0.1', r));
  t.after(async () => { service.stopAll(); await service.drain(); await service.close(); rmSync(dir, { recursive: true, force: true }); });
  return { url: `http://127.0.0.1:${service.server.address().port}`, dir };
}
const call = (url, body, headers = {}) => fetch(`${url}/command`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'x-protocol-version': '1', ...headers }, body: JSON.stringify(body) });

const canon = { commands: ['pwd'], needs: [['machine']], machine: 'mac-2', folder: 'work', scripts: [null] };
const good = () => ({ press: signPress(TOKEN, { ticket: 'T-1', round: 1, fingerprint: fingerprintOf(canon), at: Date.now() }), canon, n: 0 });

test('a request without the owner\'s press is refused on the receiver, and nothing runs', async t => {
  const r = await receiver(t);
  for (const [why, body] of [
    ['no press', { canon, n: 0 }],
    ['a press with no signature', { ...good(), press: { ...good().press, sig: undefined } }],
    ['a press signed with another token', { ...good(), press: signPress('another-token', { ticket: 'T-1', round: 1, fingerprint: fingerprintOf(canon), at: Date.now() }) }],
    ['an old press', { ...good(), press: signPress(TOKEN, { ticket: 'T-1', round: 1, fingerprint: fingerprintOf(canon), at: Date.now() - 3_600_000 }) }],
    ['commands that are not the ones pressed', { ...good(), canon: { ...canon, commands: ['whoami'] } }],
  ]) {
    const res = await call(r.url, body);
    assert.equal(res.status, 403, why);
    assert.equal((await res.json()).code, 'no_press', why);
  }
  assert.equal((await call(r.url, good(), { authorization: 'Bearer wrong' })).status, 401, 'the token is still needed');
  const ok = await call(r.url, good());
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.equal(j.code, 0);
  assert.equal(realpathSync(j.output.trim()), realpathSync(r.dir), 'it ran in the folder the card named');
});

test('the receiver runs a step with none of its own credentials and cleans what it prints', async t => {
  const r = await receiver(t);
  const c = { ...canon, commands: ['node -e console.log(Object.keys(process.env).join())'] };
  // The command text is split on spaces, so the program is given as a plain word list.
  const argv = argvOf(c.commands[0]);
  assert.deepEqual(argv.slice(0, 2), ['node', '-e']);
  const res = await call(r.url, { press: signPress(TOKEN, { ticket: 'T-1', round: 1, fingerprint: fingerprintOf(c), at: Date.now() }), canon: c, n: 0 });
  const j = await res.json();
  assert.equal(j.code, 0, JSON.stringify(j));
  assert.ok(!/CELL_TOKEN|GH_TOKEN/.test(j.output), j.output);
});

test('a run goes to the second receiver from the card, one signed step at a time, and the output comes back cleaned', async t => {
  const r = await receiver(t, { commandFolders: undefined });
  const db = open(':memory:');
  db.upsertTicket({ id: 'FAR-1', source: 's', job: 'build', intent: 'open' });
  ask(db, 'FAR-1', { need: { kind: 'ticket' }, text: 'Check the other machine by running this command?', commands: ['pwd'], commandFacts: { machine: 'mac-2' }, suggestion: 'I will run the command', evidence: ['made up'], choices: ['I will run the command'] });
  const live = { self: 'host-1', machines: { 'host-1': { on: true }, 'mac-2': { on: true, reachable: true } } };
  const sent = [];
  const deps = { env: () => live, receivers: m => (m === 'mac-2' ? { url: r.url, token: TOKEN } : null), fetch: (url, init) => { sent.push(JSON.parse(init.body)); return fetch(url, init); } };
  const fp = decide(db.openQuestion('FAR-1').body, deps).fingerprint;
  const started = press(db, { ticket: 'FAR-1', round: 1, fingerprint: fp, by: 'owner' }, deps);
  await started.done;
  assert.equal(runOf(db, 'FAR-1', 1).state, 'done');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].press.fingerprint, fp, 'the step carries the fingerprint of the card');
  assert.equal(pressFault(TOKEN, sent[0].press, sent[0].canon), null, 'and a signature the receiver accepts');
  assert.equal(db.openQuestion('FAR-1'), null, 'the question is answered');
});

test('the process runner stops a step with its whole group, and the clean text takes out a key', async () => {
  const done = await runStep({ argv: ['node', '-e', 'process.stdout.write("Password: "); setInterval(()=>{},1000)'], env: childEnv({ PATH: process.env.PATH, OF_TOKEN: 'x' }), promptMs: 100, tick: 20, killMs: 100 });
  assert.match(done.reason, /asked for input/);
  const key = ['sk', 'ant', 'ZZ9y8x7w6v5u4t3s2r1q0p'].join('-');
  assert.ok(!cleanText(`a ${key} b`).includes(key));
});
