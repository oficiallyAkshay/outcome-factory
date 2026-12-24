import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsOf, checkSheet, meets, unmeetable } from '../src/needs.mjs';
import { checkConfig } from '../src/workflows.mjs';

const repoKeys = ['alpha', 'beta'];
const sheet = (o = {}) => ({ os: 'linux', repos: ['alpha'], minutes: null, browser: false, board: false, rewrite: false, vault: false, build: 'v1', ...o });
const of = f => needsOf({ repoKeys, ...f });

test('no facts give only a repository of none', () => {
  assert.deepEqual(of({}), { repo: 'none' });
  assert.deepEqual(of({ repo: 'alpha', longestMs: 0, text: 'Fix a typo.' }), { repo: 'alpha' });
});

test('each need is built from its own fact', () => {
  assert.equal(of({ repo: 'beta' }).repo, 'beta');
  assert.equal(of({ text: 'Take screenshots of the Mac app.' }).os, 'mac');
  assert.equal(of({ text: 'Take screenshots of the Mac app.', job: 'review' }).os, undefined);
  assert.equal(of({ macSendBack: true, job: 'review' }).os, 'mac');
  assert.equal(of({ text: 'Check the app while signed in.' }).browser, true);
  assert.equal(of({ text: "Read the engine's own database." }).board, true);
  assert.equal(of({ job: 'filing' }).board, true);
  assert.equal(of({ longestMs: 90_000 }).minutes, 2);
  assert.equal(of({ rewriteDue: true }).rewrite, true);
  assert.equal(of({ vaultLacks: true }).vault, true);
  assert.equal(of({ workOn: 'laptop' }).work, 'laptop');
});

test('the same facts always give the same needs, and an unknown repository throws', () => {
  const f = { repo: 'alpha', text: 'a signed-in app check', longestMs: 61_000 };
  assert.deepEqual(of(f), of(f));
  assert.throws(() => of({ repo: 'gamma' }), /unknown repository key: gamma/);
});

test('checkSheet accepts a whole sheet and names the field it refuses', () => {
  assert.ok(checkSheet(sheet(), { repos: repoKeys }));
  assert.throws(() => checkSheet(sheet({ extra: 1 }), { repos: repoKeys }), /"extra".*not a known field/);
  const { build, ...lacking } = sheet();
  assert.throws(() => checkSheet(lacking, { repos: repoKeys }), /"build" is missing/);
  assert.throws(() => checkSheet(sheet({ repos: [] }), { repos: repoKeys }), /"repos" is empty/);
  assert.throws(() => checkSheet(sheet({ repos: ['gamma'] }), { repos: repoKeys }), /"repos".*gamma/);
  assert.throws(() => checkSheet(sheet({ os: 'win' }), { repos: repoKeys }), /"os"/);
  assert.throws(() => checkSheet(sheet({ minutes: 0 }), { repos: repoKeys }), /"minutes"/);
  assert.throws(() => checkSheet(sheet({ browser: 'yes' }), { repos: repoKeys }), /"browser"/);
});

test('meets names the first need not met, in the order of the table', () => {
  assert.deepEqual(meets('m', sheet(), { repo: 'none' }), { ok: true });
  const r = meets('m', sheet(), { repo: 'beta', os: 'mac', browser: true });
  assert.equal(r.ok, false);
  assert.equal(r.need, 'repo');
  assert.match(r.reason, /beta/);
  assert.equal(meets('m', sheet(), { repo: 'alpha', os: 'mac', browser: true }).need, 'os');
  assert.equal(meets('m', sheet({ os: 'mac' }), { repo: 'alpha', os: 'mac', browser: true }).need, 'browser');
  assert.equal(meets('m', sheet(), { board: true }).need, 'board');
  assert.equal(meets('m', sheet({ minutes: 10 }), { minutes: 20 }).need, 'minutes');
  assert.ok(meets('m', sheet({ minutes: 20 }), { minutes: 20 }).ok);
  assert.ok(meets('m', sheet(), { minutes: 999 }).ok);
  assert.equal(meets('m', sheet(), { rewrite: true }).need, 'rewrite');
  assert.equal(meets('m', sheet(), { vault: true }).need, 'vault');
});

test('work is met only by the machine it names', () => {
  assert.ok(meets('laptop', sheet(), { work: 'laptop' }).ok);
  const r = meets('cloud', sheet(), { work: 'laptop' });
  assert.equal(r.need, 'work');
  assert.match(r.reason, /laptop/);
});

test('an unknown need kind or repository key throws and names it', () => {
  assert.throws(() => meets('m', sheet(), { gpu: true }), /unknown need kind: gpu/);
  assert.throws(() => meets('m', sheet(), { repo: 'gamma' }, { repos: repoKeys }), /unknown repository key: gamma/);
});

test('unmeetable names the needs no sheet meets together', () => {
  const sheets = { a: sheet(), b: sheet({ os: 'mac', repos: ['beta'] }) };
  assert.deepEqual(unmeetable({ repo: 'alpha' }, sheets), []);
  assert.deepEqual(unmeetable({ repo: 'alpha', browser: true }, sheets), ['browser']);
  assert.deepEqual(unmeetable({ repo: 'alpha', os: 'mac' }, sheets), ['repo', 'os']);
  assert.deepEqual(unmeetable({ work: 'c' }, sheets), ['work']);
});

test('the runbook check refuses a step with needs and an item in an unlisted vault', () => {
  const step = extra => ({ runbooks: { a: { id: 'a', steps: [{ id: 'x', kind: 'code', run: 'shell', ...extra }] } }, workflows: {}, adapters: { agent: { secretVaults: ['ok'] } } });
  const code = { code: { shell: 1 } };
  assert.deepEqual(checkConfig(step({}), code), []);
  assert.deepEqual(checkConfig(step({ secrets: [{ vault: 'ok', item: 'i', field: 'f', env: 'X' }] }), code), []);
  assert.match(checkConfig(step({ needs: { os: 'mac' } }), code)[0], /a\/x: .*needs/);
  assert.match(checkConfig(step({ secrets: [{ vault: 'other', item: 'i', field: 'f', env: 'X' }] }), code)[0], /a\/x: .*vault "other".*secretVaults/);
});
