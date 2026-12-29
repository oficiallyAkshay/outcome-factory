// A Chrome job on the engine's own Mac, started through the settings that src/engine.mjs builds (never settings made by hand):
// the need of the ticket alone, the write block, the run's own name and the state folder of its record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { resolvePolicy } from '../src/policy.mjs';
import { buildEngine } from '../src/engine.mjs';
import { decide } from '../src/write-block.mjs';
import { createGate } from '../src/sign-in.mjs';

const BLOCK = '```browser\n{"apps":["shop"],"changes":[{"app":"shop","method":"POST","path":"/orders/*/note","times":1}]}\n```';
const show = 'console.log("RESULT: " + JSON.stringify({status:"done",result:JSON.stringify({cdp:process.env.OF_BROWSER_CDP??null,err:process.env.OF_BROWSER_ERROR??null})}))';

async function engineMac(t) {
  const root = mkdtempSync(join(tmpdir(), 'of-engine-mac-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const starts = [];
  const browser = { app: '/apps/Chrome', port: 9444, profileDir: join(root, 'profile'), apps: { shop: { address: 'https://shop.example.com' } } };
  const browserDeps = {
    startedEnv: async (_b, deps, opts) => { starts.push({ deps, opts }); return opts.need ? { OF_BROWSER_CDP: 'http://127.0.0.1:9444/key' } : {}; },
    lookAt: async () => ({}),
  };
  const cfg = { db: join(state, 'engine.db'), adapters: { agent: { preset: 'codex', cmd: process.execPath, args: ['-e', show], browser, browserDeps } }, runbooks: {}, workflows: {}, base: process.cwd(), policy: resolvePolicy({ recheckMinutes: 1 }) };
  const db = open(':memory:');
  const { adapters } = await buildEngine(cfg, { db });
  const go = (ticket, run) => adapters.agent.run({ db, run, step: { id: 'make' }, index: 'i.md', ticket: { title: 't', ...ticket }, outputs: {} }).then(r => JSON.parse(r.result));
  return { root, state, starts, go };
}

test('a run whose ticket alone names an app gets its write block, its own tabs under its run id and a record in the state folder', async t => {
  const { state, starts, go } = await engineMac(t);
  const got = await go({ id: 'T-1', body: BLOCK }, 'run-41');
  assert.equal(got.cdp, 'http://127.0.0.1:9444/key', 'the run has its browser');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].opts.need, true);
  assert.equal(starts[0].deps.id, 'run-41', 'named by its run, never by the step `make`');
  const { policy } = starts[0].deps;
  assert.ok(policy, 'the write block is set');
  assert.equal(decide({ method: 'POST', url: 'https://shop.example.com/orders/5/note' }, { ...policy, used: () => 0 }).allow, true, 'the change the ticket names passes');
  assert.equal(decide({ method: 'POST', url: 'https://shop.example.com/orders/5/delete' }, { ...policy, used: () => 0 }).allow, false, 'any other change is refused');
  const lines = readFileSync(join(state, 'browser-runs.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(l => l.run === 'run-41');
  assert.equal(lines.length, 1, 'one line for the run, in the state folder of the engine');
  assert.equal(lines[0].app, 'shop');
});

test('a run with no browser need gets no address of the shared browser', async t => {
  const { starts, go } = await engineMac(t);
  const got = await go({ id: 'T-2', body: 'Fix a typo.' }, 'run-42');
  assert.equal(got.cdp, null);
  assert.equal(got.err, null);
  assert.deepEqual(starts.map(x => x.opts.need), [false], 'the start knows the run has no need');
});

test('a record with no state folder is an error, never a folder named undefined', async () => {
  const gate = createGate({ apps: { shop: { signedIn: 'Welcome back' } }, load: async () => ({ status: 200, text: 'Sign in please' }), reimport: async () => {}, dir: undefined });
  await assert.rejects(() => gate.before('shop', 'T-3'), /no state folder/);
  assert.equal(existsSync(join(process.cwd(), 'undefined')), false);
});
